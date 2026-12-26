import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app";
import { getSelectedRepo } from "../config/settings.keys";
import { AuthService } from "../auth/service";
import { RepositoryOAuth, type GitProvider } from "../auth/repository-oauth";
import type { WorkerContext } from "../context";
import { handleGuiEvents } from "../core/gui-events";
import { GitLabProvider } from "../core/gitlab";
import { Logger } from "../core/logger";
import { UsageAccumulator } from "../core/usage";
import type { RepositoryVcs } from "../core/vcs";
import { InspectionRepository, SettingsRepository } from "../db/repositories";
import { RepoRunner } from "../healing/repo.runner";
import { runMigrations } from "../db/migrate";
import { SqliteAdapter } from "../db/sqlite";
import { configFromBindings } from "../env";
import { createFragments } from "../ui/fragments";
import { mockAi, mockConfig, mockPorts, mockVcs } from "./helpers";

const ORIGIN = "https://ouroboros.example";
const CONFIG = {
  origin: ORIGIN,
  encryptionKey: Buffer.alloc(32, 7).toString("base64"),
  githubClientId: "github-client",
  githubClientSecret: "github-secret",
  gitlabClientId: "gitlab-client",
  gitlabClientSecret: "gitlab-secret",
};

let db: SqliteAdapter;
let oauth: RepositoryOAuth;

beforeEach(async () => {
  db = new SqliteAdapter(":memory:");
  await runMigrations(db);
  oauth = new RepositoryOAuth(db, CONFIG);
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
});

async function begin(provider: GitProvider, session = "admin-session") {
  const url = new URL(await oauth.begin(provider, session));
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/oauth/repositories/${provider}/callback`);
  return url.searchParams.get("state")!;
}

describe("shared repository OAuth", () => {
  it.each(["github", "gitlab"] as const)("binds %s state to the session and stores encrypted tokens once", async (provider) => {
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (/access_token$|oauth\/token$/.test(url)) {
        expect(init?.body).toBeInstanceOf(URLSearchParams);
        const body = init!.body as URLSearchParams;
        expect(body.get("code")).toBe("authorization-code");
        expect(body.get("code_verifier")).toHaveLength(43);
        expect(body.get("client_id")).toBe(`${provider}-client`);
        return Response.json({ access_token: "shared-access", scope: provider === "github" ? "repo" : "api" });
      }
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer shared-access");
      return Response.json({ login: "github-owner", username: "gitlab-owner" });
    });
    vi.stubGlobal("fetch", fetcher);
    const state = await begin(provider);
    await expect(oauth.complete(provider, "another-session", state, "authorization-code")).rejects.toThrow("transaction");
    expect(fetcher).not.toHaveBeenCalled();

    const done = await Promise.allSettled([1, 2].map(() =>
      oauth.complete(provider, "admin-session", state, "authorization-code")));
    expect(done.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await oauth.accessToken(provider)).toBe("shared-access");
    expect(await oauth.status(provider)).toMatchObject({ account: `${provider}-owner` });
    const [stored] = await db.query<{ credentials: string }>("SELECT credentials FROM repository_oauth");
    expect(stored.credentials).not.toContain("shared-access");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("consumes declined and expired authorization attempts", async () => {
    const denied = await begin("github");
    await expect(oauth.complete("github", "admin-session", denied)).rejects.toThrow("declined");
    await expect(oauth.complete("github", "admin-session", denied, "code")).rejects.toThrow("transaction");

    const expired = await begin("github");
    await db.exec("UPDATE oauth_transactions SET expires_at = 0");
    await expect(oauth.complete("github", "admin-session", expired, "code")).rejects.toThrow("transaction");
  });

  it("rotates a GitLab token once across concurrent refreshes and revokes the stored grant", async () => {
    let refreshes = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/user")) return Response.json({ username: "gitlab-owner" });
      const body = init?.body as URLSearchParams;
      if (url.endsWith("/revoke")) {
        expect(body.get("token")).toBe("next-refresh");
        return new Response(null, { status: 200 });
      }
      if (body.get("grant_type") === "refresh_token") {
        expect(body.get("refresh_token")).toBe("old-refresh");
        refreshes++;
        return Response.json({ access_token: "next-access", refresh_token: "next-refresh", expires_in: 7200 });
      }
      return Response.json({ access_token: "old-access", refresh_token: "old-refresh", expires_in: 1, scope: "api" });
    }));
    await oauth.complete("gitlab", "admin-session", await begin("gitlab"), "code");
    expect(await Promise.all([oauth.accessToken("gitlab"), oauth.accessToken("gitlab")]))
      .toEqual(["next-access", "next-access"]);
    expect(refreshes).toBe(1);
    expect(await oauth.disconnect("gitlab")).toBe(true);
    await expect(oauth.accessToken("gitlab")).rejects.toThrow("connected in Admin");
  });

  it("requires the app administrator and the configured origin on the start route", async () => {
    const auth = new AuthService(db);
    vi.spyOn(auth, "resolveSession").mockImplementation(async (id) =>
      ({ id, email: "owner@example.com", role: id === "admin-session" ? "admin" : "member", model: null }));
    const config = mockConfig();
    const app = await buildApp(configFromBindings({ DB: {} as D1Database, GUI_EVENTS: {} as Queue }), {
      auth, config, ports: { ...mockPorts(), db }, logger: new Logger(), repositoryOAuth: oauth,
      currentRepo: config.vcs, githubTokenSet: false, deployTarget: "node", usage: new UsageAccumulator(),
      startedAt: "", close: async () => {},
    }, null);
    const url = `${ORIGIN}/oauth/repositories/github/start`;
    const start = (session: string, origin: string) =>
      app.request(url, { method: "POST", headers: { origin, cookie: `ouro_session=${session}` } });
    expect((await start("member-session", ORIGIN)).status).toBe(403);
    expect((await start("admin-session", "https://other.example")).status).toBe(403);
    const response = await start("admin-session", ORIGIN);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toMatch(/^https:\/\/github\.com\/login\/oauth\/authorize/);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("commits to a nested GitLab project and opens a merge request with the default branch", async () => {
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer gitlab-token");
      expect(path).toContain("/projects/group%2Fsubgroup%2Fmy-project");
      if (path.includes("/repository/branches/") || path.includes("/repository/files/")) {
        return new Response(null, { status: 404 });
      }
      if (path.endsWith("/repository/commits")) {
        expect(JSON.parse(init?.body as string)).toMatchObject({
          branch: "code/one", start_sha: "base-sha",
          actions: [{ action: "create", file_path: "src/main.ts", content: "export {};" }],
        });
        return Response.json({ id: "commit-sha" });
      }
      if (path.endsWith("/merge_requests")) {
        if (init?.method !== "POST") return Response.json([]);
        expect(JSON.parse(init.body as string)).toMatchObject({ source_branch: "code/one", target_branch: "trunk" });
        return Response.json({ iid: 12, title: "Fix", source_branch: "code/one", web_url: "https://gitlab.com/group/subgroup/my-project/-/merge_requests/12" });
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal("fetch", fetcher);
    const vcs = new GitLabProvider("group/subgroup", "my-project", {
      accessToken: async () => "gitlab-token", rejected: async () => {},
    });
    expect(await vcs.writeBranch({ branch: "code/one", baseSha: "base-sha", message: "Fix", files: [
      { path: "src/main.ts", content: "export {};" },
    ] })).toBe("commit-sha");
    expect(await vcs.createPR({ branch: "code/one", baseBranch: "trunk", title: "Fix", body: "Description" }))
      .toMatchObject({ number: 12, branch: "code/one" });
  });
});

it("stops a queued inspection if the selected repository changes", async () => {
  const dbPorts = mockPorts(db);
  const auth = new AuthService(db);
  const user = await auth.register("owner@example.com", "local-test-password");
  const inspections = new InspectionRepository(db);
  await inspections.insert({
    id: "inspection", user_id: user.id, target: "https://github.com/owner/first",
    result: "{}", status: "queued", progress: null, created_at: Date.now(),
  });
  const config = mockConfig();
  const fetchFiles = vi.fn();
  dbPorts.vcs.getRepoFiles = fetchFiles;
  const ctx: WorkerContext = {
    ports: dbPorts, config, auth, logger: new Logger(), currentRepo: { owner: "owner", repo: "second" },
    githubTokenSet: false, deployTarget: "node", usage: new UsageAccumulator(), startedAt: "",
    close: async () => {}, repositoryClient: vi.fn(),
  };
  await handleGuiEvents([{
    id: "event", type: "inspection.requested", userId: user.id,
    payload: { inspectionId: "inspection", repoUrl: "https://github.com/owner/first" }, enqueuedAt: Date.now(),
  }], ctx);
  expect((await inspections.find("inspection", user.id))?.status).toBe("failed");
  expect(fetchFiles).not.toHaveBeenCalled();
});

it.each(["github", "gitlab"] as const)("healing writes no files to %s during a dry run", async (provider) => {
  const vcs: RepositoryVcs = {
    ...mockVcs(), name: provider,
    getRepo: vi.fn(),
    getDefaultBranch: vi.fn().mockResolvedValue("trunk"),
    getRef: vi.fn().mockResolvedValue("base-sha"),
    getRepoFiles: vi.fn().mockResolvedValue([]),
    readFileContent: vi.fn().mockResolvedValue({ path: "src/index.ts", content: "export const result = 0;", sha: "source-sha" }),
    writeBranch: vi.fn().mockResolvedValue("new-sha"),
  };
  const runner = new RepoRunner(vcs, mockAi("export const result = 1;"), db, { provider, owner: "group", repo: "project" });
  const opts = {
    baseBranch: "trunk", branchPrefix: "heal/", dryRun: true,
    group: {
      id: "group", priority: "high" as const, autoFixable: true, estimatedRisk: "low",
      findings: [{
        id: "finding", type: "static-analysis" as const, ruleId: "rule",
        title: "Use the correct value", message: "Wrong constant", file: "src/index.ts", line: 1,
        severity: "high" as const, framework: "unknown" as const,
      }],
      fixStrategy: { title: "Correct constant", steps: [], rationale: "Fix" },
    },
  };
  const invalid = new RepoRunner(vcs, mockAi("function invalid() {"), db, { provider, owner: "group", repo: "project" });
  expect(await invalid.applyFix({ ...opts, dryRun: false })).toMatchObject({ success: false, iterations: 2 });
  expect(await runner.applyFix({ ...opts, expectedBase: "outdated", dryRun: false })).toMatchObject({ success: false });
  expect(vcs.writeBranch).not.toHaveBeenCalled();
  expect(await runner.applyFix(opts)).toMatchObject({ success: true, branch: undefined });
  expect(vcs.writeBranch).not.toHaveBeenCalled();
  expect(await runner.applyFix({ ...opts, dryRun: false })).toMatchObject({ success: true, branch: expect.any(String) });
  expect(vcs.writeBranch).toHaveBeenCalledWith(expect.objectContaining({
    baseSha: "base-sha", files: [{ path: "src/index.ts", content: "export const result = 1;" }],
  }));
});

it.each(["github", "gitlab"] as const)("allows only an administrator to select a %s OAuth repository", async (provider) => {
  const auth = new AuthService(db);
  vi.spyOn(auth, "resolveSession").mockImplementation(async (id) =>
    ({ id, email: "owner@example.com", role: id === "admin-session" ? "admin" : "member", model: null }));
  vi.spyOn(oauth, "status").mockImplementation(async (value) =>
    ({ configured: true, rotationPending: false, account: value === provider ? "account" : null, disconnected: false }));
  const owner = provider === "gitlab" ? "group/subgroup" : "owner";
  const fullName = `${owner}/project`;
  const client: RepositoryVcs = {
    ...mockVcs(), name: provider, getDefaultBranch: vi.fn(), getRef: vi.fn(),
    getRepoFiles: vi.fn(), readFileContent: vi.fn(), writeBranch: vi.fn(),
    getRepo: vi.fn().mockResolvedValue({ fullName, owner, defaultBranch: "trunk" }),
  };
  const factory = vi.fn(() => client);
  const fragments = createFragments({
    ports: mockPorts(db), config: mockConfig(), logger: new Logger(), auth,
    repositoryOAuth: oauth, repositoryClient: factory, triggerHealing: vi.fn(),
  });
  const select = (session: string) => fragments.request("/repos/select", {
    method: "POST",
    headers: { cookie: `ouro_session=${session}` },
    body: new URLSearchParams({ source: `${provider}:oauth`, repo: fullName }),
  });
  expect((await select("member-session")).status).toBe(403);
  expect(factory).not.toHaveBeenCalled();
  expect((await select("admin-session")).status).toBe(200);
  expect(await getSelectedRepo(new SettingsRepository(db))).toEqual({
    provider, owner, repo: "project", auth: "oauth", defaultBranch: "trunk",
  });
});

it("migrates legacy ciphertext, preserves it on missing keys, and rotates v2 with CAS", async () => {
  const key = await crypto.subtle.importKey("raw", Buffer.from(CONFIG.encryptionKey, "base64"), "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: Buffer.from("github") },
    key, Buffer.from(JSON.stringify({ access: "legacy-access" })));
  const legacy = Buffer.from(iv).toString("base64url") + "." + Buffer.from(encrypted).toString("base64url");
  await db.exec("INSERT INTO repository_oauth(provider,version,credentials) VALUES('github','0',?)", [legacy]);
  const config = { ...CONFIG, encryptionKey: Buffer.alloc(32, 9).toString("base64"), keyId: "second" };
  const next = new RepositoryOAuth(db, config);
  await expect(next.accessToken("github")).rejects.toThrow();
  expect(await db.query("SELECT credentials FROM repository_oauth")).toEqual([{ credentials: legacy }]);
  expect((await next.status("github")).rotationPending).toBe(true);
  const rotating = new RepositoryOAuth(db, { ...config, previousKeys: JSON.stringify({ old: CONFIG.encryptionKey }) });
  expect(await Promise.all([rotating.accessToken("github"), rotating.accessToken("github")])).toEqual(["legacy-access", "legacy-access"]);
  expect((await next.status("github")).rotationPending).toBe(false);
  expect(await next.accessToken("github")).toBe("legacy-access");
  const third = new RepositoryOAuth(db, { ...CONFIG, keyId: "third", previousKeys: JSON.stringify({ second: config.encryptionKey }) });
  expect(await third.accessToken("github")).toBe("legacy-access");
  await expect(next.accessToken("github")).rejects.toThrow();
});
