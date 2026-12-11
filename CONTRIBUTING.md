# Contributing

Thank you for helping. Bug reports, ideas and code are all welcome.

## Reporting a bug or asking for a feature

Open an issue and choose the form that fits. For a bug, say what you did, what you expected and what happened, with
the versions of Taliaturi, of the MongoDB server and of the operating system. Leave connection strings, passwords
and real data out of issues: describe the shape of the documents instead.

A security problem is never reported in an issue: see `SECURITY.md`.

## Before writing code

For anything larger than a small fix, open an issue first and describe what you want to change. It saves you work
on something that may not fit, and lets the change be shaped before it is written.

## Building and testing

See "Building from source" in `README.md`. Before opening a pull request:

- `npx tsc --noEmit` and `npm test` pass for the interface;
- `cargo test` passes in `src-tauri/`;
- `npm run test:integration` passes when the change touches how the application talks to MongoDB. It starts a
  throwaway `mongod` of its own and needs the binary: set `TALIATURI_TEST_MONGOD` to its path if it is not installed
  in the default place.

GitHub Actions runs the same checks on every pull request.

## How the code is written

- Everything that touches MongoDB or the file system is a Tauri command in Rust; the interface never makes network
  requests of its own. Documents cross between the two as canonical Extended JSON (`docs/DECISIONS/0001-*`).
- The interface is in English only, in plain words: messages say what happened and what to do, not error codes.
- Destructive actions are confirmed, and refused on a production connection while its writes are locked.
- New behaviour comes with tests: unit tests next to the code, integration tests in
  `src-tauri/src/integration_tests.rs` for commands that run against a server.
- Follow the style of the surrounding code; comments explain why, not what.
- Commit messages start with a short sentence in the imperative ("Show the size of each index"), with more detail
  below when the reason isn't obvious.

`docs/ARCHITECTURE.md` describes how the code is organised.

## Contributor licence agreement

Before a first pull request can be merged, its author signs the contributor licence agreement in `CLA.md`. A bot
asks for it in the pull request; signing takes one comment and covers all later contributions.

You keep the copyright of what you contribute. The agreement gives the project the right to distribute your
contribution under the GPL and under other licences, so that the project can also offer a commercial licence to
companies that cannot use GPL software, which helps pay for its development.

## Conduct

Everyone taking part is expected to follow `CODE_OF_CONDUCT.md`.
