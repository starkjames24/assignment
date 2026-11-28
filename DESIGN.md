# Two-way sync of customer and contact records

> **Status:** Draft — skeleton first, sections filled in build order.
> **Systems:** Salesforce (client CRM) ↔ Tequity Portal (our app, Postgres)
> **Goal:** A create/update on either side is visible on the other side within
> 30 seconds while both systems are up, without losing field-level history,
> without duplicate application, and without an infinite sync loop.

<!--
HOW TO FILL THIS DOCUMENT
- Do not fill sections top-to-bottom in one pass. Follow the ROADMAP order.
- Every "> DECISION NEEDED" block must be replaced by: (1) the rule,
  (2) why, (3) one worked example.
- Where the brief is silent, do NOT guess silently — write the assumption
  in Section 1 and a one-line "what changes if the other way".
-->

---

## 1. Assumptions and questions I would ask before locking the design

The brief is silent on the points below. For each: the question I would ask,
the assumption this design builds on, and one line on what changes if the
answer goes the other way. Numbers chosen here are used consistently later
(§10 arithmetic uses A1).

| # | Question the brief leaves open | Assumption I build on | If the answer goes the other way |
|---|---|---|---|
| A1 | How many edits/sec at peak, and in a quiet hour? | **Peak 20 edits/sec, quiet 2 edits/sec**, counting creates + updates on both sides together. Basis: 5M records, but edits come from human sales/finance users plus occasional bulk jobs — 20/sec = 72,000/hour is already a heavy human peak, so §10 uses it as the conservative sustained rate for the whole outage. | If the real peak is 100/sec, the 6h backlog becomes 2.16M edits and drain time grows ~5× (§10) — the design does not change, but coalescing (§6) becomes mandatory, not an optimisation. |
| A2 | Does a webhook carry only changed fields, or the full record? | **Changed fields only**, as in the sample. Rule for the other case is in §5: any field present is treated as a candidate change and value-compared; a field that is *absent* is never treated as "set to null". | If webhooks actually carry the full record, §5 drops `changedFields` diffing and value-compares every field instead — per-field ordering (§7) is unchanged. |
| A3 | After 6 hours down, can we ask Salesforce "what changed since T"? | **Yes** — Salesforce can return records changed after a timestamp (query on its last-modified time), with pagination. This is the recovery path for webhooks that never arrived (§10b). Marked as an assumption because the brief does not give this API. | If no such query exists, missed Salesforce→portal changes are unrecoverable except by a full 5M-record re-scan; §10 would need a periodic reconciliation job and the 30-second promise could not be made good after an outage. |
| A4 | Two portal users edit the same field at (nearly) the same time — what does the second user see, and what do we send Salesforce? | Last save wins, decided by portal server time (§7). The first edit stays in history; the second user sees the winning value on next read. No edit lock or merge UI this weekend. Only the winning value is sent to Salesforce; the losing value is history-only. | If the product wants the second user warned/blocked, the portal save needs a row-version check (optimistic concurrency) and a conflict response — §6 gains a "409-style" branch, sync rules unchanged. |
| A5 | Portal edit sample has no time field — where do time and actor come from? | **Time = Postgres clock (`now()`) at the moment the save transaction commits; actor = the authenticated portal session**, checked against `editedBy` in the payload, never a client-supplied timestamp. One clock source (the DB) avoids app-server clock skew. | If we had to trust client time, portal-vs-Salesforce ordering (§7) would be unreliable under clock skew and would need Salesforce's time as the only arbiter, weakening same-side ordering. |
| A6 | Is `occurredAt` Salesforce's commit time, unique-ordered per record? Is `eventId` globally unique? | Yes: `occurredAt` is when Salesforce committed the edit (UTC), and `eventId` is globally unique and stable across redeliveries of the same event. §7–§8 depend on both. | If `occurredAt` can repeat or go backwards for one record, §7 needs a Salesforce per-record version/sequence number (an API the brief does not give) as tie-breaker instead of the timestamp alone. |
| A7 | How do we know a webhook is genuinely from Salesforce? | Salesforce can send a shared-secret signature header over the webhook body, which we verify before applying anything (§5). Brief says "accept it, check it" without naming the mechanism. | If Salesforce cannot sign, fall back to IP allow-listing + a secret path/token — weaker, and endpoint deployment (proxy, IP ranges) becomes part of the design. |
| A8 | When the portal creates a record, what is its identity before Salesforce replies? | Portal assigns a local UUID immediately; a mapping row links local id ↔ Salesforce `recordId` once the create call returns the Salesforce id. Users see the local record at once; it is marked "sync pending" internally until mapped. | If the portal must not show un-synced creates, creation becomes a blocking call to Salesforce and the portal is down whenever Salesforce is — contradicting the outage requirement, so this assumption is load-bearing. |
| A9 | Can Salesforce reject an update (validation rules, required fields)? | Yes, and rejections split into *retryable* (rate limit, 5xx, timeout) and *permanent* (validation, bad reference). Only retryable errors consume retries; permanent ones park the work and surface it (§6, §11). | If every failure were retried forever, one bad record would block the queue behind it; §6 would need per-record queues instead of the parked-work path. |
| A10 | Are `changedBy` / `editedBy` the same identity on both sides? | Same email identity in both systems, stored as-given plus a source tag (`salesforce:` / `portal:`) so history stays attributable even if formats differ (§4). | If identities differ per system, history needs an identity-mapping table before "who changed it" can be shown as one person. |
| A11 | Does a contact's customer always already exist on the receiving side? | The parent customer is synced first / already present; a contact arriving before its customer is held and retried, not dropped (§5). | If orphan contacts must be shown, contacts need a nullable customer link plus a repair job — §4's foreign key becomes deferrable/nullable. |
| A12 | Deletes arrive as webhooks? | Out of scope per brief. A delete-shaped event, if one ever arrives, is logged and ignored — never applied locally (§12). | If deletes enter scope, history needs tombstones and the loop/out-of-order rules must be re-derived for them. |

**Still genuinely open (bring to the review, §Appendix B):** A3 (recovery
query), A6 (ordering guarantee), A7 (webhook signing) — these three change
the design if they go the other way, and only the client / Salesforce admin
can close them.

## 2. The systems, who calls whom, the network boundary, and the interface on each side

### 2.1 Parties

| Party | Who uses it | Store | Notes |
|---|---|---|---|
| Salesforce CRM | Sales users | Salesforce's own DB | Already exists, stays as it is |
| Tequity Portal | Finance / customer-success | Postgres (ours) | Our app |
| Network | — | Public internet, HTTPS only | Only path between the two |

### 2.2 Diagram

```
 Sales user                Finance / customer-success user
     |                                  |
     | uses                             | uses
     v                                  v
 Salesforce CRM                  Tequity Portal (OUR side)
 (their app, their DB)           +-----------------------------+
     |                           |  Portal app (save handler)  |
     |                           |  Webhook endpoint           |
     |                           |  Sync worker                |
     |                           |          |                  |
     |                           |          v                  |
     |                           |       Postgres (our DB)     |
     |                           +-----------------------------+
     |                                        ^
     |  (A) Salesforce calls us               |
     |      HTTPS webhook                     |
     +----------------------------------------+
          names the record, describes the change
                                              |
     |  (B) We call Salesforce                |
     |      HTTPS record API (create/update)  |
     +<---------------------------------------+
          sent by the sync worker, rate-capped
```

Reading the diagram: the only network boundary is the public-internet
HTTPS edge between Salesforce and our side. Everything inside the portal
box is ours and reaches Salesforce only through arrow (B); Salesforce
reaches us only through arrow (A). Neither user crosses to the other
system. Postgres is never exposed across the network boundary — Salesforce
cannot read or write it directly, and we cannot read Salesforce's database.

### 2.3 Who calls whom

- (A) Salesforce → us: webhook (HTTPS request to an endpoint we host) when a record changes in Salesforce.
- (B) Us → Salesforce: Salesforce record API (create/update) when a record changes in the portal.
- A sales user never talks to the portal; a portal user never talks to Salesforce.
- The Salesforce rate limit (100 req/s) applies only to (B), including retries.

### 2.4 Service shape: ONE service, TWO processes

**Choice: one service (one codebase, one Postgres database), run as two
processes** — an *API process* (portal save handler + webhook endpoint)
and a *worker process* (outbound sync + later, reconciliation). They are
deployed and restarted independently but are one logical service.

Why not one single process: the two halves have opposite failure needs.
The webhook endpoint must accept, durably store, and acknowledge quickly
even while Salesforce is unreachable; the worker is exactly the part that
must slow down, retry, and sit idle during an outage. Coupling their
lifetimes would let a stuck outbound retry stall inbound webhooks.

Why not two services (microservices): inbound apply, portal save, and
outbound enqueue all need the **same atomic Postgres transaction**
(current value + history + pending work, §4). Splitting them would invent
a distributed-transaction problem that one database already solves, for
no scale benefit at 20 edits/sec (A1).

**What crosses the boundary between the two processes: Postgres rows,
nothing else.** No direct RPC, no shared memory, no in-process call.

| Boundary crossing | Written by | Read by | Carries |
|---|---|---|---|
| Outbox rows (§4) | API process (inside the portal-save transaction) | Worker | Record id, object type, fields to send, actor, portal edit time, attempt count, state |
| Current-value + history rows (§4) | API process (webhook applier, portal save) | Worker (to build API calls, recognise echoes), Portal UI reads | Current field values, per-field timestamps, who/when history |
| Processed-event rows (§4) | API process (webhook applier) | API process (later webhooks) | `eventId`s already applied — duplicate detection (§8) |

Because the boundary is the database, killing and restarting either
process loses nothing: un-acknowledged webhook work was never committed,
and undelivered outbound work is still a row on disk (§10).

### 2.5 Interface on each side

| Interface | Direction | Input | Output / acknowledgement | Failure modes |
|---|---|---|---|---|
| Webhook endpoint `POST /webhooks/salesforce` | SF → Portal | JSON webhook (§5 sample), signature header (A7) | `200` **only after** the apply transaction commits (§5) — a duplicate or stale-order event also gets `200`, because the work is done/recorded, not an error. `401` bad signature, `400` malformed, `503` if we could not commit (so Salesforce may redeliver; §8 makes redelivery safe). | Duplicate, out-of-order, bad payload, replay |
| Salesforce record API (create/update) | Portal → SF | Object type, Salesforce `recordId` (or create payload), only the changed fields, current values from Postgres | Accepted (record id on create) / rejected with error class (A9: retryable vs permanent) / unreachable. Every attempt, including retries, counts against the 100 req/s cap; we self-limit well under it (§6, §10). | 429 slow-down, 5xx, timeout, 6h outage |
| Portal save (internal) | Portal UI → our backend | Portal edit (§6 sample); `editedBy` must match the session (A5) | Saved-locally response as soon as the Postgres transaction commits — **not** blocked on Salesforce. The response/UI can show "sync pending" until the worker confirms; during an outage the edit is still accepted and queued (§10). | Concurrent portal edits (A4), validation |
| Reconciliation query (assumed, A3) | Portal → SF | "Records changed since T", paginated, per object type | Pages of changed records/fields to feed through the *same* inbound applier as webhooks (§10b) | API missing entirely (A3 other-way), huge catch-up pages |

No other interface exists: Salesforce has no path to our database, the
portal UI has no path to Salesforce, and the worker exposes no inbound
network interface at all.

## 3. The subproblems, in the order I would build them

The subproblems, named first, in build order. A component is introduced
only in the row whose subproblem needs it — nothing is added "for later".

| # | Subproblem | Why in this position (risk it retires) | Component it justifies |
|---|---|---|---|
| S1 | **Record identity** — both sides create, so a record can be born in either system; every later rule keys off "which record is this?" | If identity is wrong, merging two different people is unrecoverable. Everything else assumes it. | Id-mapping rows in Postgres (A8). Nothing else. |
| S2 | **Inbound correctness** — a webhook may be duplicated, out of order, or forged; applying one wrongly corrupts our copy, and §6 would then propagate that corruption *back* to Salesforce. | Highest risk, least under our control (Salesforce's delivery behaviour). Must be provable before any outbound code exists. | Webhook endpoint + inbound applier + processed-event rows (§4, §5, §8). |
| S3 | **Field-level merge** — different fields edited on opposite sides must both survive; same field needs one winner + kept history. | This is the client's stated example (phone vs city). It depends on the per-field ordering state S2 already writes. | Per-field timestamps + history rows (§4, §7). No new process. |
| S4 | **Durable outbound delivery** — a portal edit must reach Salesforce despite crashes, restarts, 429s and a 6-hour outage, under 100 req/s. | Losing an edit silently is the other unrecoverable failure. Needs S3's merge result: we send only current winning values. | Outbox rows + sync worker + rate limiter (§4, §6, §10). |
| S5 | **Loop suppression** — our own outbound update comes back as a webhook; it must not enqueue another outbound update, forever. | A loop burns the rate cap and starves real edits — but it can only be designed once both S2 (recognise the echo) and S4 (decide not to enqueue) exist. | Echo-recognition state kept in Postgres (§9) — deliberately *not* a new service. |
| S6 | **Recovery of missed inbound changes** — webhooks Salesforce failed to deliver during the outage may never arrive. | Real, but only matters after both normal paths work; also blocked on open question A3, so it is scheduled after the paths it reuses. | Reconciliation job in the worker, feeding the *same* applier as S2 (§10b). |
| S7 | **Operability** — someone must notice a growing backlog or a stalled drain before users do. | Last to build, but its counters are emitted by S2/S4 from the start, so nothing needs retrofitting. | Three watched numbers + thresholds (§11). No dashboard this weekend. |

**Explicitly not built, because no subproblem above needs it:** no message
broker (Kafka/Redis) — at 20 edits/sec (A1) the Postgres outbox table *is*
the queue, and it keeps portal-save + enqueue atomic, which a broker
would break; no cache — every read in the sync path must see committed
state; no second region and no separate microservices (§2.4).

## 4. The data I store

Six stores, all in the **one Postgres database** (§2.4) — no other store
exists. Guiding rule: anything needed to decide, deliver, or prove a sync
decision is a row on disk; nothing sync-critical lives in process memory.

### 4.1 Current values — `customers` and `contacts` (wide tables)

One row per record. Each record carries **our** internal id and, once
known, the Salesforce id — this row *is* the id mapping (S1): no separate
mapping table is needed because the relationship is strictly 1-to-1.

| Column group | `customers` | `contacts` |
|---|---|---|
| Identity | `id` UUID PK (ours), `salesforce_id` TEXT UNIQUE, nullable until a portal-born create is confirmed (A8) | same |
| Business fields | `name`, `status`, `owner` | `full_name`, `phone`, `email`, `city`, `owner`, `customer_id` UUID FK → `customers.id` |
| Per-field ordering state | `name_updated_at`, `status_updated_at`, `owner_updated_at` (`timestamptz`) | `full_name_updated_at`, `phone_updated_at`, `email_updated_at`, `city_updated_at`, `owner_updated_at`, `customer_updated_at` |
| Bookkeeping | `created_at`, `updated_at`, `version` BIGINT (incremented on every committed change; also the worker's "did it move while I was sending?" check, §6) | same |

Why wide tables and not a generic key-value ("EAV") field table: the
brief fixes the field set ("about these fields, and no others"), so the
portal's reads stay simple SQL, and the **per-field `*_updated_at`
columns are the ordering state §7 compares against** — stored in the same
row, so a single `SELECT … FOR UPDATE` on the record serialises every
decision about that record (webhook vs webhook, webhook vs portal save).

### 4.2 Field history — `field_history` (append-only)

One row per **field per edit that we accepted as genuine** — the audit
trail behind "who changed the phone, who changed the city". Rows are
never updated and never deleted by the sync code.

| Column | Meaning |
|---|---|
| `id` BIGSERIAL PK | Stable reference for a single field change |
| `object_type`, `record_id` (our UUID) | Which record |
| `field_name` | e.g. `phone`, `city` |
| `old_value`, `new_value` TEXT | Values rendered as text (fields in scope are all text-like) |
| `changed_by`, `source` (`salesforce` \| `portal`) | Who, and on which side (A10) |
| `effective_at` | When the edit happened *at its source*: webhook `occurredAt`, or portal DB time (A5). This — not arrival time — is what §7 orders by. |
| `received_at` | When we committed it (debugging, lag measurement §11) |
| `event_ref` | Salesforce `eventId` for inbound, portal edit-group UUID for outbound edits |
| `outcome` | `applied` (became current) or `stale_not_applied` (arrived too late to be current, §8 — recorded, not dropped) |

A portal save that changes 3 fields writes 3 rows sharing one
`event_ref`, so a multi-field edit stays visible as one act.

### 4.3 Seen webhooks — `processed_events`

| Column | Meaning |
|---|---|
| `event_id` TEXT **PK** (from the webhook) | The duplicate guard: the primary key *is* the rule (§8) |
| `object_type`, `salesforce_id`, `occurred_at` | What the event claimed |
| `payload` JSONB, `processed_at`, `outcome` | Raw event for dispute/replay; how it ended |

Written in the **same transaction** as the apply (current values +
history, §5), so "we said 200" and "we recorded the event" can never
disagree. Retention: rows may be archived after 90 days — after that, a
redelivered ancient duplicate is still harmless because §8's per-field
ordering check rejects it a second time. Defence in depth, not a single
point of failure.

### 4.4 Pending outbound work — `outbox`

One row per **record awaiting delivery to Salesforce** (details §6, §10).

| Column | Meaning |
|---|---|
| `id` UUID PK, `record_id`, `object_type`, `salesforce_id` (null → this is a create) | What to send; create vs update |
| `fields_to_send` JSONB | Latest winning field values for this record, coalesced (§6) |
| `edit_refs` | Portal edit-group ids included — so every history row can be traced to a delivery |
| `status` | `pending` → `in_flight` → `sent`, or `parked` (permanent rejection, A9) |
| `attempts`, `next_attempt_at`, `last_error_class`, `last_error` | Retry state that survives restarts |
| `created_at`, `sent_at`, `worker_lease_until` | Age alarms (§11); lease so two workers never send the same row |

Sent rows are **kept, not deleted** (archived later): §9 recognises our
own echo by matching an incoming webhook against what we recently sent,
so the sent outbox rows double as the echo log — no extra table.

### 4.5 Reconciliation watermark — `sync_checkpoints`

Tiny table, one row per object type: `last_recovered_until` — how far the
"what changed since T?" recovery (§10b, A3) has safely reached. Updated
only after a whole page of recovered changes has committed, so a crash
mid-recovery simply re-reads that page (safe: §8 rules make re-applying
idempotent).

### 4.6 What is deliberately NOT stored

- **No record of a duplicate delivery** beyond the first `processed_events`
  row — a redelivery changes nothing, so it writes nothing (§8).
- **No copy of Salesforce's database** and no cached values in Redis/app
  memory: Postgres current values are the only portal-side truth.
- **No delete/tombstone state** — deletes are out of scope (A12).

### 4.7 Scale notes (5M records)

- Webhook hot path is one PK/unique lookup (`processed_events.event_id`,
  `contacts.salesforce_id` / `customers.salesforce_id`) plus one row
  lock — all indexed B-trees, unaffected by total table size.
- `field_history` is the only fast-growing store. At an assumed ~5 field
  changes/sec averaged over a day that is roughly **1,72,800–4,32,000 rows/day**;
  its working indexes are `(record_id, field_name, effective_at DESC)` for
  "history of this field" and `(event_ref)` for "show me this edit".
  Range-partitioning it by month is a production follow-up, not needed
  to prove the design this weekend.
- `outbox` stays small by construction (one live row per record with
  unsent changes, §6); a partial index on `status IN ('pending','in_flight')`
  keeps the worker's poll cheap regardless of how many sent rows are retained.
- History is retained per the brief ("stays on record"); archiving old
  history to cheaper storage is allowed, deleting it is not.

Fields in scope (no others):

- Customer: name, status, owner
- Contact: full name, phone, email, city, owner, customer they belong to

## 5. The inbound path: from webhook to our database

One sentence: **verify first, claim the `eventId`, decide per field, then
commit everything or nothing — and only then say `200`.** The endpoint
never calls Salesforce and never writes to the outbox; inbound work ends
at Postgres, which also makes the change visible to portal users the
moment it commits (well inside the 30-second promise).

### 5.1 Steps

1. **Receive** `POST /webhooks/salesforce` on the API process (§2.4).
   No business logic runs before step 2 — an unauthenticated request must
   not be able to write anything, not even a dedup row.
2. **Check it is really Salesforce** (A7): verify the shared-secret
   signature over the raw body. Failure → `401`, nothing stored. (Not
   storing matters: a forged event must not be able to "burn" a real
   `eventId` and block the genuine delivery.) A *replay* of a genuine
   event needs no extra defence — steps 4 and 6 make it harmless.
3. **Validate the shape:** required fields present (`eventId`, `recordId`,
   `objectType` ∈ {Customer, Contact}, parseable UTC `occurredAt`,
   `changedBy`), `changedFields` a non-empty object whose keys are within
   the field list (§4) and whose values are of the expected type.
   Malformed → `400`, nothing stored. An *unknown field name* is the one
   exception: it is ignored and logged, never applied — rejecting it would
   wedge Salesforce into redelivering an event we will never accept, and
   applying it would break the fixed field scope.
4. **Open one Postgres transaction and claim the event:** insert the
   `processed_events` row (§4.3). Primary-key conflict on `event_id`
   means this delivery is a **duplicate** → stop, change nothing, still
   answer `200` (§8). Because the claim lives in the same transaction as
   the apply, two copies arriving at the same instant cannot both apply:
   one of the two inserts waits, then conflicts.
5. **Resolve the record:** look up `salesforce_id`. Found → lock that row
   `SELECT … FOR UPDATE`, which serialises every decision about this
   record (another webhook, or a simultaneous portal save, waits its
   turn instead of racing us). Not found → this is the first we hear of
   a Salesforce-born record: create the row with a new internal id, set
   the fields the event carries, and mark every *absent* field's
   `*_updated_at` as the epoch (1970) so any later information about
   them wins (§7). Absent fields stay null until a fuller event or the
   §10b recovery fills them — a changed-fields-only payload (A2) cannot
   invent values it did not carry.
6. **Decide per field, independently** (full rule §7–§8): for each field
   in `changedFields`, compare the event's `occurredAt` against that
   field's `*_updated_at` —
   * newer → update the value and that field's timestamp; write history
     with outcome `applied`;
   * older → current value untouched; write history with outcome
     `stale_not_applied` (recorded, not dropped);
   * equal → same value is a no-op; a *different* value at the identical
     instant keeps the existing current value and is history-recorded as
     `stale_not_applied`, pending the A6 sequence number that would break
     the tie properly.
   
   One event may therefore apply one field and stale another — that is
   intended, and is exactly how the phone/city example survives (§7).
   For a contact's customer link, the Salesforce customer id is first
   translated to our internal `customer_id` and then treated as a field
   like any other; if that customer is unknown to us, roll the whole
   transaction back and answer `503` (step 8) so the event is redelivered
   after the customer lands, with §10b as backstop (A11).
7. **Write it all, atomically:** current-value updates + per-field
   timestamps + `field_history` rows + the `processed_events` row commit
   together. There is no state in which the value changed but the history
   or the dedup claim did not.
8. **Acknowledge after commit:** `200`. If Postgres cannot commit
   (crash, transient failure) → `503`, *no* acknowledgement, and the
   transaction's rollback means Salesforce's redelivery starts from a
   clean slate. If the commit succeeds but the `200` is lost on the
   wire, Salesforce may redeliver — step 4 catches it. Every order of
   crashing was considered: **commit-then-ack is the only order in which
   no genuine edit is silently lost.**

### 5.2 Failure summary

| Failure | Response | Stored? | Why this is safe |
|---|---|---|---|
| Bad signature | `401` | Nothing | Forgery cannot burn an `eventId` or a value |
| Malformed / wrong types | `400` | Nothing | Event can never be applied, so claiming it would lie |
| Duplicate `eventId` | `200` | Nothing new | Work already done and recorded (§8) |
| Older event (stale fields) | `200` | History rows (`stale_not_applied`) | Current value protected; history kept per brief |
| Contact before its customer | `503` | Nothing (rolled back) | Redelivery + §10b recovery land it after the parent |
| Postgres down / commit fails | `503` | Nothing | No ack was sent, so redelivery re-runs cleanly |
| Crash after commit, before `200` | (none sent) | Everything | Redelivery hits the duplicate guard |

### 5.3 Changed-fields vs full-record (the A2 other case)

The rule above already handles both payloads, because it never reads
meaning into an *absent* field: an absent field is untouched, never
nulled. If Salesforce in fact sends the full record, every field simply
arrives as a candidate and is value- and timestamp-compared in step 6 —
fields carrying the value we already have become no-ops. The only place
the two cases differ is a brand-new record (step 5): changed-only
payloads leave the uncarried fields null-at-epoch until completed.

### 5.4 Worked trace (brief's samples)

`evt_1001` arrives: signature ok → transaction opens → `evt_1001` claimed
→ contact `0031A…` locked → `occurredAt` (11:30:04) is newer than
`phone_updated_at` → phone becomes +919876543210, history row
"(old) → +919876543210, sales.user@client.example, applied" → commit →
`200`. Portal users now read the new phone from Postgres; the previously
synced `city` was never in this payload and is not touched. No outbox
row was written, so nothing travels back to Salesforce.

Sample webhook (from brief):

```json
{
  "eventId": "evt_1001",
  "recordId": "0031A00000Abc",
  "objectType": "Contact",
  "occurredAt": "2026-11-02T11:30:04.000Z",
  "changedBy": "sales.user@client.example",
  "changedFields": { "phone": "+919876543210" }
}
```

## 6. The outbound path: from a portal edit to a Salesforce API call

One sentence: **a portal edit is finished when Postgres commits it — not
when Salesforce answers.** Salesforce delivery becomes a separate,
durable, rate-capped job that can be retried for hours without the user
waiting and without the edit ever living only in memory.

### 6.1 The save (API process)

1. **Authenticate and attribute:** the actor is the logged-in portal
   session; the payload's `editedBy` must match it (A5). The browser
   supplies **no time and none is trusted** — the edit's effective time
   is the Postgres `now()` taken inside the transaction, and every field
   in this one save shares that timestamp and one edit-group id
   (`event_ref`, §4.2).
2. **Validate:** object type, field names within §4's list, value types,
   and that a contact's customer exists. Invalid → reject the save with
   an error to the user; nothing is stored. (Inbound we *ignore* unknown
   fields, §5; outbound we *reject* them — our own UI sending a field we
   do not sync is a bug that should be loud, not silent.)
3. **One transaction, locked record:** lock the record row, then decide
   each changed field with the **same per-field rule as inbound (§7)**:
   the save's DB time against the field's `*_updated_at`. Normally the
   save is the newest edit and wins. If a field loses — a Salesforce edit
   with a later `occurredAt` is already current — that field's portal
   value is written to history as `stale_not_applied`, is **not** sent
   to Salesforce, and the save response names it, so the user learns a
   newer Salesforce value won instead of silently believing their edit
   stuck (UI wording itself is out of scope).
4. **Winning fields, atomically:** update current values + per-field
   timestamps, append `applied` history rows, bump `version`, and
   upsert the outbound work (step 5) — all in the same commit. If this
   commit succeeds, the edit can no longer be lost by any crash.
5. **Enqueue, coalesced:** if this record already has a `pending`
   (not yet being sent) outbox row, merge into it — latest value per
   field, this edit's ref appended, original `created_at` kept so ageing
   (§11) measures the oldest undelivered change. If the record's row is
   `in_flight`, never mutate what is being sent: create the next row,
   ordered behind it by a per-record sequence. A record without a
   `salesforce_id` yet is a **create**: its outbox row carries the full
   field snapshot, and further portal edits merge into that create
   rather than inventing an update for a record Salesforce does not have.
6. **Respond immediately:** "saved" (plus any stale fields from step 3),
   as soon as the commit lands. Delivery state is visible separately as
   sync-pending until the worker confirms. During a Salesforce outage
   this response does not change at all — the portal stays fully usable.

### 6.2 The worker (worker process)

Polls every 500 ms (trivial at 20 edits/sec, A1; no broker or wake-up
machinery needed, §3) and for each claimable row:

1. **Claim:** oldest due rows first (`next_attempt_at ≤ now`), one row
   per record at a time in per-record sequence order, claimed with
   `SELECT … FOR UPDATE SKIP LOCKED` and a 60-second lease, so even if
   more worker replicas are ever run, a row is sent once. A row whose
   lease expired (worker died mid-send) becomes claimable again.
2. **Re-validate at send time:** re-read the record. Any field whose
   current value in Postgres is no longer the value captured in
   `fields_to_send` — because a newer Salesforce edit has since won it —
   is dropped from the payload. Sending it would overwrite Salesforce's
   newer value with our stale one. If every field is dropped, the row is
   marked `sent` with outcome "nothing left to send"; no call is made
   and no rate budget is spent.
3. **Take a rate token (§6.3)** — before *every* attempt, retries
   included — then call the Salesforce record API with only the fields
   being sent (create: the snapshot; update: the changed fields, against
   `salesforce_id`).
4. **On success:** in one transaction, mark the row `sent` (kept, for
   echo recognition, §4.4/§9); for a create, also write back the
   Salesforce id Salesforce returned. If a newer pending row for the
   record exists, it is simply next.
5. **On failure:** classify and act per §6.4. The row's `attempts`,
   `next_attempt_at`, and last error are updated on disk — a worker or
   machine restart resumes from exactly this state.

### 6.3 The rate cap: a token bucket at 80 requests/second

The cap is 100 req/s **counting every call we make, retries included**.
We run a token bucket refilling at **80 tokens/second** (burst 80), and
every outbound Salesforce call — create, update, retry, and the §10b
recovery queries — must take a token first. The 20 req/s of headroom is
deliberate: a burst of 429-triggered retries or a recovery page can
never push us over the contractual cap, and §10's drain arithmetic uses
this same 80, not the flattering 100. (A demo may configure a lower cap
so the wait is visible; the mechanism is identical.)

### 6.4 Failures: what "keep the work" means concretely

| Salesforce says | Class | Worker action | User-visible effect |
|---|---|---|---|
| `429` / "slow down" | Retryable, global | Honour `Retry-After` if given (else back off); pause *all* sending until then; row returns to `pending` with `next_attempt_at` set | Sync pauses, edits keep queueing; nothing is dropped for being told to slow down |
| `5xx`, timeout, unreachable | Retryable | Exponential backoff 2s → 4s → … capped at 5 min, with jitter; **no attempt limit** — the work is kept until it lands (6h outage, §10) | Portal unaffected; backlog age grows and is watched (§11) |
| `4xx` validation / bad reference | Permanent (A9) | Row `parked`, never auto-retried, error recorded; other records continue past it | Surfaced via §11's parked-work count for a human to fix and requeue |
| Timeout on a **create** (did it land?) | Unknown | Do **not** blindly retry — a second create could duplicate the person in Salesforce. Park as unknown-outcome and let §10b recovery look for the record (by our correlation reference, if the API accepts one — an added assumption to confirm, extending A8) before any re-send | Record shows sync-pending until resolved |
| Timeout on an **update** | Retryable | Retry as normal: updates set absolute field values, so sending the same update twice changes nothing the second time | — |

Two ordering guarantees close the section: sends for **one record are
strictly sequential** (a create always precedes its updates; a newer
update never overtakes one still in flight), while different records are
independent — one record's parked failure never blocks the 4,99,999
others behind it.

Sample portal edit (from brief):

```json
{
  "recordId": "0031A00000Abc",
  "objectType": "Contact",
  "editedBy": "finance.user@client.example",
  "changedFields": { "city": "Varanasi" }
}
```

## 7. The rule when both sides change the same record

### 7.1 The rule, stated once

**Field-level last-writer-wins.** Every field of a record carries its own
state in Postgres: the current value and that field's `*_updated_at`
(§4.1). A candidate change to a field is compared **only against that
field's timestamp, never against the record's other fields**:

| Candidate arrives as | The deciding timestamp (the field I compare) | Actor I record |
|---|---|---|
| Salesforce webhook | The webhook's **`occurredAt`** | `changedBy` |
| Portal save | **Postgres server time at the moment of the save** — precisely, `clock_timestamp()` taken *after* the record row lock is held, so it orders saves in the order they actually serialise. (Postgres `now()` is the transaction's *start* time and could invert two saves where one waited on the lock; this refines A5.) | Authenticated portal user |

For a candidate with effective time `t` against a stored field time `T`:

- `t > T` → candidate **wins**: value and `*_updated_at` are replaced,
  history row appended with outcome `applied`.
- `t < T` → candidate **loses**: current value untouched, history row
  appended with outcome `stale_not_applied`.
- `t = T` → the incumbent stays. Same value is a no-op; a different value
  at the identical instant is history-recorded as `stale_not_applied`.
  Without a per-record sequence number from Salesforce (A6, genuinely
  open) no ordering *within* one instant can be justified, so the rule
  prefers not moving over flip-flopping.

Therefore the current value of a field is always justifiable in one
sentence: **it is the value of the genuine edit with the greatest
effective timestamp ever accepted for that field**, and every other edit
— winner or loser — is provable from `field_history`. Two invariants the
implementation must hold: a field's `*_updated_at` never moves backwards,
and every timestamp comparison for one record happens while holding that
record's row lock, so concurrent deciders cannot interleave.

### 7.2 Different fields: both survive (the brief's example)

| Time | What happens | `phone` (value, time) | `city` (value, time) |
|---|---|---|---|
| T0 | Contact synced; phone `+91-90000`, city `Lucknow` | (+91-90000, T0) | (Lucknow, T0) |
| T1 | Finance (portal) saves `city = Varanasi` | unchanged | (**Varanasi**, T1) → also enqueued to Salesforce (§6) |
| T2 | Sales (Salesforce) saves `phone = +919876543210` | (**+919876543210**, T2) via `evt_1001` | unchanged — the webhook does not mention city |

Final record: **new phone and `Varanasi`**. The two edits never competed,
because each was compared only against its own field's clock. A naïve
record-level "newest edit overwrites the whole record" would have lost
one of them — that is the failure this rule exists to prevent.

### 7.3 Same field at the same time: one winner, full history

Sales sets phone to `P-sales` at 11:30:04 in Salesforce; finance sets
phone to `P-finance` at 11:30:06 (portal server time). Whichever arrives
at our database second finds the other's timestamp already stored:
finance's later timestamp wins in both arrival orders; the sales edit is
retained in history as the value that was current (or stale, depending
on arrival) and then superseded. Salesforce converges to the same
winner: if the sales value won locally first, our subsequent outbound
call for `P-finance` overwrites it; if the webhook arrived after the
portal save, it is stale here and we send nothing — Salesforce already
holds `P-finance` from our call. **Arrival order changes the path, not
the outcome.**

Same-side races collapse into the same rule: two portal saves are
serialised by the row lock (the second's `clock_timestamp()` is taken
after the lock, so it is genuinely later and wins — the first stays in
history, per A4); two Salesforce edits are ordered by Salesforce before
we ever see them, and out-of-order *delivery* is handled in §8.

### 7.4 Honest limit

Comparing Salesforce's `occurredAt` with a Postgres clock is a
cross-system comparison, so it is only as good as the two clocks being
NTP-synchronised (A5/A6). If Salesforce's clock ran minutes ahead, a
portal edit could lose to a "future" Salesforce timestamp. The clean fix
would be a Salesforce per-record version number as arbiter — an API the
brief does not offer — so it is logged as an open question rather than
silently assumed away.

## 8. The rule for a duplicate webhook, and for an older webhook that arrives after a newer one

These are **two different rules for two different problems** — an event
can be a duplicate, stale, both (a duplicate of a stale event), or
neither, and the cases must not be merged.

### 8.1 Rule for a duplicate webhook (same `eventId` delivered again)

Duplicate is defined by **identity, not content**: the `eventId` is
already a primary key in `processed_events` (§4.3). The redelivery is
therefore stopped at §5 step 4, inside the transaction, before any
apply: **no current value changes, no new history row, `200` returned.**
Applying "the same values again" instead would be wrong even though it
looks harmless — it would mint false history claiming the edit happened
twice. Edge case: if a redelivery carries the same `eventId` but
*different* content, the first verified delivery stays authoritative,
the mismatch is logged and counted (§11) — never applied. A duplicate is
the one inbound case that writes nothing at all.

### 8.2 Rule for an older webhook arriving after a newer one

Staleness is decided **per field by §7, not per event**: an event is
never rejected wholesale for being "old". A late `phone` value loses to
the stored `phone_updated_at`, while a field in the same payload whose
own timestamp is still ahead of its stored one still applies. The losing
fields are written to history with outcome `stale_not_applied` — the
brief counts dropping that history as losing a change, so the record of
"this edit happened, and here is why it is not current" is kept forever.

Worked sequence — phone edits `P1` (T1), `P2` (T2), `P3` (T3) delivered
in the order P3, P1, P2:

| Arrival | Comparison (phone) | Current after | History grows by |
|---|---|---|---|
| P3 @ T3 | T3 > T0 → wins | **P3** | P3 `applied` |
| P1 @ T1 | T1 < T3 → loses | P3 | P1 `stale_not_applied` |
| P2 @ T2 | T2 < T3 → loses | P3 | P2 `stale_not_applied` |

Final value is `P3` — the same as if delivery had been in order —
arrival order is erased. When history is *displayed*, rows are ordered
by `effective_at` (the edit's own time), not `received_at`, so the audit
trail reads P1 → P2 → P3 even though P3 arrived first. §4.3's 90-day
dedup retention borrows this rule: an ancient duplicate whose
`processed_events` row has been archived is caught a second time here,
because its `occurredAt` can no longer beat the field's timestamp.

## 9. The rule that stops a loop

A loop needs an inbound change to *cause* an outbound call. This design
breaks that chain twice: once structurally (so a loop is impossible),
and once by recognising our own echo (so the echo cannot even disturb
history or timestamps on its way through).

### 9.1 First line — the structural rule (this alone stops every loop)

**Only a portal user's save ever writes an outbox row. The inbound
webhook path never writes one, for any event, without exception** (§5).
A change that came *from* Salesforce therefore has nowhere to bounce
back to: applying it updates Postgres and ends. Even if every other rule
in this section failed, the worst outcome is a polluted history row —
never a second Salesforce call, so the chain terminates after one hop,
always. This is the guarantee; everything below is hygiene.

### 9.2 Second line — recognising the echo

When the worker's update lands in Salesforce, Salesforce fires a webhook
for it — the **echo**. Left unrecognised it would do two quiet harms:
write a second history row crediting our sync (or an integration user)
with an edit a finance user actually made, and stamp the field with
Salesforce's later `occurredAt`, which could then beat a genuine portal
edit made seconds after the send (§7.4). So before §7's comparison runs,
each incoming field is checked for echo-hood, **per field, not per
event** (a webhook may bundle our echoed `city` with a genuine new
`phone` change — the phone must still apply normally):

A field counts as echo when **all** hold:

1. an outbox row for this record is `in_flight` or was marked `sent`
   within the last **15 minutes** (the retained sent rows of §4.4),
   *and*
2. that row's `fields_to_send` contains this field with **exactly the
   value** the webhook carries, *and*
3. the webhook's `changedBy` is the integration identity our own API
   calls authenticate as — the strongest signal, and an item to confirm
   with the Salesforce admin (extends A7/A10). If that identity cannot
   be confirmed, rules 1–2 alone decide, within the same short window.

An echo field is then: claimed in `processed_events` with outcome
`echo` (so a redelivery of the echo is itself caught as a duplicate),
given **no** `field_history` row (the portal edit's own row already
tells the story, with the true actor), given **no** timestamp change,
and of course given no outbox row. The 15-minute window bounds the
false-positive risk: a sales user who genuinely re-sets a field to the
identical value *after* the window is treated as a normal edit; within
the window the cost of a rare misclassification is small — the value is
already current, so neither the current value nor (§9.1) any outbound
call can be affected.

### 9.3 Traced end to end

1. Finance saves `city = Varanasi` (T1) → history credits
   `finance.user@client.example`; outbox row R created (§6).
2. Worker sends R; Salesforce commits (T2) and emits webhook `evt_77`:
   `city = Varanasi`, `changedBy = <integration user>`, `occurredAt` T2.
3. `evt_77` arrives — possibly before the worker has even marked R sent,
   which is why `in_flight` rows count in rule 1. Field `city` matches
   R exactly → classified echo: recorded as `echo`, no history, no
   timestamp move, no outbox. `200`.
4. Nothing further happens. Total Salesforce calls for this edit: **one,
   forever** — and the audit trail shows exactly one city edit, by the
   human who made it.

Two adjacent races are handled by the same machinery: if the API call
times out *after* Salesforce applied it (§6.4), our retry re-sends the
same absolute values and its echo is suppressed identically; and a
create's echo arriving while the create is still `in_flight` is answered
`503` at the unknown-record check (§5 step 5) so it redelivers *after*
the worker writes back the Salesforce id, instead of minting a second
internal copy of the same person.

## 10. The 6-hour Salesforce outage: what is on disk, how I drain it, and the minutes of arithmetic

Scenario: Salesforce's API is unreachable **from us** for 6 hours.
Salesforce itself may keep working (its webhooks "may never arrive", so
they are being attempted into the void), and our own process may restart
inside the window. The 30-second promise is suspended for the window
(§2); what must hold is **no accepted edit is lost, and catch-up is
bounded and computable**.

### 10.1 What is on disk during the outage

Everything safety-critical is already a committed Postgres row — this
is the payoff of §2.4 and §4:

| On disk | Written by | State during the outage |
|---|---|---|
| `customers` / `contacts` current values + per-field timestamps | Portal saves (and any webhooks that got through before the cut) | Fully up to date for portal-side work; portal users keep working normally |
| `field_history` | Portal saves | Every portal edit already audited; nothing waits on Salesforce to be remembered |
| `outbox` (`pending` rows, coalesced per record, §6.1) | Portal saves | **The backlog, as rows.** A portal/API/worker/machine restart changes nothing: `in_flight` rows whose 60s lease expires simply become claimable again |
| `processed_events` | Webhook applier | Unchanged (no webhooks arriving); dedup state intact for recovery overlaps |
| `sync_checkpoints` | Recovery job | Still at the pre-outage watermark — the starting point for §10.3 |

Disk cost is a non-issue: even the un-coalesced worst case below is
≈4,32,000 small outbox rows, on the order of a few hundred MB of JSONB
and indexes against a 5M-record database.

### 10.2 (a) Portal → Salesforce: the backlog and the drain

**How big can it get (worst case).** Take the peak rate from A1 and —
conservatively — suppose *every* edit in the window is a portal edit to
a *different* record, so coalescing (§6.1) and repeat edits save us
nothing:

```
outage seconds      = 6 × 3600                    = 21,600 s
backlog (edits)     = peak rate × outage seconds
                    = 20 edits/s × 21,600 s       = 4,32,000 edits
backlog (API calls) = 4,32,000          (one call per record, worst case)
```

**How fast it can drain (headline number).** We send under our own
80 calls/s token bucket (§6.3), never the contractual 100, and that
bucket meters retries too:

```
drain seconds = 4,32,000 calls ÷ 80 calls/s  = 5,400 s
drain minutes = 5,400 ÷ 60                   = 90 minutes
```

Any coalescing, and any share of the 20/s that was Salesforce-side
rather than portal-side, only shortens this. **90 minutes is the ceiling
under A1.**

**The honest correction — traffic does not stop while we drain.** Once
Salesforce is back, new portal edits keep arriving and compete for the
same 80 tokens. Sending is oldest-first (§6.4), so the backlog is worked
off with whatever capacity new work leaves:

```
if peak traffic (20/s) continues:  net drain = 80 − 20 = 60 calls/s
                                   4,32,000 ÷ 60 = 7,200 s = 120 minutes
if quiet traffic (2/s, A1):        net drain = 80 − 2  = 78 calls/s
                                   4,32,000 ÷ 78 ≈ 5,538 s ≈ 92 minutes
if drain traffic itself retries 5%: headline 90 min × 1.05 ≈ 95 minutes
```

So the number I would quote the client is: **portal→Salesforce catch-up
completes within roughly 1½–2 hours of Salesforce returning**, worst
case, with no edit lost — versus the 30-second target that resumes for
new edits once the queue is empty. (A sensitivity worth stating aloud:
if A1 is wrong and the true peak is 100 edits/s, multiply everything by
five — ≈7½ hours at the same 80 calls/s — which is why A1 is the first
question in §1.)

**Drain discipline:** oldest `created_at` first, strictly in sequence
per record, parked records skipped rather than blocking the line, and
the §6.2 send-time re-validation runs throughout — by drain time, some
captured values will have been superseded (by live webhooks, or by
§10.3) and are simply never sent.

### 10.3 (b) Salesforce → portal: the webhooks that never arrived

Portal-bound edits made in Salesforce during the window may be **gone
as events** — nothing on our disk can contain what never reached us.
Recovery therefore cannot be replay; it must be *re-asked*, under
assumption A3 (Salesforce can return records changed since a
timestamp):

1. **Hold the outbound drain briefly.** The moment Salesforce responds
   again, the worker does *not* immediately blast the backlog out: our
   local state does not yet know Salesforce's outage-window edits, and
   §6.2's re-validation can only drop fields it knows were superseded.
   Recovery goes first; the drain in §10.2 then starts from truthful
   local state instead of overwriting edits we had not heard of. (Live
   webhooks resume independently the whole time.)
2. **Pull since the watermark.** From `sync_checkpoints` (minus a
   15-minute safety overlap — re-applying is harmless under §8, missing
   an edit is not), page through records changed during the window,
   per object type. The page queries draw tokens from the same bucket,
   and are trivial beside the backlog (≈4,32,000 records ÷ 2,000/page ≈
   216 calls even in the all-Salesforce worst case).
3. **Feed each recovered change through the ordinary inbound applier**
   (§5/§7/§8 — same per-field comparisons, same history, marked as
   recovery-sourced). Only after a whole page commits does the
   checkpoint advance past it, so a crash mid-recovery re-reads that
   page and the duplicate/stale rules absorb the overlap.
4. **Then release the drain** (§10.2), with recovery continuing in the
   background for anything after the first watermark.

**Stated limit, not hidden:** a changed-since query returns records as
they now stand, not necessarily each outage-window edit. If Salesforce
cannot replay the window's *events* (only current record states), then
for a field edited three times in Salesforce during the outage we can
restore the latest value and attribute it to the record's last modifier,
but the two intermediate edits' who/when exist only in Salesforce's own
audit facilities, if anywhere. Whether Salesforce retains a queryable
change/audit feed for the window is therefore the sharpest form of
question A3 — if it does, step 3 consumes those events one-for-one and
history is fully preserved; if it does not, current values still
converge, and this residual history gap is the client's to accept or to
close on the Salesforce side.

### 10.4 Our own restart, mid-outage

Restarting any process in the window is a non-event by construction:
webhook work was either committed (and acked) or rolled back (and will
be redelivered or recovered); outbound work is `pending` rows whose
leases expire; the recovery checkpoint sits at the last committed page.
The optional demo (Step 11, if built) exercises exactly this: kill the
worker with a fake Salesforce down, restart it, and the same pending
call is still there to be sent when the fake returns.

## 11. Three numbers I would watch, and the value at which I would call someone

Exactly three — each computed from rows this design already stores (no
new instrumentation store), each with the value at which a human gets
called, and each mapped to the failure it exists to catch. During a
*known* Salesforce outage the first two are expected to degrade and are
tracked without paging; the thresholds below apply while Salesforce is
reachable, and again from the moment it returns.

| # | Number I watch | How it is computed | Call someone when… | First action of the person called |
|---|---|---|---|---|
| 1 | **Oldest undelivered portal edit (seconds)** | `now − min(created_at)` over outbox rows in `pending`/`in_flight` (§4.4) | It exceeds **15 minutes** while other Salesforce calls are succeeding — or it is still not shrinking **30 minutes after** Salesforce returns from an outage (the §10 drain predicts steady shrinkage) | Check worker health and leases, then the recent error classes (§6.4): a stall here is either a dead worker, a stuck `in_flight` lease, or Salesforce rejecting in a way backoff is hiding |
| 2 | **End-to-end sync lag, p95 over 5 minutes, both directions** | Inbound: `received_at − occurredAt` (§4.2). Outbound: `sent_at − portal commit time` (§4.4). Watched as the worse of the two. | p95 crosses **30 seconds for 10 consecutive minutes** while both systems are up — that is the brief's own promise being broken, not an arbitrary line | Look at which direction breached: inbound points at webhook delivery or our commit path; outbound points at the token bucket being saturated, and A1's assumed edit rate being re-examined before it becomes §10's ×5 scenario |
| 3 | **Parked outbound rows awaiting a human (count)** | Outbox rows in `parked` status (§6.4 permanent rejections + ambiguous creates), and how long the oldest has waited | **Any** parked row is older than **1 hour**, or **5 or more** park within 15 minutes | A parked row means a real person's record is diverging *right now* and no retry will fix it: the record, its Salesforce error, and its history go to the client-side Salesforce admin to resolve the validation/data cause; then the row is manually requeued |

Deliberately not a fourth number: raw API call rate. We stay under the
cap by construction (the token bucket meters us, §6.3), and failures of
that discipline show up faster and more actionably in numbers 1 and 2.

## 12. What I am leaving out of this weekend's work

Named by the brief, and honoured: **deletes** (a delete-shaped event is
logged and ignored, A12 — tombstones would need every rule in §7–§9
re-derived), **Salesforce login screens** (we assume an integration
identity exists; §9 needs its name confirmed, not its login flow built),
**a visual user interface** (the portal save is treated as an internal
API with explicit stale-field responses, §6.1 — wording and screens are
a product task), **a second region**, and **a load test against real
Salesforce** (the fake in Step 11 stands in; the arithmetic in §10 is
the load argument).

Deferred by my choice, with the risk stated:

- **An always-on reconciliation sweep** (not just the post-outage one in
  §10.3). Rare timing races in §7.4 can in principle leave the two
  current values disagreeing until the next edit touches that field; a
  periodic changed-since sweep is the tidy-up. It reuses §10.3 wholesale,
  so deferring it costs a scheduling decision, not a redesign.
- **Matching people born independently on both sides before they were
  ever linked** (the same human created in Salesforce and in the portal
  with no shared id). §4 links records through creation flows; a
  fuzzy person-matching rule is a client business decision, not an
  engineering default, and guessing it could merge two real people —
  the one error worse than a duplicate.
- **Operations tooling**: no dashboard, paging integration, or requeue
  button — §11 defines the numbers and thresholds as queries over
  Postgres; wiring them to a pager is deployment work. Parked rows are
  requeued by a documented manual SQL update until a tool exists.
- **Storage lifecycle jobs**: monthly partitioning of `field_history`
  and archiving of `processed_events`/sent outbox rows (§4.7) are
  designed-for but not built; growth rates there show they are a
  months-away problem, and history itself is never deleted.
- **Running multiple worker replicas for high availability.** The design
  tolerates them (`SKIP LOCKED` + leases, §6.2) but this weekend runs
  one worker: at 20 edits/sec a single worker is not the bottleneck, and
  the restart-safety it must have is already proven by the disk state.

---

## Appendix A — Decision log

<!-- Append one line per decision as it is made. This feeds the commit
messages and the 10-minute walkthrough. -->

| Date | Decision | Alternatives rejected | Why |
|---|---|---|---|
| 2026-11-28 | One service, two processes (API + worker); only Postgres rows cross between them (§2.4) | Single process; two microservices | Opposite failure needs (ack-fast vs retry-slow) but one atomic DB transaction — splitting services invents distributed transactions |
| 2026-11-28 | Postgres outbox table is the outbound queue; no broker (§3, S4) | Kafka/Redis queue | At 20 edits/sec a broker adds operations and breaks save+enqueue atomicity without buying scale we need |
| 2026-11-28 | Webhook returns `200` only after the apply transaction commits; duplicates/stale events also `200`, uncommitted work `503` (§2.5) | Ack first, apply async | Ack-before-commit loses the edit if we crash in between, and Salesforce will not redeliver an acked event |
| 2026-11-28 | Wide `customers`/`contacts` tables with a `*_updated_at` column per field; Salesforce id is a unique column on the record row, not a separate mapping table (§4.1) | Generic EAV field table; separate id-mapping table | Field set is fixed by the brief, so wide tables keep portal reads simple and put ordering state inside the row we lock; a 1-to-1 id needs no mapping table |
| 2026-11-28 | History is append-only with an explicit `stale_not_applied` outcome; sent outbox rows are retained as the echo log (§4.2, §4.4) | Overwrite history outcome when superseded; separate echo table | Immutability makes "history stays on record" auditable, and the retained sent rows are exactly what §9 needs — one store, two uses |
| 2026-11-28 | Webhook handler verifies the signature before storing anything, claims the `eventId` inside the apply transaction, and never writes to the outbox (§5) | Store-then-verify; ack-then-apply async; inbound also enqueues outbound "just in case" | A forged event must not burn a real `eventId`; commit-then-ack is the only crash-safe order; inbound writing outbound is precisely the loop §9 exists to stop |
| 2026-11-28 | Self-imposed cap of 80 req/s via a token bucket that every attempt (retries and recovery included) must draw from; worker re-validates field values at send time and drops fields Salesforce has since won (§6.2–§6.3) | Run at the full 100 req/s; send the payload exactly as captured at save time | The contractual cap counts retries, so headroom is safety, not waste; a captured payload can be stale by send time and would overwrite Salesforce's newer edit |
| 2026-11-28 | Unsent portal edits to one record coalesce into a single pending outbox row; an ambiguous create-timeout is parked for recovery instead of retried (§6.1, §6.4) | One API call per portal save; retry creates like updates | Coalescing cuts the outage backlog (§10) and matches "Salesforce needs the latest value, not every keystroke"; create retries are the one non-idempotent case, so they take the safe path |
| 2026-11-28 | Conflict rule is field-level last-writer-wins: webhook `occurredAt` / portal `clock_timestamp()` (taken after the row lock) vs the per-field `*_updated_at`; equal timestamps keep the incumbent (§7) | Record-level LWW; wall-clock arrival order; client-supplied portal time | Record-level LWW fails the brief's phone/city example; arrival order is exactly what out-of-order delivery corrupts; `clock_timestamp()` preserves lock order whereas Postgres `now()` is transaction-start time |
| 2026-11-28 | Duplicate (by `eventId`) writes nothing; stale-but-genuine events write `stale_not_applied` history (§8) | Treat duplicates and stale events as one case; drop stale events silently | A duplicate applied "again" fabricates a second edit in history, while a dropped stale edit is precisely the lost change the brief forbids |
| 2026-11-28 | Loop defence is two-layered: structurally, inbound never writes outbox; on top, echoes are recognised per field (matching recent sent value + integration `changedBy` within 15 min) and given no history/timestamp update (§9) | Ask Salesforce to add a marker field for our updates; rely on echo detection alone | Salesforce "stays as it is", so a custom marker cannot be assumed; detection alone would leave loop safety resting on a heuristic, when a structural rule can *guarantee* termination |
| 2026-11-28 | On Salesforce's return, recovery (§10.3) runs *before* the outbound drain is released; quoted catch-up is 90 min gross, ~120 min while peak traffic continues (§10.2) | Drain the backlog immediately on reconnection; quote only backlog ÷ rate | Sending before we have re-learned Salesforce's outage-window edits would let §6 re-validation pass values that were superseded while we were blind; and a drain figure that ignores continuing arrivals would not survive the walkthrough's arithmetic questions |
| 2026-11-28 | Three watched numbers only: oldest undelivered edit (call at 15 min), p95 end-to-end lag (call at 30 s sustained), parked-row age/count (call at 1 parked row over 1 hour) (§11) | Add raw API-rate and error-rate dashboards as co-equal alerts | The cap is enforced by construction, so rate graphs inform but should not page; every failure that matters surfaces in one of the three numbers, each tied to a specific first action |

## Appendix B — Open questions for the client / Salesforce admin

To ask before the design is locked, in the order I would ask them. Each
is stated with the section that depends on the answer.

1. **(A1, §10) What are the real peak and quiet-hour edit rates, per
   direction?** My 20/s assumption sizes the outage drain (90 min); the
   client owns this number and the ×5 sensitivity if it is wrong.
2. **(A3, §10.3) Can we query "records changed since T", and is there a
   queryable event/audit feed for a window?** The first makes recovery
   possible; the second decides whether outage-window *history* — not
   just current values — can be restored at all.
3. **(A6, §7) Is `occurredAt` Salesforce's commit time with a per-record
   ordering guarantee (or a per-record sequence/version we can have)?**
   This decides whether same-instant ties and all cross-system ordering
   rest on timestamps alone.
4. **(A7 + §9) How are webhooks signed, and what identity do our own API
   calls authenticate as (`changedBy` on the resulting webhooks)?**
   The first secures §5; the second is the strongest echo signal in §9.
5. **(§6.4) Which Salesforce error codes are permanent, and does the
   record API accept a client-supplied correlation/external id on
   create?** The first drives the retry/park split; the second decides
   whether an ambiguous create-timeout can be resolved automatically.
6. **(§5) What does Salesforce do with a `503` from our webhook
   endpoint — is redelivery guaranteed, and for how long?** §5 and the
   create-echo delay in §9 both lean on redelivery; §10.3 is the
   backstop if the answer is "not guaranteed".
7. **(§12) Is there a business rule for recognising "the same person"
   created independently in both systems before any link existed?**
   Without one, this design deliberately does not guess (§12).
