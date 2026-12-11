// Tests that run the commands against a real MongoDB server.
//
// They start a server of their own on a free port, with an empty data directory that is deleted
// afterwards, so they never touch a server or data that already exist on the machine. The files the
// application would keep (saved filters) go to a temporary directory too.
//
// They need the MongoDB server binary (`mongod`), so they are only built with the `integration-tests`
// feature: run them with `npm run test:integration`. The binary is looked for in
// TALIATURI_TEST_MONGOD, then in the default Windows install directory, then on PATH.
//
// With TALIATURI_TEST_REPLICA_SET=1 the shared server is a one-member replica set rather than a
// standalone server, so that every test also runs the way most production servers are deployed.

use std::{
    net::{TcpListener, TcpStream},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex, Weak,
    },
    time::{Duration, Instant},
};

use mongodb::{
    bson::{bson, doc, Bson, Document},
    options::FindOptions,
    Client, Collection,
};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    test::{mock_builder, mock_context, noop_assets, MockRuntime},
    App, AppHandle, Manager, State,
};

use crate::{
    bulk, cancellation, clone, collections, copy, databases, documents, environments, export, export_documents, filters, history, import, indexes,
    aggregate, backups, changes, explain, gridfs, import_documents, operations, performance, profile, profiler, quality, query_history, references,
    relations, roles, server_info,
    saved_pipelines, schema, search_indexes, validation,
    schema_compare,
    shell, ssh, stats, sync, users, values, AppState, TestDataDir,
};

const CONNECTION: &str = "test";

// ---------------------------------------------------------------------------------------------
// The server

struct Server {
    process: Child,
    port: u16,
    // Set for a replica set, which is initiated by the first client that reaches it.
    replica_set: Option<tokio::sync::OnceCell<()>>,
    // Deleted when the server is dropped, after the process has been stopped.
    _data: tempfile::TempDir,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

fn mongod_binary() -> PathBuf {
    if let Some(path) = std::env::var_os("TALIATURI_TEST_MONGOD") {
        return path.into();
    }

    // The Windows installer doesn't put the server on PATH.
    let mut installed: Vec<PathBuf> = std::fs::read_dir(r"C:\Program Files\MongoDB\Server")
        .into_iter()
        .flatten()
        .flatten()
        .map(|version| version.path().join("bin").join("mongod.exe"))
        .filter(|binary| binary.is_file())
        .collect();

    installed.sort();
    installed.pop().unwrap_or_else(|| PathBuf::from("mongod"))
}

impl Server {
    fn start() -> Server {
        Server::start_with(&[])
    }

    fn start_with(extra: &[&str]) -> Server {
        let binary = mongod_binary();
        let data = tempfile::tempdir().expect("a temporary directory for the server's data");
        let log = data.path().join("mongod.log");

        let port = TcpListener::bind(("127.0.0.1", 0))
            .and_then(|listener| listener.local_addr())
            .expect("a free port for the server")
            .port();

        let process = Command::new(&binary)
            .arg("--dbpath")
            .arg(data.path())
            .arg("--logpath")
            .arg(&log)
            .args(["--port", &port.to_string(), "--bind_ip", "127.0.0.1"])
            .args(extra)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap_or_else(|error| {
                panic!(
                    "Could not start the MongoDB server at {}: {error}. \
                     Set TALIATURI_TEST_MONGOD to the path of mongod.",
                    binary.display()
                )
            });

        let replica_set = extra.contains(&"--replSet").then(tokio::sync::OnceCell::new);
        let mut server = Server { process, port, replica_set, _data: data };
        let deadline = Instant::now() + Duration::from_secs(90);

        loop {
            let address = ([127, 0, 0, 1], port).into();

            if TcpStream::connect_timeout(&address, Duration::from_millis(250)).is_ok() {
                return server;
            }

            let stopped = server.process.try_wait().ok().flatten();

            if stopped.is_some() || Instant::now() > deadline {
                let log = std::fs::read_to_string(&log).unwrap_or_default();
                let tail: Vec<&str> = log.lines().rev().take(15).collect();
                panic!("The MongoDB server did not come up. Last lines of its log:\n{}", tail.join("\n"));
            }

            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

// Tests running at the same time share one server; it stops when the last of them is done with it.
fn shared_server() -> Arc<Server> {
    static SHARED: Mutex<Weak<Server>> = Mutex::new(Weak::new());

    let mut shared = SHARED.lock().unwrap_or_else(|poisoned| poisoned.into_inner());

    if let Some(server) = shared.upgrade() {
        return server;
    }

    let replica_set = std::env::var("TALIATURI_TEST_REPLICA_SET").is_ok_and(|value| value == "1");
    let server = Arc::new(if replica_set { Server::start_with(&["--replSet", "rs0"]) } else { Server::start() });
    *shared = Arc::downgrade(&server);
    server
}

// ---------------------------------------------------------------------------------------------
// The application around it

struct Harness {
    app: App<MockRuntime>,
    client: Client,
    // Where exports are written, and where the application keeps its own files.
    files: tempfile::TempDir,
    // Declared last: the server outlives everything that talks to it.
    server: Arc<Server>,
}

impl Harness {
    async fn start() -> Harness {
        Harness::start_on(shared_server()).await
    }

    async fn start_on(server: Arc<Server>) -> Harness {
        let uri = format!("mongodb://127.0.0.1:{}/?directConnection=true", server.port);
        Harness::start_with_clients(server, &uri, &uri).await
    }

    // The harness's own client, which prepares and checks the data, and the application's, which the
    // commands use, may log in as different users.
    async fn start_with_clients(server: Arc<Server>, own_uri: &str, app_uri: &str) -> Harness {
        let files = tempfile::tempdir().expect("a temporary directory for files");
        let app_data = files.path().join("app-data");
        std::fs::create_dir_all(&app_data).expect("a directory for the application's files");

        let app = mock_builder()
            .manage(AppState::default())
            .manage(TestDataDir(app_data))
            .build(mock_context(noop_assets()))
            .expect("a test application");

        let client = Client::with_uri_str(own_uri).await.expect("a client for the test server");
        let app_client =
            if app_uri == own_uri { client.clone() } else { Client::with_uri_str(app_uri).await.expect("the application's client") };

        app.state::<AppState>().clients.lock().unwrap().insert(CONNECTION.to_string(), app_client);

        if let Some(initiated) = &server.replica_set {
            initiated.get_or_init(|| initiate(&client, server.port)).await;
        }

        Harness { app, client, files, server }
    }

    fn state(&self) -> State<'_, AppState> {
        self.app.state()
    }

    fn handle(&self) -> AppHandle<MockRuntime> {
        self.app.handle().clone()
    }

    // A database name no other test uses, so tests can share the server.
    fn database(&self, label: &str) -> String {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        format!("it_{label}_{}", NEXT.fetch_add(1, Ordering::Relaxed))
    }

    fn collection(&self, database: &str, name: &str) -> Collection<Document> {
        self.client.database(database).collection(name)
    }

    fn file(&self, name: &str) -> String {
        self.files.path().join(name).to_string_lossy().into_owned()
    }

    // Names of the files left in the directory exports are written to.
    fn files_written(&self) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(self.files.path())
            .unwrap()
            .flatten()
            .filter(|entry| entry.path().is_file())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();

        names.sort();
        names
    }

    async fn database_exists(&self, name: &str) -> bool {
        self.client.list_database_names().await.unwrap().iter().any(|existing| existing == name)
    }

    async fn count(&self, database: &str, collection: &str) -> u64 {
        self.collection(database, collection).count_documents(doc! {}).await.unwrap()
    }

    async fn count_where(&self, database: &str, collection: &str, filter: Document) -> u64 {
        self.collection(database, collection).count_documents(filter).await.unwrap()
    }

    async fn collection_names(&self, database: &str) -> Vec<String> {
        self.client.database(database).list_collection_names().await.unwrap()
    }

    async fn all(&self, database: &str, collection: &str) -> Vec<Document> {
        let options = FindOptions::builder().sort(doc! { "_id": 1 }).build();
        let mut cursor = self.collection(database, collection).find(doc! {}).with_options(options).await.unwrap();
        let mut documents = Vec::new();

        while cursor.advance().await.unwrap() {
            documents.push(cursor.deserialize_current().unwrap());
        }

        documents
    }

    // What the server knows about a collection or a view: its type and the options it was created with.
    async fn collection_info(&self, database: &str, name: &str) -> Option<Document> {
        let reply = self
            .client
            .database(database)
            .run_command(doc! { "listCollections": 1, "filter": { "name": name } })
            .await
            .unwrap();

        let first = reply.get_document("cursor").unwrap().get_array("firstBatch").unwrap().first()?;
        first.as_document().cloned()
    }

    async fn user(&self, database: &str, name: &str) -> Option<Document> {
        let reply = self
            .client
            .database(database)
            .run_command(doc! { "usersInfo": name })
            .await
            .unwrap();

        reply.get_array("users").unwrap().first()?.as_document().cloned()
    }

    // The server runs without access control, but still checks the credentials a client presents.
    async fn can_log_in(&self, database: &str, user: &str, password: &str) -> bool {
        let uri = format!(
            "mongodb://{user}:{password}@127.0.0.1:{}/?authSource={database}&directConnection=true&serverSelectionTimeoutMS=4000",
            self.server.port
        );

        match Client::with_uri_str(uri).await {
            Ok(client) => client.database(database).run_command(doc! { "ping": 1 }).await.is_ok(),
            Err(_) => false,
        }
    }

    async fn insert_numbered(&self, database: &str, collection: &str, count: i32) {
        let documents: Vec<Document> =
            (1..=count).map(|number| doc! { "_id": number, "number": number, "even": number % 2 == 0 }).collect();

        self.collection(database, collection).insert_many(documents).await.unwrap();
    }
}

fn connection() -> String {
    CONNECTION.to_string()
}

// A command's result as the frontend receives it.
fn sent<T: Serialize>(value: T) -> Value {
    serde_json::to_value(value).unwrap()
}

// A command's argument as the frontend sends it.
fn received<T: DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).unwrap()
}

fn bson(value: &Value) -> Bson {
    Bson::try_from(value.clone()).unwrap()
}

fn document(value: Value) -> Document {
    bson(&value).as_document().cloned().unwrap()
}

fn quiet<T>() -> Channel<T> {
    Channel::new(|_| Ok(()))
}

// A progress channel that keeps what it is sent.
fn recording<T>() -> (Channel<T>, Arc<Mutex<Vec<Value>>>) {
    let messages = Arc::new(Mutex::new(Vec::new()));
    let sink = messages.clone();

    let channel = Channel::new(move |body| {
        if let InvokeResponseBody::Json(text) = body {
            sink.lock().unwrap().push(serde_json::from_str(&text).unwrap_or(Value::Null));
        }

        Ok(())
    });

    (channel, messages)
}

// A progress channel that asks for the operation to stop as soon as it reports anything.
fn cancelling<T>(harness: &Harness, operation_id: &str) -> Channel<T> {
    let handle = harness.handle();
    let operation_id = operation_id.to_string();

    Channel::new(move |_| {
        let _ = cancellation::cancel_operation(handle.state::<AppState>(), operation_id.clone());
        Ok(())
    })
}

// ---------------------------------------------------------------------------------------------
// Documents

#[tokio::test(flavor = "multi_thread")]
async fn documents_are_found_with_filter_sort_and_paging() {
    let h = Harness::start().await;
    let db = h.database("find");
    h.insert_numbered(&db, "items", 25).await;

    let find = |filter: Option<&str>, sort: Option<&str>, skip, limit| {
        documents::find_documents(
            h.state(),
            connection(),
            db.clone(),
            "items".to_string(),
            filter.map(str::to_string),
            sort.map(str::to_string),
            skip,
            limit,
        )
    };

    let page = sent(find(Some(r#"{"even": true}"#), Some(r#"{"number": -1}"#), 2, 3).await.unwrap());
    let numbers: Vec<&Value> = page["documents"].as_array().unwrap().iter().map(|found| &found["number"]).collect();

    assert_eq!(page["total"], 12);
    assert_eq!(numbers, [&json!({"$numberInt": "20"}), &json!({"$numberInt": "18"}), &json!({"$numberInt": "16"})]);

    let everything = sent(find(None, None, 0, 100).await.unwrap());
    assert_eq!(everything["total"], 25);
    assert_eq!(everything["documents"].as_array().unwrap().len(), 25);

    // The shape the frontend gives a search of every field: regexes on strings, arrays of strings
    // included, the number in number fields, and nothing at all when there is nowhere to look.
    h.collection(&db, "people")
        .insert_many([
            doc! { "name": "Mario Rossi", "tags": ["vip"], "total": 42 },
            doc! { "name": "Ada", "tags": ["rossiniano", "new"], "total": 7 },
            doc! { "name": "Grace", "tags": [], "total": 42.0 },
        ])
        .await
        .unwrap();

    let search = |filter: &str| {
        documents::find_documents(
            h.state(),
            connection(),
            db.clone(),
            "people".to_string(),
            Some(filter.to_string()),
            None,
            0,
            50,
        )
    };
    let regex = r#"{"$regex": "ROSSI", "$options": "i"}"#;
    let by_text = format!(r#"{{"$or": [{{"name": {regex}}}, {{"tags": {regex}}}]}}"#);

    assert_eq!(sent(search(&by_text).await.unwrap())["total"], 2);
    assert_eq!(sent(search(r#"{"$or": [{"name": {"$regex": "42"}}, {"total": 42}]}"#).await.unwrap())["total"], 2);
    assert_eq!(sent(search(r#"{"$expr": false}"#).await.unwrap())["total"], 0);

    // A sample, for learning the fields: never more than asked for, nor than there are.
    let sample = |size| documents::sample_documents(h.state(), connection(), db.clone(), "items".to_string(), size);
    assert_eq!(sample(10).await.unwrap().len(), 10);
    assert_eq!(sample(500).await.unwrap().len(), 25);
    assert!(sample(10).await.unwrap().iter().all(|found| found["number"]["$numberInt"].is_string()));

    assert!(find(Some("{ not json"), None, 0, 10).await.is_err());
    assert!(find(Some(r#"{"number": {"$nope": 1}}"#), None, 0, 10).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn values_change_only_while_they_are_what_the_user_saw() {
    let h = Harness::start().await;
    let db = h.database("edit");
    let orders = || "orders".to_string();

    let inserted = documents::insert_document(
        h.handle(),
        h.state(),
        connection(),
        db.clone(),
        orders(),
        json!({
            "status": "new",
            "total": {"$numberLong": "10"},
            "tags": ["a", "b", "c"],
            "customer": {"name": "Ada", "city": "Torino"},
        })
        .to_string(),
        None,
    )
    .await
    .unwrap();

    let id = inserted["_id"].to_string();
    let stored = || async { h.all(&db, "orders").await.remove(0) };

    let update = |path: &str, expected: Value, value: Value| {
        documents::update_field(
            h.handle(),
            h.state(),
            connection(),
            db.clone(),
            orders(),
            id.clone(),
            path.to_string(),
            expected.to_string(),
            value.to_string(),
            None,
        )
    };

    // A value, with its type.
    let updated = update("total", json!({"$numberLong": "10"}), json!({"$numberLong": "25"})).await.unwrap();
    assert_eq!(updated["total"], json!({"$numberLong": "25"}));
    assert_eq!(stored().await.get("total"), Some(&Bson::Int64(25)));

    // Not when someone else changed it in the meantime.
    let stale = update("total", json!({"$numberLong": "10"}), json!({"$numberLong": "99"})).await;
    assert!(stale.unwrap_err().contains("changed"));
    assert_eq!(stored().await.get("total"), Some(&Bson::Int64(25)));

    // A nested value, a whole object, and an array written back without one of its elements.
    update("customer.city", json!("Torino"), json!("Milano")).await.unwrap();
    update("customer", json!({"name": "Ada", "city": "Milano"}), json!({"name": "Grace", "vip": true})).await.unwrap();
    update("tags", json!(["a", "b", "c"]), json!(["a", "c"])).await.unwrap();

    let now = stored().await;
    assert_eq!(now.get_document("customer").unwrap(), &doc! { "name": "Grace", "vip": true });
    assert_eq!(now.get_array("tags").unwrap(), &vec![Bson::from("a"), Bson::from("c")]);

    // The _id is never touched.
    assert!(update("_id", inserted["_id"].clone(), json!("other")).await.is_err());

    // Adding never replaces a field that is already there.
    let add = |path: &str, value: Value| {
        documents::add_field(h.handle(), h.state(), connection(), db.clone(), orders(), id.clone(), path.to_string(), value.to_string(), None)
    };

    add("note", json!({"text": "fragile", "lines": [{"$numberInt": "1"}]})).await.unwrap();
    assert!(add("note", json!("again")).await.is_err());
    assert!(add("status", json!("again")).await.is_err());
    assert_eq!(stored().await.get_document("note").unwrap(), &doc! { "text": "fragile", "lines": [1_i32] });

    // Removing needs the value to be unchanged too.
    let remove = |path: &str, expected: Value| {
        documents::remove_field(h.handle(), h.state(), connection(), db.clone(), orders(), id.clone(), path.to_string(), expected.to_string(), None)
    };

    assert!(remove("status", json!("shipped")).await.is_err());
    remove("status", json!("new")).await.unwrap();
    remove("customer", json!({"name": "Grace", "vip": true})).await.unwrap();

    let now = stored().await;
    assert!(!now.contains_key("status") && !now.contains_key("customer"));
    assert!(now.contains_key("tags") && now.contains_key("note"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_whole_document_is_replaced_only_if_unchanged() {
    let h = Harness::start().await;
    let db = h.database("replace");
    let orders = || "orders".to_string();

    let loaded = documents::insert_document(
        h.handle(),
        h.state(),
        connection(),
        db.clone(),
        orders(),
        json!({"status": "new", "total": {"$numberInt": "5"}, "tags": ["a"]}).to_string(),
        None,
    )
    .await
    .unwrap();

    let replace = |expected: &Value, replacement: Value| {
        documents::replace_document(
            h.handle(),
            h.state(),
            connection(),
            db.clone(),
            orders(),
            expected.to_string(),
            replacement.to_string(),
            None,
        )
    };

    let edited = json!({"_id": loaded["_id"], "status": "paid", "lines": [{"sku": "A"}]});
    let saved = replace(&loaded, edited.clone()).await.unwrap();

    assert_eq!(saved, edited);
    assert_eq!(h.all(&db, "orders").await, [document(edited.clone())]);

    // The first version is no longer what is stored: saving over it again must not go through.
    let stale = replace(&loaded, json!({"_id": loaded["_id"], "status": "lost"})).await;
    assert!(stale.unwrap_err().contains("changed or deleted"));

    // Nor can the _id be swapped.
    assert!(replace(&saved, json!({"_id": "another", "status": "paid"})).await.is_err());
    assert_eq!(h.all(&db, "orders").await, [document(edited)]);

    documents::delete_document(h.handle(), h.state(), connection(), db.clone(), orders(), loaded["_id"].to_string(), None)
        .await
        .unwrap();
    assert_eq!(h.count(&db, "orders").await, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_values_of_a_field_are_counted_per_document() {
    let h = Harness::start().await;
    let db = h.database("values");

    h.collection(&db, "orders")
        .insert_many([
            doc! { "status": "new", "total": 5, "tags": ["a", "b", "a"], "items": [{ "sku": "X" }, { "sku": "Y" }] },
            doc! { "status": "new", "total": 5_i64, "tags": ["a"], "items": [{ "sku": "X" }] },
            doc! { "status": "paid", "total": 9, "tags": [], "items": [] },
            doc! { "status": null, "tags": "a" },
            doc! { "other": true },
        ])
        .await
        .unwrap();

    let values = |filter: Option<&str>, field: &str| {
        values::field_values(
            h.state(),
            connection(),
            db.clone(),
            "orders".to_string(),
            filter.map(str::to_string),
            field.to_string(),
            20,
        )
    };
    let listed = |reply: values::FieldValues| -> Vec<(Value, u64)> {
        let reply = sent(reply);
        assert_eq!(reply["scanned"], Value::Null);
        reply["values"].as_array().unwrap().iter().map(|entry| (entry["value"].clone(), entry["count"].as_u64().unwrap())).collect()
    };

    // Most frequent first; null and missing are not values.
    assert_eq!(listed(values(None, "status").await.unwrap()), [(json!("new"), 2), (json!("paid"), 1)]);

    // Equal numbers of different types are one value, as they are for a filter;
    // the counts are of documents, not of occurrences.
    assert_eq!(listed(values(None, "total").await.unwrap()), [(json!({"$numberInt": "5"}), 2), (json!({"$numberInt": "9"}), 1)]);
    assert_eq!(listed(values(None, "tags").await.unwrap()), [(json!("a"), 3), (json!("b"), 1)]);
    assert_eq!(listed(values(None, "items.sku").await.unwrap()), [(json!("X"), 2), (json!("Y"), 1)]);

    // Within the documents of a filter.
    assert_eq!(listed(values(Some(r#"{"status": "new"}"#), "tags").await.unwrap()), [(json!("a"), 2), (json!("b"), 1)]);
    assert_eq!(listed(values(None, "nowhere").await.unwrap()), []);

    assert!(values(None, "$where").await.is_err());
    assert!(values(Some("{ broken"), "status").await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_field_is_described_by_its_types_and_values() {
    let h = Harness::start().await;
    let db = h.database("distribution");

    h.collection(&db, "orders")
        .insert_many([
            doc! { "status": "new", "total": 5, "tags": ["a", "b", "a"] },
            doc! { "status": "new", "total": 7_i64, "tags": ["a"] },
            doc! { "status": "paid", "total": 2.5, "tags": [] },
            doc! { "status": null, "total": "9" },
            doc! { "other": true },
        ])
        .await
        .unwrap();

    let distribution = |filter: Option<&str>, field: &str| {
        values::field_distribution(h.state(), connection(), db.clone(), "orders".to_string(), filter.map(str::to_string), field.to_string())
    };
    let types = |reply: &Value| -> Vec<(String, u64)> {
        reply["types"].as_array().unwrap().iter().map(|entry| (entry["typeName"].as_str().unwrap().to_string(), entry["count"].as_u64().unwrap())).collect()
    };

    let status = sent(distribution(None, "status").await.unwrap());
    assert_eq!(status["total"], 5);
    assert_eq!(status["scanned"], Value::Null);
    assert_eq!(types(&status), [("string".to_string(), 3), ("missing".to_string(), 1), ("null".to_string(), 1)]);
    assert_eq!(status["distinct"], 2);
    assert_eq!(status["values"][0], json!({ "value": "new", "count": 2 }));

    // Each numeric type apart, with its own range; a number kept as text shows up as a string.
    let total = sent(distribution(None, "total").await.unwrap());
    let total_types = types(&total);
    assert_eq!(total_types.len(), 5);
    assert!(total_types.contains(&("string".to_string(), 1)));
    assert!(total_types.contains(&("double".to_string(), 1)));
    let int = total["types"].as_array().unwrap().iter().find(|entry| entry["typeName"] == "int").unwrap();
    assert_eq!((int["min"].clone(), int["max"].clone()), (json!({"$numberInt": "5"}), json!({"$numberInt": "5"})));

    // Arrays are one type; their elements are the values, once per document.
    let tags = sent(distribution(Some(r#"{"status": "new"}"#), "tags").await.unwrap());
    assert_eq!(tags["total"], 2);
    assert_eq!(types(&tags), [("array".to_string(), 2)]);
    assert_eq!(tags["values"], json!([{ "value": "a", "count": 2 }, { "value": "b", "count": 1 }]));

    let nowhere = sent(distribution(None, "nowhere").await.unwrap());
    assert_eq!((nowhere["total"].clone(), nowhere["distinct"].clone()), (json!(5), json!(0)));

    let none = sent(distribution(Some(r#"{"status": "gone"}"#), "status").await.unwrap());
    assert_eq!((none["total"].clone(), none["types"].clone()), (json!(0), json!([])));

    assert!(distribution(None, "$where").await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn fields_are_checked_for_missing_null_empty_and_mixed_values() {
    let h = Harness::start().await;
    let db = h.database("quality");

    h.collection(&db, "people")
        .insert_many([
            doc! { "name": "Ada", "age": 36, "tags": ["a"], "address": { "city": "London" } },
            doc! { "name": "", "age": "41", "tags": [] },
            doc! { "name": Bson::Null, "age": 52_i64, "address": {} },
            doc! { "age": 29 },
        ])
        .await
        .unwrap();

    let fields = ["name", "age", "tags", "address.city"].map(str::to_string).to_vec();
    let report = sent(quality::field_quality(h.state(), connection(), db.clone(), "people".to_string(), None, fields).await.unwrap());
    let types = |index: usize| -> Vec<(String, u64)> {
        report["fields"][index]["types"].as_array().unwrap().iter().map(|entry| (entry["typeName"].as_str().unwrap().to_string(), entry["count"].as_u64().unwrap())).collect()
    };
    let pair = |name: &str, count: u64| (name.to_string(), count);

    assert_eq!(report["total"], 4);
    assert_eq!(report["scanned"], Value::Null);
    assert_eq!(types(0), [pair("string", 2), pair("missing", 1), pair("null", 1)]);
    assert_eq!(report["fields"][0]["empty"], 1);
    assert_eq!(types(1), [pair("int", 2), pair("long", 1), pair("string", 1)]);
    assert_eq!(types(2), [pair("array", 2), pair("missing", 2)]);
    assert_eq!(report["fields"][2]["empty"], 1);
    assert_eq!(types(3), [pair("missing", 3), pair("string", 1)]);

    let filtered = sent(
        quality::field_quality(h.state(), connection(), db.clone(), "people".to_string(), Some(r#"{"age": {"$type": "int"}}"#.to_string()), vec!["name".to_string()])
            .await
            .unwrap(),
    );
    assert_eq!(filtered["total"], 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn repeated_values_are_found_as_a_unique_index_would_find_them() {
    let h = Harness::start().await;
    let db = h.database("duplicates");

    h.collection(&db, "people")
        .insert_many([
            doc! { "_id": 1, "email": "ada@example.com", "tags": ["x", "y"], "team": "a" },
            doc! { "_id": 2, "email": "ada@example.com", "tags": ["x", "x"], "team": "b" },
            doc! { "_id": 3, "email": "bob@example.com", "tags": ["z"], "team": "a" },
            doc! { "_id": 4, "tags": [], "team": "b" },
            doc! { "_id": 5, "email": Bson::Null, "team": "a" },
            doc! { "_id": 6, "email": "eve@example.com", "team": "a" },
        ])
        .await
        .unwrap();

    let find = |filter: Option<&str>, fields: &[&str], sparse: bool| {
        quality::find_duplicates(
            h.state(),
            connection(),
            db.clone(),
            "people".to_string(),
            filter.map(str::to_string),
            fields.iter().map(|field| field.to_string()).collect(),
            sparse,
            10,
        )
    };
    let groups = |reply: &Value| -> Vec<(Value, u64)> {
        reply["groups"].as_array().unwrap().iter().map(|group| (group["values"].clone(), group["count"].as_u64().unwrap())).collect()
    };

    // A missing email counts as null, so documents 4 and 5 share it.
    let emails = sent(find(None, &["email"], false).await.unwrap());
    assert_eq!(emails["groupCount"], 2);
    assert_eq!(emails["documentCount"], 4);
    let mut found = groups(&emails);
    found.sort_by_key(|(values, _)| values.to_string());
    assert_eq!(found, [(json!({ "email": "ada@example.com" }), 2), (json!({ "email": null }), 2)]);

    // Sparse leaves out the documents without the field, but not those holding null.
    assert_eq!(groups(&sent(find(None, &["email"], true).await.unwrap())), [(json!({ "email": "ada@example.com" }), 2)]);

    // Each element of an array counts, once per document; empty arrays and missing ones count as null.
    let mut tags = groups(&sent(find(None, &["tags"], false).await.unwrap()));
    tags.sort_by_key(|(values, _)| values.to_string());
    assert_eq!(tags, [(json!({ "tags": "x" }), 2), (json!({ "tags": null }), 3)]);

    // Several fields together, and a partial index's filter.
    assert_eq!(groups(&sent(find(None, &["email", "team"], false).await.unwrap())), []);
    assert_eq!(sent(find(Some(r#"{"team": "a"}"#), &["email"], false).await.unwrap())["groupCount"], 0);
    let ids = sent(find(None, &["email"], true).await.unwrap())["groups"][0]["ids"].clone();
    assert_eq!(ids.as_array().unwrap().len(), 2);

    // What it predicts is what the server does.
    let people = h.collection(&db, "people");
    let unique = |keys: Document, options: mongodb::options::IndexOptions| mongodb::IndexModel::builder().keys(keys).options(options).build();
    let plain = mongodb::options::IndexOptions::builder().unique(true).build();
    let sparse = mongodb::options::IndexOptions::builder().unique(true).sparse(true).build();
    let partial = mongodb::options::IndexOptions::builder().unique(true).partial_filter_expression(doc! { "team": "a" }).build();

    assert!(people.create_index(unique(doc! { "email": 1 }, plain.clone())).await.is_err());
    assert!(people.create_index(unique(doc! { "email": 1 }, sparse)).await.is_err());
    assert!(people.create_index(unique(doc! { "tags": 1 }, plain.clone())).await.is_err());
    assert!(people.create_index(unique(doc! { "email": 1, "team": 1 }, plain)).await.is_ok());
    assert!(people.create_index(unique(doc! { "email": -1 }, partial)).await.is_ok());

    assert!(find(None, &[], false).await.is_err());
    assert!(find(None, &["a..b"], false).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_filter_says_which_index_it_uses() {
    let h = Harness::start().await;
    let db = h.database("explain");
    let orders = h.collection(&db, "orders");

    orders.insert_many((0..200).map(|number| doc! { "_id": number, "status": if number % 2 == 0 { "new" } else { "paid" }, "total": number })).await.unwrap();
    orders.create_index(mongodb::IndexModel::builder().keys(doc! { "status": 1 }).build()).await.unwrap();

    let explain = |filter: &str, sort: &str, measure: bool| {
        explain::explain_filter(h.state(), connection(), db.clone(), "orders".to_string(), Some(filter.to_string()), Some(sort.to_string()), 50, measure)
    };

    let scan = sent(explain(r#"{"total": {"$gt": 150}}"#, "", true).await.unwrap());
    assert_eq!(scan["collectionScan"], true);
    assert_eq!(scan["indexes"], json!([]));
    assert_eq!(scan["measured"]["documentsExamined"], 200);
    assert_eq!(scan["measured"]["returned"], 49);

    let indexed = sent(explain(r#"{"status": "paid"}"#, r#"{"total": -1}"#, true).await.unwrap());
    assert_eq!(indexed["collectionScan"], false);
    assert_eq!(indexed["indexes"][0]["name"], "status_1");
    assert_eq!(indexed["inMemorySort"], true);
    assert_eq!(indexed["measured"]["returned"], 50);

    let planned = sent(explain(r#"{"status": "paid"}"#, "", false).await.unwrap());
    assert_eq!(planned["measured"], Value::Null);
    assert_eq!(planned["indexes"][0]["keys"], json!({ "status": { "$numberInt": "1" } }));

    let by_id = sent(explain(r#"{"_id": 7}"#, "", false).await.unwrap());
    assert_eq!(by_id["byId"], true);
    assert_eq!(by_id["collectionScan"], false);

    assert!(explain("{ broken", "", false).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_scheduled_backup_keeps_the_latest_archives_and_can_be_restored() {
    let h = Harness::start().await;
    let db = h.database("backup");
    let folder = h.files.path().join("backups");

    h.collection(&db, "orders").insert_many((0..30).map(|number| doc! { "_id": number, "total": number })).await.unwrap();
    h.collection(&db, "people").insert_one(doc! { "name": "Ada" }).await.unwrap();
    h.client.database(&db).run_command(doc! { "create": "recent", "viewOn": "orders", "pipeline": [] }).await.unwrap();

    let plan: backups::BackupPlan = serde_json::from_value(json!({
        "id": "nightly", "connectionId": CONNECTION, "database": db, "folder": folder.display().to_string(),
        "schedule": { "every": "day", "at": "02:00" }, "keep": 2, "enabled": true,
    }))
    .unwrap();

    // The plans file keeps it, with when it runs next.
    backups::save_backup_plan(h.handle(), plan.clone()).unwrap();
    let listed = sent(backups::list_backup_plans(h.handle(), h.state()).unwrap());
    assert_eq!(listed[0]["database"], db.as_str());
    assert!(listed[0]["nextRun"].as_i64().unwrap() > 0);
    assert_eq!(listed[0]["running"], false);

    // Three backups a second apart; only the last two are kept.
    let base = chrono::Local::now();
    let mut runs = Vec::new();
    for second in 0..3 {
        runs.push(backups::run_backup(&h.client, &plan, base + chrono::Duration::seconds(second)).await);
    }
    let last = sent(runs.pop().unwrap());
    assert_eq!(last["ok"], true, "{last}");
    assert_eq!(last["collections"], 2);
    assert_eq!(last["documents"], 31);
    assert_eq!(last["removed"].as_array().unwrap().len(), 1);

    let files = backups::list_backup_files(folder.display().to_string(), db.clone());
    assert_eq!(files.len(), 2);
    let newest = sent(files)[0]["path"].as_str().unwrap().to_string();
    assert_eq!(newest, last["file"].as_str().unwrap());

    // The archive restores like any export.
    let restored = format!("{db}_restored");
    sent(import::import_database(h.state(), connection(), newest, restored.clone(), vec!["orders".into(), "people".into()], false, None, "restore".into(), quiet()).await.unwrap());
    assert_eq!(h.count(&restored, "orders").await, 30);
    assert_eq!(h.count(&restored, "people").await, 1);
    h.client.database(&restored).drop().await.unwrap();

    // A folder that can't be written to is reported, and nothing is left behind.
    let blocked = h.files.path().join("a-file");
    std::fs::write(&blocked, b"x").unwrap();
    let mut broken = serde_json::to_value(&plan).unwrap();
    broken["folder"] = json!(blocked.join("inside").display().to_string());
    let failed = sent(backups::run_backup(&h.client, &serde_json::from_value(broken).unwrap(), base).await);
    assert_eq!(failed["ok"], false);
    assert!(failed["message"].as_str().unwrap().contains("folder"), "{failed}");

    backups::delete_backup_plan(h.handle(), "nightly".into()).unwrap();
    assert_eq!(sent(backups::list_backup_plans(h.handle(), h.state()).unwrap()), json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_database_is_made_like_another_in_its_collections_indexes_and_options() {
    let h = Harness::start().await;
    let (dev, prod) = (h.database("schema_dev"), h.database("schema_prod"));
    let index = |keys: Document, name: &str, unique: bool| {
        mongodb::IndexModel::builder().keys(keys).options(mongodb::options::IndexOptions::builder().name(name.to_string()).unique(unique).build()).build()
    };

    let source = h.client.database(&dev);
    source.run_command(doc! { "create": "orders", "validator": { "total": { "$type": "number" } } }).await.unwrap();
    source.run_command(doc! { "create": "audit", "capped": true, "size": 65536 }).await.unwrap();
    source.run_command(doc! { "create": "recent", "viewOn": "orders", "pipeline": [{ "$limit": 10 }] }).await.unwrap();
    let orders = source.collection::<Document>("orders");
    orders.create_index(index(doc! { "email": 1 }, "email_1", true)).await.unwrap();
    orders.create_index(index(doc! { "status": 1, "at": -1 }, "status_at", false)).await.unwrap();
    orders.create_index(index(doc! { "city": 1 }, "city_1", false)).await.unwrap();
    source.collection::<Document>("audit").create_index(index(doc! { "at": 1 }, "at_1", false)).await.unwrap();

    let target = h.client.database(&prod);
    target.run_command(doc! { "create": "orders" }).await.unwrap();
    target.run_command(doc! { "create": "legacy" }).await.unwrap();
    let live = target.collection::<Document>("orders");
    live.create_index(index(doc! { "email": 1 }, "email_1", true)).await.unwrap();
    live.create_index(index(doc! { "at": -1, "status": 1 }, "status_at", false)).await.unwrap();
    live.create_index(index(doc! { "city": 1 }, "by_city", false)).await.unwrap();
    live.create_index(index(doc! { "old": 1 }, "old_1", false)).await.unwrap();

    let compare = || schema_compare::compare_schemas(h.state(), connection(), dev.clone(), connection(), prod.clone());
    let summary = |diffs: &Value| -> Vec<String> {
        diffs.as_array().unwrap().iter().map(|collection| {
            let indexes: Vec<String> = collection["indexes"].as_array().unwrap().iter().filter(|index| index["status"] != "same").map(|index| format!("{}={}", index["name"].as_str().unwrap(), index["status"].as_str().unwrap())).collect();
            let options: Vec<&str> = collection["options"].as_array().unwrap().iter().map(|option| option["key"].as_str().unwrap()).collect();
            format!("{} {} {:?} {:?}", collection["name"].as_str().unwrap(), collection["presence"].as_str().unwrap(), options, indexes)
        }).collect()
    };

    let before = sent(compare().await.unwrap());
    assert_eq!(
        summary(&before),
        [
            r#"audit sourceOnly [] ["at_1=missing"]"#,
            r#"legacy targetOnly [] []"#,
            r#"orders both ["validator"] ["status_at=different", "city_1=renamed", "old_1=extra"]"#,
            r#"recent sourceOnly [] []"#,
        ]
    );

    let changes: Vec<schema_compare::SchemaChange> = serde_json::from_value(json!([
        { "kind": "createCollection", "collection": "recent" },
        { "kind": "createCollection", "collection": "audit" },
        { "kind": "replaceIndex", "collection": "orders", "index": "status_at" },
        { "kind": "dropIndex", "collection": "orders", "index": "old_1" },
        { "kind": "updateOptions", "collection": "orders", "keys": ["validator"] },
        { "kind": "updateOptions", "collection": "orders", "keys": ["capped"] },
    ]))
    .unwrap();
    let results = sent(schema_compare::apply_schema_changes(h.state(), connection(), dev.clone(), connection(), prod.clone(), changes).await.unwrap());
    let outcomes: Vec<(bool, &str)> = results.as_array().unwrap().iter().map(|result| (result["ok"].as_bool().unwrap(), result["message"].as_str().unwrap())).collect();
    assert_eq!(
        outcomes,
        [
            (true, "Created audit with its index"),
            (true, "Created recent"),
            (true, "Dropped the index old_1 from orders"),
            (true, "Replaced the index status_at on orders"),
            (true, "Changed validator on orders"),
            (false, "capped can't be changed once orders exists"),
        ]
    );

    // Now only what the target has of its own is left.
    let after = sent(compare().await.unwrap());
    assert_eq!(
        summary(&after),
        [r#"audit both [] []"#, r#"legacy targetOnly [] []"#, r#"orders both [] ["city_1=renamed"]"#, r#"recent both [] []"#]
    );

    // The validator now refuses what the source refuses.
    assert!(live.insert_one(doc! { "total": "a lot" }).await.is_err());

    // A locked production target takes nothing.
    environments::with_locks(&h.state(), |locks| locks.set_environment(CONNECTION, environments::Environment::Production)).unwrap();
    let refused = schema_compare::apply_schema_changes(h.state(), connection(), dev.clone(), connection(), prod.clone(), vec![]).await;
    assert!(refused.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn two_collections_are_compared_and_synchronised() {
    let h = Harness::start().await;
    let db = h.database("sync");

    h.collection(&db, "dev")
        .insert_many([
            doc! { "_id": 1, "name": "Ada", "age": 36, "updatedAt": 1 },
            doc! { "_id": 2, "name": "Bob", "age": 41, "updatedAt": 1 },
            doc! { "_id": 3, "name": "Cy", "age": 29, "updatedAt": 1 },
            doc! { "_id": 4, "name": "Dee", "age": 50, "updatedAt": 1 },
        ])
        .await
        .unwrap();
    h.collection(&db, "prod")
        .insert_many([
            // The same, fields in another order and another time of change, which is ignored.
            doc! { "_id": 1, "age": 36, "name": "Ada", "updatedAt": 99 },
            // Different.
            doc! { "_id": 2, "name": "Bob", "age": 42, "updatedAt": 1 },
            // Only in the target.
            doc! { "_id": 9, "name": "Zed", "age": 1 },
        ])
        .await
        .unwrap();

    let request = |key: &[&str], apply: Value| -> sync::SyncRequest {
        serde_json::from_value(json!({
            "sourceConnectionId": CONNECTION, "sourceDatabase": db, "sourceCollection": "dev",
            "targetConnectionId": CONNECTION, "targetDatabase": db, "targetCollection": "prod",
            "key": key, "ignore": ["updatedAt"], "apply": apply,
        }))
        .unwrap()
    };
    let run = |request: sync::SyncRequest| sync::sync_collections(h.state(), request, "sync".to_string(), quiet());
    let counts = |report: &Value| -> [u64; 4] {
        ["identical", "sourceOnly", "different", "targetOnly"].map(|name| report[name].as_u64().unwrap())
    };

    let compared = sent(run(request(&[], Value::Null)).await.unwrap());
    assert_eq!(counts(&compared), [1, 2, 1, 1]);
    assert_eq!(compared["applied"], false);
    assert_eq!(compared["differentSamples"][0]["key"], json!({ "_id": { "$numberInt": "2" } }));
    assert_eq!(h.count(&db, "prod").await, 3);

    // Copy what is missing and overwrite what differs; what only the target has stays.
    let synced = sent(run(request(&["_id"], json!({ "insert": true, "update": true, "delete": false }))).await.unwrap());
    assert_eq!((synced["inserted"].as_u64(), synced["updated"].as_u64(), synced["deleted"].as_u64()), (Some(2), Some(1), Some(0)));
    assert_eq!(counts(&sent(run(request(&[], Value::Null)).await.unwrap())), [4, 0, 0, 1]);
    assert_eq!(h.count_where(&db, "prod", doc! { "_id": 2, "age": 41 }).await, 1);

    let deleted = sent(run(request(&[], json!({ "insert": false, "update": false, "delete": true }))).await.unwrap());
    assert_eq!(deleted["deleted"], 1);
    assert_eq!(h.count(&db, "prod").await, 4);

    // Paired by another field, between collections whose _id values differ.
    h.collection(&db, "catalog_a")
        .insert_many([
            doc! { "sku": "A", "price": 1 },
            doc! { "sku": "B", "price": 2 },
            doc! { "sku": "C", "price": 3 },
        ])
        .await
        .unwrap();
    h.collection(&db, "catalog_b")
        .insert_many([
            doc! { "sku": "A", "price": 1 },
            doc! { "sku": "B", "price": 20 },
            doc! { "sku": "D", "price": 4 },
            doc! { "sku": "D", "price": 5 },
        ])
        .await
        .unwrap();
    let by_sku = |apply: Value| -> sync::SyncRequest {
        serde_json::from_value(json!({
            "sourceConnectionId": CONNECTION, "sourceDatabase": db, "sourceCollection": "catalog_a",
            "targetConnectionId": CONNECTION, "targetDatabase": db, "targetCollection": "catalog_b",
            "key": ["sku"], "apply": apply,
        }))
        .unwrap()
    };

    let compared = sent(run(by_sku(Value::Null)).await.unwrap());
    assert_eq!(counts(&compared), [1, 1, 1, 0]);
    assert_eq!(compared["targetAmbiguous"], 2);
    assert!(compared["differentSamples"][0]["sourceId"] != compared["differentSamples"][0]["targetId"]);

    let synced = sent(run(by_sku(json!({ "insert": true, "update": true, "delete": true }))).await.unwrap());
    assert_eq!((synced["inserted"].as_u64(), synced["updated"].as_u64(), synced["deleted"].as_u64()), (Some(1), Some(1), Some(0)));
    // The target keeps its own _id for the overwritten document, and the repeated ones are left alone.
    assert_eq!(h.count_where(&db, "catalog_b", doc! { "sku": "B", "price": 2 }).await, 1);
    assert_eq!(h.count_where(&db, "catalog_b", doc! { "sku": "D" }).await, 2);
    assert_eq!(h.count(&db, "catalog_b").await, 5);

    // A collection is not compared with itself.
    let itself: sync::SyncRequest = serde_json::from_value(json!({
        "sourceConnectionId": CONNECTION, "sourceDatabase": db, "sourceCollection": "dev",
        "targetConnectionId": CONNECTION, "targetDatabase": db, "targetCollection": "dev",
    }))
    .unwrap();
    assert!(run(itself).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_exported_database_comes_back_with_its_indexes_options_and_views() {
    let h = Harness::start().await;
    let (source, restored) = (h.database("carry"), h.database("carry_back"));
    let database = h.client.database(&source);

    database.run_command(doc! { "create": "orders", "validator": { "total": { "$type": "number" } }, "validationAction": "error" }).await.unwrap();
    database.run_command(doc! { "create": "log", "capped": true, "size": 65536 }).await.unwrap();
    database.run_command(doc! { "create": "recent", "viewOn": "orders", "pipeline": [{ "$sort": { "total": -1 } }] }).await.unwrap();
    database.run_command(doc! { "create": "top", "viewOn": "recent", "pipeline": [{ "$limit": 3 }] }).await.unwrap();
    let orders = database.collection::<Document>("orders");
    orders.insert_many((0..5).map(|number| doc! { "email": format!("{number}@x.com"), "total": number })).await.unwrap();
    orders
        .create_index(mongodb::IndexModel::builder().keys(doc! { "email": 1 }).options(mongodb::options::IndexOptions::builder().unique(true).build()).build())
        .await
        .unwrap();
    orders
        .create_index(
            mongodb::IndexModel::builder()
                .keys(doc! { "total": -1 })
                .options(mongodb::options::IndexOptions::builder().partial_filter_expression(doc! { "total": { "$gt": 1 } }).build())
                .build(),
        )
        .await
        .unwrap();

    let archive = h.files.path().join("carry.zip").display().to_string();
    let names = || vec!["log".to_string(), "orders".to_string()];
    sent(export::export_database(h.state(), connection(), source.clone(), names(), archive.clone(), false, "export".into(), quiet()).await.unwrap());

    let inspected = sent(import::inspect_archive(archive.clone()).unwrap());
    assert_eq!(inspected["collections"][1]["indexes"], 2);
    assert_eq!(inspected["views"].as_array().unwrap().iter().map(|view| view["name"].as_str().unwrap()).collect::<Vec<_>>(), ["recent", "top"]);

    let imported = sent(import::import_database(h.state(), connection(), archive, restored.clone(), names(), false, None, "import".into(), quiet()).await.unwrap());
    assert_eq!(imported["indexes"], 2);
    assert_eq!(imported["views"], json!(["recent", "top"]));
    assert_eq!(imported["indexFailures"], json!([]));

    // Nothing tells the two apart any more.
    let diffs = sent(schema_compare::compare_schemas(h.state(), connection(), source.clone(), connection(), restored.clone()).await.unwrap());
    for diff in diffs.as_array().unwrap() {
        assert_eq!(diff["presence"], "both", "{diff}");
        assert_eq!(diff["options"], json!([]), "{diff}");
        assert!(diff["indexes"].as_array().unwrap().iter().all(|index| index["status"] == "same"), "{diff}");
    }
    assert_eq!(h.count(&restored, "orders").await, 5);
    assert!(h.client.database(&restored).collection::<Document>("orders").insert_one(doc! { "total": "many" }).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn files_are_imported_with_mapping_and_merging() {
    let h = Harness::start().await;
    let db = h.database("file_import");
    let people = h.collection(&db, "people");
    people.insert_many([doc! { "_id": 1, "name": "Ada", "age": 30, "note": "keep me" }, doc! { "_id": 2, "name": "Bob", "age": 40 }]).await.unwrap();
    people
        .create_index(mongodb::IndexModel::builder().keys(doc! { "email": 1 }).options(mongodb::options::IndexOptions::builder().unique(true).sparse(true).build()).build())
        .await
        .unwrap();

    let csv = h.files.path().join("people.csv");
    std::fs::write(&csv, "id;full name;age;city;secret\n1;Ada Lovelace;36;London;x\n3;Cy;29;\"Paris; France\";y\n4;Dee;old;Rome;z\n").unwrap();
    let path = csv.display().to_string();

    let info = sent(import_documents::inspect_documents_file(path.clone(), None, None).unwrap());
    assert_eq!(info["format"], "csv");
    assert_eq!(info["delimiter"], ";");
    assert_eq!(info["records"], 3);
    assert_eq!(info["fields"].as_array().unwrap().iter().map(|field| field["name"].as_str().unwrap()).collect::<Vec<_>>(), ["id", "full name", "age", "city", "secret"]);

    let request = |mode: &str| -> import_documents::DocumentsImport {
        serde_json::from_value(json!({
            "path": path, "format": "csv", "delimiter": ";", "mode": mode,
            "mapping": [
                { "source": "id", "target": "_id", "include": true, "kind": "number" },
                { "source": "full name", "target": "name", "include": true, "kind": "string" },
                { "source": "age", "target": "age", "include": true, "kind": "number" },
                { "source": "city", "target": "address.city", "include": true, "kind": "auto" },
                { "source": "secret", "target": "secret", "include": false, "kind": "keep" },
            ],
        }))
        .unwrap()
    };
    let import = |request: import_documents::DocumentsImport| {
        import_documents::import_documents(h.state(), connection(), db.clone(), "people".to_string(), request, "file".to_string(), quiet())
    };
    let counts = |summary: &Value| -> [u64; 6] {
        ["inserted", "updated", "unchanged", "skipped", "failed", "records"].map(|name| summary[name].as_u64().unwrap())
    };

    let preview = sent(import_documents::preview_documents_import(request("merge")).unwrap());
    assert_eq!(preview[0]["document"], json!({ "_id": { "$numberInt": "1" }, "name": "Ada Lovelace", "age": { "$numberInt": "36" }, "address": { "city": "London" } }));
    assert!(preview[2]["error"].as_str().unwrap().contains("old is not a number"));

    // Merging: Ada gets the file's fields and keeps her own, Cy is added, Dee can't be read.
    let merged = sent(import(request("merge")).await.unwrap());
    assert_eq!(counts(&merged), [1, 1, 0, 0, 1, 3]);
    assert!(merged["firstFailure"].as_str().unwrap().starts_with("Record 3: age: old"));
    assert_eq!(h.count_where(&db, "people", doc! { "_id": 1, "name": "Ada Lovelace", "note": "keep me", "address.city": "London" }).await, 1);
    assert_eq!(h.count_where(&db, "people", doc! { "_id": 3, "address.city": "Paris; France", "secret": { "$exists": false } }).await, 1);

    // Again: nothing changes.
    assert_eq!(counts(&sent(import(request("merge")).await.unwrap())), [0, 0, 2, 0, 1, 3]);

    // Replacing drops what the file doesn't have.
    let replaced = sent(import(request("replace")).await.unwrap());
    let [inserted, updated, unchanged, ..] = counts(&replaced);
    assert_eq!((inserted, updated + unchanged), (0, 2));
    assert!(updated >= 1);
    assert_eq!(h.count_where(&db, "people", doc! { "_id": 1, "note": { "$exists": true } }).await, 0);

    // Inserting leaves out the _id values already taken.
    let inserted = sent(import(request("insert")).await.unwrap());
    assert_eq!(counts(&inserted), [0, 0, 0, 2, 1, 3]);

    // Updating only: matched by another field, nothing is added.
    let json_file = h.files.path().join("ages.json");
    std::fs::write(&json_file, r#"[{ "name": "Bob", "age": 41 }, { "name": "Nobody", "age": 1 }, { "age": 5 }]"#).unwrap();
    let update: import_documents::DocumentsImport = serde_json::from_value(json!({
        "path": json_file.display().to_string(), "format": "json", "mode": "update", "key": ["name"],
    }))
    .unwrap();
    let updated = sent(import(update).await.unwrap());
    assert_eq!(counts(&updated), [0, 1, 0, 1, 1, 3]);
    assert!(updated["firstFailure"].as_str().unwrap().contains("Record 3: it has no name"));
    assert_eq!(h.count_where(&db, "people", doc! { "name": "Bob", "age": 41 }).await, 1);
    assert_eq!(h.count(&db, "people").await, 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn custom_roles_are_created_granted_changed_and_removed() {
    let h = Harness::start().await;
    let db = h.database("roles");
    h.collection(&db, "orders").insert_one(doc! { "n": 1 }).await.unwrap();

    let privileges = |value: Value| -> Vec<roles::Privilege> { serde_json::from_value(value).unwrap() };
    let inherited = |value: Value| -> Vec<users::RoleRef> { serde_json::from_value(value).unwrap() };
    let save = |name: &str, privileges: Vec<roles::Privilege>, inherits: Vec<users::RoleRef>, creating: bool| {
        roles::save_role(h.state(), connection(), db.clone(), name.to_string(), privileges, inherits, creating)
    };
    let list = || roles::list_roles(h.state(), connection(), db.clone());

    save(
        "orderClerk",
        privileges(json!([{ "resource": { "db": db, "collection": "orders" }, "actions": ["find", "insert", "update"] }])),
        inherited(json!([{ "role": "read", "db": db }])),
        true,
    )
    .await
    .unwrap();

    // It can be granted like any role, and says who holds it.
    let available = sent(users::list_users(h.state(), connection(), db.clone()).await.unwrap());
    assert!(available["availableRoles"].as_array().unwrap().contains(&json!("orderClerk")));
    users::create_user(h.state(), connection(), db.clone(), "clerk".to_string(), "secret-1".to_string(), inherited(json!([{ "role": "orderClerk", "db": db }])))
        .await
        .unwrap();

    let listed = sent(list().await.unwrap());
    assert_eq!(listed[0]["name"], "orderClerk");
    assert_eq!(listed[0]["users"], json!(["clerk"]));
    assert_eq!(listed[0]["roles"], json!([{ "role": "read", "db": db }]));
    let mut actions: Vec<String> = serde_json::from_value(listed[0]["privileges"][0]["actions"].clone()).unwrap();
    actions.sort();
    assert_eq!(actions, ["find", "insert", "update"]);

    // Changing replaces its permissions and what it inherits.
    save("orderClerk", privileges(json!([{ "resource": { "db": db, "collection": "" }, "actions": ["find"] }])), vec![], false).await.unwrap();
    let changed = sent(list().await.unwrap());
    assert_eq!(changed[0]["privileges"], json!([{ "resource": { "db": db, "collection": "" }, "actions": ["find"] }]));
    assert_eq!(changed[0]["roles"], json!([]));

    // The server's refusals are passed on.
    assert!(save("orderClerk", privileges(json!([{ "resource": { "db": db, "collection": "" }, "actions": ["find"] }])), vec![], true).await.is_err());
    assert!(save("broken", privileges(json!([{ "resource": { "db": db, "collection": "" }, "actions": ["noSuchAction"] }])), vec![], true).await.is_err());
    assert!(save("readWrite", vec![], inherited(json!([{ "role": "read", "db": db }])), true).await.is_err());

    roles::drop_role(h.state(), connection(), db.clone(), "orderClerk".to_string()).await.unwrap();
    assert_eq!(sent(list().await.unwrap()), json!([]));
    let clerk = sent(users::list_users(h.state(), connection(), db.clone()).await.unwrap());
    assert_eq!(clerk["users"][0]["roles"], json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_running_operation_is_listed_and_stopped() {
    let h = Harness::start().await;
    let db = h.database("operations");
    let slow = h.collection(&db, "slow");
    slow.insert_many((0..40).map(|number| doc! { "n": number })).await.unwrap();

    // About eight seconds of work, unless stopped.
    let running = tokio::spawn({
        let slow = slow.clone();
        async move {
            let mut cursor = slow.find(doc! { "$where": "sleep(200) || true" }).await?;
            while cursor.advance().await? {}
            Ok::<_, mongodb::error::Error>(())
        }
    });

    let namespace = format!("{db}.slow");
    let mut found = None;
    for _ in 0..50 {
        let listed = sent(operations::current_operations(h.state(), connection()).await.unwrap());
        assert_eq!(listed["ownOnly"], false);
        if let Some(operation) = listed["operations"].as_array().unwrap().iter().find(|operation| operation["ns"] == namespace.as_str() && operation["seconds"].as_f64().unwrap() > 0.5) {
            found = Some(operation.clone());
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let operation = found.expect("the slow query should be listed");

    assert_eq!(operation["planSummary"], "COLLSCAN", "{operation}");
    assert_eq!(operation["internal"], false);
    assert!(operation["command"].as_str().unwrap().contains("sleep(200)"));
    assert!(!operation["command"].as_str().unwrap().contains("lsid"), "{operation}");

    // A locked production connection can't stop anything.
    environments::with_locks(&h.state(), |locks| locks.set_environment(CONNECTION, environments::Environment::Production)).unwrap();
    assert!(operations::kill_operation(h.state(), connection(), operation["opid"].clone()).await.is_err());
    environments::with_locks(&h.state(), |locks| locks.set_environment(CONNECTION, environments::Environment::None)).unwrap();

    operations::kill_operation(h.state(), connection(), operation["opid"].clone()).await.unwrap();
    let stopped = tokio::time::timeout(std::time::Duration::from_secs(5), running).await.expect("the query should stop").unwrap();
    assert!(stopped.unwrap_err().to_string().to_lowercase().contains("interrupted"));
}

// ---------------------------------------------------------------------------------------------
// An SSH server for the tunnel, in the test itself: it accepts one password and one key, and
// forwards the channels it is asked for to wherever they lead.

const SSH_HOST_KEY: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACAMC/WiL+1e4BMS3WpXT6qjeiSEr9HKN1QbR7hTmyN+dwAAAJCmlEB+ppRA
fgAAAAtzc2gtZWQyNTUxOQAAACAMC/WiL+1e4BMS3WpXT6qjeiSEr9HKN1QbR7hTmyN+dw
AAAECCf+pcNeVorHkjUe2/l2g9dlDCLklPw2o8anPR/6b3MwwL9aIv7V7gExLdaldPqqN6
JISv0co3VBtHuFObI353AAAACXRlc3QtaG9zdAECAwQ=
-----END OPENSSH PRIVATE KEY-----";
// Protected by the passphrase "open sesame".
const SSH_USER_KEY: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAACmFlczI1Ni1jdHIAAAAGYmNyeXB0AAAAGAAAABADVtRxDs
RMNTJCE4YYirIhAAAAEAAAAAEAAAAzAAAAC3NzaC1lZDI1NTE5AAAAIOQJGvbnAezp1BTf
7sInfGPEgmw4HShuvryq9ooion63AAAAkKOZPFjN0Jxxak5B4ushILauh594ba2mLZbd3t
ZqXRG+GsihLihzCJzcESvE2FTlUQy4lZ4RRCYdJjbLCUNHKlUG7RHFz5pOYydBSGFyoI6z
jCkMsh1MoCciMiCohDecsUN7YbCBuoekPSOQGiQ3spVfq60QKcQHabGN5zGVL1L3TxHS2e
XeCu8getKSf7YXnQ==
-----END OPENSSH PRIVATE KEY-----";
const SSH_USER_PUBLIC_KEY: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOQJGvbnAezp1BTf7sInfGPEgmw4HShuvryq9ooion63 test-user";

struct SshServer;

impl russh::server::Handler for SshServer {
    type Error = russh::Error;

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<russh::server::Auth, Self::Error> {
        Ok(if user == "tunnel" && password == "s3cret" { russh::server::Auth::Accept } else { russh::server::Auth::reject() })
    }

    async fn auth_publickey(&mut self, user: &str, key: &russh::keys::PublicKey) -> Result<russh::server::Auth, Self::Error> {
        let allowed = russh::keys::PublicKey::from_openssh(SSH_USER_PUBLIC_KEY).unwrap();
        Ok(if user == "tunnel" && key.key_data() == allowed.key_data() { russh::server::Auth::Accept } else { russh::server::Auth::reject() })
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: russh::Channel<russh::server::Msg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: russh::server::ChannelOpenHandle,
        _session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        let target = format!("{host_to_connect}:{port_to_connect}");
        tokio::spawn(async move {
            match tokio::net::TcpStream::connect(target).await {
                Ok(mut socket) => {
                    reply.accept().await;
                    let mut stream = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream).await;
                }
                Err(_) => reply.reject(russh::ChannelOpenFailure::ConnectFailed).await,
            }
        });
        Ok(())
    }
}

// Starts the SSH server; returns its port.
async fn start_ssh_server() -> u16 {
    let config = Arc::new(russh::server::Config {
        keys: vec![russh::keys::PrivateKey::from_openssh(SSH_HOST_KEY).unwrap()],
        auth_rejection_time: std::time::Duration::from_millis(10),
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();

    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let config = config.clone();
            tokio::spawn(async move {
                if let Ok(session) = russh::server::run_stream(config, socket, SshServer).await {
                    let _ = session.await;
                }
            });
        }
    });

    port
}

#[tokio::test(flavor = "multi_thread")]
async fn a_connection_goes_through_an_ssh_tunnel() {
    let h = Harness::start().await;
    let db = h.database("tunnel");
    h.collection(&db, "orders").insert_one(doc! { "n": 1 }).await.unwrap();

    let ssh_port = start_ssh_server().await;
    let key_file = h.files.path().join("id_ed25519");
    std::fs::write(&key_file, format!("{SSH_USER_KEY}\n")).unwrap();

    // The server's address as the tunnel's far end sees it; the TLS options show they are kept.
    let connection_string = format!("mongodb://127.0.0.1:{}/?appName=test", h.server.port);
    let settings = |method: &str, host_key: Option<&str>| -> ssh::SshSettings {
        serde_json::from_value(json!({
            "host": "127.0.0.1", "port": ssh_port, "username": "tunnel", "method": method,
            "keyPath": key_file.display().to_string(), "hostKey": host_key,
        }))
        .unwrap()
    };

    // With a password: the client reads through the tunnel, and learns the server's key.
    let (client, tunnel) = crate::connect_client(&connection_string, Some((&settings("password", None), Some("s3cret")))).await.unwrap();
    let tunnel = tunnel.expect("a tunnel");
    let host_key = tunnel.host_key.clone();
    assert!(host_key.starts_with("SHA256:"), "{host_key}");
    assert!(client.list_database_names().await.unwrap().contains(&db));
    assert_eq!(client.database(&db).collection::<Document>("orders").count_documents(doc! {}).await.unwrap(), 1);

    // Closing the tunnel cuts the client off.
    drop(tunnel);
    let cut = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        client.database(&db).run_command(doc! { "ping": 1 }).selection_criteria(mongodb::options::SelectionCriteria::ReadPreference(mongodb::options::ReadPreference::Primary)),
    )
    .await;
    assert!(!matches!(cut, Ok(Ok(_))), "the client still reached the server");

    // With the key and its passphrase, checking the server's key recorded before.
    let (client, _tunnel) = crate::connect_client(&connection_string, Some((&settings("key", Some(&host_key)), Some("open sesame")))).await.unwrap();
    assert!(client.list_database_names().await.unwrap().contains(&db));

    // What goes wrong is said plainly.
    let refused = crate::connect_client(&connection_string, Some((&settings("password", None), Some("wrong")))).await.unwrap_err();
    assert!(refused.contains("refused the user name or the password"), "{refused}");

    let no_passphrase = crate::connect_client(&connection_string, Some((&settings("key", None), None))).await.unwrap_err();
    assert!(no_passphrase.contains("passphrase"), "{no_passphrase}");

    let changed = crate::connect_client(&connection_string, Some((&settings("password", Some("SHA256:somebodyElse")), Some("s3cret")))).await.unwrap_err();
    assert!(changed.contains("different key than before"), "{changed}");

    let nobody = serde_json::from_value::<ssh::SshSettings>(json!({ "host": "127.0.0.1", "port": 1, "username": "tunnel", "method": "password" })).unwrap();
    let unreachable = crate::connect_client(&connection_string, Some((&nobody, Some("s3cret")))).await.unwrap_err();
    assert!(unreachable.contains("Failed to reach the SSH server 127.0.0.1:1"), "{unreachable}");

    let srv = crate::connect_client("mongodb+srv://cluster0.example.net", Some((&settings("password", None), Some("s3cret")))).await.unwrap_err();
    assert!(srv.contains("mongodb+srv"));
}

// Against a real OpenSSH server, which the other tests can't count on. It runs only when
// TALIATURI_OPENSSH is set to "user@host:port" and TALIATURI_OPENSSH_KEY to a private key
// that server accepts, with TALIATURI_OPENSSH_PASSPHRASE when the key has one.
#[tokio::test(flavor = "multi_thread")]
async fn a_connection_goes_through_a_real_openssh_server() {
    let (Ok(server), Ok(key)) = (std::env::var("TALIATURI_OPENSSH"), std::env::var("TALIATURI_OPENSSH_KEY")) else {
        eprintln!("skipped: TALIATURI_OPENSSH and TALIATURI_OPENSSH_KEY are not set");
        return;
    };
    let passphrase = std::env::var("TALIATURI_OPENSSH_PASSPHRASE").ok();
    let (username, address) = server.split_once('@').expect("user@host:port");
    let (host, port) = address.rsplit_once(':').expect("host:port");

    let h = Harness::start().await;
    let db = h.database("openssh");
    h.collection(&db, "orders").insert_many((0..3).map(|n| doc! { "n": n })).await.unwrap();

    let settings: ssh::SshSettings = serde_json::from_value(json!({
        "host": host, "port": port.parse::<u16>().unwrap(), "username": username, "method": "key", "keyPath": key,
    }))
    .unwrap();
    let connection_string = format!("mongodb://127.0.0.1:{}/", h.server.port);

    let (client, tunnel) = crate::connect_client(&connection_string, Some((&settings, passphrase.as_deref()))).await.unwrap();
    let tunnel = tunnel.unwrap();
    eprintln!("OpenSSH host key: {}", tunnel.host_key);
    assert!(tunnel.host_key.starts_with("SHA256:"));
    assert_eq!(client.database(&db).collection::<Document>("orders").count_documents(doc! {}).await.unwrap(), 3);

    // Several connections at once, as the driver's pool opens them.
    let reads: Vec<_> = (0..8)
        .map(|_| {
            let orders = client.database(&db).collection::<Document>("orders");
            tokio::spawn(async move { orders.count_documents(doc! {}).await })
        })
        .collect();
    for read in reads {
        assert_eq!(read.await.unwrap().unwrap(), 3);
    }

    // The key it presented is the one checked from then on.
    let recorded = ssh::SshSettings { host_key: Some(tunnel.host_key.clone()), ..settings.clone() };
    let (again, _tunnel) = crate::connect_client(&connection_string, Some((&recorded, passphrase.as_deref()))).await.unwrap();
    assert!(again.list_database_names().await.unwrap().contains(&db));

    let wrong = ssh::SshSettings { host_key: Some("SHA256:notThisServer".into()), ..settings.clone() };
    assert!(crate::connect_client(&connection_string, Some((&wrong, passphrase.as_deref()))).await.unwrap_err().contains("different key"));

    let stranger = ssh::SshSettings { username: "nobody-at-all".into(), ..settings };
    assert!(crate::connect_client(&connection_string, Some((&stranger, passphrase.as_deref()))).await.unwrap_err().contains("refused"));
}

#[tokio::test(flavor = "multi_thread")]
async fn pipelines_are_previewed_run_and_saved() {
    let h = Harness::start().await;
    let db = h.database("pipelines");
    h.collection(&db, "orders")
        .insert_many((0..30).map(|n| doc! { "_id": n, "status": if n % 3 == 0 { "paid" } else { "new" }, "total": n }))
        .await
        .unwrap();

    let preview = |pipeline: &str, sample: Option<i64>, limit: i64| {
        aggregate::aggregate_preview(h.state(), connection(), db.clone(), "orders".to_string(), pipeline.to_string(), sample, limit)
    };
    let group = r#"[{ "$group": { "_id": "$status", "count": { "$sum": 1 } } }, { "$sort": { "_id": 1 } }]"#;

    // On every document, then on a sample of the first ten.
    let all = sent(preview(group, None, 20).await.unwrap());
    assert_eq!(all["documents"], json!([{ "_id": "new", "count": { "$numberInt": "20" } }, { "_id": "paid", "count": { "$numberInt": "10" } }]));
    assert_eq!(all["more"], false);
    let sampled = sent(preview(group, Some(10), 20).await.unwrap());
    assert_eq!(sampled["documents"][1]["count"], json!({ "$numberInt": "4" }));

    // Only the first results come back, saying there are more.
    let few = sent(preview(r#"[{ "$sort": { "total": -1 } }]"#, None, 5).await.unwrap());
    assert_eq!(few["documents"].as_array().unwrap().len(), 5);
    assert_eq!(few["more"], true);
    assert_eq!(few["documents"][0]["_id"], json!({ "$numberInt": "29" }));

    // A stage the server refuses says so; a writing stage is never previewed.
    assert!(preview(r#"[{ "$nonsense": {} }]"#, None, 5).await.unwrap_err().contains("$nonsense"));
    assert!(preview(r#"[{ "$out": "report" }]"#, None, 5).await.is_err());

    // Running a pipeline that writes creates its collection, and counts as a write.
    let run = |pipeline: &str| aggregate::aggregate_run(h.state(), connection(), db.clone(), "orders".to_string(), pipeline.to_string());
    let written = sent(run(r#"[{ "$match": { "status": "paid" } }, { "$out": "paid_orders" }]"#).await.unwrap());
    assert_eq!(written["writtenTo"], "paid_orders");
    assert_eq!(h.count(&db, "paid_orders").await, 10);

    environments::with_locks(&h.state(), |locks| locks.set_environment(CONNECTION, environments::Environment::Production)).unwrap();
    assert!(run(r#"[{ "$out": "elsewhere" }]"#).await.is_err());
    // Reading stays possible on a locked production connection.
    assert_eq!(sent(run(r#"[{ "$count": "n" }]"#).await.unwrap())["documents"], json!([{ "n": { "$numberInt": "30" } }]));
    environments::with_locks(&h.state(), |locks| locks.set_environment(CONNECTION, environments::Environment::None)).unwrap();

    // Saved pipelines are kept per collection.
    let saved = json!({ "saved": [{ "id": "1", "name": "By status", "stages": [] }] });
    saved_pipelines::set_saved_pipelines(h.handle(), h.state(), connection(), db.clone(), "orders".into(), saved.clone()).unwrap();
    assert_eq!(saved_pipelines::get_saved_pipelines(h.handle(), connection(), db.clone(), "orders".into()).unwrap(), saved);
    assert_eq!(saved_pipelines::get_saved_pipelines(h.handle(), connection(), db.clone(), "other".into()).unwrap(), Value::Null);
}

#[tokio::test(flavor = "multi_thread")]
async fn shell_statements_read_and_write() {
    let h = Harness::start().await;
    let db = h.database("shell");
    let run = |call: Value| shell::run_shell(h.state(), connection(), db.clone(), serde_json::from_value(call).unwrap());
    let on = |method: &str, args: Value| json!({ "target": "collection", "collection": "orders", "method": method, "args": args });

    let inserted = sent(run(on("insertMany", json!([(0..30).map(|n| json!({ "_id": n, "status": if n % 3 == 0 { "paid" } else { "new" }, "total": n })).collect::<Vec<_>>()]))).await.unwrap());
    assert_eq!(inserted["message"], "Inserted 30 documents.");

    // find with what follows it.
    let found = sent(run(json!({ "target": "collection", "collection": "orders", "method": "find", "args": [{ "status": "paid" }, { "_id": 1 }],
        "chain": [{ "method": "sort", "args": [{ "_id": -1 }] }, { "method": "skip", "args": [1] }, { "method": "limit", "args": [3] }] })).await.unwrap());
    assert_eq!(found["documents"], json!([{ "_id": { "$numberInt": "24" } }, { "_id": { "$numberInt": "21" } }, { "_id": { "$numberInt": "18" } }]));
    assert_eq!(found["more"], false);

    // Without a limit, the first 50 come back, saying there are more.
    run(on("insertMany", json!([(30..80).map(|n| json!({ "_id": n })).collect::<Vec<_>>()]))).await.unwrap();
    let first = sent(run(on("find", json!([]))).await.unwrap());
    assert_eq!((first["documents"].as_array().unwrap().len(), first["more"].clone()), (50, json!(true)));
    let counted = sent(run(json!({ "target": "collection", "collection": "orders", "method": "find", "args": [{ "status": "new" }], "chain": [{ "method": "count" }] })).await.unwrap());
    assert_eq!(counted["value"], 20);

    assert_eq!(sent(run(on("countDocuments", json!([{ "status": "paid" }]))).await.unwrap())["value"], json!({ "$numberLong": "10" }));
    assert_eq!(sent(run(on("distinct", json!(["status"]))).await.unwrap())["value"], json!(["new", "paid"]));
    assert_eq!(sent(run(on("findOne", json!([{ "_id": 3 }]))).await.unwrap())["value"]["status"], "paid");
    assert_eq!(sent(run(on("findOne", json!([{ "_id": 999 }]))).await.unwrap())["value"], Value::Null);

    let grouped = sent(run(on("aggregate", json!([[{ "$match": { "status": { "$exists": true } } }, { "$group": { "_id": "$status", "n": { "$sum": 1 } } }, { "$sort": { "_id": 1 } }]]))).await.unwrap());
    assert_eq!(grouped["documents"][1], json!({ "_id": "paid", "n": { "$numberInt": "10" } }));

    // Writes say what they did.
    assert_eq!(sent(run(on("updateMany", json!([{ "status": "new" }, { "$set": { "status": "open" } }]))).await.unwrap())["message"], "Matched 20 documents, changed 20.");
    assert_eq!(sent(run(on("updateOne", json!([{ "_id": 500 }, { "$set": { "n": 1 } }, { "upsert": true }]))).await.unwrap())["message"], "No document matched; one was inserted, _id {\"$numberInt\":\"500\"}.");
    assert_eq!(sent(run(on("updateMany", json!([{ "_id": { "$lt": 3 } }, [{ "$set": { "double": { "$multiply": ["$total", 2] } } }]]))).await.unwrap())["message"], "Matched 3 documents, changed 3.");
    assert_eq!(sent(run(on("deleteMany", json!([{ "_id": { "$gte": 30 } }]))).await.unwrap())["message"], "Deleted 51 documents.");
    assert_eq!(h.count(&db, "orders").await, 30);

    assert_eq!(sent(run(on("createIndex", json!([{ "status": 1 }, { "name": "by_status" }]))).await.unwrap())["message"], "Created the index by_status.");
    assert_eq!(sent(run(on("getIndexes", json!([]))).await.unwrap())["value"].as_array().unwrap().len(), 2);
    assert_eq!(sent(run(on("dropIndex", json!([{ "status": 1 }]))).await.unwrap())["message"], "Dropped the index {\"status\":{\"$numberInt\":\"1\"}}.");

    // The database and the server.
    assert_eq!(sent(run(json!({ "target": "database", "method": "getCollectionNames" })).await.unwrap())["value"], json!(["orders"]));
    assert_eq!(sent(run(json!({ "target": "database", "method": "runCommand", "args": [{ "ping": 1 }] })).await.unwrap())["value"]["ok"], json!({ "$numberDouble": "1.0" }));
    assert!(sent(run(json!({ "target": "databases" })).await.unwrap())["value"].as_array().unwrap().iter().any(|entry| entry["name"] == db.as_str()));

    // What can't run says why.
    assert!(run(on("find", json!(["status"]))).await.unwrap_err().contains("must be a document"));
    assert!(run(on("explode", json!([]))).await.unwrap_err().contains("explode() is not something"));
    assert!(run(json!({ "target": "collection", "collection": "orders", "method": "countDocuments", "args": [], "chain": [{ "method": "limit", "args": [1] }] })).await.unwrap_err().contains("only follow find()"));

    // A locked production connection reads, and refuses to write.
    environments::with_locks(&h.state(), |locks| locks.set_environment(CONNECTION, environments::Environment::Production)).unwrap();
    assert!(run(on("countDocuments", json!([]))).await.is_ok());
    assert!(run(on("deleteMany", json!([{}]))).await.is_err());
    assert!(run(json!({ "target": "database", "method": "runCommand", "args": [{ "drop": "orders" }] })).await.is_err());
    assert_eq!(h.count(&db, "orders").await, 30);
}

// The SQL of the shell is translated in the frontend (src/features/sql/sql.ts); these are its
// translations, run here to see that MongoDB answers them as SQL would.
const SQL_TRANSLATIONS: &str = r#"[{"sql": "SELECT name, age FROM people WHERE age >= 30 AND name LIKE 'A%' ORDER BY age DESC", "call": {"target": "collection", "collection": "people", "method": "find", "args": [{"age": {"$gte": 30}, "name": {"$regularExpression": {"pattern": "^A.*$", "options": ""}}}, {"_id": 0, "name": 1, "age": 1}], "chain": [{"method": "sort", "args": [{"age": -1}]}]}}, {"sql": "SELECT city, COUNT(*) AS n, AVG(age) AS avgAge, COUNT(DISTINCT team) teams FROM people GROUP BY city HAVING COUNT(*) > 1 ORDER BY n DESC", "call": {"target": "collection", "collection": "people", "method": "aggregate", "args": [[{"$group": {"_id": {"city": "$city"}, "a1": {"$sum": 1}, "a2": {"$avg": "$age"}, "a3": {"$addToSet": "$team"}}}, {"$project": {"_id": 0, "city": "$_id.city", "n": "$a1", "avgAge": "$a2", "teams": {"$size": {"$filter": {"input": "$a3", "cond": {"$ne": ["$$this", null]}}}}}}, {"$match": {"n": {"$gt": 1}}}, {"$sort": {"n": -1}}]], "chain": []}}, {"sql": "SELECT MAX(age) FROM people GROUP BY city ORDER BY MIN(age)", "call": {"target": "collection", "collection": "people", "method": "aggregate", "args": [[{"$group": {"_id": {"city": "$city"}, "a1": {"$max": "$age"}, "a2": {"$min": "$age"}}}, {"$project": {"_id": 0, "city": "$_id.city", "max_age": "$a1", "_min_age": "$a2"}}, {"$sort": {"_min_age": 1}}, {"$unset": ["city", "_min_age"]}]], "chain": []}}, {"sql": "SELECT COUNT(*) FROM people WHERE age IS NOT NULL", "call": {"target": "collection", "collection": "people", "method": "aggregate", "args": [[{"$match": {"age": {"$ne": null}}}, {"$group": {"_id": null, "a0": {"$sum": 1}}}, {"$project": {"_id": 0, "count": "$a0"}}]], "chain": []}}, {"sql": "SELECT DISTINCT address.zip FROM people ORDER BY address.zip", "call": {"target": "collection", "collection": "people", "method": "aggregate", "args": [[{"$group": {"_id": {"address_zip": "$address.zip"}}}, {"$project": {"_id": 0, "address.zip": "$_id.address_zip"}}, {"$sort": {"address.zip": 1}}]], "chain": []}}, {"sql": "SELECT p.name, t.label FROM people p LEFT JOIN teams t ON p.team = t._id WHERE t.label = 'Red' ORDER BY p.name", "call": {"target": "collection", "collection": "people", "method": "aggregate", "args": [[{"$lookup": {"from": "teams", "localField": "team", "foreignField": "_id", "as": "t"}}, {"$unwind": {"path": "$t", "preserveNullAndEmptyArrays": true}}, {"$match": {"t.label": "Red"}}, {"$sort": {"name": 1}}, {"$project": {"_id": 0, "name": 1, "label": "$t.label"}}]], "chain": []}}, {"sql": "SELECT name AS who FROM people WHERE age BETWEEN 20 AND 40 AND NOT (city = 'Rome') ORDER BY who", "call": {"target": "collection", "collection": "people", "method": "aggregate", "args": [[{"$match": {"age": {"$gte": 20, "$lte": 40}, "$nor": [{"city": "Rome"}]}}, {"$sort": {"name": 1}}, {"$project": {"_id": 0, "who": "$name"}}]], "chain": []}}, {"sql": "UPDATE people SET age = age + 1, seen = TRUE WHERE city = 'Milan'", "call": {"target": "collection", "collection": "people", "method": "updateMany", "args": [{"city": "Milan"}, {"$set": {"seen": true}, "$inc": {"age": 1}}], "chain": []}}, {"sql": "UPDATE people SET nick = name WHERE name = 'Ada'", "call": {"target": "collection", "collection": "people", "method": "updateMany", "args": [{"name": "Ada"}, [{"$set": {"nick": "$name"}}]], "chain": []}}, {"sql": "INSERT INTO people (name, address.zip) VALUES ('Zed', '99'), ('Yan', '98')", "call": {"target": "collection", "collection": "people", "method": "insertMany", "args": [[{"name": "Zed", "address": {"zip": "99"}}, {"name": "Yan", "address": {"zip": "98"}}]], "chain": []}}, {"sql": "DELETE FROM people WHERE name IN ('Zed', 'Yan')", "call": {"target": "collection", "collection": "people", "method": "deleteMany", "args": [{"name": {"$in": ["Zed", "Yan"]}}], "chain": []}}]"#;

#[tokio::test(flavor = "multi_thread")]
async fn sql_translations_answer_as_sql_would() {
    let h = Harness::start().await;
    let db = h.database("sql");
    h.collection(&db, "people")
        .insert_many([
            doc! { "_id": 1, "name": "Ada", "age": 36, "city": "Rome", "team": 1, "address": { "zip": "00100" } },
            doc! { "_id": 2, "name": "Alan", "age": 41, "city": "Milan", "team": 2, "address": { "zip": "20100" } },
            doc! { "_id": 3, "name": "Bob", "age": 25, "city": "Milan", "team": 1, "address": { "zip": "20100" } },
            doc! { "_id": 4, "name": "Cy", "city": "Milan", "team": 1 },
            doc! { "_id": 5, "name": "Dee", "age": 30, "city": "Turin", "team": 3 },
        ])
        .await
        .unwrap();
    h.collection(&db, "teams").insert_many([doc! { "_id": 1, "label": "Red" }, doc! { "_id": 2, "label": "Blue" }]).await.unwrap();

    let translations: Vec<Value> = serde_json::from_str(SQL_TRANSLATIONS).unwrap();
    let mut answers = Vec::new();
    for translation in &translations {
        let call = serde_json::from_value(translation["call"].clone()).unwrap();
        let result = sent(shell::run_shell(h.state(), connection(), db.clone(), call).await.unwrap_or_else(|error| panic!("{}: {error}", translation["sql"])));
        let relaxed = |value: &Value| Bson::try_from(value.clone()).unwrap().into_relaxed_extjson();
        answers.push(if result["documents"].is_array() { relaxed(&result["documents"]) } else { result["message"].clone() });
    }
    assert_eq!(
        answers,
        [
            json!([{ "name": "Alan", "age": 41 }, { "name": "Ada", "age": 36 }]),
            json!([{ "city": "Milan", "n": 3, "avgAge": 33.0, "teams": 2 }]),
            json!([{ "max_age": 41 }, { "max_age": 30 }, { "max_age": 36 }]),
            json!([{ "count": 4 }]),
            json!([{ "address": { "zip": null } }, { "address": { "zip": "00100" } }, { "address": { "zip": "20100" } }]),
            json!([{ "name": "Ada", "label": "Red" }, { "name": "Bob", "label": "Red" }, { "name": "Cy", "label": "Red" }]),
            json!([{ "who": "Bob" }, { "who": "Dee" }]),
            json!("Matched 3 documents, changed 3."),
            json!("Matched 1 document, changed 1."),
            json!("Inserted 2 documents."),
            json!("Deleted 2 documents."),
        ]
    );

    let people = h.collection(&db, "people");
    let cy = people.find_one(doc! { "_id": 4 }).await.unwrap().unwrap();
    assert_eq!((cy.get_i32("age").unwrap(), cy.get_bool("seen").unwrap()), (1, true));
    assert_eq!(people.find_one(doc! { "_id": 1 }).await.unwrap().unwrap().get_str("nick").unwrap(), "Ada");
    assert_eq!(h.count(&db, "people").await, 5);
}

// A server of its own, started as a one-member replica set, which change streams need.
async fn replica_set() -> Harness {
    Harness::start_on(Arc::new(Server::start_with(&["--replSet", "rs0"]))).await
}

// Makes a server started with --replSet a replica set of itself, and waits until it is the primary.
async fn initiate(client: &Client, port: u16) {
    let host = format!("127.0.0.1:{port}");
    client
        .database("admin")
        .run_command(doc! { "replSetInitiate": { "_id": "rs0", "members": [{ "_id": 0, "host": host }] } })
        .await
        .unwrap();

    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let hello = client.database("admin").run_command(doc! { "hello": 1 }).await.unwrap();
        if hello.get_bool("isWritablePrimary").unwrap_or(false) {
            return;
        }
        assert!(Instant::now() < deadline, "the replica set did not elect a primary");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn changes_to_a_collection_arrive_while_watched() {
    use tauri::Listener;

    // A standalone server has no change streams, and says so.
    let standalone = Harness::start_on(Arc::new(Server::start())).await;
    let refused = changes::watch_collection(
        standalone.handle(),
        standalone.state(),
        connection(),
        standalone.database("watched"),
        "orders".into(),
        "w0".into(),
        vec![],
        true,
    )
    .await
    .unwrap_err();
    assert!(refused.to_lowercase().contains("replica set"), "{refused}");

    let h = replica_set().await;
    let db = h.database("watched");
    let orders = h.collection(&db, "orders");
    orders.insert_one(doc! { "_id": 0 }).await.unwrap();

    let (sender, mut received) = tokio::sync::mpsc::unbounded_channel::<Value>();
    h.app.listen_any(changes::CHANGE_EVENT, move |event| {
        let _ = sender.send(serde_json::from_str(event.payload()).unwrap());
    });

    changes::watch_collection(h.handle(), h.state(), connection(), db.clone(), "orders".into(), "w1".into(), vec![], true)
        .await
        .unwrap();
    orders.insert_one(doc! { "_id": 1, "status": "new" }).await.unwrap();
    orders.update_one(doc! { "_id": 1 }, doc! { "$set": { "status": "paid" }, "$unset": { "draft": "" } }).await.unwrap();
    orders.delete_one(doc! { "_id": 0 }).await.unwrap();

    let mut seen = Vec::new();
    while seen.len() < 3 {
        let change = tokio::time::timeout(Duration::from_secs(20), received.recv()).await.expect("a change in time").unwrap();
        seen.push(change);
    }
    assert_eq!(seen.iter().map(|change| change["operation"].clone()).collect::<Vec<_>>(), [json!("insert"), json!("update"), json!("delete")]);
    assert!(seen.iter().all(|change| change["watchId"] == "w1"));
    assert_eq!(seen[0]["fullDocument"], json!({ "_id": { "$numberInt": "1" }, "status": "new" }));
    assert_eq!(seen[1]["updatedFields"], json!({ "status": "paid" }));
    // With the whole document asked for, an update brings the document as it is now.
    assert_eq!(seen[1]["fullDocument"]["status"], "paid");
    assert_eq!(seen[2]["documentKey"], json!({ "_id": { "$numberInt": "0" } }));

    // Stopped: later changes no longer arrive.
    changes::stop_watch(h.state(), "w1".into()).unwrap();
    orders.insert_one(doc! { "_id": 2 }).await.unwrap();
    assert!(tokio::time::timeout(Duration::from_secs(2), received.recv()).await.is_err());

    // Only the operations asked for.
    changes::watch_collection(h.handle(), h.state(), connection(), db.clone(), "orders".into(), "w2".into(), vec!["delete".into()], false)
        .await
        .unwrap();
    orders.insert_one(doc! { "_id": 3 }).await.unwrap();
    orders.delete_one(doc! { "_id": 3 }).await.unwrap();
    let change = tokio::time::timeout(Duration::from_secs(20), received.recv()).await.expect("a change in time").unwrap();
    assert_eq!((change["operation"].clone(), change["watchId"].clone()), (json!("delete"), json!("w2")));
    changes::stop_watch(h.state(), "w2".into()).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn relations_are_found_from_the_data() {
    use mongodb::bson::oid::ObjectId;

    let h = Harness::start().await;
    let db = h.database("related");
    let customers: Vec<ObjectId> = (0..10).map(|_| ObjectId::new()).collect();
    h.collection(&db, "customers").insert_many(customers.iter().map(|id| doc! { "_id": id, "name": "x" })).await.unwrap();
    h.collection(&db, "products").insert_many((0..5).map(|n| doc! { "_id": format!("P{n}"), "price": n })).await.unwrap();
    h.collection(&db, "orders")
        .insert_many((0..30).map(|n| doc! { "customerId": customers[n % 10], "productIds": [format!("P{}", n % 5), "P0"], "total": n as i32 }))
        .await
        .unwrap();
    h.collection(&db, "employees")
        .insert_many((0..6).map(|n| doc! { "_id": n, "managerId": if n == 0 { Bson::Null } else { Bson::Int32((n - 1) / 2) } }))
        .await
        .unwrap();
    h.collection(&db, "logs").insert_one(doc! { "at": 1, "orderId": "nothing" }).await.unwrap();
    h.client
        .database(&db)
        .run_command(doc! { "create": "paid_orders", "viewOn": "orders", "pipeline": [{ "$lookup": { "from": "customers", "localField": "customerId", "foreignField": "_id", "as": "customer" } }] })
        .await
        .unwrap();

    let diagram = sent(relations::relation_diagram(h.state(), connection(), db.clone()).await.unwrap());
    let mut found: Vec<String> = diagram["relations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|relation| format!("{} {} -> {} {}{}", relation["from"].as_str().unwrap(), relation["field"].as_str().unwrap(), relation["to"].as_str().unwrap(), relation["kind"].as_str().unwrap(), if relation["many"] == true { " many" } else { "" }))
        .collect();
    found.sort();
    assert_eq!(
        found,
        [
            "employees managerId -> employees reference",
            "orders customerId -> customers reference",
            "orders productIds -> products reference many",
            "paid_orders $lookup -> customers lookup",
            "paid_orders viewOn -> orders view",
        ]
    );
    assert_eq!(diagram["partial"], false);

    let orders = diagram["collections"].as_array().unwrap().iter().find(|entry| entry["name"] == "orders").unwrap();
    assert_eq!(orders["documents"], 30);
    let fields: Vec<&str> = orders["fields"].as_array().unwrap().iter().map(|field| field["name"].as_str().unwrap()).collect();
    assert_eq!(fields, ["_id", "customerId", "productIds", "total"]);
    let view = diagram["collections"].as_array().unwrap().iter().find(|entry| entry["name"] == "paid_orders").unwrap();
    assert_eq!(view["kind"], "view");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_without_search_says_so() {
    let h = Harness::start().await;
    let db = h.database("searched");
    h.collection(&db, "articles").insert_one(doc! { "title": "x" }).await.unwrap();

    let listed = sent(search_indexes::list_search_indexes(h.state(), connection(), db.clone(), "articles".into()).await.unwrap());
    assert_eq!(listed["available"], false);
    assert!(listed["reason"].as_str().unwrap().contains("Atlas"));

    let created = search_indexes::create_search_index(
        h.state(),
        connection(),
        db.clone(),
        "articles".into(),
        "default".into(),
        "search".into(),
        r#"{"mappings":{"dynamic":true}}"#.into(),
    )
    .await
    .unwrap_err();
    assert!(created.contains("Atlas"), "{created}");

    let wrong = search_indexes::create_search_index(h.state(), connection(), db.clone(), "articles".into(), "x".into(), "fuzzy".into(), "{}".into())
        .await
        .unwrap_err();
    assert!(wrong.contains("not a kind"), "{wrong}");
}

#[tokio::test(flavor = "multi_thread")]
async fn gridfs_files_go_in_and_out_whole() {
    let h = Harness::start().await;
    let db = h.database("stored");

    // Larger than a chunk, so that it is split and put back together.
    let content: Vec<u8> = (0..600_000u32).map(|n| (n * 31 % 251) as u8).collect();
    let source = h.files.path().join("photo of ada.bin");
    std::fs::write(&source, &content).unwrap();

    assert_eq!(gridfs::list_gridfs_buckets(h.state(), connection(), db.clone()).await.unwrap(), Vec::<String>::new());
    let id = gridfs::upload_gridfs_file(h.state(), connection(), db.clone(), "photos".into(), source.to_string_lossy().into(), None)
        .await
        .unwrap();
    gridfs::upload_gridfs_file(h.state(), connection(), db.clone(), "photos".into(), source.to_string_lossy().into(), Some("notes.txt".into()))
        .await
        .unwrap();
    assert_eq!(gridfs::list_gridfs_buckets(h.state(), connection(), db.clone()).await.unwrap(), ["photos"]);
    assert!(h.count(&db, "photos.chunks").await >= 3);

    let list = |search: Option<&str>| {
        gridfs::list_gridfs_files(h.state(), connection(), db.clone(), "photos".into(), search.map(str::to_string), None, None)
    };
    let all = sent(list(None).await.unwrap());
    assert_eq!(all["total"], 2);
    let found = sent(list(Some("ADA")).await.unwrap());
    assert_eq!(found["files"].as_array().unwrap().len(), 1);
    assert_eq!((found["files"][0]["filename"].clone(), found["files"][0]["length"].clone()), (json!("photo of ada.bin"), json!(600_000.0)));
    assert_eq!(found["files"][0]["id"], id);
    // A search is text, not a regular expression: "(" alone would not even be one.
    assert_eq!(sent(list(Some("(")).await.unwrap())["total"], 0);
    assert_eq!(sent(list(Some("a.b")).await.unwrap())["total"], 1);

    let target = h.files.path().join("back.bin");
    let id_text = id.to_string();
    let written = gridfs::download_gridfs_file(h.state(), connection(), db.clone(), "photos".into(), id_text.clone(), target.to_string_lossy().into())
        .await
        .unwrap();
    assert_eq!(written, 600_000);
    assert_eq!(std::fs::read(&target).unwrap(), content);

    gridfs::rename_gridfs_file(h.state(), connection(), db.clone(), "photos".into(), id_text.clone(), "ada.bin".into()).await.unwrap();
    assert_eq!(sent(list(Some("ada.bin")).await.unwrap())["total"], 1);

    gridfs::delete_gridfs_file(h.state(), connection(), db.clone(), "photos".into(), id_text.clone()).await.unwrap();
    assert_eq!(sent(list(None).await.unwrap())["total"], 1);
    assert!(gridfs::download_gridfs_file(h.state(), connection(), db.clone(), "photos".into(), id_text.clone(), target.to_string_lossy().into())
        .await
        .is_err());

    environments::with_locks(&h.state(), |locks| locks.set_environment(CONNECTION, environments::Environment::Production)).unwrap();
    let refused = gridfs::upload_gridfs_file(h.state(), connection(), db.clone(), "photos".into(), source.to_string_lossy().into(), None)
        .await
        .unwrap_err();
    assert!(refused.contains("locked"), "{refused}");
}

#[tokio::test(flavor = "multi_thread")]
async fn validation_rules_are_checked_and_applied() {
    let h = Harness::start().await;
    let db = h.database("validated");
    let people = h.collection(&db, "people");
    people
        .insert_many([doc! { "_id": 1, "email": "a@x.io", "age": 30 }, doc! { "_id": 2, "age": "old" }, doc! { "_id": 3, "email": "c@x.io" }])
        .await
        .unwrap();

    macro_rules! read {
        () => {
            sent(validation::get_validation(h.state(), connection(), db.clone(), "people".to_string()).await.unwrap())
        };
    }
    assert_eq!(read!(), json!({ "validator": null, "level": "strict", "action": "error" }));

    let rules = r#"{"$jsonSchema":{"bsonType":"object","required":["email"],"properties":{"email":{"bsonType":"string"},"age":{"bsonType":["int","long"],"minimum":0}}}}"#;
    let check = sent(validation::check_validation(h.state(), connection(), db.clone(), "people".to_string(), rules.to_string()).await.unwrap());
    assert_eq!(check, json!({ "failing": 1, "total": 3, "examples": [{ "$numberInt": "2" }] }));
    assert!(validation::check_validation(h.state(), connection(), db.clone(), "people".to_string(), "{ nope".to_string()).await.is_err());

    validation::set_validation(h.state(), connection(), db.clone(), "people".to_string(), rules.to_string(), "moderate".into(), "error".into())
        .await
        .unwrap();
    let applied = read!();
    assert_eq!((applied["level"].clone(), applied["action"].clone()), (json!("moderate"), json!("error")));
    assert_eq!(applied["validator"]["$jsonSchema"]["required"], json!(["email"]));

    // The server now refuses a document without an email.
    assert!(people.insert_one(doc! { "_id": 4, "age": 5 }).await.is_err());
    people.insert_one(doc! { "_id": 5, "email": "e@x.io" }).await.unwrap();

    assert!(validation::set_validation(h.state(), connection(), db.clone(), "people".to_string(), rules.to_string(), "always".into(), "error".into()).await.is_err());

    // An empty validator removes the rules.
    validation::set_validation(h.state(), connection(), db.clone(), "people".to_string(), String::new(), "strict".into(), "error".into()).await.unwrap();
    assert_eq!(read!()["validator"], Value::Null);
    people.insert_one(doc! { "_id": 6 }).await.unwrap();

    environments::with_locks(&h.state(), |locks| locks.set_environment(CONNECTION, environments::Environment::Production)).unwrap();
    let refused = validation::set_validation(h.state(), connection(), db.clone(), "people".to_string(), rules.to_string(), "strict".into(), "error".into())
        .await
        .unwrap_err();
    assert!(refused.contains("locked"), "{refused}");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_profiler_records_slow_queries() {
    let h = Harness::start().await;
    let db = h.database("profiled");
    let orders = h.collection(&db, "orders");
    orders.insert_many((0..200).map(|n| doc! { "_id": n, "status": if n % 2 == 0 { "paid" } else { "new" } })).await.unwrap();

    let settings = sent(profiler::profiler_settings(h.state(), connection(), db.clone()).await.unwrap());
    assert_eq!(settings["level"], 0);

    // Everything slower than 0 ms: every operation.
    profiler::set_profiler(h.state(), connection(), db.clone(), 1, 0).await.unwrap();
    let settings = sent(profiler::profiler_settings(h.state(), connection(), db.clone()).await.unwrap());
    assert_eq!((settings["level"].clone(), settings["slowms"].clone()), (json!(1), json!(0)));

    for status in ["paid", "new"] {
        let mut cursor = orders.find(doc! { "status": status }).sort(doc! { "_id": -1 }).await.unwrap();
        while cursor.advance().await.unwrap() {}
    }
    orders.update_many(doc! { "status": "new" }, doc! { "$set": { "seen": true } }).await.unwrap();

    let operations = sent(profiler::profiled_operations(h.state(), connection(), db.clone(), None).await.unwrap());
    let finds: Vec<&Value> =
        operations.as_array().unwrap().iter().filter(|operation| operation["commandName"] == "find").collect();
    assert_eq!(finds.len(), 2);
    // Newest first, with the filter, the sort and the plan.
    assert_eq!(finds[0]["filter"], json!({ "status": "new" }));
    assert_eq!(finds[0]["sort"], json!({ "_id": { "$numberInt": "-1" } }));
    assert_eq!(finds[0]["planSummary"], "IXSCAN { _id: 1 }");
    assert_eq!(finds[0]["returned"], 100.0);
    let update = operations.as_array().unwrap().iter().find(|operation| operation["op"] == "update").unwrap();
    assert_eq!(update["filter"], json!({ "status": "new" }));
    // The reads of the profile itself, profiled like the rest, are not listed.
    let again = sent(profiler::profiled_operations(h.state(), connection(), db.clone(), None).await.unwrap());
    assert!(again.as_array().unwrap().iter().all(|operation| !operation["ns"].as_str().unwrap().ends_with(".system.profile")), "{again}");

    // A threshold leaves the quick ones out.
    let slow = sent(profiler::profiled_operations(h.state(), connection(), db.clone(), Some(100_000.0)).await.unwrap());
    assert_eq!(slow, json!([]));

    assert!(profiler::set_profiler(h.state(), connection(), db.clone(), 3, 0).await.is_err());
    profiler::set_profiler(h.state(), connection(), db.clone(), 0, 100).await.unwrap();

    // A locked production connection doesn't change how the server works.
    environments::with_locks(&h.state(), |locks| locks.set_environment(CONNECTION, environments::Environment::Production)).unwrap();
    let refused = profiler::set_profiler(h.state(), connection(), db.clone(), 1, 50).await.unwrap_err();
    assert!(refused.contains("locked"), "{refused}");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_server_counters_show_what_was_done() {
    let h = Harness::start().await;
    let db = h.database("metrics");
    let before = sent(performance::server_metrics(h.state(), connection()).await.unwrap());

    let orders = h.collection(&db, "orders");
    orders.insert_many((0..25).map(|n| doc! { "_id": n })).await.unwrap();
    for n in 0..5 {
        orders.find_one(doc! { "_id": n }).await.unwrap();
    }
    let after = sent(performance::server_metrics(h.state(), connection()).await.unwrap());

    let grew = |section: &str, key: &str| after[section][key].as_f64().unwrap() - before[section][key].as_f64().unwrap();
    assert!(grew("opcounters", "insert") >= 25.0);
    assert!(grew("opcounters", "query") >= 5.0);
    assert!(after["at"].as_i64().unwrap() >= before["at"].as_i64().unwrap());
    assert!(after["connections"].as_f64().unwrap() >= 1.0);
    assert!(after["bytesIn"].as_f64().unwrap() > before["bytesIn"].as_f64().unwrap());
    assert!(after["residentMemory"].as_f64().unwrap() > 0.0, "{after}");
    assert!(after["virtualMemory"].as_f64().unwrap() > 0.0, "{after}");

    // top shows the collection, and none of the server's own.
    let namespaces = after["namespaces"].as_array().unwrap();
    let entry = namespaces.iter().find(|entry| entry["ns"] == format!("{db}.orders")).unwrap();
    assert!(entry["count"].as_f64().unwrap() >= 6.0);
    assert!(namespaces.iter().all(|entry| !entry["ns"].as_str().unwrap().starts_with("admin.")));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_query_history_is_kept_in_a_file() {
    let h = Harness::start().await;
    let list = || query_history::list_query_history(h.handle()).unwrap();
    assert_eq!(list(), Vec::<Value>::new());

    for (id, key) in [("1", "a"), ("2", "b"), ("3", "a")] {
        query_history::record_query(h.handle(), h.state(), json!({ "id": id, "key": key, "text": "x" })).unwrap();
    }
    assert_eq!(list().iter().map(|entry| entry["id"].clone()).collect::<Vec<_>>(), [json!("3"), json!("2")]);
    assert!(query_history::record_query(h.handle(), h.state(), json!("not an entry")).is_err());

    query_history::remove_query(h.handle(), h.state(), "3".to_string()).unwrap();
    assert_eq!(list().len(), 1);
    query_history::clear_query_history(h.handle(), h.state()).unwrap();
    assert!(list().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_collection_schema_is_read_from_its_documents() {
    let h = Harness::start().await;
    let db = h.database("schema");
    h.collection(&db, "people")
        .insert_many((0..50).map(|n| {
            let mut person = doc! { "_id": n, "name": format!("person {n}"), "age": 20 + n, "address": { "city": if n % 2 == 0 { "Rome" } else { "Milan" } } };
            if n % 5 == 0 {
                person.insert("tags", vec!["vip"]);
                person.insert("age", format!("{}", 20 + n));
            }
            person
        }))
        .await
        .unwrap();

    let analyze = |filter: Option<&str>, sample: Option<i64>| {
        schema::analyze_schema(h.state(), connection(), db.clone(), "people".to_string(), filter.map(str::to_string), sample)
    };
    let field = |schema: &Value, path: &str| schema["fields"].as_array().unwrap().iter().find(|field| field["path"] == path).cloned().unwrap();

    let whole = sent(analyze(None, None).await.unwrap());
    assert_eq!((whole["documents"].clone(), whole["sampled"].clone()), (json!(50), json!(false)));
    assert_eq!(field(&whole, "age")["types"], json!([["int", 40], ["string", 10]]));
    assert_eq!(field(&whole, "tags")["documents"], 10);
    assert_eq!(field(&whole, "address.city")["depth"], 1);
    assert_eq!(field(&whole, "address.city")["documents"], 50);

    let sampled = sent(analyze(None, Some(10)).await.unwrap());
    assert_eq!((sampled["documents"].clone(), sampled["sampled"].clone()), (json!(10), json!(true)));

    let filtered = sent(analyze(Some(r#"{"address.city": "Rome"}"#), None).await.unwrap());
    assert_eq!(filtered["documents"], 25);
    assert_eq!(field(&filtered, "address.city")["examples"], json!(["Rome"]));

    assert!(analyze(Some("{ nope"), None).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn every_change_is_kept_and_can_be_undone_while_nothing_changed_it_again() {
    let h = Harness::start().await;
    let db = h.database("undo");
    let orders = || "orders".to_string();
    let change = |name: &str| Some(name.to_string());

    let inserted = documents::insert_document(
        h.handle(),
        h.state(),
        connection(),
        db.clone(),
        orders(),
        json!({"status": "new", "total": {"$numberLong": "10"}, "tags": ["a", "b"]}).to_string(),
        change("insert"),
    )
    .await
    .unwrap();
    let id = inserted["_id"].to_string();
    let original = h.all(&db, "orders").await;

    let update = |path: &str, expected: Value, value: Value, name: &str| {
        documents::update_field(
            h.handle(),
            h.state(),
            connection(),
            db.clone(),
            orders(),
            id.clone(),
            path.to_string(),
            expected.to_string(),
            value.to_string(),
            change(name),
        )
    };
    let undo = |name: &str| history::undo_change(h.handle(), h.state(), name.to_string());
    let listed = || sent(history::list_changes(h.handle(), h.state(), connection(), db.clone(), orders(), 50).unwrap());

    update("status", json!("new"), json!("paid"), "status").await.unwrap();
    update("tags", json!(["a", "b"]), json!(["b"]), "tags").await.unwrap();
    documents::add_field(
        h.handle(),
        h.state(),
        connection(),
        db.clone(),
        orders(),
        id.clone(),
        "note".to_string(),
        json!("x").to_string(),
        change("note"),
    )
    .await
    .unwrap();
    documents::remove_field(
        h.handle(),
        h.state(),
        connection(),
        db.clone(),
        orders(),
        id.clone(),
        "total".to_string(),
        json!({"$numberLong": "10"}).to_string(),
        change("total"),
    )
    .await
    .unwrap();

    // Kept newest first, with what was there before and after.
    let history = listed();
    let ids: Vec<&str> = history.as_array().unwrap().iter().map(|change| change["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["total", "note", "tags", "status", "insert"]);
    assert_eq!(history[3]["kind"], "setValue");
    assert_eq!(history[3]["path"], "status");
    assert_eq!((&history[3]["before"], &history[3]["after"]), (&json!("new"), &json!("paid")));
    assert_eq!(history[0]["before"], json!({"$numberLong": "10"}));
    assert_eq!(history[0]["undoneAt"], Value::Null);

    // An undo puts back exactly what was there, type included.
    undo("total").await.unwrap();
    assert_eq!(h.all(&db, "orders").await[0].get("total"), Some(&Bson::Int64(10)));
    assert!(listed()[0]["undoneAt"].is_i64());
    assert!(undo("total").await.unwrap_err().contains("already undone"));

    undo("note").await.unwrap();
    undo("tags").await.unwrap();

    // Not over a later change: someone else set the status again.
    h.collection(&db, "orders").update_one(doc! {}, doc! { "$set": { "status": "shipped" } }).await.unwrap();
    assert!(undo("status").await.unwrap_err().contains("changed again"));
    h.collection(&db, "orders").update_one(doc! {}, doc! { "$set": { "status": "paid" } }).await.unwrap();
    undo("status").await.unwrap();

    assert_eq!(h.all(&db, "orders").await, original);

    // A whole document replaced, deleted, then both put back.
    let replaced = documents::replace_document(
        h.handle(),
        h.state(),
        connection(),
        db.clone(),
        orders(),
        inserted.to_string(),
        json!({"_id": inserted["_id"], "status": "rewritten"}).to_string(),
        change("replace"),
    )
    .await
    .unwrap();
    documents::delete_document(h.handle(), h.state(), connection(), db.clone(), orders(), id.clone(), change("delete"))
        .await
        .unwrap();
    assert_eq!(h.count(&db, "orders").await, 0);

    undo("delete").await.unwrap();
    assert_eq!(h.all(&db, "orders").await, [document(replaced)]);
    undo("replace").await.unwrap();
    assert_eq!(h.all(&db, "orders").await, original);

    // An insert is undone only while the document is still as inserted.
    h.collection(&db, "orders").update_one(doc! {}, doc! { "$set": { "touched": true } }).await.unwrap();
    assert!(undo("insert").await.unwrap_err().contains("changed again"));
    h.collection(&db, "orders").update_one(doc! {}, doc! { "$unset": { "touched": "" } }).await.unwrap();
    undo("insert").await.unwrap();
    assert_eq!(h.count(&db, "orders").await, 0);

    assert!(undo("unknown").await.unwrap_err().contains("no longer"));

    // An undone change is made again, of every kind, while nothing changed what the undo put back.
    let redo = |name: &str| history::redo_change(h.handle(), h.state(), name.to_string());
    redo("insert").await.unwrap();
    redo("status").await.unwrap();
    redo("tags").await.unwrap();
    redo("note").await.unwrap();
    redo("total").await.unwrap();
    let redone = h.all(&db, "orders").await;
    assert_eq!(redone.len(), 1);
    assert_eq!(redone[0].get_str("status").unwrap(), "paid");
    assert_eq!(redone[0].get_str("note").unwrap(), "x");
    assert!(!redone[0].contains_key("total"));
    let total = listed().as_array().unwrap().iter().find(|change| change["id"] == "total").cloned().unwrap();
    assert!(total["undoneAt"].is_null());
    assert!(redo("total").await.unwrap_err().contains("wasn't undone"));

    // Not over a change made after the undo.
    undo("note").await.unwrap();
    h.collection(&db, "orders").update_one(doc! {}, doc! { "$set": { "note": "someone" } }).await.unwrap();
    assert!(redo("note").await.unwrap_err().contains("after the change was undone"));

    // The document's history holds every change made to it, with each undo and redo in order.
    let past = sent(
        history::document_history(h.handle(), h.state(), connection(), db.clone(), orders(), inserted["_id"].clone()).unwrap(),
    );
    let made: Vec<&str> = past["changes"].as_array().unwrap().iter().map(|change| change["id"].as_str().unwrap()).collect();
    assert_eq!(made.first(), Some(&"insert"));
    assert!(["status", "tags", "note", "total"].iter().all(|name| made.contains(name)));
    let reversals = past["reversals"].as_array().unwrap();
    assert!(reversals.iter().any(|reversal| reversal["changeId"] == "note" && reversal["redo"] == true));
    assert_eq!(reversals.last().unwrap()["changeId"], "note");
    assert_eq!(reversals.last().unwrap()["redo"], false);
    assert_eq!(past["observed"], json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_document_edited_in_place_saves_its_changes_at_once_and_keeps_changes_made_elsewhere() {
    let h = Harness::start().await;
    let db = h.database("edit_document");
    let orders = || "orders".to_string();

    let inserted = documents::insert_document(
        h.handle(),
        h.state(),
        connection(),
        db.clone(),
        orders(),
        json!({"name": "Ada", "age": {"$numberInt": "36"}, "city": "Rome", "note": "x"}).to_string(),
        None,
    )
    .await
    .unwrap();
    let original = h.all(&db, "orders").await;

    let save = |expected: &Value, edited: Value, change: &str| {
        documents::update_document(
            h.handle(),
            h.state(),
            connection(),
            db.clone(),
            orders(),
            expected.to_string(),
            edited.to_string(),
            Some(change.to_string()),
        )
    };

    // Someone else changes a field this edit doesn't touch, and adds one.
    h.collection(&db, "orders").update_one(doc! {}, doc! { "$set": { "city": "Milan", "extra": true } }).await.unwrap();
    let before_save = h.all(&db, "orders").await;

    // Renamed in place, changed, removed and added at once; the untouched field keeps the other change.
    let edited = json!({"_id": inserted["_id"], "fullName": "Ada", "age": {"$numberInt": "37"}, "city": "Rome", "tags": ["a"]});
    let updated = save(&inserted, edited, "edit").await.unwrap();
    let stored = &h.all(&db, "orders").await[0];
    assert_eq!(stored.keys().cloned().collect::<Vec<_>>(), ["_id", "fullName", "age", "city", "tags", "extra"]);
    assert_eq!(stored.get("age"), Some(&Bson::Int32(37)));
    assert_eq!(stored.get_str("city").unwrap(), "Milan");
    assert!(stored.get("note").is_none());
    assert_eq!(updated["city"], json!("Milan"));

    // Refused when a changed field was changed elsewhere since it was read.
    let stale = json!({"_id": inserted["_id"], "fullName": "Ada", "age": {"$numberInt": "40"}, "city": "Milan", "tags": ["a"], "extra": true});
    h.collection(&db, "orders").update_one(doc! {}, doc! { "$set": { "age": 38 } }).await.unwrap();
    assert!(save(&updated, stale, "stale").await.unwrap_err().contains("changed elsewhere"));

    // Kept in the history as an edit of the document, undone while nothing else changed it.
    h.collection(&db, "orders").update_one(doc! {}, doc! { "$set": { "age": 37 } }).await.unwrap();
    history::undo_change(h.handle(), h.state(), "edit".to_string()).await.unwrap();
    assert_eq!(h.all(&db, "orders").await, before_save);
    assert_ne!(before_save, original);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_field_is_renamed_in_its_place_and_the_rename_can_be_undone() {
    let h = Harness::start().await;
    let db = h.database("rename");
    let orders = || "orders".to_string();

    let inserted = documents::insert_document(
        h.handle(),
        h.state(),
        connection(),
        db.clone(),
        orders(),
        json!({"name": "Ada", "customer": {"mail": "a@b.c", "city": "Rome"}, "items": [{"sku": "x"}], "total": 3}).to_string(),
        None,
    )
    .await
    .unwrap();
    let id = inserted["_id"].to_string();
    let original = h.all(&db, "orders").await;

    let rename = |path: &str, name: &str, expected: Value, change: &str| {
        documents::rename_field(
            h.handle(),
            h.state(),
            connection(),
            db.clone(),
            orders(),
            id.clone(),
            path.to_string(),
            name.to_string(),
            expected.to_string(),
            Some(change.to_string()),
        )
    };
    let keys = |document: &Document| document.keys().cloned().collect::<Vec<_>>();

    // Top level and nested, each keeping its place among the fields.
    rename("name", "fullName", json!("Ada"), "top").await.unwrap();
    let updated = rename("customer.mail", "email", json!("a@b.c"), "nested").await.unwrap();
    assert_eq!(updated["customer"], json!({"email": "a@b.c", "city": "Rome"}));
    let stored = &h.all(&db, "orders").await[0];
    assert_eq!(keys(stored), ["_id", "fullName", "customer", "items", "total"]);
    assert_eq!(keys(stored.get_document("customer").unwrap()), ["email", "city"]);
    assert_eq!(stored.get("total"), Some(&Bson::Int32(3)));

    // Not onto a name already there, not over a value changed since, not inside an array.
    assert!(rename("total", "fullName", json!(3), "taken").await.unwrap_err().contains("already there"));
    assert!(rename("total", "sum", json!(4), "stale").await.unwrap_err().contains("changed"));
    assert!(rename("items.0.sku", "code", json!("x"), "array").await.is_err());
    assert_eq!(h.all(&db, "orders").await[0].get_array("items").unwrap(), &vec![Bson::Document(doc! { "sku": "x" })]);

    // Kept in the history with where the field went, and undone back into its place.
    let history = sent(history::list_changes(h.handle(), h.state(), connection(), db.clone(), orders(), 10).unwrap());
    assert_eq!(history[0]["kind"], "renameField");
    assert_eq!((&history[0]["path"], &history[0]["to"]), (&json!("customer.mail"), &json!("customer.email")));

    history::undo_change(h.handle(), h.state(), "nested".to_string()).await.unwrap();
    history::undo_change(h.handle(), h.state(), "top".to_string()).await.unwrap();
    assert_eq!(h.all(&db, "orders").await, original);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_production_connection_writes_nothing_until_unlocked() {
    let h = Harness::start().await;
    let db = h.database("production");
    h.insert_numbered(&db, "orders", 3).await;

    environments::with_locks(&h.state(), |locks| locks.set_environment(CONNECTION, environments::Environment::Production)).unwrap();

    let insert = || {
        documents::insert_document(h.handle(), h.state(), connection(), db.clone(), "orders".to_string(), r#"{"x": 1}"#.to_string(), None)
    };
    fn locked<T>(result: Result<T, String>) -> bool {
        result.is_err_and(|error| error.contains("locked"))
    }

    // Reading goes on as usual; every kind of write is refused before it reaches the server.
    assert_eq!(
        sent(documents::find_documents(h.state(), connection(), db.clone(), "orders".to_string(), None, None, 0, 10).await.unwrap())["total"],
        3
    );
    assert!(locked(insert().await));
    assert!(locked(collections::drop_collection(h.handle(), h.state(), connection(), db.clone(), "orders".to_string()).await));
    assert!(locked(
        collections::rename_collection(h.handle(), h.state(), connection(), db.clone(), "orders".to_string(), "sales".to_string())
            .await
    ));
    assert!(locked(databases::drop_database(h.handle(), h.state(), connection(), db.clone()).await));
    assert!(locked(
        users::create_user(h.state(), connection(), db.clone(), "x".to_string(), "pw".to_string(), received(json!([]))).await
    ));
    assert_eq!(h.count(&db, "orders").await, 3);

    environments::set_writes_unlocked(h.state(), connection(), true).unwrap();
    insert().await.unwrap();
    assert_eq!(h.count(&db, "orders").await, 4);

    environments::set_writes_unlocked(h.state(), connection(), false).unwrap();
    assert!(locked(insert().await));
}

// A failure that carries a duplicate arrives as JSON; any other as its message alone.
fn failure(error: String) -> (String, Value) {
    match serde_json::from_str::<Value>(&error) {
        Ok(read) if read.is_object() => (read["message"].as_str().unwrap_or_default().to_string(), read["duplicate"].clone()),
        _ => (error, Value::Null),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn errors_are_explained_and_a_duplicate_says_who_holds_the_value() {
    let h = Harness::start().await;
    let db = h.database("errors");
    let people = || "people".to_string();
    let collection = h.collection(&db, "people");

    collection.insert_many([doc! { "_id": 1, "email": "ada@example.com", "city": "Torino" }, doc! { "_id": 2, "email": "bob@example.com", "city": "Torino" }]).await.unwrap();
    indexes::create_index(h.state(), connection(), db.clone(), people(), received(json!({"keys": [{"field": "email", "kind": "asc"}], "unique": true})))
        .await
        .unwrap();

    let ada = json!({"email": "ada@example.com"});

    // Inserting, setting a value and replacing a document all run into Ada's email.
    let inserted = documents::insert_document(h.handle(), h.state(), connection(), db.clone(), people(), json!({"email": "ada@example.com"}).to_string(), None).await;
    let (message, duplicate) = failure(inserted.unwrap_err());
    assert!(message.starts_with("Failed to insert the document: Another document already has email: \"ada@example.com\""), "{message}");
    assert!(message.ends_with("(MongoDB error 11000)"), "{message}");
    assert_eq!((&duplicate["index"], &duplicate["values"], &duplicate["holder"]), (&json!("email_1"), &ada, &json!({"$numberInt": "1"})));

    let updated = documents::update_field(
        h.handle(), h.state(), connection(), db.clone(), people(),
        json!({"$numberInt": "2"}).to_string(), "email".to_string(), json!("bob@example.com").to_string(), json!("ada@example.com").to_string(), None,
    )
    .await;
    let (message, duplicate) = failure(updated.unwrap_err());
    assert!(message.starts_with("Failed to save the value: Another document"), "{message}");
    assert_eq!((&duplicate["values"], &duplicate["holder"]), (&ada, &json!({"$numberInt": "1"})));

    let bob = json!({"_id": {"$numberInt": "2"}, "email": "bob@example.com", "city": "Torino"});
    let replaced = documents::replace_document(
        h.handle(), h.state(), connection(), db.clone(), people(),
        bob.to_string(), json!({"_id": {"$numberInt": "2"}, "email": "ada@example.com"}).to_string(), None,
    )
    .await;
    assert_eq!(failure(replaced.unwrap_err()).1["holder"], json!({"$numberInt": "1"}));

    // Nothing was written.
    assert_eq!(h.count(&db, "people").await, 2);
    assert_eq!(h.all(&db, "people").await[1].get_str("email").ok(), Some("bob@example.com"));

    // A unique index that can't be built says which values repeat, and how often.
    let unique_city = indexes::create_index(h.state(), connection(), db.clone(), people(), received(json!({"keys": [{"field": "city", "kind": "asc"}], "unique": true}))).await;
    let (message, duplicate) = failure(unique_city.unwrap_err());
    assert!(message.contains("2 documents already share the same city"), "{message}");
    assert_eq!((&duplicate["values"], &duplicate["count"]), (&json!({"city": "Torino"}), &json!(2)));

    // Documents without the field are not sharing a value: a unique index counts each of them as null.
    h.collection(&db, "flags")
        .insert_many([doc! { "boolValue": true }, doc! { "other": 1 }, doc! { "other": 2 }, doc! { "other": 3 }])
        .await
        .unwrap();
    let flag = |extra: Value| {
        let mut index = json!({"keys": [{"field": "boolValue", "kind": "asc"}], "unique": true});
        index.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        indexes::create_index(h.state(), connection(), db.clone(), "flags".to_string(), received(index))
    };

    let (message, duplicate) = failure(flag(json!({})).await.unwrap_err());
    assert!(message.contains("3 documents have no boolValue (or have it null)"), "{message}");
    assert!(message.contains("Make the index sparse, or partial"), "{message}");
    assert_eq!((&duplicate["values"], &duplicate["count"]), (&json!({"boolValue": null}), &json!(3)));

    // As the message says, a sparse unique index leaves them out.
    flag(json!({"sparse": true})).await.unwrap();

    // A write that would leave a second document without a uniquely indexed field says so too.
    indexes::create_index(h.state(), connection(), db.clone(), people(), received(json!({"keys": [{"field": "code", "kind": "asc"}], "unique": true, "name": "code_unique"})))
        .await
        .unwrap_err();
    h.collection(&db, "people").update_one(doc! { "_id": 2 }, doc! { "$set": { "code": "B" } }).await.unwrap();
    indexes::create_index(h.state(), connection(), db.clone(), people(), received(json!({"keys": [{"field": "code", "kind": "asc"}], "unique": true, "name": "code_unique"})))
        .await
        .unwrap();
    let removed = documents::remove_field(
        h.handle(), h.state(), connection(), db.clone(), people(),
        json!({"$numberInt": "2"}).to_string(), "code".to_string(), json!("B").to_string(), None,
    )
    .await;
    let (message, duplicate) = failure(removed.unwrap_err());
    assert!(message.contains("Another document also has no value for code"), "{message}");
    assert_eq!((&duplicate["values"], &duplicate["holder"]), (&json!({"code": null}), &json!({"$numberInt": "1"})));

    // A validator names the fields it found wrong.
    h.client
        .database(&db)
        .run_command(doc! { "create": "checked", "validator": { "$jsonSchema": { "required": ["email"], "properties": { "age": { "bsonType": "int" } } } } })
        .await
        .unwrap();
    let invalid = documents::insert_document(h.handle(), h.state(), connection(), db.clone(), "checked".to_string(), json!({"age": "old"}).to_string(), None).await;
    let (message, duplicate) = failure(invalid.unwrap_err());
    assert!(message.contains("validation rules reject this document. Check: age, email (missing)."), "{message}");
    assert_eq!(duplicate, Value::Null);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bulk_change_previews_applies_and_undoes() {
    let h = Harness::start().await;
    let db = h.database("bulk");
    let orders = || "orders".to_string();

    h.collection(&db, "orders")
        .insert_many([
            doc! { "_id": 1, "status": "old", "total": "10", "name": "Ada" },
            doc! { "_id": 2, "status": "old", "total": "abc", "fullName": "Kept" },
            doc! { "_id": 3, "status": "old", "total": "7.5", "name": "Grace" },
            doc! { "_id": 4, "status": "new", "total": "99", "name": "Bob" },
        ])
        .await
        .unwrap();
    let original = h.all(&db, "orders").await;
    let old = || Some(r#"{"status": "old"}"#.to_string());

    let preview = |filter: Option<String>, action: Value| {
        bulk::preview_bulk_change(h.state(), connection(), db.clone(), orders(), filter, received(action))
    };
    let apply = |filter: Option<String>, action: Value, change: &str| {
        bulk::bulk_change(h.handle(), h.state(), connection(), db.clone(), orders(), filter, received(action), Some(change.to_string()))
    };
    let undo = |change: &str| history::undo_change(h.handle(), h.state(), change.to_string());

    // The preview counts the documents and shows the first ones before and after, nothing written.
    let set = json!({"kind": "setValue", "path": "status", "value": "\"archived\""});
    // The four statuses exist, so the default of leaving documents without the field alone changes nothing here.
    let shown = sent(preview(old(), set.clone()).await.unwrap());
    assert_eq!(shown["matched"], 3);
    assert_eq!(shown["undoable"], true);
    assert_eq!(shown["samples"][0]["before"], json!({"_id": {"$numberInt": "1"}, "status": "old"}));
    assert_eq!(shown["samples"][0]["after"], json!({"_id": {"$numberInt": "1"}, "status": "archived"}));
    assert_eq!(h.all(&db, "orders").await, original);

    let done = sent(apply(old(), set, "set").await.unwrap());
    assert_eq!((&done["matched"], &done["modified"]), (&json!(3), &json!(3)));
    assert_eq!(h.count(&db, "orders").await, 4);
    assert_eq!(h.collection(&db, "orders").count_documents(doc! { "status": "archived" }).await.unwrap(), 3);
    assert_eq!(h.all(&db, "orders").await[3].get_str("status").ok(), Some("new"), "outside the filter, untouched");

    // A Set leaves documents without the field alone, unless asked to add it to them.
    let flag = |add: bool| json!({"kind": "setValue", "path": "flag", "value": "true", "addMissing": add});
    h.collection(&db, "orders").update_one(doc! { "_id": 4 }, doc! { "$set": { "flag": false } }).await.unwrap();

    let leave = sent(preview(None, flag(false)).await.unwrap());
    assert_eq!((&leave["matched"], &leave["missing"]), (&json!(1), &json!(3)));
    apply(None, flag(false), "flag-existing").await.unwrap();
    assert_eq!(h.collection(&db, "orders").count_documents(doc! { "flag": { "$exists": true } }).await.unwrap(), 1);

    let add = sent(preview(None, flag(true)).await.unwrap());
    assert_eq!((&add["matched"], &add["missing"]), (&json!(4), &json!(3)));
    apply(None, flag(true), "flag-all").await.unwrap();
    assert_eq!(h.collection(&db, "orders").count_documents(doc! { "flag": true }).await.unwrap(), 4);

    undo("flag-all").await.unwrap();
    undo("flag-existing").await.unwrap();
    h.collection(&db, "orders").update_one(doc! { "_id": 4 }, doc! { "$unset": { "flag": "" } }).await.unwrap();

    // A conversion says beforehand which values can't be converted, and leaves them as they are.
    let convert = json!({"kind": "convertType", "path": "total", "to": "double"});
    assert_eq!(sent(preview(None, convert.clone()).await.unwrap())["notConverted"], 1);
    apply(None, convert, "convert").await.unwrap();
    let totals: Vec<Bson> = h.all(&db, "orders").await.iter().map(|document| document.get("total").unwrap().clone()).collect();
    assert_eq!(totals, [Bson::Double(10.0), Bson::String("abc".into()), Bson::Double(7.5), Bson::Double(99.0)]);
    // Converting again concerns only the value still of another type: the doubles would stay as they are.
    let again = sent(preview(None, json!({"kind": "convertType", "path": "total", "to": "double"})).await.unwrap());
    assert_eq!((&again["matched"], &again["notConverted"]), (&json!(1), &json!(1)));

    // A rename moves the field where it is, and leaves a document without it as it was.
    apply(None, json!({"kind": "renameField", "path": "name", "to": "fullName"}), "rename").await.unwrap();
    let names: Vec<String> = h.all(&db, "orders").await.iter().map(|document| document.get_str("fullName").unwrap().to_string()).collect();
    assert_eq!(names, ["Ada", "Kept", "Grace", "Bob"]);
    assert_eq!(h.collection(&db, "orders").count_documents(doc! { "name": { "$exists": true } }).await.unwrap(), 0);

    apply(Some(r#"{"_id": 4}"#.to_string()), json!({"kind": "removeField", "path": "fullName"}), "remove").await.unwrap();
    assert!(!h.all(&db, "orders").await[3].contains_key("fullName"));

    // Undone newest first, everything comes back as it was, types included.
    for change in ["remove", "rename", "convert", "set"] {
        let undone = sent(undo(change).await.unwrap());
        assert_eq!(undone["note"], Value::Null, "{change}");
    }
    assert_eq!(h.all(&db, "orders").await, original);

    // A document changed again since the change is left alone, and the undo says so.
    apply(old(), json!({"kind": "setValue", "path": "status", "value": "\"archived\""}), "again").await.unwrap();
    h.collection(&db, "orders").update_one(doc! { "_id": 2 }, doc! { "$set": { "status": "touched" } }).await.unwrap();
    let partial = sent(undo("again").await.unwrap());
    assert!(partial["note"].as_str().unwrap().starts_with("Put back 2 documents. 1 had been changed again since"));
    assert_eq!(h.all(&db, "orders").await[1].get_str("status").ok(), Some("touched"));
    assert_eq!(h.all(&db, "orders").await[0].get_str("status").ok(), Some("old"));

    // The history names what was done.
    let listed = sent(history::list_changes(h.handle(), h.state(), connection(), db.clone(), orders(), 10).unwrap());
    assert_eq!(listed[0]["path"], "Set status in 3 documents");
    assert_eq!(listed[0]["kind"], "bulkChange");

    assert!(apply(None, json!({"kind": "setValue", "path": "_id", "value": "1"}), "id").await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn references_are_followed_both_ways() {
    let h = Harness::start().await;
    let db = h.database("references");
    let ada = mongodb::bson::oid::ObjectId::new();
    let grace = mongodb::bson::oid::ObjectId::new();

    h.collection(&db, "customers").insert_many([doc! { "_id": ada, "name": "Ada" }, doc! { "_id": grace, "name": "Grace" }]).await.unwrap();
    h.collection(&db, "orders")
        .insert_many([
            doc! { "_id": 1, "customerId": ada, "lines": [{ "giftFor": grace }] },
            doc! { "_id": 2, "customerId": ada },
            doc! { "_id": 3, "customerId": grace },
        ])
        .await
        .unwrap();
    h.collection(&db, "notes").insert_one(doc! { "_id": 1, "about": [ada], "text": "vip" }).await.unwrap();
    h.client.database(&db).run_command(doc! { "create": "recent", "viewOn": "orders", "pipeline": [] }).await.unwrap();

    let ejson = |id: mongodb::bson::oid::ObjectId| Bson::ObjectId(id).into_canonical_extjson().to_string();

    // Forward: the collection holding the _id, whatever the field is called.
    let found = references::find_referenced(h.state(), connection(), db.clone(), ejson(ada), "customerId".to_string()).await.unwrap();
    assert_eq!(found, ["customers"]);
    let nowhere = mongodb::bson::oid::ObjectId::new();
    assert!(references::find_referenced(h.state(), connection(), db.clone(), ejson(nowhere), "x".to_string()).await.unwrap().is_empty());

    // Backward: every field holding the _id, in nested documents and arrays too, with counts; views are skipped.
    let referrers = sent(references::find_referrers(h.state(), connection(), db.clone(), "customers".to_string(), ejson(ada)).await.unwrap());
    assert_eq!(
        referrers["referrers"],
        json!([
            {"collection": "notes", "field": "about", "count": 1},
            {"collection": "orders", "field": "customerId", "count": 2},
        ])
    );
    assert_eq!((&referrers["collections"], &referrers["stoppedEarly"]), (&json!(3), &json!(false)));

    let to_grace = sent(references::find_referrers(h.state(), connection(), db.clone(), "customers".to_string(), ejson(grace)).await.unwrap());
    assert_eq!(
        to_grace["referrers"],
        json!([
            {"collection": "orders", "field": "customerId", "count": 1},
            {"collection": "orders", "field": "lines.giftFor", "count": 1},
        ])
    );
}

// ---------------------------------------------------------------------------------------------
// Indexes, collections, statistics

#[tokio::test(flavor = "multi_thread")]
async fn indexes_are_created_listed_and_dropped() {
    let h = Harness::start().await;
    let db = h.database("indexes");
    let people = || "people".to_string();

    h.collection(&db, "people").insert_one(doc! { "email": "ada@example.com" }).await.unwrap();

    let create = |index: Value| indexes::create_index(h.state(), connection(), db.clone(), people(), received(index));
    let stored = h.collection(&db, "people");
    let another_ada = || stored.insert_one(doc! { "email": "ada@example.com" });

    let unique = create(json!({"keys": [{"field": "email", "kind": "asc"}], "unique": true})).await.unwrap();
    assert_eq!(unique, "email_1");
    assert!(another_ada().await.is_err(), "the unique index should refuse a second ada");

    create(json!({"keys": [{"field": "seenAt", "kind": "desc"}], "name": "expiry", "ttlSeconds": 3600})).await.unwrap();
    create(json!({
        "keys": [{"field": "city", "kind": "asc"}, {"field": "age", "kind": "desc"}],
        "partialFilter": r#"{"age": {"$gte": 18}}"#,
    }))
    .await
    .unwrap();
    create(json!({"keys": [{"field": "nickname", "kind": "asc"}], "sparse": true})).await.unwrap();

    // The server takes a partial filter or sparse, not both.
    let both = json!({"keys": [{"field": "phone", "kind": "asc"}], "sparse": true, "partialFilter": r#"{"age": 1}"#});
    assert!(create(both).await.is_err());

    // The same definition under another name is the server's to refuse.
    assert!(create(json!({"keys": [{"field": "email", "kind": "asc"}], "unique": true, "name": "again"})).await.is_err());

    let listed = sent(indexes::list_indexes(h.state(), connection(), db.clone(), people()).await.unwrap());
    let by_name = |name: &str| {
        listed.as_array().unwrap().iter().find(|index| index["name"] == name).unwrap_or_else(|| panic!("no index {name}"))
    };

    assert_eq!(listed.as_array().unwrap().len(), 5);
    assert_eq!(by_name("email_1")["unique"], true);
    assert_eq!(by_name("expiry")["ttlSeconds"], 3600);
    assert_eq!(by_name("expiry")["keys"], json!([{"field": "seenAt", "kind": "desc"}]));
    assert_eq!(by_name("nickname_1")["sparse"], true);
    assert_eq!(by_name("city_1_age_-1")["sparse"], false);
    assert_eq!(by_name("city_1_age_-1")["partialFilter"]["age"]["$gte"], json!({"$numberInt": "18"}));

    indexes::drop_index(h.state(), connection(), db.clone(), people(), "email_1".to_string()).await.unwrap();
    another_ada().await.expect("nothing refuses a second ada once the index is gone");

    assert!(indexes::drop_index(h.state(), connection(), db.clone(), people(), "_id_".to_string()).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn collections_are_created_measured_and_dropped() {
    let h = Harness::start().await;
    let db = h.database("collections");

    let create = |collection: Value| collections::create_collection(h.state(), connection(), db.clone(), received(collection));

    create(json!({"name": "orders"})).await.unwrap();
    create(json!({"name": "log", "capped": {"sizeBytes": 1_048_576, "maxDocuments": 10}})).await.unwrap();
    assert!(create(json!({"name": "orders"})).await.unwrap_err().contains("already exists"));

    h.insert_numbered(&db, "orders", 40).await;
    h.insert_numbered(&db, "log", 25).await;
    h.client
        .database(&db)
        .run_command(doc! { "create": "big", "viewOn": "orders", "pipeline": [{ "$match": { "number": { "$gt": 30 } } }] })
        .await
        .unwrap();

    // A capped collection keeps only its newest documents.
    let log = sent(stats::collection_stats(h.state(), connection(), db.clone(), "log".to_string()).await.unwrap());
    assert_eq!(log["capped"], true);
    assert_eq!(log["documents"], 10.0);
    assert_eq!(log["maxDocuments"], 10.0);
    assert_eq!(log["maxSize"], 1_048_576.0);

    let orders = sent(stats::collection_stats(h.state(), connection(), db.clone(), "orders".to_string()).await.unwrap());
    assert_eq!(orders["capped"], false);
    assert_eq!(orders["documents"], 40.0);
    assert_eq!(orders["indexCount"], 1.0);
    assert!(orders["dataSize"].as_f64().unwrap() > 0.0);
    assert!(orders["averageDocumentSize"].as_f64().unwrap() > 0.0);

    let database = sent(stats::database_stats(h.state(), connection(), db.clone()).await.unwrap());
    let row = |name: &str| database["breakdown"].as_array().unwrap().iter().find(|row| row["name"] == name).unwrap();

    // The view's definition lives in a collection of the server's own, which is not one of the user's.
    assert_eq!(database["collections"], 2.0);
    assert_eq!(database["views"], 1.0);
    assert_eq!(database["breakdown"].as_array().unwrap().len(), 3);
    // The totals are the server's, and include that definition.
    assert_eq!(database["documents"], 51.0);
    assert_eq!(row("orders")["stats"]["documents"], 40.0);
    assert_eq!(row("big")["kind"], "view");
    assert_eq!(row("big")["stats"], Value::Null);

    // Dropping takes the saved filters of the collection with it.
    let saved = json!({"recent": [{"field": "number"}]});
    filters::set_collection_filters(h.handle(), h.state(), connection(), db.clone(), "orders".to_string(), saved.clone())
        .unwrap();
    assert_eq!(filters::get_collection_filters(h.handle(), connection(), db.clone(), "orders".to_string()).unwrap(), saved);

    let drop = |name: &str| collections::drop_collection(h.handle(), h.state(), connection(), db.clone(), name.to_string());

    drop("orders").await.unwrap();
    drop("big").await.unwrap();
    assert!(drop("system.views").await.is_err());

    assert!(h.collection_info(&db, "orders").await.is_none());
    assert!(h.collection_info(&db, "big").await.is_none());
    assert!(h.collection_info(&db, "log").await.is_some());
    assert_eq!(
        filters::get_collection_filters(h.handle(), connection(), db.clone(), "orders".to_string()).unwrap(),
        Value::Null
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_collection_is_renamed_with_its_documents_and_saved_filters() {
    let h = Harness::start().await;
    let db = h.database("rename_collection");
    h.insert_numbered(&db, "orders", 3).await;
    h.insert_numbered(&db, "taken", 1).await;

    let saved = json!({"recent": [{"field": "number"}]});
    filters::set_collection_filters(h.handle(), h.state(), connection(), db.clone(), "orders".to_string(), saved.clone())
        .unwrap();

    let rename = |from: &str, to: &str| {
        collections::rename_collection(h.handle(), h.state(), connection(), db.clone(), from.to_string(), to.to_string())
    };

    // Never over another collection, nor to the same or an invalid name.
    assert!(rename("orders", "taken").await.unwrap_err().contains("already exists"));
    assert!(rename("orders", "orders").await.is_err());
    assert!(rename("orders", "system.x").await.is_err());
    assert_eq!(h.count(&db, "taken").await, 1);

    rename("orders", " sales ").await.unwrap();

    assert!(h.collection_info(&db, "orders").await.is_none());
    assert_eq!(h.count(&db, "sales").await, 3);
    assert_eq!(filters::get_collection_filters(h.handle(), connection(), db.clone(), "sales".to_string()).unwrap(), saved);
    assert_eq!(
        filters::get_collection_filters(h.handle(), connection(), db.clone(), "orders".to_string()).unwrap(),
        Value::Null
    );
}

// ---------------------------------------------------------------------------------------------
// The explorer tree

#[tokio::test(flavor = "multi_thread")]
async fn the_tree_lists_databases_and_each_kind_of_collection() {
    let h = Harness::start().await;
    let db = h.database("tree");
    let database = h.client.database(&db);

    h.insert_numbered(&db, "orders", 3).await;
    database.run_command(doc! { "create": "log", "capped": true, "size": 65536 }).await.unwrap();
    database
        .run_command(doc! { "create": "readings", "timeseries": { "timeField": "at", "metaField": "sensor" } })
        .await
        .unwrap();
    database
        .run_command(doc! { "create": "recent", "viewOn": "orders", "pipeline": [{ "$match": { "number": { "$gt": 1 } } }] })
        .await
        .unwrap();

    let databases = sent(crate::get_databases(h.state(), connection()).await.unwrap());
    let listed = databases.as_array().unwrap().iter().find(|entry| entry["name"] == db.as_str()).expect("the database");

    assert_eq!(listed["empty"], false);
    assert!(listed["sizeOnDisk"].as_f64().unwrap() > 0.0);
    assert!(databases.as_array().unwrap().iter().any(|entry| entry["name"] == "admin"));

    let collections = sent(crate::get_collections(h.state(), connection(), db.clone()).await.unwrap());
    let collection = |name: &str| {
        collections.as_array().unwrap().iter().find(|entry| entry["name"] == name).cloned().unwrap_or_else(|| panic!("no {name}"))
    };

    // The frontend tells the kinds apart by these exact names.
    assert_eq!(collection("orders")["type"], "Collection");
    assert_eq!(collection("log")["type"], "Collection");
    assert_eq!(collection("readings")["type"], "Timeseries");
    assert_eq!(collection("recent")["type"], "View");

    assert_eq!(collection("log")["options"]["capped"], true);
    assert_eq!(collection("log")["options"]["size"], 65536);
    assert_eq!(collection("readings")["options"]["timeseries"]["timeField"], "at");
    assert_eq!(collection("recent")["options"]["viewOn"], "orders");
    assert!(collection("recent")["options"]["pipeline"].is_array());
}

// ---------------------------------------------------------------------------------------------
// Databases: create, delete, clone, rename

#[tokio::test(flavor = "multi_thread")]
async fn databases_are_created_and_deleted() {
    let h = Harness::start().await;
    let db = h.database("lifecycle");

    let create = |name: &str| databases::create_database(h.state(), connection(), name.to_string(), "first".to_string());
    let delete = |name: &str| databases::drop_database(h.handle(), h.state(), connection(), name.to_string());

    create(&db).await.unwrap();
    assert!(h.database_exists(&db).await);
    assert!(h.collection_info(&db, "first").await.is_some());

    assert!(create(&db).await.is_err(), "an existing database is not created again");
    assert!(create("admin").await.is_err());

    filters::set_collection_filters(h.handle(), h.state(), connection(), db.clone(), "first".to_string(), json!({"x": 1}))
        .unwrap();

    for system in ["admin", "local", "config"] {
        assert!(delete(system).await.is_err(), "{system} must not be deletable");
    }

    delete(&db).await.unwrap();
    assert!(!h.database_exists(&db).await);
    assert!(h.database_exists("admin").await);
    assert_eq!(
        filters::get_collection_filters(h.handle(), connection(), db.clone(), "first".to_string()).unwrap(),
        Value::Null
    );
}

// A database with what a copy has to carry over: documents of every type, indexes, a capped
// collection and a view.
async fn populate(h: &Harness, db: &str) {
    h.insert_numbered(db, "orders", 2500).await;
    h.collection(db, "typed").insert_one(typed_document()).await.unwrap();

    let database = h.client.database(db);

    database
        .run_command(
            doc! {
                "createIndexes": "orders",
                "indexes": [
                    { "key": { "number": 1 }, "name": "by_number", "unique": true },
                    { "key": { "even": 1, "number": -1 }, "name": "even_first", "sparse": true },
                ],
            },
        )
        .await
        .unwrap();

    database.run_command(doc! { "create": "log", "capped": true, "size": 65536, "max": 50 }).await.unwrap();
    h.insert_numbered(db, "log", 5).await;

    database
        .run_command(doc! { "create": "recent", "viewOn": "orders", "pipeline": [{ "$match": { "number": { "$gt": 2000 } } }] })
        .await
        .unwrap();
}

fn typed_document() -> Document {
    document(json!({
        "_id": {"$oid": "507f1f77bcf86cd799439011"},
        "int": {"$numberInt": "7"},
        "long": {"$numberLong": "9007199254740993"},
        "double": {"$numberDouble": "1.5"},
        "whole_double": {"$numberDouble": "3.0"},
        "decimal": {"$numberDecimal": "12.50"},
        "date": {"$date": {"$numberLong": "1700000000123"}},
        "binary": {"$binary": {"base64": "AAEC", "subType": "00"}},
        "regex": {"$regularExpression": {"pattern": "^a", "options": "i"}},
        "timestamp": {"$timestamp": {"t": 1, "i": 2}},
        "flag": true,
        "nothing": null,
        "text": "caffè \"quoted\"\nsecond line",
        "nested": {"list": [{"$numberInt": "1"}, "two", {"deep": {"$numberLong": "3"}}], "empty": {}, "none": []},
    }))
}

// Checks that `copy` holds what `populate` put in `original`.
async fn assert_same_contents(h: &Harness, original: &str, copy: &str) {
    assert_eq!(h.count(copy, "orders").await, 2500);
    assert_eq!(h.all(copy, "typed").await, h.all(original, "typed").await);
    assert_eq!(h.all(copy, "typed").await, [typed_document()]);
    assert_eq!(h.all(copy, "log").await, h.all(original, "log").await);

    let listed = sent(indexes::list_indexes(h.state(), connection(), copy.to_string(), "orders".to_string()).await.unwrap());
    let index = |name: &str| listed.as_array().unwrap().iter().find(|index| index["name"] == name).cloned().unwrap();

    assert_eq!(listed.as_array().unwrap().len(), 3);
    assert_eq!(index("by_number")["unique"], true);
    assert_eq!(index("even_first")["sparse"], true);
    assert_eq!(index("even_first")["keys"], json!([{"field": "even", "kind": "asc"}, {"field": "number", "kind": "desc"}]));

    let log = h.collection_info(copy, "log").await.unwrap();
    assert_eq!(log.get_document("options").unwrap().get_bool("capped").ok(), Some(true));
    assert_eq!(crate::indexes::as_number(log.get_document("options").unwrap().get("max").unwrap()), Some(50.0));

    let view = h.collection_info(copy, "recent").await.unwrap();
    assert_eq!(view.get_str("type").ok(), Some("view"));
    assert_eq!(view.get_document("options").unwrap().get_str("viewOn").ok(), Some("orders"));
    assert_eq!(h.count(copy, "recent").await, 500);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_clone_carries_documents_indexes_options_and_views() {
    let h = Harness::start().await;
    let (source, target) = (h.database("clone_from"), h.database("clone_to"));
    populate(&h, &source).await;

    let (progress, messages) = recording();
    let summary = sent(
        clone::clone_database(h.state(), connection(), source.clone(), target.clone(), "clone".to_string(), progress)
            .await
            .unwrap(),
    );

    assert_eq!(summary["cancelled"], false);
    assert_eq!(summary["documents"], 2506);
    assert_eq!(summary["indexes"], 2);

    assert_same_contents(&h, &source, &target).await;
    assert_same_contents(&h, &source, &source).await;

    let phases: Vec<String> =
        messages.lock().unwrap().iter().map(|message| message["phase"].as_str().unwrap_or("").to_string()).collect();
    assert!(phases.iter().any(|phase| phase == "copying") && phases.iter().any(|phase| phase == "indexing"), "{phases:?}");

    // A clone never writes into a database that is already there.
    h.collection(&target, "orders").delete_many(doc! { "number": { "$gt": 10 } }).await.unwrap();

    let again =
        clone::clone_database(h.state(), connection(), source.clone(), target.clone(), "again".to_string(), quiet()).await;

    assert!(again.is_err());
    assert_eq!(h.count(&target, "orders").await, 10);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancelled_clone_leaves_nothing_behind() {
    let h = Harness::start().await;
    let (source, target) = (h.database("stop_from"), h.database("stop_to"));
    h.insert_numbered(&source, "orders", 6000).await;
    h.insert_numbered(&source, "other", 100).await;

    let summary = sent(
        clone::clone_database(
            h.state(),
            connection(),
            source.clone(),
            target.clone(),
            "stop".to_string(),
            cancelling(&h, "stop"),
        )
        .await
        .unwrap(),
    );

    assert_eq!(summary["cancelled"], true);
    assert!(!h.database_exists(&target).await, "the partial copy should have been removed");
    assert_eq!(h.count(&source, "orders").await, 6000);
    assert_eq!(h.count(&source, "other").await, 100);
}

// A second saved connection, to the same server under another id.
const OTHER: &str = "other-connection";

async fn copy_between(
    h: &Harness,
    (from_db, from_collection): (&str, &str),
    filter: Option<&str>,
    (to_connection, to_db, to_collection): (&str, &str, &str),
    on_conflict: &str,
    with_indexes: bool,
) -> Result<copy::CopySummary, String> {
    copy::copy_documents(
        h.state(),
        connection(),
        from_db.to_string(),
        from_collection.to_string(),
        filter.map(str::to_string),
        to_connection.to_string(),
        to_db.to_string(),
        to_collection.to_string(),
        received(json!(on_conflict)),
        with_indexes,
        format!("copy-{to_db}-{on_conflict}"),
        quiet(),
    )
    .await
}

#[tokio::test(flavor = "multi_thread")]
async fn documents_are_copied_to_another_connection() {
    let h = Harness::start().await;
    h.state().clients.lock().unwrap().insert(OTHER.to_string(), h.client.clone());
    let (source, target) = (h.database("copy_from"), h.database("copy_to"));
    h.insert_numbered(&source, "orders", 10).await;
    h.collection(&source, "orders")
        .create_index(mongodb::IndexModel::builder().keys(doc! { "number": -1 }).build())
        .await
        .unwrap();

    // The documents of a filter, into a collection that doesn't exist yet: created, with the indexes.
    let first = sent(
        copy_between(&h, (&source, "orders"), Some(r#"{"even": true}"#), (OTHER, &target, "orders"), "skip", true)
            .await
            .unwrap(),
    );
    assert_eq!((first["inserted"].clone(), first["created"].clone(), first["indexes"].clone()), (json!(5), json!(true), json!(1)));
    assert_eq!(h.count(&target, "orders").await, 5);

    // Everything again, skipping what is already there; the target's own changes stay.
    h.collection(&target, "orders").update_one(doc! { "_id": 2 }, doc! { "$set": { "mine": true } }).await.unwrap();
    let second = sent(copy_between(&h, (&source, "orders"), None, (OTHER, &target, "orders"), "skip", false).await.unwrap());
    assert_eq!((second["inserted"].clone(), second["skipped"].clone(), second["created"].clone()), (json!(5), json!(5), json!(false)));
    assert_eq!(h.count(&target, "orders").await, 10);
    assert_eq!(h.count_where(&target, "orders", doc! { "mine": true }).await, 1);

    // Replacing puts the source's documents back in place of the target's.
    let third = sent(copy_between(&h, (&source, "orders"), None, (OTHER, &target, "orders"), "replace", false).await.unwrap());
    assert_eq!((third["replaced"].clone(), third["inserted"].clone()), (json!(10), json!(0)));
    assert_eq!(h.count_where(&target, "orders", doc! { "mine": true }).await, 0);

    // Documents the target refuses are counted with the reason, the others go in.
    h.client
        .database(&target)
        .run_command(doc! { "create": "strict", "validator": { "number": { "$lt": 4 } } })
        .await
        .unwrap();
    let strict = sent(copy_between(&h, (&source, "orders"), None, (OTHER, &target, "strict"), "skip", false).await.unwrap());
    assert_eq!((strict["inserted"].clone(), strict["failed"].clone()), (json!(3), json!(7)));
    assert!(strict["firstFailure"].as_str().unwrap().contains("validation"), "{strict}");

    // Never into itself, and never into a production connection that is locked.
    assert!(copy_between(&h, (&source, "orders"), None, (CONNECTION, &source, "orders"), "skip", false).await.is_err());
    environments::with_locks(&h.state(), |locks| locks.set_environment(OTHER, environments::Environment::Production)).unwrap();
    let locked = copy_between(&h, (&source, "orders"), None, (OTHER, &target, "more"), "skip", false).await;
    assert!(locked.is_err_and(|error| error.contains("locked")));
    assert_eq!(h.count(&target, "more").await, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancelled_copy_removes_the_collection_it_created() {
    let h = Harness::start().await;
    let (source, target) = (h.database("copy_stop_from"), h.database("copy_stop_to"));
    h.insert_numbered(&source, "orders", 3000).await;

    let summary = sent(
        copy::copy_documents(
            h.state(),
            connection(),
            source.clone(),
            "orders".to_string(),
            None,
            connection(),
            target.clone(),
            "orders".to_string(),
            received(json!("skip")),
            true,
            "copy-stop".to_string(),
            cancelling(&h, "copy-stop"),
        )
        .await
        .unwrap(),
    );

    assert_eq!(summary["cancelled"], true);
    assert!(!h.collection_names(&target).await.contains(&"orders".to_string()));
    assert_eq!(h.count(&source, "orders").await, 3000);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rename_moves_data_indexes_users_roles_and_filters() {
    let h = Harness::start().await;
    let (source, target) = (h.database("rename_from"), h.database("rename_to"));
    populate(&h, &source).await;

    let old = h.client.database(&source);

    old.run_command(
        doc! { "createRole": "auditor", "privileges": [], "roles": [{ "role": "read", "db": &source }] },
    )
    .await
    .unwrap();

    old.run_command(
        doc! {
            "createUser": "app",
            "pwd": "old-password",
            "roles": [{ "role": "readWrite", "db": &source }, { "role": "auditor", "db": &source }, { "role": "read", "db": "admin" }],
        },
    )
    .await
    .unwrap();

    let saved = json!({"recent": [{"field": "number"}]});
    filters::set_collection_filters(h.handle(), h.state(), connection(), source.clone(), "orders".to_string(), saved.clone())
        .unwrap();

    let rename = |from: &str, to: &str, operation: &str| {
        databases::rename_database(
            h.handle(),
            h.state(),
            connection(),
            from.to_string(),
            to.to_string(),
            true,
            received(json!([{"name": "app", "password": "new-password"}])),
            operation.to_string(),
            quiet(),
        )
    };

    // Not onto a database that exists, and not a system one.
    let taken = h.database("rename_taken");
    h.insert_numbered(&taken, "kept", 3).await;

    assert!(rename(&source, &taken, "taken").await.is_err());
    assert!(rename("admin", &target, "system").await.is_err());
    assert_eq!(h.count(&taken, "kept").await, 3);
    assert!(!h.database_exists(&target).await);
    assert_same_contents(&h, &source, &source).await;

    let before = (h.all(&source, "typed").await, h.all(&source, "log").await);
    let summary = sent(rename(&source, &target, "rename").await.unwrap());

    assert_eq!(summary["cancelled"], false);
    assert_eq!(summary["documents"], 2506);
    assert_eq!(summary["users"], json!(["app"]));
    assert_eq!(summary["roles"], json!(["auditor"]));
    assert_eq!(summary["keptUsers"], json!([]));
    assert_eq!(summary["warnings"], json!([]));

    // Everything is under the new name…
    assert_eq!(h.count(&target, "orders").await, 2500);
    assert_eq!((h.all(&target, "typed").await, h.all(&target, "log").await), before);
    assert_eq!(h.count(&target, "recent").await, 500);

    let listed = sent(indexes::list_indexes(h.state(), connection(), target.clone(), "orders".to_string()).await.unwrap());
    assert!(listed.as_array().unwrap().iter().any(|index| index["name"] == "by_number" && index["unique"] == true));

    // …and nothing is left under the old one.
    assert!(!h.database_exists(&source).await);
    assert!(h.user(&source, "app").await.is_none());

    // The user comes with the roles it had, pointing at the new name where they pointed at the old one.
    let user = h.user(&target, "app").await.expect("the user under the new name");
    let mut roles: Vec<(String, String)> = user
        .get_array("roles")
        .unwrap()
        .iter()
        .filter_map(Bson::as_document)
        .map(|role| (role.get_str("role").unwrap().to_string(), role.get_str("db").unwrap().to_string()))
        .collect();
    roles.sort();

    assert_eq!(
        roles,
        [
            ("auditor".to_string(), target.clone()),
            ("read".to_string(), "admin".to_string()),
            ("readWrite".to_string(), target.clone()),
        ]
    );

    assert!(h.can_log_in(&target, "app", "new-password").await);
    assert!(!h.can_log_in(&target, "app", "old-password").await);
    assert!(!h.can_log_in(&source, "app", "old-password").await);

    let get = |database: &str| filters::get_collection_filters(h.handle(), connection(), database.to_string(), "orders".to_string());
    assert_eq!(get(&target).unwrap(), saved);
    assert_eq!(get(&source).unwrap(), Value::Null);
}

// ---------------------------------------------------------------------------------------------
// Export and import

#[tokio::test(flavor = "multi_thread")]
async fn an_export_comes_back_identical_through_import() {
    let h = Harness::start().await;
    let (source, target) = (h.database("export_from"), h.database("import_to"));
    populate(&h, &source).await;

    let archive = h.file("backup.zip");
    let names = || vec!["orders".to_string(), "typed".to_string(), "log".to_string()];

    let exported = sent(
        export::export_database(h.state(), connection(), source.clone(), names(), archive.clone(), true, "export".to_string(), quiet())
            .await
            .unwrap(),
    );

    assert_eq!(exported["documents"], 2506);
    assert_eq!(exported["collections"], 3);
    assert_eq!(h.files_written(), ["backup.zip"], "only the finished archive should be left");

    let inspected = sent(import::inspect_archive(archive.clone()).unwrap());
    let mut described: Vec<(&str, u64)> = inspected["collections"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| (entry["collection"].as_str().unwrap(), entry["documents"].as_u64().unwrap()))
        .collect();
    described.sort();

    assert_eq!(inspected["database"], source.as_str());
    assert_eq!(described, [("log", 5), ("orders", 2500), ("typed", 1)]);

    let import = |collections: Vec<String>, replace: bool, operation: &str| {
        import::import_database(
            h.state(),
            connection(),
            archive.clone(),
            target.clone(),
            collections,
            replace,
            None,
            operation.to_string(),
            quiet(),
        )
    };

    let imported = sent(import(names(), false, "import").await.unwrap());

    assert_eq!(imported["collections"], 3);
    assert_eq!(imported["documents"], 2506);
    assert_eq!(imported["skipped"], json!([]));

    for collection in ["orders", "typed", "log"] {
        assert_eq!(h.all(&target, collection).await, h.all(&source, collection).await, "{collection} differs");
    }
    assert_eq!(h.all(&target, "typed").await, [typed_document()]);

    // What is already there is left alone unless replacing was asked for.
    h.collection(&target, "orders").delete_many(doc! { "number": { "$gt": 10 } }).await.unwrap();

    let kept = sent(import(vec!["orders".to_string()], false, "keep").await.unwrap());
    assert_eq!(kept["skipped"], json!(["orders"]));
    assert_eq!(kept["collections"], 0);
    assert_eq!(h.count(&target, "orders").await, 10);

    let replaced = sent(import(vec!["orders".to_string()], true, "replace").await.unwrap());
    assert_eq!(replaced["skipped"], json!([]));
    assert_eq!(h.count(&target, "orders").await, 2500);
    assert_eq!(h.count(&target, "typed").await, 1, "a collection that was not imported again is untouched");

    assert!(import(vec!["missing".to_string()], false, "missing").await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cancelled_export_leaves_no_file() {
    let h = Harness::start().await;
    let db = h.database("export_stop");
    h.insert_numbered(&db, "orders", 4000).await;

    let summary = sent(
        export::export_database(
            h.state(),
            connection(),
            db.clone(),
            vec!["orders".to_string()],
            h.file("stopped.zip"),
            false,
            "stop-export".to_string(),
            cancelling(&h, "stop-export"),
        )
        .await
        .unwrap(),
    );

    assert_eq!(summary["cancelled"], true);
    assert_eq!(h.files_written(), Vec::<String>::new());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_result_of_a_filter_is_exported_in_each_format() {
    let h = Harness::start().await;
    let db = h.database("export_query");
    h.insert_numbered(&db, "orders", 30).await;

    let export = |format: &str, file: &str| {
        export_documents::export_documents(
            h.state(),
            connection(),
            db.clone(),
            "orders".to_string(),
            Some(r#"{"even": true, "number": {"$lte": 10}}"#.to_string()),
            Some(r#"{"number": -1}"#.to_string()),
            received(json!(format)),
            h.file(file),
            format!("export-{format}"),
            quiet(),
        )
    };

    for (format, file) in [("jsonl", "out.jsonl"), ("json", "out.json"), ("csv", "out.csv")] {
        let summary = sent(export(format, file).await.unwrap());
        assert_eq!(summary["documents"], 5, "{format}");
        assert_eq!(summary["cancelled"], false);
    }

    assert_eq!(h.files_written(), ["out.csv", "out.json", "out.jsonl"]);

    let read = |file: &str| std::fs::read_to_string(h.file(file)).unwrap();
    let expected = [10, 8, 6, 4, 2];

    let lines: Vec<Value> = read("out.jsonl").lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    let numbers: Vec<&Value> = lines.iter().map(|line| &line["number"]).collect();
    assert_eq!(numbers, expected.map(|number| json!({"$numberInt": number.to_string()})).iter().collect::<Vec<_>>());

    let array: Vec<Value> = serde_json::from_str(&read("out.json")).unwrap();
    assert_eq!(array, lines);

    let csv = read("out.csv");
    let rows: Vec<&str> = csv.trim_start_matches('\u{feff}').lines().collect();
    assert_eq!(rows.len(), 6, "a header and five documents:\n{csv}");
    assert_eq!(rows[0].split(',').collect::<Vec<_>>(), ["_id", "number", "even"]);
    assert!(rows[1].starts_with("10,10,"), "{}", rows[1]);
}

// ---------------------------------------------------------------------------------------------
// Users

#[tokio::test(flavor = "multi_thread")]
async fn users_are_created_changed_and_removed() {
    let h = Harness::start().await;
    let db = h.database("users");
    h.insert_numbered(&db, "orders", 1).await;

    let role = |name: &str| json!([{"role": name, "db": db}]);

    users::create_user(h.state(), connection(), db.clone(), "reporter".to_string(), "first-password".to_string(), received(role("read")))
        .await
        .unwrap();

    let duplicate =
        users::create_user(h.state(), connection(), db.clone(), "reporter".to_string(), "x".to_string(), received(role("read"))).await;
    assert!(duplicate.is_err());

    let overview = sent(users::list_users(h.state(), connection(), db.clone()).await.unwrap());
    assert_eq!(overview["users"], json!([{"name": "reporter", "roles": role("read"), "isCurrent": false}]));
    assert!(overview["availableRoles"].as_array().unwrap().contains(&json!("readWrite")));
    assert!(h.can_log_in(&db, "reporter", "first-password").await);

    users::update_user_roles(h.state(), connection(), db.clone(), "reporter".to_string(), received(role("readWrite")))
        .await
        .unwrap();

    let overview = sent(users::list_users(h.state(), connection(), db.clone()).await.unwrap());
    assert_eq!(overview["users"][0]["roles"], role("readWrite"));

    users::change_user_password(h.state(), connection(), db.clone(), "reporter".to_string(), "second-password".to_string())
        .await
        .unwrap();

    assert!(h.can_log_in(&db, "reporter", "second-password").await);
    assert!(!h.can_log_in(&db, "reporter", "first-password").await);

    users::drop_user(h.state(), connection(), db.clone(), "reporter".to_string()).await.unwrap();

    assert!(h.user(&db, "reporter").await.is_none());
    assert!(!h.can_log_in(&db, "reporter", "second-password").await);
    assert!(users::drop_user(h.state(), connection(), db.clone(), "reporter".to_string()).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_preview_shows_what_an_update_leaves_exactly_as_the_update_then_does() {
    let h = Harness::start().await;
    let db = h.database("preview");
    let run = |call: Value| shell::run_shell(h.state(), connection(), db.clone(), serde_json::from_value(call).unwrap());
    let preview = |call: Value| shell::preview_shell(h.state(), connection(), db.clone(), serde_json::from_value(call).unwrap());
    let on = |method: &str, args: Value| json!({ "target": "collection", "collection": "orders", "method": method, "args": args });
    let fresh = || async {
        let _ = h.collection(&db, "orders").drop().await;
        let mut documents: Vec<Value> = (1..=5)
            .map(|n| json!({ "_id": n, "status": "new", "total": n, "tags": ["a", "b"], "address": { "city": "Milan" } }))
            .collect();
        documents.push(json!({ "_id": 6 }));
        run(on("insertMany", json!([documents]))).await.unwrap();
    };
    let as_json = |documents: Vec<Document>| documents.into_iter().map(|document| Bson::Document(document).into_canonical_extjson()).collect::<Vec<_>>();

    let updates = [
        json!({ "$set": { "status": "$paid", "address.city": "Rome" } }),
        json!({ "$inc": { "total": 5, "visits": 1 } }),
        json!({ "$mul": { "total": 2 } }),
        json!({ "$min": { "total": 3 }, "$max": { "peak": 7 } }),
        json!({ "$rename": { "status": "state", "nothere": "x" } }),
        json!({ "$unset": { "total": "" } }),
        json!({ "$push": { "tags": { "$each": ["x", "y"] } } }),
        json!({ "$addToSet": { "tags": { "$each": ["a", "q", "q"] } } }),
        json!({ "$pull": { "tags": "a" } }),
        json!([{ "$set": { "sum": { "$add": [{ "$ifNull": ["$total", 0] }, 1] } } }]),
    ];

    for update in updates {
        fresh().await;
        let call = on("updateMany", json!([{}, update]));
        let previewed = sent(preview(call.clone()).await.unwrap()).clone();
        assert_eq!(previewed["count"], 6, "{update}");
        assert!(previewed["unknownAfter"].is_null(), "{update}: {}", previewed["unknownAfter"]);
        let after: Vec<Value> = previewed["samples"].as_array().unwrap().iter().map(|sample| sample["after"].clone()).collect();

        run(call).await.unwrap();
        assert_eq!(after, as_json(h.all(&db, "orders").await), "{update}");
    }

    // A replacement keeps the _id; a delete and an insert say what they would remove and add.
    fresh().await;
    let replaced = sent(preview(on("replaceOne", json!([{ "_id": 2 }, { "only": true }]))).await.unwrap());
    assert_eq!((replaced["count"].clone(), replaced["samples"][0]["after"].clone()), (json!(1), json!({ "_id": { "$numberInt": "2" }, "only": true })));
    let deleted = sent(preview(on("deleteMany", json!([{ "status": "new" }]))).await.unwrap());
    assert_eq!((deleted["count"].clone(), deleted["total"].clone(), deleted["samples"][0]["after"].clone()), (json!(5), json!(6), Value::Null));
    let inserted = sent(preview(on("insertMany", json!([[{ "a": 1 }, { "a": 2 }]]))).await.unwrap());
    assert_eq!((inserted["action"].clone(), inserted["count"].clone()), (json!("insert"), json!(2)));

    // Nothing matched: an upsert would insert; what can't be worked out is said, the documents still listed.
    let upsert = sent(preview(on("updateOne", json!([{ "_id": 99 }, { "$set": { "a": 1 } }, { "upsert": true }]))).await.unwrap());
    assert_eq!((upsert["count"].clone(), upsert["upsert"].clone()), (json!(0), json!(true)));
    let positional = sent(preview(on("updateMany", json!([{}, { "$set": { "tags.$[]": "z" } }]))).await.unwrap());
    assert!(positional["unknownAfter"].as_str().unwrap().contains("array position"));
    assert_eq!(positional["samples"].as_array().unwrap().len(), 6);

    // Reads aren't previewed, and nothing was written by any preview.
    assert!(preview(on("find", json!([{}]))).await.unwrap().is_none());
    assert_eq!(h.count(&db, "orders").await, 6);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_column_s_profile_comes_from_the_documents_of_the_filter() {
    let h = Harness::start().await;
    let db = h.database("profiles");
    let documents: Vec<Document> = (0..200)
        .map(|n| {
            let mut document = doc! { "_id": n, "total": n, "status": if n % 4 == 0 { "paid" } else { "new" } };
            if n % 2 == 0 {
                document.insert("note", "x");
            }
            document
        })
        .collect();
    h.collection(&db, "orders").insert_many(documents).await.unwrap();

    let fields = vec!["total".to_string(), "status".to_string(), "note".to_string(), "missing".to_string()];
    let profiles = sent(
        profile::profile_columns(h.state(), connection(), db.clone(), "orders".into(), Some(r#"{"total":{"$lt":100}}"#.into()), fields, None)
            .await
            .unwrap(),
    );

    // Only the 100 documents of the filter, every one of them in so small a collection.
    assert_eq!(profiles[0]["documents"], 100);
    assert_eq!((profiles[0]["histogram"]["min"].clone(), profiles[0]["histogram"]["max"].clone()), (json!(0.0), json!(99.0)));
    assert_eq!(profiles[1]["top"][0], json!({ "value": "new", "count": 75 }));
    assert_eq!(profiles[2]["present"], 50);
    assert_eq!(profiles[3]["present"], 0);
}

// ---------------------------------------------------------------------------------------------
// Access control

const ADMIN_PASSWORD: &str = "admin-password";

// A server of its own with access control on. Its first user, an administrator in admin, is
// created through the localhost exception, which closes once a user exists.
async fn secured_server() -> Arc<Server> {
    let server = Arc::new(Server::start_with(&["--auth"]));
    let open = Client::with_uri_str(format!("mongodb://127.0.0.1:{}/?directConnection=true", server.port)).await.unwrap();
    open.database("admin")
        .run_command(doc! { "createUser": "admin", "pwd": ADMIN_PASSWORD, "roles": [{ "role": "root", "db": "admin" }] })
        .await
        .unwrap();
    server
}

fn uri_as(server: &Server, user: &str, password: &str) -> String {
    format!("mongodb://{user}:{password}@127.0.0.1:{}/?authSource=admin&directConnection=true&serverSelectionTimeoutMS=4000", server.port)
}

impl Harness {
    // The application logged in as `user`, the harness itself as the administrator.
    async fn start_as(server: Arc<Server>, user: &str, password: &str) -> Harness {
        let own = uri_as(&server, "admin", ADMIN_PASSWORD);
        let app = uri_as(&server, user, password);
        Harness::start_with_clients(server, &own, &app).await
    }

    async fn create_user(&self, name: &str, roles: Bson) {
        self.client
            .database("admin")
            .run_command(doc! { "createUser": name, "pwd": format!("{name}-password"), "roles": roles })
            .await
            .unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_user_sees_and_does_only_what_its_roles_allow() {
    let server = secured_server().await;
    let admin = Harness::start_as(server.clone(), "admin", ADMIN_PASSWORD).await;
    admin.insert_numbered("shop", "orders", 3).await;
    admin.insert_numbered("shop", "customers", 2).await;
    admin.insert_numbered("payroll", "salaries", 2).await;
    admin.create_user("reader", bson!([{ "role": "read", "db": "shop" }])).await;
    admin
        .client
        .database("shop")
        .run_command(doc! {
            "createRole": "ordersOnly",
            "privileges": [{ "resource": { "db": "shop", "collection": "orders" }, "actions": ["find"] }],
            "roles": [],
        })
        .await
        .unwrap();
    admin.create_user("orders_reader", bson!([{ "role": "ordersOnly", "db": "shop" }])).await;

    // Connecting checks the credentials, and says plainly when they are refused.
    assert!(crate::connect_client(&uri_as(&server, "reader", "reader-password"), None).await.is_ok());
    let refused = crate::connect_client(&uri_as(&server, "reader", "wrong"), None).await.unwrap_err();
    assert!(refused.contains("refused the user name or password"), "{refused}");

    let names = |listed: Value| -> Vec<String> {
        let mut names: Vec<String> = listed.as_array().unwrap().iter().map(|entry| entry["name"].as_str().unwrap().to_string()).collect();
        names.sort();
        names
    };

    // A user who may read one database sees that one only, and everything in it.
    let h = Harness::start_as(server.clone(), "reader", "reader-password").await;
    assert_eq!(names(sent(crate::get_databases(h.state(), connection()).await.unwrap())), ["shop"]);
    assert_eq!(names(sent(crate::get_collections(h.state(), connection(), "shop".into()).await.unwrap())), ["customers", "orders"]);
    let page = sent(
        documents::find_documents(h.state(), connection(), "shop".into(), "orders".into(), None, None, 0, 10).await.unwrap(),
    );
    assert_eq!(page["documents"].as_array().unwrap().len(), 3);
    assert!(stats::database_stats(h.state(), connection(), "shop".into()).await.is_ok());

    // What the role doesn't allow is refused in words, the server's message kept.
    let insert = documents::insert_document(h.handle(), h.state(), connection(), "shop".into(), "orders".into(), r#"{"_id": 9}"#.into(), None)
        .await
        .unwrap_err();
    assert!(insert.contains("isn't allowed"), "{insert}");
    assert_eq!(admin.count("shop", "orders").await, 3);
    let users = users::list_users(h.state(), connection(), "shop".into()).await.unwrap_err();
    assert!(users.contains("isn't allowed"), "{users}");
    let other = documents::find_documents(h.state(), connection(), "payroll".into(), "salaries".into(), None, None, 0, 10).await.unwrap_err();
    assert!(other.contains("isn't allowed"), "{other}");

    // Without the right to see everyone's operations, the user's own are shown, and that is said.
    let operations = sent(operations::current_operations(h.state(), connection()).await.unwrap());
    assert_eq!(operations["ownOnly"], true);

    // A user allowed one collection only sees its database, and that collection in it.
    let h = Harness::start_as(server.clone(), "orders_reader", "orders_reader-password").await;
    assert_eq!(names(sent(crate::get_databases(h.state(), connection()).await.unwrap())), ["shop"]);
    assert_eq!(names(sent(crate::get_collections(h.state(), connection(), "shop".into()).await.unwrap())), ["orders"]);
    let page = sent(
        documents::find_documents(h.state(), connection(), "shop".into(), "orders".into(), None, None, 0, 10).await.unwrap(),
    );
    assert_eq!(page["documents"].as_array().unwrap().len(), 3);
    // What opening the collection asks for besides its documents works too, or is refused in words.
    let s = || "shop".to_string();
    let o = || "orders".to_string();
    assert!(explain::explain_filter(h.state(), connection(), s(), o(), Some(r#"{"number": 1}"#.into()), None, 50, false).await.is_ok());
    assert!(documents::sample_documents(h.state(), connection(), s(), o(), 500).await.is_ok());
    assert!(profile::profile_columns(h.state(), connection(), s(), o(), None, vec!["number".into()], None).await.is_ok());
    assert!(schema::analyze_schema(h.state(), connection(), s(), o(), None, None).await.is_ok());
    assert!(relations::relation_diagram(h.state(), connection(), s()).await.is_ok());
    let indexes = indexes::list_indexes(h.state(), connection(), s(), o()).await.unwrap_err();
    assert!(indexes.contains("isn't allowed"), "{indexes}");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_server_says_what_it_is() {
    let h = Harness::start().await;
    let info = sent(server_info::server_info(h.state(), connection()).await.unwrap());
    // The shared server is what the run asked for.
    let expected = if h.server.replica_set.is_some() { "Replica set rs0" } else { "Standalone" };
    assert_eq!(info["topology"], expected);
    let version = h.client.database("admin").run_command(doc! { "buildInfo": 1 }).await.unwrap();
    assert_eq!(info["version"], version.get_str("version").unwrap());
}
