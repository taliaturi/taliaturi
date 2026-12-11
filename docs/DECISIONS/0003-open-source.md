# ADR 0003: Taliaturi Is Open Source

Date: 2026-12-11
Status: accepted

## Context

MongoDB Compass, the official tool, is free. A closed tool with paid modules would struggle to win users against it,
and a database tool asks for a lot of trust: it holds the credentials of production servers.

## Decision

- The code is released under the GNU General Public License, version 3 only.
- Contributors sign a contributor licence agreement (`CLA.md`, based on the Harmony agreement), so that the project
  can also offer the code under a commercial licence.
- Every feature of the application is free for individual use. There are no paid modules.
- Revenue, when the project has users, comes from what serves teams: a team edition under a commercial licence, a
  sync service, and commercial licences and support for companies that cannot use GPL software.
- The product is described as "a GUI for MongoDB". MongoDB is a trademark of MongoDB, Inc., which the project's
  public pages say, with the notice that Taliaturi is not affiliated with it.

## Consequences

- Anyone may read, build and fork the application. What a fork cannot copy is a hosted sync service and the trust
  in the name.
- Every contribution needs a signed agreement before it is merged.
- What goes into the repository is public, history included: no secrets, no private addresses, no internal plans.
