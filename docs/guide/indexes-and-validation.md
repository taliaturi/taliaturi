# Indexes and validation

## Indexes

A collection's **Indexes** section lists its indexes with their size and how much each is used, so you can spot the
ones nobody uses. From there you can create, hide and drop indexes.

To find which index a query needs, see [Does the filter use an index?](filters.md#does-the-filter-use-an-index) and
[Slow queries](administration.md#slow-queries).

## Atlas Search and Vector Search indexes

On Atlas, or a local Atlas deployment, the Indexes section also lists the collection's search indexes, with their
status in words: ready, building (followed while it builds), or failed with the server's message.

New ones start from a template: dynamic mapping for text search, or a vector field with its dimensions and
similarity. Definitions can be edited, and indexes dropped. A plain MongoDB server, which has no search, says that
search needs Atlas.

## Validation

A collection's **Validation** section sets the rules every inserted or updated document must follow, field by field:

- required or not;
- types;
- smallest and largest value, text length, a pattern, allowed values;
- a description.

Fields inside documents are included. The rules are written as the `$jsonSchema` MongoDB checks, and can be edited as
text instead.

- **Propose** rules from a sample of the documents, to start from what the data already looks like.
- **Check** the rules against the documents already stored: how many would fail, with a few of their `_id`.
- **Apply** them, choosing the level (every write, only documents that already pass, or off) and what happens to a
  failing write (refused, or only logged).

Removing every rule removes validation. Changing validation is refused while a production connection's writes are
locked.
