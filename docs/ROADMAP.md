# Roadmap

Last updated: 2027-01-01
Owner: project lead
Status: authoritative

## Purpose

This roadmap lists what is open.
What is already done is described in `docs/CURRENT_STATE.md`, and is not repeated here.

## Where The Project Stands

The features described in `docs/CURRENT_STATE.md` exist and are usable.
The application has not been released yet; the first release is to be 0.2.0.

## Open Work

The items below are known gaps. The high-priority ones come first; the order of the others has not been decided by the
project lead, and they are grouped, not ranked.

### High priority

Data left on the computer after the user asked to delete it. `PRIVACY.md` describes today's behaviour, so update it with
each fix:

- deleting a connection leaves its query history, saved pipelines, backup plans and interface state, including the
  statements recently run in its shell
- clearing the query history leaves the statements each connection's shell recalls, which are kept separately and can
  contain a password typed there

### New features

Which features come next has not been decided.

### First release

The icon, the Windows setup program and updates from inside the application exist, and the release process works (see `docs/RELEASING.md`). Before a first release to users:

- opening the code: making the repository public, with the contributor licence agreement turned on
- signed builds for Windows, macOS and Linux, made in GitHub Actions

### Confidence in what exists

- the user interface has no automated tests

### Smaller known limits

The ones most likely to be felt:

- cloning a large database is slow, because documents pass through the application
- importing a ZIP archive into an existing database can only skip or replace a collection already there, not merge into it (a JSON or CSV file can be merged into a collection)
- the filter and sort written as JSON must be strict Extended JSON, while pipelines and the shell take the syntax of mongosh
- installing the same version again over an installed one can leave the older program in place

## Explicitly Deferred

- detailed phase-by-phase historical narration
- manual version tables for many files
- broad "production-ready" claims without validation gates
