# Two-way sync — Round 1 exercise

Tequity Round 1: design (and optionally demo) a two-way sync of customer
and contact records between Salesforce and the Tequity portal (Postgres).

## Deliverables

1. `DESIGN.md` — the design document (main piece)
2. Full, unedited AI chat history (exported at submission time, not in git)
3. This git repository, with every commit kept (do not squash)
4. Optional code demo (TypeScript, Node 20+, fake Salesforce) — see `ROADMAP.md`

## How to work this repo

Read `ROADMAP.md` and build in that order. Commit at every decision point
with a message that says what was decided, e.g.:

```
docs: assume 20 edits/sec peak; derive outage backlog from it
docs: field-level last-writer-wins on occurredAt vs portal server time
```

## Status

Design in progress — skeleton created, assumptions are the next step.
