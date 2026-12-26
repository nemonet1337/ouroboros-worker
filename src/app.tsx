import type { Context, Next } from "hono";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { mountApi } from "./http/api";
import { aiKeyStatus } from "./http/data";
import {
  HealingRunRepository,
  SettingsRepository,
  CodeSessionRepository,
  InspectionRepository,
} from "./db/repositories";
import { getFeatureFlags, getRoutingConfig, DEFAULT_APP_SETTINGS, repositoryUrl } from "./config/settings.keys";
import type { GuiEvent } from "./core/events";
import { parseJson } from "./core/json";
import type { AppConfig } from "./env";
import type { WorkerContext } from "./context";
import type { TriggerHealingOpts } from "./http/api";
import { isHealingActive } from "./healing/status";
import { parseHealingSummary, mergeHealingSummary } from "./healing/summary";
import { HomePage } from "./ui/pages/home";
import { LoginPage } from "./ui/pages/login";
import { RegisterPage } from "./ui/pages/register";
import { CodePage } from "./ui/pages/code";
import { CodeNewPage } from "./ui/pages/code-new";
import { CodeSessionPage } from "./ui/pages/code-session";
import { createFragments } from "./ui/fragments";
import { HealingPage } from "./ui/pages/healing";
import { HealingAnalysisPage } from "./ui/pages/healing-analysis";
import { SettingsPage } from "./ui/pages/settings";
import { ModelsPage } from "./ui/pages/models";
import { isGitProvider } from "./auth/repository-oauth";
import { AdminPage } from "./ui/pages/admin";
import type { AuthedUser } from "./auth/service";

type EnvWithIdentity = { Variables: { identity?: { user: AuthedUser; scopes?: string } } };



const SESSION_COOKIE = "ouro_session";

export async function dispatchScheduled(ctx: WorkerContext, runId: string) {
  const db = ctx.ports.db;
  const now = Date.now();
  const claimed = await db.exec(
    `UPDATE healing_runs SET workflow_id='sending',updated_at=? WHERE id=? AND status='queued'
     AND (workflow_id='pending' OR (workflow_id='sending' AND updated_at<=?))`, [now, runId, now - 120000]);
  if (claimed !== 1) return;
  const run = await new HealingRunRepository(db).find(runId);
  if (!run) return;
  const repoUrl = parseHealingSummary(run.summary).repoUrl;
  await ctx.ports.emit({
    id: runId, type: "healing.requested", enqueuedAt: now,
    payload: { runId, repoUrl, trigger: "cron", phase: "analyze", autoFix: true, dryRun: false },
  });
  await db.exec("UPDATE healing_runs SET workflow_id=NULL WHERE id=? AND workflow_id='sending'", [runId]);
}

export function makeTriggerHealing(config: AppConfig, ctx: WorkerContext) {
  const runs = new HealingRunRepository(ctx.ports.db);
  return async (opts: TriggerHealingOpts) => {
    const now = Date.now();
    const phase = opts.phase ?? "analyze";
    const autoFix = opts.autoFix ?? opts.trigger === "cron";
    const dryRun = opts.dryRun ?? false;
    const repoUrl = repositoryUrl(ctx.currentRepo);
    if (ctx.repositoryClient && !repoUrl) return { runId: "", error: "対象リポジトリを選択してください。" };

    if (phase === "fix") {
      const runId = opts.runId ?? "";
      if (!runId) return { runId: "", error: "runId required" };
      const run = await runs.find(runId);
      if (!run) return { runId, error: "run not found" };
      if (ctx.repositoryClient && parseHealingSummary(run.summary).repoUrl !== repoUrl) {
        return { runId, error: "対象リポジトリが変わったか不明です。解析をやり直してください。" };
      }
      if (run.status !== "analyzed") return { runId, error: `cannot fix status: ${run.status}` };
      const eventId = crypto.randomUUID();
      const claimed = await ctx.ports.db.exec(
        "UPDATE healing_runs SET status='queued',workflow_id=?,updated_at=? WHERE id=? AND status='analyzed'", [eventId, now, runId]);
      if (claimed === 0) return { runId, error: "already claimed" };
      const event: GuiEvent = {
        id: eventId,
        type: "healing.requested",
        userId: opts.userId,
        payload: { runId, repoUrl, dryRun, trigger: opts.trigger, phase: "fix", autoFix: false },
        enqueuedAt: now,
      };
      await ctx.ports.emit(event);
      return { runId };
    }

    const scheduled = opts.trigger === "cron" && !!opts.runId;
    const runId = scheduled ? opts.runId! : crypto.randomUUID();
    await runs.create({
      id: runId,
      user_id: opts.userId ?? null,
      status: "queued",
      trigger: opts.trigger,
      workflow_id: scheduled ? "pending" : null,
      summary: repoUrl ? JSON.stringify({ repoUrl }) : null,
      tag: null,
      inspection_id: null,
      model: null,
      prompt_tokens: 0,
      completion_tokens: 0,
      cached_prompt_tokens: 0,
      cache_write_prompt_tokens: 0,
      fix_model: null,
      fix_prompt_tokens: 0,
      fix_completion_tokens: 0,
      fix_cached_prompt_tokens: 0,
      fix_cache_write_prompt_tokens: 0,
      created_at: now,
      updated_at: now,
    }, scheduled);
    if (scheduled) {
      await dispatchScheduled(ctx, runId);
      return { runId };
    }
    const event: GuiEvent = {
      id: crypto.randomUUID(),
      type: "healing.requested",
      userId: opts.userId,
      payload: {
        runId,
        repoUrl,
        dryRun,
        trigger: opts.trigger,
        phase: "analyze",
        autoFix,
        instruction: opts.instruction?.trim() || undefined,
      },
      enqueuedAt: now,
    };
    await ctx.ports.emit(event);
    return { runId };
  };
}

export function makeCancelHealing(ctx: WorkerContext) {
  const runs = new HealingRunRepository(ctx.ports.db);
  return async (runId: string): Promise<{ ok: boolean; error?: string }> => {
    const run = await runs.find(runId);
    if (!run) return { ok: false, error: "run not found" };
    if (!isHealingActive(run.status)) {
      return { ok: false, error: `cannot cancel status: ${run.status}` };
    }
    // 逐次キューのため status を canceled にし、lifecycle 側に次のステップで止めさせる
    await runs.update(runId, {
      status: "canceled",
      summary: mergeHealingSummary(run.summary, { canceled: true, at: Date.now() }),
    });
    return { ok: true };
  };
}

export async function buildApp(
  config: AppConfig,
  ctx: WorkerContext,
  /**
   * Tailwind CSS 文字列。Node は server.ts が読み渡す。
   * Cloudflare は null（/assets/tailwind.css は静的アセットとして配信する）。
   */
  tailwindCss: string | null
): Promise<Hono> {
  const triggerHealing = makeTriggerHealing(config, ctx);
  const cancelHealing = makeCancelHealing(ctx);
  const app = new Hono();

  const apiDeps = {
    ...ctx,
    aiKeys: aiKeyStatus(config),
    cookieSecure: ctx.repositoryOAuth?.origin?.startsWith("https://") ? true : undefined,
    triggerHealing,
    cancelHealing,
  };
  mountApi(app, apiDeps);
  app.route("/ui/fragments", createFragments(apiDeps));

  const requireAuthMiddleware = async (c: Context<EnvWithIdentity>, next: Next) => {
    const sid = getCookie(c, SESSION_COOKIE);
    const user = sid ? await ctx.auth.resolveSession(sid) : null;
    if (!user) {
      const nextPath = c.req.path + new URL(c.req.url).search;
      const redirect = c.req.path === "/login" ? "/login" : `/login?next=${encodeURIComponent(nextPath)}`;
      return c.redirect(redirect, 302);
    }
    c.set("identity", { user, scopes: "admin" });
    await next();
  };

  app.get("/assets/tailwind.css", (c) => {
    if (!tailwindCss) return c.notFound();
    return c.body(tailwindCss, 200, {
      "content-type": "text/css; charset=utf-8",
      "cache-control": "public, max-age=3600",
    });
  });

  app.get("/login", async (c) => {
    if ((await ctx.auth.userCount()) === 0) {
      return c.redirect("/register?first=1", 302);
    }
    const next_ = c.req.query("next") || undefined;
    const error = c.req.query("error") || undefined;
    return c.html(<LoginPage next={next_} error={error} />);
  });

  app.get("/register", (c) => {
    const error = c.req.query("error") || undefined;
    const first = c.req.query("first") === "1";
    return c.html(<RegisterPage error={error} first={first} />);
  });

  app.get("/", requireAuthMiddleware, (c) => {
    const identity = c.get("identity");
    return c.html(<HomePage user={identity?.user} />);
  });

  app.get("/healing", requireAuthMiddleware, (c) => {
    const identity = c.get("identity");
    const repo = ctx.currentRepo;
    const selectedRepo = repo.owner && repo.repo ? repo : null;
    return c.html(<HealingPage user={identity?.user} selectedRepo={selectedRepo} />);
  });

  app.get("/healing/:runId", requireAuthMiddleware, async (c) => {
    const identity = c.get("identity");
    const runId = c.req.param("runId")!;
    const runRepo = new HealingRunRepository(ctx.ports.db);
    const inspectionRepo = new InspectionRepository(ctx.ports.db);
    const run = await runRepo.find(runId, identity!.user);
    if (!run) return c.notFound();
    let result = null;
    if (run.inspection_id) {
      const row = await inspectionRepo.find(run.inspection_id, run.user_id ?? "cron");
      if (row?.result) {
        result = parseJson(row.result, null);
      }
    }
    return c.html(<HealingAnalysisPage user={identity?.user} run={run} result={result} />);
  });

  app.get("/inspection", requireAuthMiddleware, (c) => c.redirect("/healing", 302));

  app.get("/code", requireAuthMiddleware, (c) => {
    const identity = c.get("identity");
    return c.html(<CodePage user={identity?.user} />);
  });

  app.get("/code/new", requireAuthMiddleware, (c) => {
    const identity = c.get("identity");
    return c.html(<CodeNewPage user={identity?.user} selectedRepo={ctx.currentRepo} />);
  });

  app.get("/code/sessions/:id", requireAuthMiddleware, async (c) => {
    const identity = c.get("identity");
    const sessionId = c.req.param("id")!;
    const { CodeSessionManager } = await import("./code/session.manager");
    const manager = new CodeSessionManager(ctx.ports.db, ctx.ports.runner);
    const session = await manager.get(sessionId, identity!.user.id);
    const traceRows = await ctx.ports.db.query<{ value: string }>(
      `SELECT value FROM code_session_cache WHERE session_id = ? AND key = 'harnessTrace'`,
      [sessionId]
    );
    let harnessTrace = null;
    if (traceRows[0]?.value) {
      harnessTrace = parseJson(traceRows[0].value, null);
    }
    return c.html(
      <CodeSessionPage
        sessionId={sessionId}
        user={identity?.user}
        session={session as any}
        harnessTrace={harnessTrace}
      />
    );
  });

  app.get("/models", requireAuthMiddleware, async (c) => {
    const identity = c.get("identity");
    const user = identity!.user;
    const settingsRepo = new SettingsRepository(ctx.ports.db);
    const [models, selectedModel, routing] = await Promise.all([
      ctx.ports.ai.listModels?.().catch(() => []) ?? Promise.resolve([]),
      ctx.auth.getModel(user.id),
      getRoutingConfig(settingsRepo),
    ]);
    return c.html(
      <ModelsPage
        user={user}
        models={models}
        selectedModel={selectedModel}
        defaultModel={routing.efficiencyModel}
        routing={routing}
        apiEndpoint={config.apiEndpoint}
      />
    );
  });

  app.get("/settings", requireAuthMiddleware, async (c) => {
    const identity = c.get("identity");
    const user = identity!.user;
    const settingsRepo = new SettingsRepository(ctx.ports.db);

    const [rawSettings, featureFlags] = await Promise.all([
      settingsRepo.get("app_settings"),
      getFeatureFlags(settingsRepo),
    ]);

    const appSettings: Record<string, unknown> = {
      ...DEFAULT_APP_SETTINGS,
      ...parseJson<Record<string, unknown>>(rawSettings, {}),
    };

    return c.html(
      <SettingsPage
        user={user}
        appSettings={appSettings}
        featureFlags={featureFlags}
      />
    );
  });

  app.get("/admin", requireAuthMiddleware, async (c) => {
    const identity = c.get("identity");
    if (identity?.user.role !== "admin") {
      return c.redirect("/", 302);
    }
    c.header("Cache-Control", "no-store");
    const connections = ctx.repositoryOAuth
      ? await Promise.all((["github", "gitlab"] as const).map(async (provider) =>
          ({ provider, ...await ctx.repositoryOAuth!.status(provider) })))
      : [];
    const messages: Record<string, string> = {
      connected: "リポジトリに接続しました。",
      disconnected: "接続を解除しました。",
      local_only: "このアプリの接続を解除しました。プロバイダー側の解除は認可済みアプリの画面で確認してください。",
      failed: "OAuth 接続を完了できませんでした。接続設定を確認してやり直してください。",
    };
    return c.html(<AdminPage user={identity?.user} connections={connections}
      connectionMessage={messages[c.req.query("connection") ?? ""]} />);
  });

  const authorizeRepositoryConnection = async (c: Context) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const session = getCookie(c, SESSION_COOKIE);
    const user = session ? await ctx.auth.resolveSession(session) : null;
    const provider = c.req.param("provider") ?? "";
    if (user?.role !== "admin" || !session || !isGitProvider(provider) || !ctx.repositoryOAuth) return null;
    return { oauth: ctx.repositoryOAuth, provider, session };
  };

  app.post("/oauth/repositories/:provider/:action{start|disconnect}", async (c) => {
    const connection = await authorizeRepositoryConnection(c);
    if (!connection || !connection.oauth.origin || c.req.header("Origin") !== connection.oauth.origin) {
      return c.text("Forbidden", 403);
    }
    const { oauth, provider, session } = connection;
    try {
      if (c.req.param("action") === "start") return c.redirect(await oauth.begin(provider, session), 303);
      const revoked = await oauth.disconnect(provider);
      return c.redirect(`/admin?connection=${revoked ? "disconnected" : "local_only"}`, 303);
    } catch {
      return c.redirect("/admin?connection=failed", 303);
    }
  });

  app.get("/oauth/repositories/:provider/callback", async (c) => {
    const connection = await authorizeRepositoryConnection(c);
    if (!connection) return c.text("Forbidden", 403);
    const { oauth, provider, session } = connection;
    try {
      await oauth.complete(provider, session, c.req.query("state") ?? "", c.req.query("error") ? undefined : c.req.query("code"));
      return c.redirect("/admin?connection=connected", 303);
    } catch {
      return c.redirect("/admin?connection=failed", 303);
    }
  });

  app.get("/*", (c) => c.notFound());

  return app;
}
