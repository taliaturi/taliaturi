# Architecture

Last updated: 2026-12-04
Owner: project lead
Status: authoritative

## Overview

Taliaturi is a Tauri desktop application.
A React frontend runs in the system webview; a Rust backend holds the MongoDB connections and does all the work against the database and the file system.
The frontend never talks to MongoDB or to the network itself: every operation is a Tauri command.
The backend uses the MongoDB driver 3.9 with `bson` 3 rather than the driver's default `bson` 2 (see the comments in `src-tauri/Cargo.toml`).

## Frontend (`src/`)

- `app/`: the shell. Sidebar, tabs, command palette, and the dialogs opened from the tree.
- `features/`: one folder per area of the product.
  - `explorer/`: the tree of connections, databases and collections, and the state of what is connected and open (`useExplorer`).
  - `connections/`: the connection dialog.
  - `documents/`: the document views, the visual filter, saved filters, value editing.
  - `databases/`, `indexes/`, `users/`, `export/`, `import/`, `clone/`: the dialogs and views of each area.
  - the other folders hold one tool each, named after it (`aggregations/`, `shell/`, `sql/`, `schemaView/`, `sync/`, `backups/`…); `activity/` follows the jobs running in the background, `timeline/` works out a document's history, and `updates/` finds and installs new versions.
- `components/ui/`: small shared controls (button, field, dialog, popover, menu item).
- `lib/`: helpers without UI, including `ejson.ts`, which turns Extended JSON into what is shown on screen.
- `services/mongoApiService.ts`: the only place that calls Tauri commands, with the types of what they take and return.

Conventions:

- Logic that can be wrong in interesting ways lives in plain TypeScript modules next to the components (`filter.ts`, `edit.ts`, `savedFilters.ts`, `indexDraft.ts`, `userForm.ts`, `databaseName.ts`) and has tests. Components stay thin.
- Styling is Tailwind with a small set of colour tokens defined in `src/index.css`, for a dark and a light theme.
- There is no global state library. `useExplorer` holds the tree and tabs; each collection tab keeps its own state and stays mounted while open.

## Backend (`src-tauri/src/`)

- `lib.rs`: application state, connection commands, command registration.
- `documents.rs`: reading pages of documents and the single-document changes.
- `filters.rs`: storage of saved and recent filters, and the files they are exported to and imported from; their shape is the frontend's (`savedFilters.ts`, `filterFile.ts`).
- `databases.rs`, `collections.rs`, `indexes.rs`, `users.rs`: database, collection, index and user management.
- `stats.rs`: database and collection statistics.
- `authz_move.rs`: moving a database's users and roles to a new name, for renames.
- `export.rs`, `export_documents.rs`, `import.rs`, `clone.rs`: the long-running operations. An export archive's manifest carries each collection's options and indexes, and the views that read from exported collections; an import creates each collection with its options, builds its indexes once its documents are in, then creates the views (a refused index or view is reported, not fatal).
- `import_documents.rs`: loading a JSON (Extended JSON array or lines) or CSV file into a collection, with its own small CSV reader. Each record goes through a mapping (left out, renamed, nested by a dotted name, converted to a type) and is added, merged into the matching document with `$set`, replaces it, or only updates it, matched by _id or chosen fields; writes go in batches of 500 through unordered inserts or one update command per batch.
- `cancellation.rs`: how a long-running operation is asked to stop.
- `secrets.rs`: connection strings in the operating system's credential store.
- `bulk.rs`: one change to every document a filter matches (set, remove, rename, convert), as an update pipeline shared by the preview and the change (MongoDB 4.2 or later). Up to 10,000 documents, the touched top-level fields are read before and after and kept in the change history, so the change can be undone document by document.
- `copy.rs`: copying the documents of a filter between collections, also across connections, in batches; a missing target collection is created with the source's options and removed if the copy doesn't finish; conflicts on _id are skipped (unordered inserts) or replaced (one update command per batch with upserts).
- `values.rs`: counting a field's values within a filter: the most frequent ones for filter suggestions, and its distribution (types with their ranges, documents missing it, most frequent values, number of different values) in one aggregation with `$facet`. Past a time limit, only the first 10,000 matching documents are counted.
- `backups.rs`: scheduled backups. Plans are kept in `backup_plans.json`; a task started with the application checks every 30 seconds for plans that are due (every few hours, every day or every week at a local time) and runs them with a connection of its own, through the same archive writer as Export database. Each backup is named `<database>_backup_<YYYYMMDD-HHMMSS>.zip`, and only archives named so are counted when the oldest beyond the number to keep are deleted. A backup missed while the application was closed runs once when it starts. Results are announced with the `backups-changed` event.
- `aggregate.rs`: aggregation pipelines. A preview runs the stages up to one, on the first documents when asked (after any stage that must come first), for the first results and within 10 seconds, and never runs `$out` or `$merge`; a full run returns the first 1,000 results, and one ending with `$out` or `$merge` counts as a write. Pipelines are typed in the syntax of the shell, read by `src/lib/shellSyntax.ts` into Extended JSON. `saved_pipelines.rs` keeps the pipelines saved per collection, in a file laid out like the saved filters.
- `shell.rs`: statements of the shell, as the frontend reads them from the syntax of mongosh (`src/lib/shellSyntax.ts` and `src/features/shell/shell.ts`): a collection's methods (find with sort, skip, limit, projection, count and explain; findOne, countDocuments, distinct, aggregate, the inserts, updates, replace and deletes, the index methods, stats, drop), the database's (getCollectionNames, runCommand, adminCommand, stats, dropDatabase) and show dbs. Statements that change data, including database commands not known to only read, are refused on a locked production connection. It is not JavaScript: no variables or loops. SQL is translated in the frontend (`src/features/sql/sql.ts`) into one of these statements, so the backend never sees SQL; an integration test runs the translations on MongoDB. Code for the drivers is written in the frontend too (`src/features/codegen/codegen.ts`), from the same Extended JSON.
- `performance.rs`: the counters of serverStatus (operations, connections, memory, network) and the time per collection from top, read every second by the frontend, which turns differences into rates (`src/features/performance/metrics.ts`) and draws them as SVG lines with the `--series-*` colors.
- `profiler.rs`: the database profiler's settings (`profile`), changing them (a write, refused on a locked production connection), and the latest 500 entries of `system.profile` with the filter, sort or pipeline each ran with. The frontend groups them by the shape of the query (`src/features/profiler/profiler.ts`).
- `validation.rs`: a collection's validator, level and action as listCollections stores them; how many stored documents a validator would refuse (`$nor`); applying one with collMod (a write). The rules are turned into and read back from `$jsonSchema` by `src/features/validation/validationRules.ts`.
- `relations.rs`: the relations of a database for its diagram: each collection sampled for fields that may hold references (ObjectId, or named like one), their values tried against the _id of every collection, and views read for their source and joins; bounded in collections and time. The frontend lays the boxes out with a deterministic force layout (`src/features/relations/layout.ts`) and draws them as SVG.
- `search_indexes.rs`: Atlas Search and Vector Search indexes through the driver's search index commands; the errors of a server without search are recognised and reported as "not available" rather than as failures.
- `changes.rs`: change streams. A watch opens the stream (so a server without them answers at once), then a task sends each change as a `collection-change` event tagged with the frontend's watch id, and `collection-watch-stopped` when it ends; `AppState.watches` keeps the tasks so that `stop_watch` aborts them. The integration test runs on a server of its own started as a one-member replica set.
- `gridfs.rs`: GridFS buckets (pairs of `<name>.files` and `<name>.chunks`), their files listed from `.files`, and files streamed between the disk and the driver's GridFS bucket in 256 KB pieces; an upload that fails is aborted so no cut file stays.
- `query_history.rs`: the queries run, newest first, in one file of the app data folder; the frontend writes each entry (`src/features/queryHistory/queryHistory.ts`) and its key keeps the same query once.
- `schema.rs`: the schema of a collection, from a random sample (`$sample`, 1,000 documents by default, at most 10,000): every field, nested ones and those of documents inside arrays included, with how many documents have it, its types, the range of numbers and dates, the length of arrays and a few examples.
- `explain.rs`: how the server runs a filter and sort, read from `explain`: the indexes used, a scan of the whole collection, a sort in memory, a lookup by _id, and, when measured, what was read and returned. Classic, express (MongoDB 8) and sharded plans are read alike. The words and the proposed index (equality, sort, range) are worked out in `src/features/plan/queryPlan.ts`.
- `schema_compare.rs`: compares two databases, possibly on different connections: collections and views present on one side only, collection options (numbers by value, fields in any order, unset validation level and action read as their defaults) and indexes (by name; the same index under another name is recognised, and options the server decides are ignored). Applying changes reads the reference again and runs them one by one in order: collections, then views, then dropped indexes, then the rest; options change through `collMod`, which can't change those fixed at creation.
- `operations.rs`: the operations a server is running, from `$currentOp` for every user (or only the user's own when it may not see the others), with the listing itself left out and the fields drivers add to commands removed; stopping one with `killOp`, which counts as a write. Their description in words is worked out in `src/features/operations/describe.ts`.
- `quality.rs`: data quality checks. One pass gives, for each field, its types (missing included) and how many documents hold an empty value. Repeated values are found the way a unique index compares them: a missing field counts as null, each element of an array as a value of its own, and a sparse or partial index leaves the same documents out. Past a time limit, only the first 10,000 matching documents are looked at.
- `sync.rs`: compares and synchronises the documents of two collections, possibly on different connections. The target is read first and remembered by key (_id or chosen fields) with a hash of each document that ignores the order of fields but not the types of values (up to 2,000,000 documents); the source is then read once, and each of its documents is found missing, different or identical. Copies, overwrites (keeping the target's _id) and deletions are written in batches during the same pass. Documents whose key is repeated on their side, or goes through an array, are never written.
- `roles.rs`: the custom roles of a database, with the users of that database holding each; creating, changing (permissions and inherited roles replaced as a whole) and deleting them. The frontend edits permissions on the database or one of its collections in groups of actions (`src/features/users/roleForm.ts`) and sends any other permission back unchanged.
- `references.rs`: references between documents, found by looking since MongoDB doesn't record them. Forward: the collections of the database holding a document with a given _id (collections named after the field first). Backward: the fields holding a document's _id, learned from a sample of 200 documents per collection and counted, within 20 seconds.
- `environments.rs`: a connection's environment, and the write lock of production connections. Every command that writes to a server calls `ensure_writable` first.
- `ssh.rs`: SSH tunnels, with the pure-Rust `russh` client (crypto by `ring`). A tunnel listens on a local port and forwards each connection through the SSH server to the first server of the connection string, which the driver then reaches directly (`directConnection=true`, and `tlsAllowInvalidHostnames=true` with TLS, as the certificate names the real host). The SSH server's key is recorded the first time and checked from then on. Its password or key passphrase is in the credential store under `ssh:<connection id>`; closing a tunnel cuts every connection that went through it.
- `connection_uri.rs`: hiding and restoring the password inside a connection string.
- `history.rs`: the changes made to documents from the application, kept so that they can be undone and redone.
- `observed.rs`: the changes seen while a collection's change stream was watched, kept for the history of each document.
- `dry_run.rs`: what a write of the shell would do, worked out without writing: the update is turned into aggregation stages the server runs on a sample of the documents it matches.
- `server_info.rs`: what the status bar says about a tab's server (its kind and MongoDB version).

Application state is a map of open MongoDB clients by connection id, plus what the long-running operations need.

## Contracts Between The Two

- Documents and values cross the boundary as canonical Extended JSON, in both directions.
  This keeps every BSON type and the order of fields. See ADR 0001.
- Filters and sorts are sent as Extended JSON text and parsed in the backend.
- Errors are strings meant to be shown to the user as they are. A command failing on the server goes through `server_errors::describe`, which puts common server errors in plain words (duplicate key, validation rules, permissions, time limit, unreachable server, refused credentials). A failure over a duplicate key is a JSON object instead, `{ "message", "duplicate" }`, read back by `readFailure` in the frontend service; the duplicate gives the index, the values and the document holding them, or how many documents share them when a unique index could not be built.
- Long-running operations take an id chosen by the frontend and a channel.
  They report progress on the channel and stop when `cancel_operation` is called with their id.

## Safety Rules In The Backend

These are deliberate and should survive refactoring:

- A value is updated or removed only if it still holds what the user saw; otherwise the change is refused.
- A field is added only while it is absent.
- Files are written under a `.part` name and renamed when complete.
- An interrupted import removes only the collection it was writing; an interrupted clone removes the database it created, which it first checked did not exist.
- Connection strings are never written to the application's own files, and saving one never falls back to clear text. See ADR 0002.

## Storage

In the application data directory:

- `connections.json`: id, name, environment and SSH settings of each saved connection, without any password.
- `collection_filters.json`: saved and recent filters, by connection and collection.
- `saved_pipelines.json`, `query_history.json`, `backup_plans.json`: saved pipelines, the queries run, and the backup plans.
- `observed_changes.jsonl`: the changes seen on watched collections, the latest 5,000.
- `change_history.jsonl`: the changes made to documents from the application, with the values before and after, so that they can be undone. One line per change or undo; the latest 1,000 changes are kept, and a connection's changes go with it when it is deleted. It holds document data in plain text.

In the operating system's credential store: one entry per connection, holding its connection string, and one for the password or key passphrase of its SSH server when it has one.

In the webview's local storage: interface preferences and conveniences only (theme, zoom, density, sidebar width, list or table view, wrapping, whether to look for updates, the tabs to reopen, the recent collections, the language of generated code, and the table columns of each collection, keyed by connection id, database and collection).

## Security Configuration

- A content security policy restricts the webview to the application's own resources.
- Tauri capabilities grant only the core and opener defaults, the open and save file dialogs, zooming the webview, and the updater with restarting the application to install an update.
- An update is installed only when it is signed with the key whose public half is in `src-tauri/tauri.conf.json`.
- The backend writes files only at paths the user chose in a system dialog.

## Testing

- `npm test`: frontend logic (vitest).
- `cargo test` in `src-tauri/`: backend logic, file formats, archive round trips.
- `npm run test:integration`: the commands themselves against a real MongoDB server (`src-tauri/src/integration_tests.rs`). The tests start a `mongod` of their own on a free port with an empty temporary data directory, and stop and delete it afterwards; they never connect to a server that is already running. Most share one server without access control, a standalone one, or a one-member replica set when `TALIATURI_TEST_REPLICA_SET=1`; those that need another start their own: a replica set for change streams, and a server with `--auth` whose first user, an administrator, is created through the localhost exception, while the commands run logged in as users with narrower roles. They need the `mongod` binary: `TALIATURI_TEST_MONGOD`, else the default Windows install directory, else `PATH`.
- `npm run test:servers -- 5.0 9.0` (`scripts/test-servers.mjs`): the same tests against each version given, standalone and as a replica set. Each version's `mongod` is the latest release of its series, kept in a cache outside the repository; from the large Windows archives it is read alone with ranged requests. `.github/workflows/ci.yml` runs it on Ubuntu.
- Those tests are behind the `integration-tests` Cargo feature rather than `#[ignore]`: they run the commands under Tauri's test runtime, and on Windows an executable that links it only loads with the application manifest. `build.rs` embeds that manifest in every target when the feature is on, and leaves the normal build alone when it is off.

## Known Weak Points

- Cloning copies documents through the application rather than on the server, which is slow for large databases.
- The table and list views render a page at a time and rely on paging rather than virtualisation.

## Documentation Boundary

This document describes how the code is organised today.
What is open belongs in `docs/ROADMAP.md`; decisions and their reasons belong in `docs/DECISIONS/`.
