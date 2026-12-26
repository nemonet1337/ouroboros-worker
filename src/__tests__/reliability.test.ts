import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeTriggerHealing } from "../app";
import { AuthService } from "../auth/service";
import { GitHubApp } from "../auth/github-app";
import type { WorkerContext } from "../context";
import { classify, HealingError, retryDelay } from "../core/errors";
import { handleGuiEvents } from "../core/gui-events";
import { Logger } from "../core/logger";
import { UsageAccumulator } from "../core/usage";
import { runScheduledTick, shouldRunScheduledHealing } from "../cron";
import { runMigrations } from "../db/migrate";
import { HealingRunRepository, SettingsRepository } from "../db/repositories";
import { SqliteAdapter } from "../db/sqlite";
import { configFromBindings, type CloudflareBindings } from "../env";
import { HealingLifecycle } from "../healing/lifecycle";
import { parseHealingSummary } from "../healing/summary";
import { mockConfig, mockPorts } from "./helpers";

let ctx: WorkerContext;
let db: SqliteAdapter;
const config = configFromBindings({} as CloudflareBindings);
const date = new Date("2026-01-04T15:01:00Z");
const schedule = (time: string, daysOfWeek = [0]) =>
  new SettingsRepository(db).set("app_settings", JSON.stringify({ schedule: { time, daysOfWeek } }));

beforeEach(async () => {
  db = new SqliteAdapter(":memory:");
  await runMigrations(db);
  ctx = {
    ports: mockPorts(db), auth: new AuthService(db), config: mockConfig(), logger: new Logger(),
    githubTokenSet: false, currentRepo: { owner: "a", repo: "b" }, usage: new UsageAccumulator(),
    deployTarget: "node", startedAt: "", close: async () => {},
  };
});
afterEach(() => { db.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("uses UTC hour and weekday and claims one slot across concurrent ticks", async () => {
  for (const time of ["15:60", "24:00", "15:1", "14:59"]) {
    await schedule(time);
    expect(await shouldRunScheduledHealing(ctx, date)).toBe(false);
  }
  await schedule("15:59", [1]);
  expect(await shouldRunScheduledHealing(ctx, date)).toBe(false);
  await schedule("15:59");
  await Promise.all([runScheduledTick(config, ctx, date), runScheduledTick(config, ctx, date)]);
  await runScheduledTick(config, ctx, date);
  expect(ctx.ports.emit).toHaveBeenCalledTimes(1);
  expect(await db.query("SELECT id FROM healing_runs")).toHaveLength(1);
});

it("recovers an expired cron claim at the next hour with the same event ID", async () => {
  await schedule("15:00");
  const emit = vi.mocked(ctx.ports.emit);
  emit.mockRejectedValueOnce(new Error("unavailable"));
  await expect(runScheduledTick(config, ctx, date)).rejects.toThrow();
  await db.exec("UPDATE healing_runs SET updated_at=0");
  await runScheduledTick(config, ctx, new Date(date.getTime() + 3600000));
  expect(emit).toHaveBeenCalledTimes(2);
  expect(emit.mock.calls[1][0].id).toBe(emit.mock.calls[0][0].id);
});

it("checks cancellation before scanning", async () => {
  const { runId } = await makeTriggerHealing(config, ctx)({ trigger: "gui" });
  const scan = vi.spyOn(ctx.ports.runner, "scan");
  await new HealingLifecycle({ ctx, params: { runId, phase: "analyze", trigger: "gui", dryRun: false },
    signal: AbortSignal.abort() }).run();
  expect(scan).not.toHaveBeenCalled();
  expect((await new HealingRunRepository(db).find(runId))?.status).toBe("canceled");
});

it.each([true, false])("records audit data and prevents duplicate publication, dryRun=%s", async dryRun => {
  const trigger = makeTriggerHealing(config, ctx);
  const { runId } = await trigger({ trigger: "gui" });
  const runs = new HealingRunRepository(db);
  await runs.update(runId, { status: "analyzed", summary: JSON.stringify({
    groups: [{ id: "group", priority: "high", autoFixable: true, findings: [], fixStrategy: { steps: [], title: "test" } }],
  }) });
  await trigger({ trigger: "gui", phase: "fix", runId, dryRun });
  const event = vi.mocked(ctx.ports.emit).mock.calls[1][0];
  const apply = vi.spyOn(ctx.ports.runner, "applyFix").mockResolvedValue({
    success: true, branch: "heal/test", baseSha: "abc", iterations: 2, validationOutput: "structural_only",
    patches: [{ file: "a.ts", originalContent: "original code", fixedContent: "new code", diff: "", explanation: "" }],
  });
  const vcs = ctx.ports.vcs;
  vi.mocked(vcs.createPR).mockResolvedValue({ number: 1, branch: "heal/test", title: "test", url: "url" });
  await handleGuiEvents([event, event], ctx);
  expect(apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ dryRun }));
  expect(vcs.createPR).toHaveBeenCalledTimes(dryRun ? 0 : 1);
  if (dryRun) {
    expect(vcs.createIssue).not.toHaveBeenCalled();
    expect(vcs.updateIssue).not.toHaveBeenCalled();
  } else expect(vcs.createPR).toHaveBeenCalledWith(expect.objectContaining({ draft: true }));
  const row = await runs.find(runId);
  expect(row?.status).toBe("done");
  expect(row?.summary).not.toContain("original code");
  expect(parseHealingSummary(row?.summary).audit?.[0]).toMatchObject({
    structural: true, ci: "unverified", repairs: 1, baseSha: "abc",
    files: [{ patchHash: expect.stringMatching(/^[a-f0-9]{64}$/) }],
  });
});

it("prefers structured failure kinds and bounds retry delays", () => {
  expect(classify(Object.assign(new Error("2021"), { status: 403 }))).toBe("authorization");
  expect(classify({ status: 429, code: "insufficient_quota" })).toBe("quota_exceeded");
  expect(retryDelay(classify(new HealingError("authentication")), 1)).toBeUndefined();
  expect(retryDelay(classify({ status: 429 }), 1)).toBe(60000);
  expect(retryDelay("network", 99)).toBe(300000);
});

it("signs App JWTs and coalesces scoped installation tokens", async () => {
  const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const privateKey = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  const app = new GitHubApp({ id: "123", installation: "456", privateKey, repository: "owner/project" });
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe("https://api.github.com/app/installations/456/access_tokens");
    expect(JSON.parse(String(init.body)).repositories).toEqual(["project"]);
    const [head, claims, sig] = new Headers(init.headers).get("authorization")!.slice(7).split(".");
    expect(JSON.parse(Buffer.from(claims, "base64url").toString()).iss).toBe("123");
    expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, Buffer.from(sig, "base64url"),
      Buffer.from(head + "." + claims))).toBe(true);
    return Response.json({ token: "token", expires_at: new Date(Date.now() + 3600000).toISOString(),
      repositories: [{ full_name: "owner/project" }] });
  });
  vi.stubGlobal("fetch", fetcher);
  const auth = app.credentials("owner/project");
  await expect(app.credentials("other/project").accessToken()).rejects.toThrow();
  await Promise.all([auth.accessToken(), auth.accessToken()]);
  expect(await auth.accessToken()).toBe("token");
  expect(fetcher).toHaveBeenCalledTimes(1);
  await auth.rejected("token");
  await auth.accessToken();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("denies cross-user history, details, cancel and fix requests", async () => {
  const { buildApp } = await import("../app");
  const { runId } = await makeTriggerHealing(config, ctx)({ trigger: "gui", userId: "owner" });
  vi.spyOn(ctx.auth, "resolveSession").mockResolvedValue({ id: "member", email: "m@example.com", role: "member", model: null });
  const app = await buildApp(config, ctx, null);
  const headers = { cookie: "ouro_session=m" };
  const list = await app.request("/api/v1/healing", { headers });
  expect(await list.json()).toEqual({ runs: [] });
  for (const path of ["/healing/" + runId, "/ui/fragments/healing/runs/" + runId + "/logs"]) {
    expect((await app.request(path, { headers })).status).toBe(404);
  }
  for (const action of ["cancel", "fix"]) {
    expect((await app.request("/api/v1/healing/" + runId + "/" + action, { headers, method: "POST" })).status).toBe(404);
  }
  expect((await new HealingRunRepository(db).find(runId))?.status).toBe("queued");
});

it("retries transient scan failures, then records a permanent failure once", async () => {
  const { runId } = await makeTriggerHealing(config, ctx)({ trigger: "gui" });
  const event = vi.mocked(ctx.ports.emit).mock.calls[0][0];
  const scan = vi.spyOn(ctx.ports.runner, "scan").mockRejectedValueOnce(new HealingError("network"))
    .mockRejectedValue(new HealingError("quota_exceeded"));
  await expect(handleGuiEvents([event], ctx)).rejects.toMatchObject({ kind: "network" });
  const runs = new HealingRunRepository(db);
  expect((await runs.find(runId))?.status).toBe("queued");
  await handleGuiEvents([event], ctx, 2);
  await handleGuiEvents([event], ctx, 3);
  expect(scan).toHaveBeenCalledTimes(2);
  expect((await runs.find(runId))?.status).toBe("failed");
  expect(parseHealingSummary((await runs.find(runId))?.summary).retries).toBe(1);
});
