# Taliaturi

A desktop GUI for MongoDB: browse, edit, query and administer your databases without writing every query by hand.

*Taliaturi* is Sicilian for "the one who watches".

![Taliaturi showing the documents of a collection, filtered by a condition written in plain English](docs/images/documents.png)

## What it does

- **Documents without queries**: list and table views, editing in place with each value's type kept, a visual
  filter of conditions and groups (also written in plain English), a search of every field, saved filters that can
  ask for a value each time, bulk changes, and undo of the changes made from the application.
- **Queries when you want them**: an aggregation pipeline built stage by stage with a preview of each stage, a shell
  that runs mongosh statements, and SQL translated to MongoDB, with a dry run that shows what a write would change
  before it runs. Any query can be turned into code for the Node.js, Python, Java and C# drivers.
- **Understanding the data**: the schema of a collection from a sample, the distribution of a field's values, data
  quality checks, whether a filter uses an index, and a diagram of the references between collections.
- **Administration**: indexes (Atlas Search and Vector Search included), validation rules, users and custom roles,
  operations in progress, slow queries, live server counters, a collection's change stream, and GridFS files.
- **Moving data**: import and export (JSON, CSV, whole databases as ZIP), copying and cloning between servers,
  scheduled backups, and comparing and synchronising collections, indexes and options between environments.
- **Safety**: production connections are read-only until unlocked, destructive actions are confirmed, and connection
  strings are kept in the operating system's credential store, never in a file.
- Several connections at once, SSH tunnels, tabs that keep their state, a command palette, light and dark themes.

Taliaturi works with MongoDB 5.0 or later.

![An aggregation pipeline with a preview of each stage, in the light theme](docs/images/aggregations.png)

![The schema of a collection worked out from a sample of its documents](docs/images/schema.png)

## Download

From the [latest release](https://github.com/taliaturi/taliaturi/releases/latest):

- **Windows 10 and 11**: `Taliaturi_<version>_x64-setup.exe`, installed for your user with no administrator rights.
- **Linux** (experimental): an AppImage, or a `.deb` for Debian and Ubuntu.
- **macOS** (experimental): a `.dmg` for Intel and Apple silicon Macs.

The installers are not signed with a certificate yet, so Windows and macOS warn the first time:
[Installing and updating](docs/guide/installing.md) says how to get past the warning. Installed copies update
themselves (on Linux, the AppImage does).

## Documentation

The [user guide](docs/guide/README.md) explains every feature, from the first connection to administering a server.

## Building from source

Prerequisites: Node.js 24, Rust, and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your
platform.

```
npm install
npm run tauri:dev
```

Tests: `npm test` for the frontend, `cargo test` in `src-tauri/` for the backend, `npm run test:integration` against
the MongoDB server installed on the machine, and `npm run test:servers -- 5.0 8.0` against the versions given, each
downloaded once. GitHub Actions runs them on every push (`.github/workflows/ci.yml`).

`npm run screenshots` takes the images in `docs/images` again, from the interface in Chrome with invented data.

How installers and updates are made is in `docs/RELEASING.md`; how the code is organised, in `docs/ARCHITECTURE.md`.

## Layout

- `src/`: the React and TypeScript interface
- `src-tauri/`: the Rust backend; its Tauri commands are the only path to MongoDB
- `docs/`: what the application does today (`docs/CURRENT_STATE.md`), how the code is organised
  (`docs/ARCHITECTURE.md`), what is open (`docs/ROADMAP.md`), and the decisions behind it (`docs/DECISIONS/`)

## Contributing

Bug reports, ideas and pull requests are welcome; see `CONTRIBUTING.md`. Contributors sign a contributor licence
agreement (`CLA.md`) once, when they open their first pull request. Security problems are reported privately, as
described in `SECURITY.md`.

## Licence

Taliaturi is free software, released under the GNU General Public License, version 3 only (`LICENSE`).

MongoDB is a trademark of MongoDB, Inc. Taliaturi is an independent project, not affiliated with or endorsed by
MongoDB, Inc.
