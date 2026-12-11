# ADR 0002: Connection Strings Live In The Operating System's Credential Store

Date: 2026-10-10
Status: accepted

## Context

A MongoDB connection string usually contains a user name and a password.
The application stored saved connections, strings included, as plain JSON in the application data directory, and sent the full string to the interface whenever a connection was edited.

## Decision

- Connection strings are stored in the operating system's credential store: Windows Credential Manager, macOS Keychain, or the Secret Service on Linux. `connections.json` holds only the id and the name of each connection.
- Saving never falls back to a file. If the credential store is unavailable the save fails with a message.
- Files written by earlier versions are migrated at startup. A string is removed from the file only after it has been read back from the credential store.
- When a saved connection is edited, the interface receives the string with the password replaced by a placeholder. The backend puts the saved password back when the placeholder is still there. The password is revealed only on request.

## Consequences

- The secret is protected by the user's operating system account rather than by anything the application would have to invent.
- A connection is tied to the machine and user account it was saved on; `connections.json` alone cannot be copied to another machine to carry the connections over.
- On Linux a Secret Service provider has to be running, or connections cannot be saved.
- Windows limits a credential to about 1,280 characters, which a normal connection string fits within.
