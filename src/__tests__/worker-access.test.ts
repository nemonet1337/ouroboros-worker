import type { ExecutionContext } from "@cloudflare/workers-types";
import { sign } from "hono/jwt";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthService } from "../auth/service";
import { buildContextFromBindings, type WorkerContext } from "../context";
import type { GuiEvent } from "../core/events";
import { handleGuiEvents } from "../core/gui-events";
import { Logger } from "../core/logger";
import { UsageAccumulator } from "../core/usage";
import { runScheduledTick } from "../cron";
import type { CloudflareBindings } from "../env";
import { mockConfig, mockPorts } from "./helpers";

vi.mock("../context", () => ({ buildContextFromBindings: vi.fn() }));
vi.mock("../core/gui-events", () => ({ handleGuiEvents: vi.fn() }));
vi.mock("../cron", () => ({ runScheduledTick: vi.fn() }));

const START = new Date("2026-01-01T00:00:00Z");
const ISSUER = "https://worker-test.cloudflareaccess.com";
const AUDIENCE = "test-access-application";
const EMAIL = "user@example.com";
const JWKS_URL = `${ISSUER}/cdn-cgi/access/certs`;
const CTX = {} as ExecutionContext;
const BASE_ENV: CloudflareBindings = { DB: {} as D1Database, GUI_EVENTS: {} as Queue<GuiEvent> };
const PROTECTED_ENV: CloudflareBindings = {
  ...BASE_ENV,
  ACCESS_JWT_REQUIRED: "true",
  ACCESS_TEAM_DOMAIN: "worker-test.cloudflareaccess.com",
  ACCESS_AUD: AUDIENCE,
  ACCESS_ALLOWED_EMAIL: EMAIL,
};

type Claims = Parameters<typeof sign>[0];
type Key = JsonWebKey & { kid: string; alg: "RS256" };
let oldKey: { public: Key; private: Key };
let newKey: typeof oldKey;
let worker: typeof import("../worker").default;

async function generateKey(kid: string) {
  const pair = await crypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  }, true, ["sign", "verify"]);
  const [publicKey, privateKey] = await Promise.all([
    crypto.subtle.exportKey("jwk", pair.publicKey),
    crypto.subtle.exportKey("jwk", pair.privateKey),
  ]);
  const header = { kid, alg: "RS256" as const };
  return { public: { ...publicKey, ...header }, private: { ...privateKey, ...header } };
}

function claims(overrides: Claims = {}): Claims {
  const now = Math.floor(Date.now() / 1000);
  return { iss: ISSUER, aud: [AUDIENCE], iat: now, nbf: now, exp: now + 3600, type: "app", email: EMAIL, ...overrides };
}

function send(path: string, env: CloudflareBindings, init?: RequestInit) {
  return worker.fetch(new Request(`https://ouroboros.example${path}`, init), env, CTX);
}

function access(token: string, headers?: Record<string, string>) {
  return { ...headers, "cf-access-jwt-assertion": token };
}

function mockJwks() {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ keys: [oldKey.public] }));
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

beforeAll(async () => {
  [oldKey, newKey] = await Promise.all([generateKey("old-key"), generateKey("new-key")]);
});

beforeEach(async () => {
  vi.resetModules();
  vi.setSystemTime(START);
  worker = (await import("../worker")).default;

  const ports = mockPorts();
  const auth = new AuthService(ports.db);
  vi.spyOn(auth, "userCount").mockResolvedValue(1);
  vi.spyOn(auth, "resolveSession").mockImplementation(async (id) => id === "member-session"
    ? { id: "member", email: "member@example.com", role: "member", model: null }
    : undefined);
  const config = mockConfig();
  const context: WorkerContext = {
    ports, auth, config, logger: new Logger(), githubTokenSet: false, deployTarget: "cloudflare",
    usage: new UsageAccumulator(), startedAt: START.toISOString(), currentRepo: config.vcs,
    close: vi.fn().mockResolvedValue(undefined),
  };
  vi.mocked(buildContextFromBindings).mockResolvedValue(context);
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Worker Access configuration", () => {
  it.each([undefined, "false"])("preserves the regular Worker with flag %s", async (flag) => {
    const fetcher = mockJwks();
    const env = { ...BASE_ENV, ACCESS_JWT_REQUIRED: flag };
    expect((await send("/api/v1/health", env)).status).toBe(200);
    expect((await send("/api/v1/auth/me", env)).status).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each<Partial<CloudflareBindings>>([
    { ACCESS_JWT_REQUIRED: "true" },
    { ACCESS_JWT_REQUIRED: "TRUE" },
    { ACCESS_JWT_REQUIRED: "" },
    { ACCESS_AUD: AUDIENCE },
    { ACCESS_JWT_REQUIRED: "false", ACCESS_TEAM_DOMAIN: PROTECTED_ENV.ACCESS_TEAM_DOMAIN },
    { ...PROTECTED_ENV, ACCESS_AUD: "" },
    { ...PROTECTED_ENV, ACCESS_TEAM_DOMAIN: "worker-test.cloudflareaccess.com/path" },
    { ...PROTECTED_ENV, ACCESS_ALLOWED_EMAIL: "" },
  ])("rejects partial or invalid configuration %#", async (vars) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetcher = mockJwks();
    expect((await send("/api/v1/health", { ...BASE_ENV, ...vars })).status).toBe(403);
    expect(warn).toHaveBeenCalledExactlyOnceWith("access_config_invalid");
    expect(buildContextFromBindings).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("Worker Access assertions", () => {
  it("guards public routes and OPTIONS before building the app and ignores alternate credentials", async () => {
    const fetcher = mockJwks();
    for (const [path, method] of [["/login", "GET"], ["/api/v1/health", "HEAD"], ["/api/v1/auth/me", "OPTIONS"]]) {
      const response = await send(path, PROTECTED_ENV, {
        method,
        headers: { "cf-access-authenticated-user-email": EMAIL, cookie: "ouro_session=member-session; CF_Authorization=ignored" },
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(buildContextFromBindings).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects malformed assertions, duplicate headers, missing kid and other algorithms", async () => {
    const fetcher = mockJwks();
    const valid = await sign(claims(), oldKey.private);
    const tokens = ["invalid", `${valid}, ${valid}`, await sign(claims(), "unused", "HS256")];
    const privateKey = await crypto.subtle.importKey("jwk", oldKey.private, {
      name: "RSASSA-PKCS1-v1_5", hash: "SHA-256",
    }, false, ["sign"]);
    tokens.push(await sign(claims(), privateKey, "RS256"));
    for (const token of tokens) {
      expect((await send("/api/v1/health", PROTECTED_ENV, { headers: access(token) })).status).toBe(401);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each<[Claims, number]>([
    [{ iss: "https://other.cloudflareaccess.com" }, 401],
    [{ aud: ["another-app"] }, 401],
    [{ exp: START.getTime() / 1000 }, 401],
    [{ nbf: START.getTime() / 1000 + 1 }, 401],
    [{ exp: undefined }, 401],
    [{ nbf: undefined }, 401],
    [{ type: "org" }, 403],
    [{ email: undefined }, 403],
    [{ email: "unauthorized@example.com" }, 403],
  ])("rejects claims %j with HTTP %i", async (override, status) => {
    mockJwks();
    const token = await sign(claims(override), oldKey.private);
    expect((await send("/login", PROTECTED_ENV, { headers: access(token) })).status).toBe(status);
    expect(buildContextFromBindings).not.toHaveBeenCalled();
  });

  it("rejects a bad signature without echoing the JWT, cookie or exception", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetcher = mockJwks();
    const invalid = await sign(claims(), { ...newKey.private, kid: oldKey.public.kid });
    const response = await send("/api/v1/health", PROTECTED_ENV, {
      headers: access(invalid, { cookie: "ouro_session=test-secret" }),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: { code: "access_denied", message: "access denied" } });
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("requires Ouroboros credentials and roles after Access succeeds", async () => {
    mockJwks();
    const token = await sign(claims({ email: EMAIL.toUpperCase() }), oldKey.private);
    const headers = access(token, { authorization: "Bearer ouro_unused" });
    expect((await send("/login", PROTECTED_ENV, { headers })).status).toBe(200);
    expect((await send("/", PROTECTED_ENV, { headers })).headers.get("location")).toMatch(/^\/login/);
    expect((await send("/api/v1/auth/me", PROTECTED_ENV, { headers })).status).toBe(401);
    const session = access(token, { cookie: "ouro_session=member-session" });
    expect((await send("/api/v1/auth/me", PROTECTED_ENV, { headers: session })).status).toBe(200);
    expect((await send("/api/v1/settings", PROTECTED_ENV, { method: "PUT", headers: session })).status).toBe(403);
  });

  it("requires Access before serving CSS or honoring its conditional headers", async () => {
    mockJwks();
    const fetchAsset = vi.fn<Fetcher["fetch"]>(async (input) => {
      const request = new Request(input);
      if (request.headers.has("if-none-match")) {
        return new Response(null, { status: 304, headers: { etag: '"css"' } });
      }
      return new Response(request.method === "HEAD" ? null : "body{}", { headers: { "content-type": "text/css" } });
    });
    const env: CloudflareBindings = { ...PROTECTED_ENV, ASSETS: { fetch: fetchAsset, connect: vi.fn() } };
    const path = "/assets/tailwind.css";
    expect((await send(path, env, { headers: { "if-none-match": '"css"' } })).status).toBe(401);
    expect(fetchAsset).not.toHaveBeenCalled();

    const token = await sign(claims(), oldKey.private);
    const css = await send(path, env, { headers: access(token) });
    expect(css.headers.get("cache-control")).toBe("private, no-cache");
    expect(await css.text()).toBe("body{}");
    const head = await send(path, env, { method: "HEAD", headers: access(token) });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect((await send(path, env, { headers: access(token, { "if-none-match": '"css"' }) })).status).toBe(304);
    expect(buildContextFromBindings).not.toHaveBeenCalled();
  });
});

describe("Worker Access key retrieval", () => {
  it("reuses fresh keys and reflects rotation and removal after a refresh", async () => {
    const fetcher = mockJwks();
    const oldToken = await sign(claims(), oldKey.private);
    const newToken = await sign(claims(), newKey.private);
    const check = async (token: string) => (await send("/api/v1/health", PROTECTED_ENV, { headers: access(token) })).status;
    expect(await check(oldToken)).toBe(200);
    expect(await check(oldToken)).toBe(200);
    expect(await check(newToken)).toBe(401);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(JWKS_URL, expect.objectContaining({
      cache: "no-store", redirect: "error", signal: expect.any(AbortSignal),
    }));

    vi.setSystemTime(START.getTime() + 30_000);
    fetcher.mockImplementationOnce(async () => Response.json({ keys: [oldKey.public, newKey.public] }));
    expect(await check(newToken)).toBe(200);
    expect(await check(oldToken)).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(2);

    vi.setSystemTime(START.getTime() + 630_000);
    fetcher.mockImplementation(async () => Response.json({ keys: [newKey.public] }));
    expect(await check(oldToken)).toBe(401);
    expect(await check(newToken)).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it.each([
    () => Response.json({}, { status: 503 }),
    () => new Response("invalid JSON"),
    () => Response.json({ keys: [oldKey.public, oldKey.public] }),
    () => { throw new DOMException("test timeout", "TimeoutError"); },
  ])("denies on JWKS failure %# and retries after cooldown", async (failure) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetcher = mockJwks().mockImplementationOnce(async () => failure());
    const token = await sign(claims(), oldKey.private);
    const check = async () => (await send("/api/v1/health", PROTECTED_ENV, { headers: access(token) })).status;
    expect(await check()).toBe(401);
    expect(await check()).toBe(401);
    expect(warn).toHaveBeenCalledExactlyOnceWith("access_jwks_unavailable");
    expect(buildContextFromBindings).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
    vi.setSystemTime(START.getTime() + 30_000);
    expect(await check()).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("rejects while keys are being fetched and refuses stale keys during an outage", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let resolveJwks!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { resolveJwks = resolve; });
    const fetcher = mockJwks().mockReturnValueOnce(pending);
    const token = await sign(claims(), oldKey.private);
    const check = async () => (await send("/api/v1/health", PROTECTED_ENV, { headers: access(token) })).status;
    const firstCheck = check();
    expect(await check()).toBe(401);
    expect(fetcher).toHaveBeenCalledTimes(1);
    resolveJwks(Response.json({ keys: [oldKey.public] }));
    expect(await firstCheck).toBe(200);

    vi.setSystemTime(START.getTime() + 600_000);
    fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(await check()).toBe(401);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

it("keeps Queue and Scheduled independent of invalid Access settings", async () => {
  const fetcher = mockJwks();
  const env = { ...BASE_ENV, ACCESS_JWT_REQUIRED: "true" };
  const body: GuiEvent = { id: "event", type: "healing.requested", payload: {}, enqueuedAt: START.getTime() };
  await worker.queue({
    queue: "test-events", ackAll: vi.fn(), retryAll: vi.fn(),
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    messages: [{ id: "message", body, timestamp: START, attempts: 1, ack: vi.fn(), retry: vi.fn() }],
  }, env);
  await worker.scheduled({ scheduledTime: START.getTime(), cron: "0 * * * *", noRetry: vi.fn() }, env, CTX);
  expect(buildContextFromBindings).toHaveBeenCalledTimes(2);
  expect(handleGuiEvents).toHaveBeenCalledExactlyOnceWith([body], expect.any(Object), 1);
  expect(runScheduledTick).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.any(Object), START);
  expect(fetcher).not.toHaveBeenCalled();
});

it("correlates Worker initialization errors without disclosing exceptions", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(buildContextFromBindings).mockRejectedValueOnce(new Error("Bearer private-test-credential"));
  const res = await send("/api/v1/health", BASE_ENV);
  expect(res.status).toBe(500);
  const body = await res.json() as { error: { requestId: string; code: string } };
  expect(body.error.code).toBe("worker_error");
  expect(body.error.requestId).toBeTruthy();
  expect(JSON.stringify(log.mock.calls)).toContain(body.error.requestId);
  expect(JSON.stringify([body, log.mock.calls])).not.toContain("private-test-credential");
});

it.each([[429, 30], [503, 1], [403, 0]])("uses per-message queue policy for status %s", async (status, seconds) => {
  const body: GuiEvent = { id: "event", type: "inspection.requested", payload: {}, enqueuedAt: START.getTime() };
  vi.mocked(handleGuiEvents).mockRejectedValueOnce({ status });
  const ack = vi.fn(), retry = vi.fn();
  await worker.queue({
    queue: "test-events", ackAll: vi.fn(), retryAll: vi.fn(),
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    messages: [{ id: "message", body, timestamp: START, attempts: 1, ack, retry }],
  }, BASE_ENV);
  expect(ack).toHaveBeenCalledTimes(seconds ? 0 : 1);
  if (seconds) expect(retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: seconds });
  else expect(retry).not.toHaveBeenCalled();
});
