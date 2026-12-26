import type { DbAdapter } from "../db/adapter";
import type { GuiEvent } from "./events";
import { classify, retryDelay } from "./errors";

const LEASE = 120_000;
const MAX_ATTEMPTS = 3;
type Row = { id: string; payload: string; attempts: number };

function enqueue(event: GuiEvent) {
  const target = event.payload.runId ?? event.payload.sessionId ?? event.payload.inspectionId;
  return {
    sql: "INSERT INTO event_delivery(id,payload,target,available_at) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING",
    params: [event.id, JSON.stringify(event), typeof target === "string" ? target : null, event.enqueuedAt],
  };
}

// available_at is the lease deadline while claimed. Only the owner may renew or finish.
export class DeliveryQueue {
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  constructor(private db: DbAdapter, private handle: (event: GuiEvent, attempt: number) => Promise<void>) {}

  async send(event: GuiEvent) {
    const { sql, params } = enqueue(event);
    await this.db.exec(sql, params);
    this.wake();
  }

  start() {
    this.timer = setInterval(() => this.wake(), 2000);
    this.timer.unref();
    this.wake();
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.active;
  }

  private wake() {
    if (!this.timer || this.active) return;
    this.active = (async () => {
      while (this.timer && await this.take()) { /* serial */ }
    })().catch(error => console.error("[delivery]", classify(error)))
      .finally(() => { this.active = undefined; });
  }

  async take(now = Date.now()): Promise<boolean> {
    const [row] = await this.db.query<Row>(
      "SELECT id,payload,attempts FROM event_delivery WHERE state='pending' AND available_at<=? ORDER BY available_at,rowid LIMIT 1", [now]);
    if (!row) return false;
    const owner = crypto.randomUUID();
    const claimed = await this.db.exec(
      "UPDATE event_delivery SET owner=?,available_at=?,attempts=attempts+1 WHERE id=? AND state='pending' AND available_at<=? AND attempts=?",
      [owner, now + LEASE, row.id, now, row.attempts]);
    if (claimed !== 1) return false;
    const heartbeat = setInterval(() => {
      void this.db.exec("UPDATE event_delivery SET available_at=? WHERE id=? AND owner=?",
        [Date.now() + LEASE, row.id, owner]).catch(err => console.warn("[lease]", classify(err)));
    }, LEASE / 3);
    let state = "done";
    let kind = null;
    let due = now;
    try {
      if (row.attempts >= MAX_ATTEMPTS) throw new Error("lease expired");
      await this.handle(JSON.parse(row.payload), row.attempts + 1);
    } catch (error) {
      kind = classify(error);
      const delay = retryDelay(kind, row.attempts);
      state = kind === "canceled" ? "canceled" :
        delay !== undefined && row.attempts + 1 < MAX_ATTEMPTS ? "pending" : "failed";
      due = Date.now() + (delay ?? 0);
      if (state === "failed") console.error("[delivery] failed", row.id, kind);
    } finally {
      clearInterval(heartbeat);
    }
    await this.db.exec(
      "UPDATE event_delivery SET state=?,payload=?,owner=NULL,available_at=?,error_kind=? WHERE id=? AND owner=?",
      [state, state === "pending" ? row.payload : null, due, kind, row.id, owner]);
    return true;
  }
}
