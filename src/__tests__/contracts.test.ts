import { it, expect, vi } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import type { DbAdapter } from "../db/adapter";
import { SqliteAdapter } from "../db/sqlite";
import { RqliteAdapter } from "../db/rqlite";
import { D1Adapter } from "../db/d1";
import { runMigrations } from "../db/migrate";
import { DeliveryQueue } from "../core/delivery";
import { HealingError } from "../core/errors";

async function contract(db: DbAdapter) {
  expect(await runMigrations(db)).toContain("0015_delivery");
  expect(await runMigrations(db)).toEqual([]);
  await db.batch([
    { sql: "CREATE TABLE parent(id INTEGER PRIMARY KEY, value TEXT UNIQUE, note TEXT)" },
    { sql: "CREATE TABLE child(p INTEGER REFERENCES parent(id))" },
    { sql: "INSERT INTO parent VALUES(?,?,?)", params: [1234567890123, JSON.stringify({ ok: true }), null] },
  ]);
  expect(await db.query("SELECT * FROM parent")).toEqual([{ id: 1234567890123, value: '{"ok":true}', note: null }]);
  await expect(db.exec("INSERT INTO child VALUES(1)")).rejects.toThrow();
  await expect(db.batch([
    { sql: "UPDATE parent SET note='bad'" },
    { sql: "INSERT INTO parent(id,value) SELECT 2,value FROM parent" },
  ])).rejects.toThrow();
  expect(await db.exec("DELETE FROM parent WHERE note IS NULL")).toBe(1);
  await db.exec("INSERT INTO repository_oauth(provider,version) VALUES('github','1')");
  const claim = (name: string) => db.exec(
    "UPDATE repository_oauth SET refresh_claim=? WHERE provider='github' AND version='1' AND refresh_claim IS NULL", [name]);
  expect((await Promise.all([claim("a"), claim("b")])).sort()).toEqual([0, 1]);
  await db.exec("UPDATE repository_oauth SET refresh_claim=NULL,version='2'");
  expect(await claim("stale")).toBe(0);

  const handle = vi.fn().mockRejectedValueOnce(new HealingError("network")).mockResolvedValue(undefined);
  const first = new DeliveryQueue(db, handle);
  const second = new DeliveryQueue(db, handle);
  const event = { id: "id", type: "healing.requested" as const, enqueuedAt: 1, payload: {} };
  await Promise.all([first.send(event), second.send(event)]);
  await Promise.all([first.take(), second.take()]);
  expect(handle).toHaveBeenCalledTimes(1);
  expect(await second.take()).toBe(false);
  await db.exec("UPDATE event_delivery SET owner='dead', available_at=1");
  expect(await second.take()).toBe(true);
  expect(handle).toHaveBeenLastCalledWith(event, 2);
  expect(await db.query("SELECT state,owner,payload FROM event_delivery")).toEqual([{ state: "done", owner: null, payload: null }]);
  handle.mockRejectedValueOnce(new HealingError("authentication"));
  await second.send({ ...event, id: "bad" });
  await first.take();
  expect(await db.query("SELECT state,attempts FROM event_delivery WHERE id='bad'")).toEqual([{ state: "failed", attempts: 1 }]);
}

it("SQLite DB and delivery contract", async () => {
  const db = new SqliteAdapter(":memory:");
  try { await contract(db); } finally { db.close(); }
});

it.runIf(process.env.TEST_D1 === "1")("local D1 DB and delivery contract", async () => {
  const { getPlatformProxy } = await import("wrangler");
  const proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath: "src/__tests__/fixtures/wrangler.local.json", persist: false,
  });
  try { await contract(new D1Adapter(proxy.env.DB)); } finally { await proxy.dispose(); }
}, 30000);

async function localPort() {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  server.close();
  if (!address || typeof address === "string") throw new Error("no port");
  return "127.0.0.1:" + address.port;
}

it.runIf(process.env.TEST_RQLITED)("temporary rqlite DB and delivery contract", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ouro-rqlite-"));
  const http = await localPort();
  const child = spawn(process.env.TEST_RQLITED!, ["-fk", "-http-addr", http, "-raft-addr", await localPort(), dir], { stdio: "ignore" });
  const url = "http://" + http;
  try {
    await vi.waitFor(async () => {
      expect(child.exitCode).toBeNull();
      expect((await fetch(url + "/readyz")).ok).toBe(true);
    }, { timeout: 10000, interval: 200 });
    await contract(new RqliteAdapter({ url }));
  } finally {
    if (child.exitCode === null) {
      const stopped = new Promise(resolve => child.once("exit", resolve));
      child.kill();
      await stopped;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
