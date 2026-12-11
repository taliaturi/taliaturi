# Roadmap

Last updated: 2026-12-11
Owner: project lead
Status: authoritative

## Purpose

This roadmap lists what is open.
What is already done is described in `docs/CURRENT_STATE.md`, and is not repeated here.

## Where The Project Stands

The 39 features of `docs/FEATURE_PLAN.md` exist and are usable.
The application has not been released yet; the first release is to be 0.2.0.

## Open Work

The items below are known gaps. Their order has not been decided by the project lead; they are grouped, not ranked.

### New features

Every feature of `docs/FEATURE_PLAN.md` is done. Which features come next has not been decided.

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
