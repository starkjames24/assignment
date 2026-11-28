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

_To be drawn (Step 3): sales/portal users, Salesforce, portal webhook
endpoint, portal sync worker, Postgres, arrows (A) webhook and (B) record API._

### 2.3 Who calls whom

- (A) Salesforce → us: webhook (HTTPS request to an endpoint we host) when a record changes in Salesforce.
- (B) Us → Salesforce: Salesforce record API (create/update) when a record changes in the portal.
- A sales user never talks to the portal; a portal user never talks to Salesforce.
- The Salesforce rate limit (100 req/s) applies only to (B), including retries.

### 2.4 Service shape

> DECISION NEEDED: one service, or two (webhook endpoint + sync worker)?
> State the choice, and exactly what crosses the boundary between them.

### 2.5 Interface on each side

| Interface | Direction | Input | Output / acknowledgement | Failure modes |
|---|---|---|---|---|
| Webhook endpoint | SF → Portal | Sample webhook (Section 5) | _To decide: status codes, when to ack_ | Duplicate, out-of-order, bad payload |
| Salesforce record API | Portal → SF | Create/update record call | Accept / reject / unreachable | 429 slow-down, 5xx, timeout, 6h outage |
| Portal save (internal) | Portal UI → our backend | Sample portal edit | _To decide_ | Concurrent portal edits |

## 3. The subproblems, in the order I would build them

> Rule from the brief: name the subproblems FIRST. Add a component only
> when a subproblem needs it. Order should show which part is risky, and why
> that part comes before the rest.
_To be filled (Step 3)._

## 4. The data I store

_To be filled (Step 4): current-value tables (customers, contacts),
field history, processed-event store, outbound pending work (outbox),
per-field ordering state, and Salesforce↔portal id mapping for creates.
For each: key fields, indexes (5M records), and why it must survive a restart._

Fields in scope (no others):

- Customer: name, status, owner
- Contact: full name, phone, email, city, owner, customer they belong to

## 5. The inbound path: from webhook to our database

_To be filled (Step 5): accept → check/authenticate → de-duplicate →
per-field ordering check → apply + write history in one transaction →
acknowledge. State what happens on each failure, and whether the ack is
sent before or after the DB commit, and why._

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

_To be filled (Step 6): portal save → decide time/actor (brief's portal
sample has NO time field) → update current value + history + pending
outbound work atomically → worker drains under a self-chosen rate under
100 req/s → retries/backoff → what "keep the work" means on 429/5xx._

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

_To be filled (Step 7). Must state, naming the field used to decide which
edit is current: on a webhook, and on a portal save. Must cover:
different fields both survive; same field gets ONE current value plus a
kept history. Include the phone/city worked example from the brief._

## 8. The rule for a duplicate webhook, and for an older webhook that arrives after a newer one

_To be filled (Step 7, with Section 7). Two separate rules. For the older
event: does history still record it? (Brief: dropping history = losing a
change.)_

## 9. The rule that stops a loop

_To be filled (Step 8): our update to Salesforce will generate a webhook
back to us — show step by step why that webhook does not generate another
outbound call, forever. State what state we keep to recognise our own echo._

## 10. The 6-hour Salesforce outage: what is on disk, how I drain it, and the minutes of arithmetic

_To be filled (Step 9). Must show the division, using the peak edit rate
assumed in Section 1 and a sending rate under the 100 req/s cap (the cap
counts retries). Must cover both directions:
(a) portal→SF pending work during the outage; (b) SF→portal webhooks that
may never arrive, and how (or whether) we recover them after._

Formula shape:

```
backlog_edits      = peak_edits_per_sec × 6 × 3600
drain_minutes      = backlog_edits / safe_send_rate / 60
```

## 11. Three numbers I would watch, and the value at which I would call someone

_To be filled (Step 10): exactly three, each with a threshold and who/what
action. Candidates: oldest pending outbound age, end-to-end sync lag,
failed/rejected call rate — justify or replace._

## 12. What I am leaving out of this weekend's work

Per brief, out of scope: deletes, Salesforce login screens, a visual user
interface, a second region, and a load test against real Salesforce.
_List anything else consciously deferred, and why it is safe to defer._

---

## Appendix A — Decision log

<!-- Append one line per decision as it is made. This feeds the commit
messages and the 10-minute walkthrough. -->

| Date | Decision | Alternatives rejected | Why |
|---|---|---|---|
| _yyyy-mm-dd_ | _…_ | _…_ | _…_ |

## Appendix B — Open questions for the client / Salesforce admin

_Mirror of Section 1 questions that remain genuinely open (not closed by an
assumption), to bring to the review call._
