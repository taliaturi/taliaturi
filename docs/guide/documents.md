# Working with documents

Open a collection and its **Documents** section shows its documents, a page at a time.

## List and table

- **List view** shows each document as a tree of fields, with objects and arrays to open.
- **Table view** shows a column per field. Click a cell to select it. Clicking an object or an array opens the
  **details panel** beside the table, which shows the selected document whole and follows the selection.

In the table:

- **Columns** can be chosen among all fields, nested ones included, pinned to the left, reordered by dragging their
  headers, and resized. The layout is remembered per collection.
- **Under each column's name**, a small chart shows how its values spread in a sample of up to 1,000 documents of
  the filter: a histogram for numbers and dates, the most frequent values otherwise, how many documents have the
  field when not all do, and a mark when its types are mixed. Click a value or a band to filter to it. It can be
  turned off in Settings.
- **Long values** can wrap over a few lines instead of being cut.

Values and documents have menus, opened with a right-click or their **…** button. The less used actions on the
documents of the current filter are under **More**.

## Editing

- **A single value**: double-click it (or Enter, or F2) and change it in place. Its type is shown and kept, and can be
  changed.
- **A whole document in place**: click the pencil next to it. Names, values and types change where they are shown;
  rows can be added, renamed and removed; each change is marked and can be reverted one by one. **Update** saves them
  all at once, writing only the fields that changed.
- **As Extended JSON**: any document, object or array can be edited as text instead, switching back and forth with
  the field-by-field editor.
- **Adding a field or an item**: use the **+** next to an object or an array, or a value's menu to add one right above
  or below it.
- **Renaming a field**: double-click its name or use its menu, in this document only or in every document of the
  filter or collection that has it.

Taliaturi never overwrites a change someone else made in the meantime. If a value changed since it was read, the
save is refused, the editor shows what the value holds now, and you choose whether to keep it or save over it.

Deleting a document or removing a field happens at once, with **Undo** offered.

## Inserting

A new document is filled in field by field, starting from a row for every field the collection's documents usually
have, each with its usual type. Fields left empty are not inserted. You can write the document as Extended JSON
instead. A document can also be duplicated from its menu.

## Changing many documents at once

From **More**, a field can be set, renamed, removed or converted to another type in every document of the current
filter. Before anything is written you see how many documents change, the first ones before and after, and any
values a conversion can't convert. Up to 10,000 documents, such a change can be undone.

## Following references

A value that refers to another document (an ObjectId, or an id in a field named like `customerId`) has an arrow next
to it that opens that document. A document's menu also finds the documents that refer to it, by collection and
field.

## Comparing two documents

Mark a document for comparison from its menu, then compare it with another, in any tab. You can also compare a
document with the one having the same `_id` on another connection, database or collection. The comparison marks
values that differ, fields found on one side only, and changes of type.

## Long values

Any value opens whole from its menu (**View whole value**), with its size, wrapped or not, and copyable. A JSON Web
Token is shown decoded (with its times as dates and whether it has expired), JSON written into a string is indented,
Base64 holding text is decoded, and a URL's parameters are listed.

## Copying documents elsewhere

A document, the documents of the current filter, or a whole collection (from the sidebar) can be copied into a
collection on the same or another connection, new or existing. A new collection gets the source's options, and the
indexes can come along. Documents whose `_id` is already there are either left out or replace the target's. A copy
can be cancelled.

## When a write is refused

A write refused over a duplicate key says which values are taken and by which document, with a button that filters
to it.
