import { describe, it, expect, vi } from "vitest";
import { createApi, type ApiDeps } from "../http/api";
import { mockConfig, mockPorts } from "./helpers";

function buildDeps(): ApiDeps {
  return {
    ports: mockPorts(),
    config: mockConfig(),
    auth: {
      resolveSession: vi.fn().mockResolvedValue({ id: "user-1", email: "test@test.com", role: "admin" }),
      userCount: vi.fn().mockResolvedValue(1),
      userCreate: vi.fn(),
      userLookUp: vi.fn(),
      userUpdate: vi.fn().mockResolvedValue(1),
      listUsers: vi.fn().mockResolvedValue([]),
      cleanupExpiredSessions: vi.fn(),
      login: vi.fn(),
      logout: vi.fn(),
      isRegistrationEnabled: vi.fn().mockResolvedValue(true),
    } as any,
    logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } as any,

    cookieSecure: false,
    registrationEnabled: true,
    githubTokenSet: true,
    triggerHealing: vi.fn().mockResolvedValue({ runId: "run-1" }),
    startedAt: new Date(0).toISOString(),
  };
}

describe("API Code Mode", () => {
  it("should list code sessions with valid auth cookie", async () => {
    const deps = buildDeps();
    const api = createApi(deps);
    const res = await api.request("/code/sessions", {
      headers: { cookie: "ouro_session=valid-session-id" },
    });
    expect(res.status).toBe(200);
  });

  it("should return 401 without auth cookie", async () => {
    const deps = buildDeps();
    const api = createApi(deps);
    const res = await api.request("/code/sessions");
    expect(res.status).toBe(401);
  });

  it("should return 404 for non-existent session", async () => {
    const deps = buildDeps();
    const api = createApi(deps);
    const res = await api.request("/code/sessions/non-existent", {
      headers: { cookie: "ouro_session=valid-session-id" },
    });
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("not_found");
  });

  it("GET /config は AI キーの設定有無だけを返す（値は含まない）", async () => {
    const deps = buildDeps();
    deps.aiKeys = { openai: true, anthropic: false, xai: false, openrouter: true, laya: false };
    const api = createApi(deps);
    const res = await api.request("/config", {
      headers: { cookie: "ouro_session=valid-session-id" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { aiKeys: Record<string, boolean> };
    expect(body.aiKeys).toEqual({
      openai: true,
      anthropic: false,
      xai: false,
      openrouter: true,
      laya: false,
    });
    expect(JSON.stringify(body)).not.toContain("sk-");
  });
});

it("does not disclose DB errors from authenticated API routes", async () => {
  const deps = buildDeps();
  vi.mocked(deps.ports.db.query).mockRejectedValue(new Error("sensitive-connection-string"));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const res = await createApi(deps).request("/code/sessions", { headers: { cookie: "ouro_session=test" } });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toMatchObject({ error: { code: "internal_error", requestId: expect.any(String) } });
    expect(JSON.stringify([body, log.mock.calls])).not.toContain("sensitive-connection-string");
  } finally { log.mockRestore(); }
});

it.each(['{"dryRun":', '{"dryRun":0}', '{"autoFix":"false"}'])("rejects ambiguous repair options %s", async body => {
  const deps = buildDeps();
  const res = await createApi(deps).request("/healing", { method: "POST", headers: { cookie: "ouro_session=test" }, body });
  expect(res.status).toBe(400);
  expect(deps.triggerHealing).not.toHaveBeenCalled();
});
