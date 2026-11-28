# Roadmap — build order (do not skip steps)

Deadline: within 24 hours of receiving the assignment, or before the
interview call, whichever is earlier. Roughly 4 hours of work; most of it
is the design. Order below is chosen so the riskiest, hardest-to-reverse
decisions (ordering, idempotency, outage durability) come before code.

- [x] **Step 1 — Skeleton.** `DESIGN.md` outline mirroring the brief, plus
      this roadmap. No design decisions yet.
- [x] **Step 2 — Assumptions & open questions** (`DESIGN.md` §1).
      Every silent point in the brief gets an assumption + a one-line
      "what changes if the other way". Peak edit rate is decided HERE —
      the outage arithmetic in §10 depends on it.
- [x] **Step 3 — Diagram, boundary, subproblem order** (§2–§3).
      One service or two; what crosses the boundary; subproblems named
      in build order, component only where a subproblem needs it.
- [x] **Step 4 — Data model** (§4). Current values, field history,
      processed events, outbox, per-field timestamps, id mapping.
- [x] **Step 5 — Inbound path** (§5). Webhook → DB, ack timing, validation.
- [x] **Step 6 — Outbound path** (§6). Portal edit → outbox → worker →
      Salesforce API under a self-imposed rate under 100 req/s.
- [x] **Step 7 — Conflict, duplicate, out-of-order rules** (§7–§8).
      Field-level merge; the phone/city worked example must pass on paper.
- [ ] **Step 8 — Loop prevention** (§9). Trace our own echo end to end.
- [ ] **Step 9 — 6-hour outage + arithmetic** (§10). Show the division;
      state what is on disk and the drain plan in both directions.
- [ ] **Step 10 — Three watched numbers** (§11) + scope cuts (§12).
- [ ] **Step 11 (optional) — Code demo.** TypeScript/Node 20, fake
      Salesforce, one command runs the four checks: duplicate, older-after-
      newer, no loop, restart with fake SF down. Cap enforced in code.
- [ ] **Step 12 — Submission pack.** Unedited AI chat export, repo with all
      commits, 10-minute walkthrough rehearsed:
      2 min assumptions → 2 min diagram → 3 min rules → 2 min arithmetic
      → 1 min monitoring/scope.

## Four rules the brief grades explicitly (trace each before submitting)

1. A duplicate webhook is applied once.
2. An older webhook arriving after a newer one does not roll back the
   current value, but its history is not dropped.
3. Our own update coming back as a webhook does not loop.
4. After a 6-hour Salesforce outage (and our own restart), pending
   outbound work is still on disk and drains under the rate cap.
