# ADR 0001: Rust Commands As The Only Backend, Extended JSON As The Data Contract

Date: 2026-10-10
Status: accepted

## Context

The application had drifted into two backends: Tauri commands in Rust and a local Node HTTP server that the frontend also called.
The Node server listened on every network interface without authentication and accepted arbitrary connection strings.

Separately, a document viewer and editor has to move BSON values between the database and a web interface.
Plain JSON cannot tell a 32-bit integer from a 64-bit one or from a double, has no ObjectId, date or decimal type, and loses precision on integers beyond 2^53.

## Decision

- Every operation against MongoDB or the file system is a Tauri command implemented in Rust. The frontend makes no network requests of its own. The Node server was deleted.
- Documents and values cross between backend and frontend as canonical Extended JSON, in both directions. Filters and sorts are sent as Extended JSON text and parsed in the backend.

## Consequences

- One code path to secure and to test, and no local port for other programs to reach.
- Types survive a round trip: a value can be read, shown, edited and written back with the type it had.
- The frontend needs a layer that turns Extended JSON into something readable (`src/lib/ejson.ts`), and editors must produce Extended JSON of an explicit type rather than guess one.
- The same format is used for exported files, so an export can be imported back without loss.
- Field order is preserved end to end, with one exception inherent to JavaScript: field names that are whole numbers are moved ahead of the others when a document is parsed in the webview.
