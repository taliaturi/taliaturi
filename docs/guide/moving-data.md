# Moving data

Long jobs (exports, imports, copies, clones, syncs) go on in the background when you close their window. The status
bar follows them and opens their window again. Closing the application while one runs asks first.

## Exporting

- **Documents**: from a collection's menu (**Export documents…**), the documents of a collection or of a query's
  results are written to **JSON** (Extended JSON, keeping every type) or **CSV**.
- **A whole database**: **Export database…** writes a ZIP archive with every collection, their options, indexes and
  views.

Once written, **Show in folder** opens its folder with the file selected.

## Importing

- **Documents**: **Import documents…** reads a JSON or CSV file into a collection. Each field can be kept, left out,
  renamed (dotted names nest it) or converted to another type, and records can be added as new documents, merged into
  matching ones, replace them, or only update them. A preview shows the first records as they will be written.
- **A whole database**: **Import database…** (from the connection's menu) creates a new database from a ZIP archive;
  **Import into this database…** (from a database's menu) adds to an existing one. Collections are recreated with
  their options, indexes and views; existing ones are skipped or replaced.

## Copying and cloning

- **Copy to another collection…** copies a document, the current filter's documents or a whole collection to a
  collection on the same or another connection. See [Copying documents elsewhere](documents.md#copying-documents-elsewhere).
- **Clone database…** copies a whole database, with its options, indexes and views.
- **Rename database…** copies the database under the new name, then removes the original only if the copy holds the
  same number of documents.

## Scheduled backups

A database's **Scheduled backups** writes a ZIP archive to a folder every few hours, every day, or every week at a set
time, keeping only the latest archives. Backups run while Taliaturi is open; one missed while it was closed runs when
it starts, and a failure is announced across the top of the window. An archive is restored from the same window.

## Comparing and synchronising

**Two databases** (**Compare with another database**), on the same connection or on two, for instance development
and production, are compared in their collections, views, collection options and indexes. The target can then be made
like the reference in what you choose: missing collections and indexes, changed options, and, only if you ask,
rebuilding a different index or dropping an extra one. On production it asks first.

**The documents of two collections**, on any connections, are compared paired by `_id` or by fields you choose,
ignoring fields you choose. You see how many are identical, missing, different and extra, and can open two different
ones side by side. The target can then be made like the reference by copying what it lacks, overwriting what differs
and, only when asked, deleting what only it has. A sync can't be undone, so check the comparison first, and
consider a backup of the target.
