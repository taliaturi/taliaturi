# Privacy policy

Effective 1 January 2027. This policy covers the Taliaturi desktop application.

**In short:** Taliaturi has no accounts, advertising, analytics or telemetry. What it remembers stays on your
computer. The project receives none of your connections, credentials, queries or documents.

## What is kept on your computer

**In the operating system's credential store** (Windows Credential Manager, macOS Keychain, or the Secret Service on
Linux):

- the connection string of each saved connection, with the user name and password it contains;
- the password, or the private key's passphrase, of the SSH server a connection goes through.

**In the application's data folder**, in files that Taliaturi does not encrypt:

- **Connections**: their names and environments and, for SSH, the server's address, port and fingerprint, the user
  name, and the path of the private key file. The key itself is not copied.
- **Query history**: the latest 1,000 filters, pipelines and shell or SQL statements, as they were run.
- **Saved and recent filters, and saved pipelines**, with the values they contain.
- **Undo history**: about the latest 1,000 changes made from Taliaturi, with the values or whole documents before and
  after each change.
- **Observed changes**: several thousand of the latest changes seen while you watch a collection's live changes,
  whoever made them. They can include whole documents.
- **Backup plans**: what to back up, when, the folder you chose, and the result of the last run.
- **Settings and interface state**: preferences, table layouts, recent collections, the tabs to reopen if you turn
  that on, and the statements recently run in the shell of each connection.

The histories, filters and pipelines can therefore contain personal data from your databases, and anything you type
in the shell, including a password. Anyone who can read your user account's files can read them.

Exports, backups and downloaded files are written only where you choose.

## What is sent, and to whom

- **The servers you connect to.** Your credentials, queries and changes go to the MongoDB servers, and through the SSH
  servers, that you configure. Whoever runs those servers decides how that data is handled. Whether the connection is
  encrypted depends on its settings.
- **GitHub, for updates.** A few seconds after it starts, and when you ask, Taliaturi looks for a newer version on
  GitHub, and downloads it from there if you choose to install it. As with any download, GitHub receives your IP
  address and ordinary request details. No connection, query or document is sent. You can turn off the check at
  startup in **Settings → Updates**. GitHub's own
  [privacy statement](https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement) applies.
  The project sees only how many times each file was downloaded, not by whom.

Taliaturi shows its window with the web component of your operating system: Microsoft Edge WebView2 on Windows, WebKit
on macOS and Linux. That component belongs to its supplier, and may send the supplier diagnostic data according to
your system's settings. Taliaturi does not control or receive that data.

## Deleting your data

- **Deleting a connection** in Taliaturi removes its entries from the credential store, its undo history, its observed
  changes and its filters. Its query history, saved pipelines, backup plans and interface state stay until you delete
  them as below.
- **Query history** can be removed one entry at a time, or all at once, from its window. The statements the shell
  recalls for each connection are kept separately, with the interface state.
- **Backup plans** can be deleted in Taliaturi. The backups already made stay in their folder.
- **To delete everything**, first delete your connections in Taliaturi, so that the credential store is emptied too.
  Then close it and delete its folders:
  - Windows: `%APPDATA%\com.taliaturi.app` and `%LOCALAPPDATA%\com.taliaturi.app`
  - macOS: `~/Library/Application Support/com.taliaturi.app` and `~/Library/WebKit/com.taliaturi.app`
  - Linux: `~/.local/share/com.taliaturi.app`

Uninstalling the application does not by itself remove the entries in the credential store.

## If you write to us

If you open an issue on GitHub or send an email, we receive what you choose to include, and use it only to answer you
and to fix the problem. Issues are public: leave connection strings, passwords and real data out of them. If you ask,
we delete from our mailbox the emails you sent and our replies to them.

## Changes and contact

Changes to this policy are published in this file, and its history shows every earlier version. If a future version of
Taliaturi handles data differently, this policy will be updated before that version is released.

Questions: taliaturi@protonmail.com.
