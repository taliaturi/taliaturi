# Understanding the data

## Schema

A collection's **Schema** section reads a random sample of 100, 1,000 or 10,000 documents and shows every field as a
tree, nested fields and fields of documents inside arrays included, with:

- how often it appears;
- its types, with mixed types flagged;
- the range of numbers and dates, and the length of arrays;
- examples of its values.

A field opens the distribution of its values, and a field missing from some documents shows those documents.

## Distribution of a field

From the documents' toolbar, a column's menu or a value's menu, the distribution of a field within the current filter
shows its types, the range of numbers and dates, how many documents miss it or hold null, and its 50 most frequent
values with how many documents hold each. Click a value, the missing row or the null row to add it to the filter.

## Data quality

The data quality check, under **More** in the Documents section, looks at the documents of the current filter and
lists, for every field:

- how many documents miss it, hold null, or hold an empty value;
- fields holding values of types that don't compare with each other.

It also finds values that several documents share, in one field or in several together, with a button that filters to
them: useful before creating a unique index.

The form that creates a unique index also looks for repeated values while you fill it in, and warns before you
create an index the server would refuse.

## Relations diagram

A database's **Relations diagram** draws its collections as boxes with their fields and types, and arrows for the
references found in the data. A field refers to another collection when its sampled values are mostly the `_id` of
that collection's documents, whether it is an ObjectId or a field named like `customerId`, `customer_id`,
`productIds` or `itemRef`. Views show the collections they read and join, dashed.

Boxes can be dragged, the drawing zooms and pans, an arrow explains itself under the pointer, and double-clicking a
box opens the collection. Up to 60 collections are drawn; past that, or after 30 seconds, the diagram says it is
partial.
