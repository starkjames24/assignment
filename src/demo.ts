import * as path from "node:path";
import { FileStore } from "./store";
import { FakeSalesforce } from "./salesforce";
import { SyncEngine } from "./engine";
import { TokenBucket } from "./tokenBucket";
import { WebhookEvent } from "./types";

/**
 * Runs the four checks the brief names, in the order of DESIGN §8–§10:
 *   1. a duplicate webhook is applied once
 *   2. an older event arriving after a newer one does not roll back
 *   3. our own update coming back as a webhook does not loop
 *   4. a pending outbound call survives a restart while Salesforce is
 *      down, then drains under the enforced rate cap
 *
 * Run: npm install && npm run demo
 * The rate cap here is 5 calls/sec (not the design's 80) so the wait in
 * check 4 is visible — the bucket enforces whatever it is given (§6.3).
 */

let failures = 0;
function check(label: string, condition: boolean, detail = ""): void {
  console.log(`  ${condition ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!condition) failures += 1;
}

const T = (time: string) => `2026-11-02T${time}.000Z`;
function webhook(
  eventId: string,
  recordId: string,
  occurredAt: string,
  changedBy: string,
  changedFields: Record<string, string>,
): WebhookEvent {
  return { eventId, recordId, objectType: "Contact", occurredAt, changedBy, changedFields };
}

async function main(): Promise<void> {
  const storePath = path.join(process.cwd(), "demo-data", "state.json");
  const store = new FileStore(storePath);
  store.clear(); // fresh checkout, fresh demo

  const salesforce = new FakeSalesforce(T("11:00:00"));
  const engine = new SyncEngine(store);

  const MAIN = "0031A00000Abc";
  // Seed: the record as it exists before the exercise begins.
  salesforce.seed("Contact", MAIN, { phone: "+919000000000", city: "Lucknow" });
  engine.applyWebhook(
    webhook("evt_seed", MAIN, T("11:00:00"), "sales.user@client.example", {
      phone: "+919000000000",
      city: "Lucknow",
    }),
  );
  console.log("\nSeeded contact", MAIN, "(phone +919000000000, city Lucknow)");

  // ---------- Check 1: duplicate webhook (DESIGN §8.1) ----------
  console.log("\n[1] Duplicate webhook");
  const evt1001 = webhook("evt_1001", MAIN, T("11:30:04"), "sales.user@client.example", {
    phone: "+919876543210",
  });
  engine.applyWebhook(evt1001);
  const dup = engine.applyWebhook(evt1001); // Salesforce delivers it twice
  check("second delivery reported as duplicate", dup.kind === "duplicate");
  check(
    "phone history written exactly once",
    engine.historyFor(MAIN, "phone").filter((h) => h.eventRef === "evt_1001").length === 1,
  );
  check("phone is the new value", engine.fieldValue("Contact", MAIN, "phone") === "+919876543210");

  // ---------- Check 2: older event after a newer one (DESIGN §8.2) ----------
  console.log("\n[2] Out-of-order webhook (P3, then P1, then P2)");
  engine.applyWebhook(webhook("evt_p3", MAIN, T("11:40:00"), "sales.user@client.example", { phone: "P3" }));
  engine.applyWebhook(webhook("evt_p1", MAIN, T("11:35:00"), "sales.user@client.example", { phone: "P1" }));
  const late = engine.applyWebhook(
    webhook("evt_p2", MAIN, T("11:37:00"), "sales.user@client.example", { phone: "P2" }),
  );
  check("late arrivals reported stale", late.kind === "stale");
  check("current phone is still P3", engine.fieldValue("Contact", MAIN, "phone") === "P3");
  check(
    "late edits kept in history as stale_not_applied",
    engine.historyFor(MAIN, "phone").filter((h) => h.outcome === "stale_not_applied").length === 2,
  );

  // ---------- Check 3: sync loop / echo (DESIGN §9) ----------
  console.log("\n[3] Portal edit -> Salesforce -> echo webhook must not loop");
  const bucketFast = new TokenBucket(1000);
  engine.portalSave(
    {
      recordId: MAIN,
      objectType: "Contact",
      editedBy: "finance.user@client.example",
      changedFields: { city: "Varanasi" },
    },
    T("11:50:00"),
  );
  const outboxBefore = engine.allOutbox().length;
  const echoes = await engine.drainOutbox(salesforce, bucketFast, T("11:50:05"));
  check("Salesforce now holds the portal city", salesforce.get("Contact", MAIN)?.city === "Varanasi");
  check("Salesforce emitted one echo webhook", echoes.length === 1);
  const echoResult = engine.applyWebhook(echoes[0]);
  check("echo recognised as echo", echoResult.kind === "echo");
  check(
    "no new outbound work was created (loop is dead)",
    engine.allOutbox().length === outboxBefore && engine.pendingOutbox().length === 0,
  );
  check(
    "history credits the finance user exactly once, no echo row",
    engine.historyFor(MAIN, "city").filter((h) => h.source === "portal").length === 1 &&
      engine.historyFor(MAIN, "city").every((h) => h.changedBy !== engine.INTEGRATION_USER),
  );

  // ---------- Check 4: outage + restart + rate cap (DESIGN §10, §6.3) ----------
  console.log("\n[4] Salesforce down: edits queue, process restarts, then drains at 5 calls/sec");
  salesforce.up = false; // the 6-hour outage, compressed
  const others: string[] = [];
  for (let i = 1; i <= 5; i += 1) {
    const id = `0031A00000Demo${i}`;
    others.push(id);
    salesforce.seed("Contact", id, { phone: `seed-${i}` });
    engine.applyWebhook(webhook(`evt_seed_${i}`, id, T("11:55:00"), "sales.user@client.example", { phone: `seed-${i}` }));
    engine.portalSave(
      { recordId: id, objectType: "Contact", editedBy: "finance.user@client.example", changedFields: { phone: `updated-${i}` } },
      T("12:00:00"),
    );
  }
  engine.portalSave(
    { recordId: MAIN, objectType: "Contact", editedBy: "finance.user@client.example", changedFields: { city: "Delhi" } },
    T("12:01:00"),
  );
  check("6 edits are pending while Salesforce is down", engine.pendingOutbox().length === 6);

  const callsBeforeFailedDrain = salesforce.callsMade;
  const downEchoes = await engine.drainOutbox(salesforce, new TokenBucket(1000), T("12:02:00"));
  check(
    "worker tried, failed, and KEPT the work",
    downEchoes.length === 0 && engine.pendingOutbox().length === 6,
    `${salesforce.callsMade - callsBeforeFailedDrain} failed attempts recorded`,
  );

  // Simulate a process restart: a new engine over the same file on disk.
  const restarted = new SyncEngine(new FileStore(storePath));
  check(
    "after restart, all 6 pending calls are still on disk",
    restarted.pendingOutbox().length === 6,
  );

  // Reset the demo-scaled retry gate (in production this is §6.4 backoff).
  // Salesforce is back; drain with the deliberately small cap of 5/sec.
  salesforce.up = true;
  for (const row of restarted.pendingOutbox()) row.nextAttemptAtMs = 0;
  const bucketCapped = new TokenBucket(5);
  const callsBefore = salesforce.callsMade;
  const started = Date.now();
  const drainEchoes = await restarted.drainOutbox(salesforce, bucketCapped, T("12:05:00"));
  const elapsedMs = Date.now() - started;
  const drainCalls = salesforce.callsMade - callsBefore;
  check("backlog drained: 6 calls made, none pending", drainCalls === 6 && restarted.pendingOutbox().length === 0);
  check(
    "rate cap enforced (6th call had to wait for a token)",
    elapsedMs >= 150,
    `6 calls at 5/sec took ${elapsedMs} ms`,
  );
  for (const e of drainEchoes) restarted.applyWebhook(e);
  check(
    "drain echoes also recognised, still no loop",
    restarted.allOutbox().every((o) => o.status === "sent"),
  );
  check("Salesforce holds the queued values", salesforce.get("Contact", MAIN)?.city === "Delhi");

  console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
