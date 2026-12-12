# Connecting to a server

## A new connection

Click **New connection** above the sidebar (or choose it in the command palette, Ctrl K). A connection can be entered
in two ways, and you can switch between them:

- **Fields**: host, port, user name, password and authentication database, or a DNS seed list as Atlas gives it
  (`mongodb+srv`). The fields write the connection string for you and keep any other options it has.
- **Connection string**: the string itself, as your provider gives it. A string the fields can't show, such as one
  listing several servers, is edited as text.

The password is hidden while you edit, in the connection string too; the eye beside it shows it. Saved connections
are kept in your operating system's credential store, never in a file.

Several connections can be open at once.

## SSH tunnels

When a server is reachable only through an SSH server (a "bastion" or "jump host"), turn on the SSH tunnel in the
connection form and give the SSH server's address, your user name, and either a password or a private key with its
passphrase.

The first time, Taliaturi records the SSH server's key. If a later connection presents a different key, it is
refused, as that may mean someone is intercepting the connection.

## TLS

TLS can be turned on from the connection form, with a certificate authority file, a client certificate, or, for test
servers only, permission to accept any certificate. The options are written into the connection string.

## Production connections

A connection can be marked as **Development**, **Test** or **Production**. A production connection:

- is shown in red;
- opens with its **writes locked**: nothing can change the data, and the refusal comes from Taliaturi's backend, not
  just from hidden buttons;
- once you choose **Unlock writes**, asks for confirmation before each change to a document;
- locks its writes again when it disconnects.

Use it for any server where a mistake would matter.

## Editing and removing connections

Each connection in the sidebar has a menu, opened with its **…** button or a right-click: **Edit connection…**,
**Delete connection…**, and the tools that belong to a whole server, such as **Create database…**,
**Import database…**, **Operations in progress** and **Performance**.

## What you see once connected

The sidebar lists the databases and collections your user's roles allow. The status bar shows the kind of server
(standalone, replica set or sharded cluster) and its MongoDB version.
