# Security

Taliaturi holds the keys to people's databases, so security problems are taken seriously.

## Reporting a vulnerability

Report it privately, never in a public issue: on the repository's **Security** tab, choose **Report a
vulnerability**. Only the maintainers see the report.
If that is not possible, write to taliaturi@protonmail.com.

Please include what an attacker could do, the steps to reproduce it, and the version of Taliaturi and of the
operating system. Leave real connection strings and data out.

You will get an answer within seven days. Once a fix is released, the report is published as a security advisory,
crediting you unless you prefer otherwise.

## Supported versions

Only the latest release receives security fixes. Installed copies look for updates at startup, unless that is
turned off in Settings.

## What is in scope

- how connection strings, passwords and SSH keys are stored and handled;
- the updater, and the signature it checks before installing;
- anything that would let a file, a document read from a server or a server's answer run code or reach the
  user's files;
- anything that would make a write happen on a production connection while its writes are locked.

Problems in MongoDB itself, in its drivers or in Tauri belong to those projects; if you are unsure, report it here
and it will be passed on.
