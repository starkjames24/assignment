import { randomUUID } from "node:crypto";
import { FileStore } from "./store";
import { FakeSalesforce, INTEGRATION_USER } from "./salesforce";
import { TokenBucket } from "./tokenBucket";
import {
  FieldState,
  HistoryRow,
  OutboxRow,
  PortalEdit,
  RecordState,
  StoredState,
  WebhookEvent,
  keyOf,
} from "./types";

const ECHO_WINDOW_MS = 15 * 60 * 1000; // DESIGN §9.2

function ms(iso: string): number {
  return Date.parse(iso);
}

export interface ApplyResult {
  kind: "applied" | "stale" | "duplicate" | "echo" | "mixed";
  appliedFields: string[];
  staleFields: string[];
  echoFields: string[];
}

/**
 * The sync engine: inbound applier (§5, §7, §8, §9) + portal save (§6.1)
 * + outbound worker (§6.2). It talks to "Postgres" only through
 * FileStore, and commits (save()) before reporting success anywhere —
 * the same commit-then-acknowledge order the design specifies.
 */
export class SyncEngine {
  private state: StoredState;

  constructor(private readonly store: FileStore) {
    this.state = store.load();
  }

  /** Test/demo helper: rebuild from disk, as a restarted process would. */
  reload(): void {
    this.state = this.store.load();
  }

  private commit(): void {
    this.store.save(this.state);
  }

  // ---------- read helpers (demo assertions + portal reads) ----------

  record(objectType: WebhookEvent["objectType"], recordId: string): RecordState | undefined {
    return this.state.records[keyOf(objectType, recordId)];
  }

  fieldValue(objectType: WebhookEvent["objectType"], recordId: string, field: string): string | undefined {
    return this.record(objectType, recordId)?.fields[field]?.value;
  }

  historyFor(recordId: string, field?: string): HistoryRow[] {
    return this.state.history.filter(
      (h) => h.recordId === recordId && (field === undefined || h.field === field),
    );
  }

  pendingOutbox(): OutboxRow[] {
    return this.state.outbox.filter((o) => o.status === "pending" || o.status === "in_flight");
  }

  allOutbox(): OutboxRow[] {
    return [...this.state.outbox];
  }

  // ---------- shared per-field decision (DESIGN §7) ----------

  /**
   * Compare a candidate against ONE field's stored winner. Returns true
   * if the candidate became current. Caller holds responsibility for
   * history bookkeeping so inbound and portal paths stay identical in
   * their comparison and differ only in what they do around it.
   */
  private candidateWins(existing: FieldState | undefined, effectiveAt: string): boolean {
    if (!existing) return true;
    return ms(effectiveAt) > ms(existing.updatedAt); // ties keep the incumbent (§7.1)
  }

  private ensureRecord(objectType: WebhookEvent["objectType"], recordId: string): RecordState {
    const k = keyOf(objectType, recordId);
    let rec = this.state.records[k];
    if (!rec) {
      rec = { salesforceId: recordId, objectType, fields: {} };
      this.state.records[k] = rec;
    }
    return rec;
  }

  // ---------- inbound: webhook -> database (DESIGN §5, §8, §9) ----------

  applyWebhook(event: WebhookEvent): ApplyResult {
    // §8.1 duplicate: same eventId already claimed -> change nothing.
    if (this.state.processedEvents[event.eventId]) {
      return { kind: "duplicate", appliedFields: [], staleFields: [], echoFields: [] };
    }

    const rec = this.ensureRecord(event.objectType, event.recordId);
    const appliedFields: string[] = [];
    const staleFields: string[] = [];
    const echoFields: string[] = [];

    for (const [field, value] of Object.entries(event.changedFields)) {
      // §9.2 echo check, per field, before any §7 comparison.
      if (this.isEcho(event, field, value)) {
        echoFields.push(field);
        continue;
      }
      const existing = rec.fields[field];
      if (this.candidateWins(existing, event.occurredAt)) {
        rec.fields[field] = {
          value,
          updatedAt: event.occurredAt,
          changedBy: event.changedBy,
          source: "salesforce",
        };
        this.state.history.push({
          recordId: event.recordId,
          objectType: event.objectType,
          field,
          oldValue: existing?.value ?? null,
          newValue: value,
          changedBy: event.changedBy,
          source: "salesforce",
          effectiveAt: event.occurredAt,
          eventRef: event.eventId,
          outcome: "applied",
        });
        appliedFields.push(field);
      } else {
        // §8.2 stale: value protected, history kept.
        this.state.history.push({
          recordId: event.recordId,
          objectType: event.objectType,
          field,
          oldValue: existing?.value ?? null,
          newValue: value,
          changedBy: event.changedBy,
          source: "salesforce",
          effectiveAt: event.occurredAt,
          eventRef: event.eventId,
          outcome: "stale_not_applied",
        });
        staleFields.push(field);
      }
    }

    const kind: ApplyResult["kind"] =
      echoFields.length > 0 && appliedFields.length === 0 && staleFields.length === 0
        ? "echo"
        : appliedFields.length > 0 && (staleFields.length > 0 || echoFields.length > 0)
          ? "mixed"
          : staleFields.length > 0
            ? "stale"
            : "applied";
    this.state.processedEvents[event.eventId] = { eventId: event.eventId, outcome: kind };
    this.commit(); // §5: only after this commit may the caller say 200
    return { kind, appliedFields, staleFields, echoFields };
  }

  /** §9.2: field/value matches a recently sent (or in-flight) outbound row,
   *  authored by our own integration identity, inside the echo window. */
  private isEcho(event: WebhookEvent, field: string, value: string): boolean {
    if (event.changedBy !== INTEGRATION_USER) return false;
    return this.state.outbox.some((row) => {
      if (row.recordId !== event.recordId || row.objectType !== event.objectType) return false;
      if (row.status !== "sent" && row.status !== "in_flight") return false;
      const sentField = row.fieldsToSend[field];
      if (!sentField || sentField.value !== value) return false;
      const basisMs = row.sentAt ? ms(row.sentAt) : ms(row.createdAt);
      return Math.abs(ms(event.occurredAt) - basisMs) <= ECHO_WINDOW_MS;
    });
  }

  // ---------- outbound part 1: portal save (DESIGN §6.1) ----------

  /**
   * `serverTimeIso` is the database clock taken by the caller at save
   * time (DESIGN A5/§7.1) — a portal client never supplies it. Winning
   * fields update current values + history + the coalesced outbox row in
   * one commit: from here on, the edit survives any crash.
   */
  portalSave(edit: PortalEdit, serverTimeIso: string): ApplyResult {
    const rec = this.ensureRecord(edit.objectType, edit.recordId);
    const editRef = randomUUID();
    const appliedFields: string[] = [];
    const staleFields: string[] = [];

    for (const [field, value] of Object.entries(edit.changedFields)) {
      const existing = rec.fields[field];
      if (this.candidateWins(existing, serverTimeIso)) {
        rec.fields[field] = {
          value,
          updatedAt: serverTimeIso,
          changedBy: edit.editedBy,
          source: "portal",
        };
        this.state.history.push({
          recordId: edit.recordId,
          objectType: edit.objectType,
          field,
          oldValue: existing?.value ?? null,
          newValue: value,
          changedBy: edit.editedBy,
          source: "portal",
          effectiveAt: serverTimeIso,
          eventRef: editRef,
          outcome: "applied",
        });
        appliedFields.push(field);
      } else {
        this.state.history.push({
          recordId: edit.recordId,
          objectType: edit.objectType,
          field,
          oldValue: existing?.value ?? null,
          newValue: value,
          changedBy: edit.editedBy,
          source: "portal",
          effectiveAt: serverTimeIso,
          eventRef: editRef,
          outcome: "stale_not_applied",
        });
        staleFields.push(field);
      }
    }

    if (appliedFields.length > 0) {
      this.enqueue(rec, edit, appliedFields, serverTimeIso);
    }
    this.commit();
    return {
      kind: appliedFields.length > 0 ? "applied" : "stale",
      appliedFields,
      staleFields,
      echoFields: [],
    };
  }

  /** Coalesce into the record's unsent row (§6.1 step 5); never mutate an
   *  in-flight row — queue behind it instead. */
  private enqueue(
    rec: RecordState,
    edit: PortalEdit,
    appliedFields: string[],
    serverTimeIso: string,
  ): void {
    const pending = this.state.outbox
      .filter((o) => o.recordId === edit.recordId && o.objectType === edit.objectType)
      .sort((a, b) => a.seq - b.seq);
    const coalescible = pending.find((o) => o.status === "pending");
    const fields: OutboxRow["fieldsToSend"] = {};
    for (const f of appliedFields) {
      fields[f] = { value: rec.fields[f].value, effectiveAt: rec.fields[f].updatedAt };
    }
    if (coalescible) {
      Object.assign(coalescible.fieldsToSend, fields); // latest value per field
      return;
    }
    this.state.outbox.push({
      id: randomUUID(),
      seq: this.state.nextSeq++,
      recordId: edit.recordId,
      objectType: edit.objectType,
      operation: "update",
      fieldsToSend: fields,
      status: "pending",
      attempts: 0,
      createdAt: serverTimeIso,
      sentAt: null,
      nextAttemptAtMs: 0,
      lastError: null,
    });
  }

  readonly INTEGRATION_USER = INTEGRATION_USER;

  // ---------- outbound part 2: the worker (DESIGN §6.2, §6.3) ----------

  /**
   * One pass over due, unsent rows: oldest first, one in flight per
   * record. Each row is re-validated at send time, takes a token from
   * the bucket (the cap), and on failure stays on disk with retry state
   * — "keep the work" (§6.4). Returns any echo webhooks Salesforce
   * emitted, so the demo can feed them back through applyWebhook.
   */
  async drainOutbox(
    salesforce: FakeSalesforce,
    bucket: TokenBucket,
    sentAtIso: string,
  ): Promise<WebhookEvent[]> {
    const echoes: WebhookEvent[] = [];
    const nowMs = Date.now();
    const due = this.state.outbox
      .filter((o) => o.status === "pending" && o.nextAttemptAtMs <= nowMs)
      .sort((a, b) => a.seq - b.seq);
    const recordsInFlight = new Set<string>();

    for (const row of due) {
      const recKey = keyOf(row.objectType, row.recordId);
      if (recordsInFlight.has(recKey)) continue; // sequential per record
      // skip if an earlier row for this record is still unsent
      const earlierUnsent = this.state.outbox.some(
        (o) =>
          o.recordId === row.recordId &&
          o.objectType === row.objectType &&
          o.seq < row.seq &&
          (o.status === "pending" || o.status === "in_flight"),
      );
      if (earlierUnsent) continue;

      const rec = this.state.records[recKey];
      if (!rec) continue;

      // §6.2 step 2: drop fields a newer Salesforce edit has since won.
      const toSend: Record<string, string> = {};
      for (const [field, captured] of Object.entries(row.fieldsToSend)) {
        const current = rec.fields[field];
        if (current && current.value === captured.value && current.updatedAt === captured.effectiveAt) {
          toSend[field] = captured.value;
        }
      }
      if (Object.keys(toSend).length === 0) {
        row.status = "sent"; // nothing left to send; no call, no token spent
        row.sentAt = sentAtIso;
        this.commit();
        continue;
      }

      row.status = "in_flight";
      this.commit();
      recordsInFlight.add(recKey);

      await bucket.acquire(); // every attempt pays for its call (§6.3)
      try {
        salesforce.setNow(sentAtIso);
        const echo = salesforce.update(row.objectType, row.recordId, toSend);
        row.status = "sent";
        row.sentAt = sentAtIso;
        row.lastError = null;
        this.commit();
        echoes.push(echo);
      } catch (err) {
        // §6.4 retryable: keep the work, back off, try again later.
        row.status = "pending";
        row.attempts += 1;
        row.lastError = err instanceof Error ? err.message : String(err);
        const backoffMs = Math.min(300_000, 2 ** row.attempts * 100);
        row.nextAttemptAtMs = Date.now() + backoffMs;
        this.commit();
      }
    }
    return echoes;
  }
}
