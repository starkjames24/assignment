# Demo — the four rules, executable

Optional code for the Round 1 exercise (DESIGN.md is the main piece).
TypeScript on Node 20+, fake Salesforce, Node.js alone.

## Run it

```bash
npm install
npm run demo
```

One command after install; exits non-zero if any check fails. Expected
tail: `ALL CHECKS PASSED`.

## What it proves, and where that rule lives in the design

| Check in `src/demo.ts` | Rule | Design |
|---|---|---|
| 1. Same webhook delivered twice | Applied once; no second history row | §8.1, §5 step 4 |
| 2. Phone edits arrive P3 → P1 → P2 | Current stays P3; late edits kept as `stale_not_applied` history | §8.2, §7 |
| 3. Portal city edit → Salesforce → echo webhook | Echo recognised; no new outbox row (no loop); history credits the finance user once | §9 |
| 4. Salesforce down → 6 edits queue → engine rebuilt from disk → Salesforce returns | All 6 pending calls still on disk after "restart"; drain makes exactly 6 calls and the 5 calls/sec cap visibly delays the 6th (~200 ms) | §10, §6.3, §6.4 |

## Layout

- `src/engine.ts` — inbound applier, portal save, outbound worker
- `src/salesforce.ts` — the fake CRM (own store, up/down switch, call counter, emits echo webhooks as the integration user)
- `src/tokenBucket.ts` — enforces whatever rate cap it is given
- `src/store.ts` — persistence (see simplification 1)
- `src/demo.ts` — the four checks, with assertions

## Simplifications vs the design (stated, not hidden)

1. **JSON file instead of Postgres.** The brief caps the demo at
   `npm install` + one command with Node alone, so there is no database
   server. `FileStore` keeps the property the rules actually depend on —
   commit-to-disk before success is reported, state readable by a new
   process — using write-temp-then-rename. Row locks and real
   multi-process transactions (§4–§6) are *not* simulated; the demo is
   single-process.
2. **No HTTP layer or signature check.** The demo calls `applyWebhook`
   directly with events. Authentication (§5 steps 1–2) is a design rule,
   not one of the four graded checks, so it is not re-implemented here.
3. **Logical scenario times.** Source timestamps (Salesforce
   `occurredAt`, portal server time) are passed in explicitly so the
   ordering checks are deterministic; wall-clock time is used only
   where the design uses it (the rate bucket, retry gates).
4. **Backoff is scaled down** (`2^attempts × 100 ms` in code vs the
   design's seconds-to-minutes, §6.4) so a demo run finishes quickly;
   the demo's retry gate is reset before the final drain for the
   same reason.
5. **Updates of pre-linked records only.** The `create` operation and
   id-mapping flow (§6.1, A8) are typed in the outbox but not exercised;
   reconciliation (§10.3) is likewise design-only in this demo.
