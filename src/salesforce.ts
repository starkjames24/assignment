import { ObjectType, WebhookEvent } from "./types";

/** The identity our outbound API calls authenticate as (DESIGN §9). */
export const INTEGRATION_USER = "sync.integration@client.example";

export class SalesforceDownError extends Error {
  constructor() {
    super("Salesforce unreachable");
  }
}

/**
 * Fake Salesforce, as the brief requires ("call a fake CRM you write
 * yourself"). It stores its own copy of records, can be switched "down",
 * counts every call the engine makes (rate-cap evidence), and answers an
 * outbound write the way real Salesforce would: by later emitting a
 * webhook for that change, authored by the integration user (the echo).
 */
export class FakeSalesforce {
  up = true;
  callsMade = 0;
  callTimestampsMs: number[] = [];
  private echoCounter = 0;
  /** Salesforce's own copy: key `${objectType}:${id}` -> fields */
  readonly records = new Map<string, Record<string, string>>();

  constructor(private logicalNow: string) {}

  setNow(iso: string): void {
    this.logicalNow = iso;
  }

  private key(objectType: ObjectType, id: string): string {
    return `${objectType}:${id}`;
  }

  /** Seed a record directly inside Salesforce (a sales user's edit). */
  seed(objectType: ObjectType, id: string, fields: Record<string, string>): void {
    this.records.set(this.key(objectType, id), { ...fields });
  }

  get(objectType: ObjectType, id: string): Record<string, string> | undefined {
    const rec = this.records.get(this.key(objectType, id));
    return rec ? { ...rec } : undefined;
  }

  /** The record API write the worker calls. Returns the echo webhook. */
  update(
    objectType: ObjectType,
    id: string,
    fields: Record<string, string>,
  ): WebhookEvent {
    this.callsMade += 1;
    this.callTimestampsMs.push(Date.now());
    if (!this.up) throw new SalesforceDownError();

    const k = this.key(objectType, id);
    const existing = this.records.get(k) ?? {};
    this.records.set(k, { ...existing, ...fields });

    this.echoCounter += 1;
    return {
      eventId: `evt_echo_${this.echoCounter}`,
      recordId: id,
      objectType,
      occurredAt: this.logicalNow,
      changedBy: INTEGRATION_USER,
      changedFields: { ...fields },
    };
  }
}
