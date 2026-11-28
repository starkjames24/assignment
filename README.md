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

## Optional demo

DESIGN.md §1–§12 is complete. An executable demo of the four graded
rules (duplicate, out-of-order, loop, restart-with-Salesforce-down)
lives in `src/` against a fake Salesforce:

```bash
npm install
npm run demo
```

See `DEMO.md` for the check-to-section mapping and the demo's stated
simplifications (JSON file standing in for Postgres, etc.).

## Status

Design complete; demo passing (`ALL CHECKS PASSED`); walkthrough
script and submission checklist written (`WALKTHROUGH.md`,
`SUBMISSION.md`).