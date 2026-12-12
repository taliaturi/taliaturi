# Administration

## Users and roles

A database's **Users and roles** lists its users and their roles, and creates, edits and deletes them, including
changing a password.

**Custom roles** can be created and edited too: their permissions on the whole database or on one collection, chosen
by what they allow (read, insert, update, remove, create indexes…), and the roles they inherit.

## Operations in progress

A connection's **Operations in progress** shows what the server is doing, refreshed every two seconds, longest
running first. Each operation is described in words ("reading a collection", "building an index", with how far it is)
with who runs it, for how long, whether it reads every document or waits for a lock, and its command.

An operation can be stopped, after a confirmation, unless the connection is a production one with its writes locked.
Taliaturi's own operations are marked as such.

## Performance

A connection's **Performance** reads the server's counters every second and charts the last two minutes:

- operations per second, by kind;
- connections open;
- resident and virtual memory;
- network traffic in and out.

The busiest collections of the last second are listed where the server allows it. Charts can be paused.

## Slow queries

A database's **Slow queries** shows the profiler's settings and turns it on, for operations slower than a threshold
or for all of them, and off again.

The operations it recorded are grouped by the shape of their query (the same fields and operators, whatever the
values), the ones that took the most time in all first, with how often they ran, their average and total time,
documents examined against documents returned, and the plan. Warnings point out collection scans, many documents
examined per result, and sorts done in memory. A query can be opened on the collection's documents, where the index
that would serve it is proposed.

Turning the profiler on or off asks first on a production connection, and is refused while its writes are locked.

## Live changes

A collection's **Live changes** watches every insert, update, replace and delete made to it from then on, by any
application, newest first, with the document's `_id`, the fields an update set or removed, and the whole document if
you ask for it. You can narrow the kinds of operations to watch.

Watching goes on while you use other sections, and stops with **Stop** or when the tab closes. What it sees is also
kept on this computer for the [history of each document](undo.md#the-history-of-a-document).

Live changes need a replica set or a sharded cluster; a standalone server has no change streams, and Taliaturi says
so.

## Files (GridFS)

A database's **Files (GridFS)** lists the files of a bucket, newest first, searched by name, with their size, upload
time and metadata. Files can be uploaded (several at once), saved to the disk, renamed and deleted. Files move in
pieces, so large ones don't fill the memory. Uploads, renames and deletes are refused while a production
connection's writes are locked.

## Statistics

A database's and a collection's **Statistics** show their sizes and counts, with a breakdown by collection for a
database, and a collection's options.

## Databases and collections

From the sidebar's menus: **Create database…** (with its first collection), **Create collection…** (plain or
capped), **Rename collection…**, **Rename database…**, **Delete collection…** and **Delete database…**. Deleting a
database or a collection is confirmed by typing its name.
