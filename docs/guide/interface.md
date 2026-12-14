# Finding your way around

## The sidebar

The sidebar shows your connections, their databases and their collections. Every item has a menu, from its **…**
button or a right-click.

- **Filter by name**: type in the box above the tree. It searches every database of the open connections and shows
  matches in bold.
- **Keyboard**: the arrow keys move through the tree; Right opens an item, Left closes it or goes up.
- **Hide it** with Ctrl B, or from the status bar, to give the documents more room.

A database's menu holds its tools: **Create collection…**, **Open shell**, **Statistics**, **Relations diagram**,
**Slow queries**, **Files (GridFS)**, **Export database…**, **Import into this database…**, **Clone database…**,
**Compare with another database**, **Scheduled backups**, **Users and roles**, **Rename database…** and
**Delete database…**.

A collection's menu opens, renames, imports and exports documents, copies it to another collection, and deletes it.
Renaming a collection keeps its saved filters, and its open tabs follow it.

## Tabs

Each collection opens in a tab of its own, which keeps its filter, pipeline and results while you work elsewhere.

- **Rename** a tab by double-clicking it, with F2, or from its menu (an empty name gives back the collection's).
- **Duplicate** it to work on the same collection twice.
- **Close** it with Ctrl W, or close the others or those to its right with a right-click.

Inside a collection's tab, its sections are tabs too: **Documents**, **Aggregations**, **Schema**, **Indexes**,
**Validation**, **Live changes**, **Undo history** and **Statistics**.

Tools used for a while, such as Performance, Operations in progress, Statistics, Relations diagram, Slow queries,
Files, Compare with another database, Scheduled backups, and Users and roles, also open in a tab.

Closing a tab, disconnecting or closing the window asks first when it would lose an unsaved pipeline, a shell script,
changes to a document, or an export, import or copy in progress.

## The command palette

Ctrl K opens the command palette. Type to reach any collection, saved filter or action, including every command of
the open tab, its database and its connection.

## The start screen

With no tab open, the start screen lists the last eight collections you opened. Click one to open it, connecting
first if needed.

## The status bar

The status bar, at the bottom, shows the open tab's server and, in the Documents section, what is shown and when it
was read. It also follows long jobs (exports, imports, copies, clones, syncs): they go on when their window is
closed, and the status bar opens it again.

## Settings

Open **Settings** with Ctrl , from the footer, or from the command palette. They are kept on this computer:

- **Appearance**: light or dark theme, and the size of everything.
- **Documents**: a compact list, and the value distribution shown under the table's column names.
- **Shell**: whether a statement that writes is shown as a dry run first.
- **Dates**: local time or UTC.
- **Startup**: whether the tabs open when you closed the application come back.
- **Updates**: whether to look for a newer version at startup.
- **Keyboard**: the list of shortcuts.
- **About**: the licence of Taliaturi, and **Third-party licences**, those of the software it is built with.

## Size and readability

Ctrl + and Ctrl − make everything bigger or smaller, and Ctrl 0 goes back to normal. Dates and numbers are written in
English ("25 Oct 2026", "1,204"). Dates show in local time, with UTC on hover; a value's menu switches them to UTC.

## Keyboard shortcuts

| Keys | What they do |
|---|---|
| Ctrl K | Commands, collections and saved filters |
| Ctrl , | Settings |
| Ctrl F | Search all fields of the documents |
| F5 | Refresh the documents |
| Ctrl Z | Undo the latest change to the documents |
| Ctrl Y or Ctrl Shift Z | Redo the latest change undone |
| Del | Delete the document of the selected cell or value |
| Enter, F2 or double-click | Edit the selected value |
| Ctrl Enter | Save, insert or run what is being written |
| Esc | Cancel an edit, close a menu or a dialog |
| Ctrl W | Close the tab |
| Ctrl B | Hide or show the sidebar |
| ↑ ↓ → ← | Move in the sidebar, open and close |
| Ctrl + / Ctrl − / Ctrl 0 | Bigger, smaller, normal size |

On macOS, use Cmd in place of Ctrl.
