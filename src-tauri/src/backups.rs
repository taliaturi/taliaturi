use std::{
    fs::{self, File},
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
    time::Duration,
};

use chrono::{DateTime, Datelike, Local, NaiveDate, NaiveTime, TimeZone, Utc};
use mongodb::{bson::doc, Client};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::{app_data_file, export, AppState};

const FILE_NAME: &str = "backup_plans.json";
// Tells the windows that a plan changed or a backup finished.
pub const CHANGED_EVENT: &str = "backups-changed";
// How often the scheduler looks for plans that are due.
const CHECK_INTERVAL: Duration = Duration::from_secs(30);
// Leaves the application time to start before the first backups that were missed while it was closed.
const FIRST_CHECK_DELAY: Duration = Duration::from_secs(20);
const MAX_KEEP: u32 = 1000;
const MAX_HOURS: u32 = 24 * 7;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "every", rename_all = "camelCase")]
pub enum Schedule {
    // Every so many hours after the previous backup.
    Hours { hours: u32 },
    // Every day at a local time, "HH:MM".
    Day { at: String },
    // Every week on a day, 0 for Monday to 6 for Sunday, at a local time.
    Week { day: u32, at: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastRun {
    // Milliseconds since the Unix epoch.
    at: i64,
    ok: bool,
    // The archive written.
    file: Option<String>,
    // What went wrong.
    message: Option<String>,
    collections: usize,
    documents: u64,
    // Older archives deleted to keep only the most recent ones.
    removed: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupPlan {
    id: String,
    connection_id: String,
    database: String,
    // Where the archives are written.
    folder: String,
    schedule: Schedule,
    // How many archives of the database to keep in the folder; older ones are deleted.
    keep: u32,
    enabled: bool,
    // Milliseconds since the Unix epoch; the first backup is due one period after it.
    #[serde(default)]
    created_at: i64,
    #[serde(default)]
    last: Option<LastRun>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanStatus {
    #[serde(flatten)]
    plan: BackupPlan,
    // Milliseconds since the Unix epoch; absent while the plan is turned off.
    next_run: Option<i64>,
    running: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupFile {
    path: String,
    name: String,
    size: u64,
    // Milliseconds since the Unix epoch.
    modified: i64,
}

fn parse_time(text: &str) -> Option<NaiveTime> {
    NaiveTime::parse_from_str(text.trim(), "%H:%M").ok()
}

// The first moment at `time` on `date` or later that exists in the time zone; a time skipped by a
// change to summer time moves on by an hour.
fn at_local<Tz: TimeZone>(zone: &Tz, date: NaiveDate, time: NaiveTime) -> Option<DateTime<Tz>> {
    let moment = date.and_time(time);
    zone.from_local_datetime(&moment)
        .earliest()
        .or_else(|| zone.from_local_datetime(&(moment + chrono::Duration::hours(1))).earliest())
}

// When a plan runs next, after the moment `after`.
pub fn next_run<Tz: TimeZone>(schedule: &Schedule, after: &DateTime<Tz>) -> Option<DateTime<Tz>> {
    let zone = after.timezone();

    match schedule {
        Schedule::Hours { hours } => Some(after.clone() + chrono::Duration::hours(i64::from((*hours).max(1)))),
        Schedule::Day { at } => {
            let time = parse_time(at)?;
            let today = after.date_naive();

            (0..=2).find_map(|offset| {
                at_local(&zone, today + chrono::Days::new(offset), time).filter(|moment| moment > after)
            })
        }
        Schedule::Week { day, at } => {
            let time = parse_time(at)?;
            let today = after.date_naive();

            (0..=8).find_map(|offset| {
                let date = today + chrono::Days::new(offset);
                (date.weekday().num_days_from_monday() == *day)
                    .then(|| at_local(&zone, date, time))
                    .flatten()
                    .filter(|moment| moment > after)
            })
        }
    }
}

fn millis_to_local(millis: i64) -> DateTime<Local> {
    Utc.timestamp_millis_opt(millis).single().unwrap_or_default().with_timezone(&Local)
}

// The moment the plan's next backup is due: one period after the previous attempt, or after its creation.
fn due_at(plan: &BackupPlan) -> Option<DateTime<Local>> {
    let since = plan.last.as_ref().map(|last| last.at).unwrap_or(plan.created_at);
    next_run(&plan.schedule, &millis_to_local(since))
}

pub fn validate(plan: &BackupPlan) -> Result<(), String> {
    if plan.database.trim().is_empty() {
        return Err("Choose the database to back up".to_string());
    }
    if plan.folder.trim().is_empty() || !Path::new(&plan.folder).is_absolute() {
        return Err("Choose the folder the backups go to".to_string());
    }
    if plan.keep == 0 || plan.keep > MAX_KEEP {
        return Err(format!("Keep between 1 and {MAX_KEEP} backups"));
    }

    match &plan.schedule {
        Schedule::Hours { hours } if *hours == 0 || *hours > MAX_HOURS => {
            Err(format!("Back up every 1 to {MAX_HOURS} hours"))
        }
        Schedule::Day { at } | Schedule::Week { at, .. } if parse_time(at).is_none() => {
            Err("Enter the time as hours and minutes, e.g. 02:30".to_string())
        }
        Schedule::Week { day, .. } if *day > 6 => Err("Choose a day of the week".to_string()),
        _ => Ok(()),
    }
}

// "shop_backup_20261017-023000.zip": sorts by time, and says which database it holds.
pub fn backup_name(database: &str, at: &DateTime<Local>) -> String {
    format!("{database}_backup_{}.zip", at.format("%Y%m%d-%H%M%S"))
}

pub fn is_backup_of(name: &str, database: &str) -> bool {
    let Some(stamp) = name.strip_prefix(&format!("{database}_backup_")).and_then(|rest| rest.strip_suffix(".zip")) else {
        return false;
    };
    let bytes = stamp.as_bytes();

    bytes.len() == 15 && bytes[8] == b'-' && bytes.iter().enumerate().all(|(index, byte)| index == 8 || byte.is_ascii_digit())
}

fn backups_in(folder: &Path, database: &str) -> Vec<(String, fs::Metadata)> {
    let Ok(entries) = fs::read_dir(folder) else {
        return Vec::new();
    };

    let mut found: Vec<(String, fs::Metadata)> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| Some((entry.file_name().into_string().ok()?, entry.metadata().ok()?)))
        .filter(|(name, metadata)| metadata.is_file() && is_backup_of(name, database))
        .collect();

    // Newest first: the names carry the time.
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found
}

// Deletes the archives of the database beyond the `keep` most recent ones; returns their names.
pub fn apply_retention(folder: &Path, database: &str, keep: u32) -> Vec<String> {
    backups_in(folder, database)
        .into_iter()
        .skip(keep as usize)
        .filter(|(name, _)| fs::remove_file(folder.join(name)).is_ok())
        .map(|(name, _)| name)
        .collect()
}

fn failed(at: i64, message: String) -> LastRun {
    LastRun { at, ok: false, file: None, message: Some(message), collections: 0, documents: 0, removed: Vec::new() }
}

// Writes an archive of every collection of the database, then deletes the oldest archives beyond `keep`.
pub async fn run_backup(client: &Client, plan: &BackupPlan, now: DateTime<Local>) -> LastRun {
    let at = now.timestamp_millis();
    let database = client.database(&plan.database);
    let folder = PathBuf::from(&plan.folder);

    let specs = match database.list_collections().filter(doc! { "type": "collection" }).await {
        Ok(cursor) => cursor,
        Err(error) => return failed(at, crate::server_errors::describe("list the collections", &error)),
    };
    let mut names: Vec<String> = match futures_collect(specs).await {
        Ok(names) => names,
        Err(message) => return failed(at, message),
    };
    names.retain(|name| !name.starts_with("system."));
    names.sort();

    if let Err(error) = fs::create_dir_all(&folder) {
        return failed(at, format!("Failed to create the folder {}: {error}", folder.display()));
    }

    let destination = folder.join(backup_name(&plan.database, &now));
    let partial = export::partial_path(&destination);
    let file = match File::create(&partial) {
        Ok(file) => file,
        Err(error) => return failed(at, format!("Failed to write in {}: {error}", folder.display())),
    };

    let never = AtomicBool::new(false);
    let written = export::write_archive(&database, &names, false, file, &never, |_| {}).await;
    let outcome = match written.and_then(|outcome| fs::rename(&partial, &destination).map(|_| outcome).map_err(|error| error.to_string())) {
        Ok(outcome) => outcome,
        Err(message) => {
            let _ = fs::remove_file(&partial);
            return failed(at, message);
        }
    };

    LastRun {
        at,
        ok: true,
        file: Some(destination.display().to_string()),
        message: None,
        collections: outcome.entries.len(),
        documents: outcome.documents,
        removed: apply_retention(&folder, &plan.database, plan.keep),
    }
}

async fn futures_collect(mut cursor: mongodb::Cursor<mongodb::results::CollectionSpecification>) -> Result<Vec<String>, String> {
    let mut names = Vec::new();

    while cursor.advance().await.map_err(|error| error.to_string())? {
        names.push(cursor.deserialize_current().map_err(|error| error.to_string())?.name);
    }

    Ok(names)
}

// ---------------------------------------------------------------------------------------------
// The plans file

fn load<R: Runtime>(app: &AppHandle<R>) -> Result<Vec<BackupPlan>, String> {
    let path = app_data_file(app, FILE_NAME)?;

    if !path.exists() {
        return Ok(Vec::new());
    }

    let contents = fs::read_to_string(&path).map_err(|error| format!("Failed to read the backup plans: {error}"))?;
    serde_json::from_str(&contents).map_err(|error| format!("Failed to read the backup plans: {error}"))
}

fn update<R: Runtime, T>(app: &AppHandle<R>, change: impl FnOnce(&mut Vec<BackupPlan>) -> T) -> Result<T, String> {
    let state = app.state::<AppState>();
    let _guard = state.backups_file.lock().map_err(|_| "Failed to lock the backup plans".to_string())?;

    let mut plans = load(app)?;
    let result = change(&mut plans);
    let json = serde_json::to_string_pretty(&plans).map_err(|error| format!("Failed to save the backup plans: {error}"))?;
    fs::write(app_data_file(app, FILE_NAME)?, json).map_err(|error| format!("Failed to save the backup plans: {error}"))?;

    Ok(result)
}

fn record<R: Runtime>(app: &AppHandle<R>, id: &str, last: LastRun) {
    let _ = update(app, |plans| {
        if let Some(plan) = plans.iter_mut().find(|plan| plan.id == id) {
            plan.last = Some(last);
        }
    });
    let _ = app.emit(CHANGED_EVENT, id);
}

fn is_running(state: &AppState, id: &str) -> bool {
    state.running_backups.lock().map(|running| running.contains(id)).unwrap_or(false)
}

// Marks a plan as running; false when it already was.
fn start_running(state: &AppState, id: &str) -> bool {
    state.running_backups.lock().map(|mut running| running.insert(id.to_string())).unwrap_or(false)
}

fn stop_running(state: &AppState, id: &str) {
    if let Ok(mut running) = state.running_backups.lock() {
        running.remove(id);
    }
}

// Runs a plan with a connection of its own, so it works whether or not the user has it open.
async fn run_plan(app: &AppHandle, plan: BackupPlan) -> Result<LastRun, String> {
    let state = app.state::<AppState>();
    if !start_running(&state, &plan.id) {
        return Err(format!("A backup of {} is already running", plan.database));
    }
    let _ = app.emit(CHANGED_EVENT, &plan.id);

    let last = match crate::open_client(app, &plan.connection_id).await {
        // The tunnel, if any, stays open for as long as the backup runs.
        Ok((client, _, _tunnel)) => run_backup(&client, &plan, Local::now()).await,
        Err(message) => failed(Local::now().timestamp_millis(), message),
    };

    stop_running(&state, &plan.id);
    record(app, &plan.id, last.clone());
    Ok(last)
}

// Runs the plans that are due, for as long as the application is open. Backups missed while it was
// closed run once when it starts.
pub fn start_scheduler(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK_DELAY).await;

        loop {
            let now = Local::now();
            let state = app.state::<AppState>();

            for plan in load(&app).unwrap_or_default() {
                let due = plan.enabled && !is_running(&state, &plan.id) && due_at(&plan).is_some_and(|due| due <= now);

                if due {
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = run_plan(&app, plan).await;
                    });
                }
            }

            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}

// ---------------------------------------------------------------------------------------------
// Commands

#[tauri::command]
pub fn list_backup_plans<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>) -> Result<Vec<PlanStatus>, String> {
    Ok(load(&app)?
        .into_iter()
        .map(|plan| PlanStatus {
            next_run: plan.enabled.then(|| due_at(&plan)).flatten().map(|due| due.timestamp_millis()),
            running: is_running(&state, &plan.id),
            plan,
        })
        .collect())
}

// Adds a plan, or changes one while keeping its history.
#[tauri::command]
pub fn save_backup_plan<R: Runtime>(app: AppHandle<R>, plan: BackupPlan) -> Result<(), String> {
    validate(&plan)?;

    update(&app, |plans| match plans.iter_mut().find(|other| other.id == plan.id) {
        // The next backup still counts from the previous one, under the new schedule.
        Some(existing) => *existing = BackupPlan { created_at: existing.created_at, last: existing.last.clone(), ..plan },
        None => plans.push(BackupPlan { created_at: Local::now().timestamp_millis(), last: None, ..plan }),
    })?;

    let _ = app.emit(CHANGED_EVENT, "");
    Ok(())
}

#[tauri::command]
pub fn delete_backup_plan<R: Runtime>(app: AppHandle<R>, id: String) -> Result<(), String> {
    update(&app, |plans| plans.retain(|plan| plan.id != id))?;
    let _ = app.emit(CHANGED_EVENT, &id);
    Ok(())
}

#[tauri::command]
pub async fn run_backup_now(app: AppHandle, id: String) -> Result<LastRun, String> {
    let plan = load(&app)?.into_iter().find(|plan| plan.id == id).ok_or_else(|| "This backup plan no longer exists".to_string())?;
    run_plan(&app, plan).await
}

// The archives of a database in a folder, newest first.
#[tauri::command]
pub fn list_backup_files(folder: String, database: String) -> Vec<BackupFile> {
    let folder = PathBuf::from(folder);

    backups_in(&folder, &database)
        .into_iter()
        .map(|(name, metadata)| BackupFile {
            path: folder.join(&name).display().to_string(),
            size: metadata.len(),
            modified: metadata
                .modified()
                .ok()
                .map(|time| DateTime::<Utc>::from(time).timestamp_millis())
                .unwrap_or(0),
            name,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::FixedOffset;

    fn at(text: &str) -> DateTime<FixedOffset> {
        DateTime::parse_from_rfc3339(text).unwrap()
    }

    fn day(time: &str) -> Schedule {
        Schedule::Day { at: time.to_string() }
    }

    #[test]
    fn the_next_run_follows_the_schedule() {
        let thursday = at("2026-10-15T10:00:00+02:00");

        assert_eq!(next_run(&Schedule::Hours { hours: 6 }, &thursday), Some(at("2026-10-15T16:00:00+02:00")));
        assert_eq!(next_run(&day("23:30"), &thursday), Some(at("2026-10-15T23:30:00+02:00")));
        assert_eq!(next_run(&day("02:00"), &thursday), Some(at("2026-10-16T02:00:00+02:00")));
        assert_eq!(next_run(&day("10:00"), &thursday), Some(at("2026-10-16T10:00:00+02:00")));
        // Monday at 03:00, then Thursday itself later in the day, then next Thursday.
        assert_eq!(next_run(&Schedule::Week { day: 0, at: "03:00".into() }, &thursday), Some(at("2026-10-19T03:00:00+02:00")));
        assert_eq!(next_run(&Schedule::Week { day: 3, at: "18:00".into() }, &thursday), Some(at("2026-10-15T18:00:00+02:00")));
        assert_eq!(next_run(&Schedule::Week { day: 3, at: "09:00".into() }, &thursday), Some(at("2026-10-22T09:00:00+02:00")));
        assert_eq!(next_run(&day("25:00"), &thursday), None);
    }

    #[test]
    fn plans_are_checked_before_they_are_saved() {
        let plan = BackupPlan {
            id: "p".into(),
            connection_id: "c".into(),
            database: "shop".into(),
            folder: std::env::temp_dir().display().to_string(),
            schedule: day("02:00"),
            keep: 7,
            enabled: true,
            created_at: 0,
            last: None,
        };

        assert!(validate(&plan).is_ok());
        assert!(validate(&BackupPlan { folder: "relative/dir".into(), ..plan.clone() }).is_err());
        assert!(validate(&BackupPlan { keep: 0, ..plan.clone() }).is_err());
        assert!(validate(&BackupPlan { schedule: day("2am"), ..plan.clone() }).is_err());
        assert!(validate(&BackupPlan { schedule: Schedule::Hours { hours: 0 }, ..plan.clone() }).is_err());
        assert!(validate(&BackupPlan { schedule: Schedule::Week { day: 7, at: "02:00".into() }, ..plan.clone() }).is_err());
        assert!(validate(&BackupPlan { database: " ".into(), ..plan }).is_err());
    }

    #[test]
    fn archives_are_named_by_database_and_time() {
        let moment = Local.with_ymd_and_hms(2026, 10, 17, 2, 30, 5).unwrap();

        assert_eq!(backup_name("shop", &moment), "shop_backup_20261017-023005.zip");
        assert!(is_backup_of("shop_backup_20261017-023005.zip", "shop"));
        assert!(!is_backup_of("shop_backup_20261017-023005.zip", "sho"));
        assert!(!is_backup_of("shop_backup_latest.zip", "shop"));
        assert!(!is_backup_of("shop_backup_20261017-023005.zip.part", "shop"));
        assert!(!is_backup_of("my_shop_backup_20261017-023005.zip", "shop"));
    }

    #[test]
    fn only_the_most_recent_archives_are_kept() {
        let folder = tempfile::tempdir().unwrap();
        let names = [
            "shop_backup_20261015-020000.zip",
            "shop_backup_20261016-020000.zip",
            "shop_backup_20261017-020000.zip",
            "shop_backup_20261014-020000.zip",
            "other_backup_20261001-020000.zip",
            "shop notes.txt",
        ];
        for name in names {
            fs::write(folder.path().join(name), b"x").unwrap();
        }

        let mut removed = apply_retention(folder.path(), "shop", 2);
        removed.sort();
        assert_eq!(removed, ["shop_backup_20261014-020000.zip", "shop_backup_20261015-020000.zip"]);

        let left: Vec<String> = list_backup_files(folder.path().display().to_string(), "shop".into()).into_iter().map(|file| file.name).collect();
        assert_eq!(left, ["shop_backup_20261017-020000.zip", "shop_backup_20261016-020000.zip"]);
        assert!(folder.path().join("other_backup_20261001-020000.zip").exists());
        assert!(folder.path().join("shop notes.txt").exists());
    }

    #[test]
    fn plans_read_and_write_their_schedule_by_name() {
        let json = serde_json::json!({
            "id": "p", "connectionId": "c", "database": "shop", "folder": "/b",
            "schedule": { "every": "week", "day": 6, "at": "04:15" }, "keep": 3, "enabled": false,
        });
        let plan: BackupPlan = serde_json::from_value(json).unwrap();

        assert_eq!(plan.schedule, Schedule::Week { day: 6, at: "04:15".into() });
        assert_eq!((plan.created_at, plan.last.clone()), (0, None));
        assert_eq!(serde_json::to_value(&Schedule::Hours { hours: 4 }).unwrap(), serde_json::json!({ "every": "hours", "hours": 4 }));
    }
}
