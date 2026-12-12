# Undo and the history of a document

## Undo and redo

Changes to documents made from Taliaturi can be undone: edits, inserts, replacements, deletes and bulk changes.
Copies, imports and synchronisations between collections are not undone this way.

- Right after a change, a bar offers **Undo**.
- **Ctrl Z** undoes the latest change; **Ctrl Y** (or Ctrl Shift Z) redoes it.
- A collection's **Undo history** section lists every change made from this computer, each with a way to undo it.
  Going back to a point undoes that change and every later one, the latest first.

An undo goes through only if what the change left is still there, untouched. If someone changed those documents
since, the undo stops and says so, rather than overwriting their work.

## The history of a document

A document's menu opens **History of this document**: every change made to it from Taliaturi, with its undos and
redos, and every change seen while its collection's [live changes](administration.md#live-changes) were watched,
whoever made it.

Move the slider to see the document as it was at each moment, with the fields that differ from now marked. Where
something changed it while nothing was watching, the moment is marked and the versions before it are approximate.

**Restore this version** puts a moment back. It is a change like any other, so it can be undone, and it asks first
on a production connection or when the version is approximate.

The history is kept on this computer only.
