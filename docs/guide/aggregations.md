# Aggregations

A collection's **Aggregations** section builds a pipeline stage by stage.

## Building a pipeline

Add a stage and choose it from the common stages (`$match`, `$group`, `$project`, `$lookup`, `$unwind`, `$sort` and
others). Each starts with a body to fill in, written in the syntax of the shell: keys without quotes,
`ObjectId(…)`, `ISODate(…)`, regular expressions.

Beside each stage you see what it passes on to the next, on the first 1,000 documents unless you ask for more, so you
can follow how the data changes step by step.

The stage editors have colours, line numbers, matching brackets, completion, undo (Ctrl Z) and search (Ctrl F).
Ctrl Enter runs the pipeline.

Stages can be turned off, moved and removed.

## Results

The results of the whole pipeline are shown as a list or a table, with the same features as the documents: objects
and arrays to open, columns to arrange, and sorting by a column among the results read. Documents and values can be
copied as Extended JSON or as in the shell.

## Saving and sharing

- The whole pipeline can be edited or pasted as text, and copied.
- Pipelines can be saved per collection.
- A pipeline can be shown as code for the Node.js, Python, Java and C# drivers (see
  [Generated code](shell.md#generated-code)).

## Pipelines that write

A pipeline ending with `$out` or `$merge` writes to a collection. Taliaturi asks before running it, and refuses it on
a production connection whose writes are locked.

## Atlas Search

On Atlas, the stage list also offers `$search`, `$searchMeta` and `$vectorSearch`. See
[Search indexes](indexes-and-validation.md#atlas-search-and-vector-search-indexes).
