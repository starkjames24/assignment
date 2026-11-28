export type ObjectType = "Customer" | "Contact";
export type Source = "salesforce" | "portal";

export interface WebhookEvent {
  eventId: string;
  recordId: string; // Salesforce id
  objectType: ObjectType;
  occurredAt: string; // ISO, Salesforce commit time (DESIGN A6)
  changedBy: string;
  changedFields: Record<string, string>;
}

export interface PortalEdit {
  recordId: string; // Salesforce id in this demo (records are pre-linked)
  objectType: ObjectType;
  editedBy: string;
  changedFields: Record<string, string>;
}

export interface FieldState {
  value: string;
  updatedAt: string; // effective time of the winning edit for THIS field
  changedBy: string;
  source: Source;
}

export interface RecordState {
  salesforceId: string;
  objectType: ObjectType;
  fields: Record<string, FieldState>;
}

export interface HistoryRow {
  recordId: string;
  objectType: ObjectType;
  field: string;
  oldValue: string | null;
  newValue: string;
  changedBy: string;
  source: Source;
  effectiveAt: string;
  eventRef: string;
  outcome: "applied" | "stale_not_applied";
}

export interface ProcessedEvent {
  eventId: string;
  outcome: "applied" | "stale" | "echo" | "mixed";
}

export type OutboxStatus = "pending" | "in_flight" | "sent" | "parked";

export interface OutboxRow {
  id: string;
  seq: number; // global creation order; per record, lower sends first
  recordId: string;
  objectType: ObjectType;
  operation: "create" | "update";
  /** field -> value + effective time captured when the field won locally */
  fieldsToSend: Record<string, { value: string; effectiveAt: string }>;
  status: OutboxStatus;
  attempts: number;
  createdAt: string; // source-time of the first coalesced edit
  sentAt: string | null;
  nextAttemptAtMs: number; // wall-clock retry gate (ms since epoch)
  lastError: string | null;
}

export interface StoredState {
  records: Record<string, RecordState>; // key: `${objectType}:${salesforceId}`
  history: HistoryRow[];
  processedEvents: Record<string, ProcessedEvent>;
  outbox: OutboxRow[];
  nextSeq: number;
}

export function emptyState(): StoredState {
  return { records: {}, history: [], processedEvents: {}, outbox: [], nextSeq: 1 };
}

export function keyOf(objectType: ObjectType, recordId: string): string {
  return `${objectType}:${recordId}`;
}
