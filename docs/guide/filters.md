# Filtering and sorting

The filter bar above the documents narrows them down without writing a query.

## The visual filter

A filter is made of **conditions**: a field, an operator and a value. Conditions can be combined with **AND** or
**OR**, in groups for anything more complex.

While you build a condition, the most frequent values of its field are listed, with how many documents hold each,
among the documents the rest of the filter matches.

Dates can be kept **in words**: *in the last 7 days*, *older than 30 days*, *this month*, *on a given day*. They are
turned into dates (local time, weeks starting on Monday) each time the filter runs, so a saved filter keeps meaning
"the last 7 days".

You can also filter by clicking: a value's menu filters to it, and so does a value or a band in the chart under a
column's name.

## Searching every field

Ctrl F goes to the search box, which looks for a text in every field of the documents, without choosing one.

## A filter in plain English

Write a filter as a sentence, for example *status is active and total over 100* or *created in the last 30 days*.
Taliaturi reads it with fixed rules (no AI, and nothing is sent anywhere) and shows the conditions it understood
before applying them, so you can correct them.

## Sorting

Choose the field to sort by, ascending or descending, from the sort control next to the filter, or from a column's
menu in the table (**Sort ascending**, **Sort descending**).

## JSON mode

For anything the visual filter can't express, switch to the JSON mode and write the filter and sort as MongoDB
Extended JSON.

## Saved and recent filters

Each collection keeps the filters you save and those you used recently.

A saved filter can **ask for some of its values** each time it is applied: save a condition such as
*customer is ?*, and when you apply the filter Taliaturi asks for the customer, offering the value it was saved with.

Saved filters can be **exported** to a file, for one collection or for every collection of a connection, and
**imported** on another computer, to share them with a team. The file holds nothing about the connection, its
address or its credentials.

## Does the filter use an index?

The results bar says whether the current filter and sort use an index, without running the query. Click it for an
explanation in words of what the server does, measured on the current page, and a proposal for the index that would
serve the query. The proposal opens the index form with its fields already filled in.
