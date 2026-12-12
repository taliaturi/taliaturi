# Taliaturi User Guide

Taliaturi is a desktop application for working with MongoDB: browsing and editing documents without writing
queries, running queries when you want to, understanding what the data holds, and administering servers.

## Contents

1. [Installing and updating](installing.md)
2. [Connecting to a server](connections.md): saved connections, SSH tunnels, TLS, and production connections
3. [Finding your way around](interface.md): the sidebar, tabs, the command palette, settings and keyboard shortcuts
4. [Working with documents](documents.md): viewing, editing, inserting, bulk changes, references and comparisons
5. [Filtering and sorting](filters.md): the visual filter, plain-English filters, saved filters and index usage
6. [Undo and the history of a document](undo.md)
7. [Aggregations](aggregations.md): pipelines built stage by stage
8. [The shell and SQL](shell.md): mongosh statements, SQL, the dry run, generated code and the query history
9. [Understanding the data](understanding-data.md): schema, value distribution, data quality and the relations diagram
10. [Indexes and validation](indexes-and-validation.md): indexes, Atlas Search indexes and validation rules
11. [Moving data](moving-data.md): import and export, copying, cloning, backups, and comparing and synchronising
12. [Administration](administration.md): users and roles, operations in progress, performance, slow queries, live
    changes and GridFS files

## Requirements

- MongoDB 5.0 or later: a standalone server, a replica set, a sharded cluster or Atlas. Some features need a replica
  set (live changes) or Atlas (search indexes); the guide says where.
- Windows 10 or 11. Builds for Linux and macOS are available and still experimental.

## A few principles

- **Nothing is lost silently.** Deleting something that can't be undone asks first; a document deleted or a field
  removed can be undone at once.
- **Production is protected.** A connection marked as production opens with its writes locked. See
  [Production connections](connections.md#production-connections).
- **Types are kept.** Values are shown and edited with their MongoDB type (a 64-bit integer stays a 64-bit integer,
  a date stays a date), and files exported by Taliaturi can be imported back without loss.
- **Your credentials stay with you.** Connection strings are kept in the operating system's credential store
  (Windows Credential Manager, macOS Keychain, or the Secret Service on Linux), never in a file, and Taliaturi sends
  nothing anywhere but to the servers you connect to and, to look for updates, to GitHub.
