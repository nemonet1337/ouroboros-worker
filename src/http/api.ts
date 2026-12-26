import { publicError } from "../core/errors";
import { Hono, type Context, type Next } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { DeployTarget, Ports } from "../context";
import type { AiModelInfo } from "../ai/types";
import type { HealingConfig } from "../config/healing.config";
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_TEXT_MODEL } from "../config/deployment";
import { AuthService, AuthError, type AuthedUser } from "../auth/service";
import { newId } from "../auth/tokens";
import { Logger } from "../core/logger";
import {
  InspectionRepository,
  HealingRunRepository,
  SettingsRepository,
  CodeSessionRepository,
} from "../db/repositories";
import type { InspectionRequest } from "../types";
import { OPENAPI_SPEC } from "./openapi";
import { CodeSessionManager } from "../code/session.manager";
import { ProposalManager } from "../refactor/proposal.manager";
import { FLAGS, resolveFeatureFlag } from "../core/flags";
import {
  validateBody,
  credentialsSchema,
  profileUpdateSchema,
  inspectSchema,
  settingsSchema,
  codeSessionCreateSchema,
  codeSessionActionSchema,
  modelSchema,
  userModelsSchema,
} from "./validation";
import {
  DEFAULT_APP_SETTINGS,
  getRoutingConfig,
  getSelectedRepo,
  parseRepositoryUrl,
  repositoryUrl,
  type SelectedRepo,
  setRoutingConfig,
} from "../config/settings.keys";
import { DEFAULT_ROUTING_CONFIG } from "../config/routing";
import {
  buildMetricsData,
  loadPublicConfig,
  parseHistoryEntry,
  runUserInspection,
  type AiKeyStatus,
} from "./data";

const SESSION_COOKIE = "ouro_session";
const API_VERSION = "v1";
const SETTINGS_KEY = "app_settings";
const DEFAULT_SETTINGS = DEFAULT_APP_SETTINGS;

function healingOptions(text: string): { dryRun?: boolean; autoFix?: boolean } | undefined {
  try {
    const body: unknown = JSON.parse(text || "{}");
    if (!body || typeof body !== "object" || Array.isArray(body)) return;
    if ("dryRun" in body && typeof body.dryRun !== "boolean") return;
    if ("autoFix" in body && typeof body.autoFix !== "boolean") return;
    return body;
  } catch { return; }
}

export interface TriggerHealingOpts {
  trigger: string;
  userId?: string;
  dryRun?: boolean;
  phase?: "analyze" | "fix";
  runId?: string;
  autoFix?: boolean;
  instruction?: string;
}

export interface TriggerHealingResult {
  runId: string;
  workflowId?: string;
  error?: string;
}

export interface ApiDeps {
  ports: Ports;
  config: HealingConfig;
  auth: AuthService;
  logger: Logger;
  /** Platform-specific kickoff: Workflow instance (worker). */
  triggerHealing: (opts: TriggerHealingOpts) => Promise<TriggerHealingResult>;
  /** Healing workflow terminate */
  cancelHealing?: (runId: string) => Promise<{ ok: boolean; error?: string }>;
  cookieSecure?: boolean;
  registrationEnabled?: boolean;
  githubTokenSet?: boolean;
  currentRepo?: SelectedRepo;
  deployTarget?: DeployTarget;
  /** AI プロバイダーキーの設定有無（値は含まない）。未指定なら全て未設定扱い。 */
  aiKeys?: AiKeyStatus;
  startedAt?: string;
}

interface Identity {
  user: AuthedUser;
  scopes: string; // csv; sessions get full "admin"
}

type Env = { Variables: { identity?: Identity; body?: unknown } };

function clientIp(c: Context): string {
  return (
    c.req.header("cf-connecting-ip") ||
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

/**
 * Ouroboros HTTP API (Hono). Mounted at `/api/v1` (and `/api` for compat).
 * Routes are relative to the mount point.
 */
export function createApi(deps: ApiDeps): Hono<Env> {
  const { ports, auth, logger } = deps;
  const app = new Hono<Env>();
  const log = logger.child("api");

  const inspections = new InspectionRepository(ports.db);
  const runs = new HealingRunRepository(ports.db);
  const settingsRepo = new SettingsRepository(ports.db);
  const codeSessions = new CodeSessionRepository(ports.db);
  const codeManager = new CodeSessionManager(ports.db, ports.runner, deps.currentRepo);

  // ── Unified error handling ─────────────────────────────────────────────────
  app.onError((err, c) => {
    if (err instanceof AuthError) {
      return c.json({ error: { code: "auth_error", message: err.message } }, err.status as 400);
    }
    return c.json(publicError(err), 500);
  });
  app.notFound((c) => c.json({ error: { code: "not_found", message: "resource not found" } }, 404));

  // ── Rate limiting on auth endpoints ─────────────────────────────────────────
  app.use("/auth/*", async (c, next) => {
    const { success } = await ports.rateLimiter.limit(`auth:${clientIp(c)}`);
    if (!success) return c.json({ error: { code: "rate_limited", message: "rate limit exceeded" } }, 429);
    await next();
  });

  const heavyLimit = async (c: Context<Env>, next: Next) => {
    const identity = c.get("identity");
    const key = identity ? `heavy:${identity.user.id}` : `heavy:ip:${clientIp(c)}`;
    const { success } = await ports.rateLimiter.limit(key);
    if (!success) return c.json({ error: { code: "rate_limited", message: "rate limit exceeded" } }, 429);
    await next();
  };

  // ── Identity resolution (cookie session only) ─────────────────────────────
  app.use("*", async (c: Context<Env>, next: Next) => {
    const sid = getCookie(c, SESSION_COOKIE);
    if (sid) {
      const user = await auth.resolveSession(sid);
      if (user) c.set("identity", { user, scopes: "admin" });
    }
    await next();
  });

  const requireAuth = () => async (c: Context<Env>, next: Next) => {
    const identity = c.get("identity");
    if (!identity) return c.json({ error: { code: "unauthorized", message: "authentication required" } }, 401);
    await next();
  };

  const makeProposalManager = () => {
    const repoUrl = repositoryUrl(deps.currentRepo ?? deps.config.vcs);
    return new ProposalManager(ports.ai, ports.db, ports.vcs, repoUrl, deps.config.vcs.baseBranch);
  };
  const requireAdmin = async (c: Context<Env>, next: Next) => {
    const identity = c.get("identity");
    if (!identity) return c.json({ error: { code: "unauthorized", message: "authentication required" } }, 401);
    if (identity.user.role !== "admin") return c.json({ error: { code: "forbidden", message: "admin only" } }, 403);
    await next();
  };

  const requireFlag = (flagName: string, defaultValue: boolean) => {
    return async (c: Context, next: Next) => {
      const enabled = await resolveFeatureFlag(settingsRepo, flagName, defaultValue);
      if (!enabled) {
        return c.json({ error: { code: "forbidden", message: `Feature ${flagName} is disabled` } }, 403);
      }
      await next();
    };
  };

  // ── Meta ─────────────────────────────────────────────────────────────────
  // Node 24 + node:http のローカル実行。外部 AI プロバイダを REST で呼ぶ。
  app.get("/health", (c) => c.json({ ok: true, db: ports.db.dialect, runtime: deps.deployTarget ?? "node" }));
  app.get("/version", (c) =>
    c.json({
      name: "ouroboros",
      version: "2.0.0",
      apiVersion: API_VERSION,
      deployTarget: deps.deployTarget ?? "node",
      startedAt: deps.startedAt ?? null,
    })
  );
  app.get("/openapi.json", (c) => c.json(OPENAPI_SPEC));

  // ── Auth ─────────────────────────────────────────────────────────────────
  // firstUser=true means no account exists yet: the GUI redirects to /register
  // and the next registration bootstraps the admin.
  app.get("/auth/registration", async (c) => {
    const firstUser = (await auth.userCount()) === 0;
    const enabled =
      deps.registrationEnabled !== undefined
        ? deps.registrationEnabled
        : await auth.isRegistrationEnabled();
    return c.json({ enabled, firstUser });
  });

  // htmx がロードされていない環境（CDN 障害等）ではフォームがネイティブ送信される。
  // その場合は JSON ではなくリダイレクトで応答してログイン/登録を成立させる。
  const isNativeFormPost = (c: Context) =>
    !c.req.header("HX-Request") &&
    (c.req.header("content-type") ?? "").includes("form");

  app.post("/auth/register", validateBody(credentialsSchema), async (c) => {
    const { email, password } = c.get("body") as { email: string; password: string };

    // Env-var override takes precedence over the DB setting (first user always allowed).
    if (deps.registrationEnabled === false && (await auth.userCount()) > 0) {
      if (isNativeFormPost(c)) {
        return c.redirect(`/register?error=${encodeURIComponent("registration is disabled")}`, 302);
      }
      return c.json({ error: { code: "forbidden", message: "registration is disabled" } }, 403);
    }

    try {
      const user = await auth.register(email, password);
      const { sessionId } = await auth.login(email, password);
      setSession(c, sessionId, deps.cookieSecure);
      if (c.req.header("HX-Request")) {
        c.header("HX-Redirect", "/");
        return c.html("");
      }
      if (isNativeFormPost(c)) return c.redirect("/", 302);
      return c.json({ user }, 201);
    } catch (err) {
      if (err instanceof AuthError) {
        if (c.req.header("HX-Request")) {
          // テンプレート文字列で HTML を組み立てず、text として返す（XSS 防止）
          return c.text(err.message, 400);
        }
        if (isNativeFormPost(c)) {
          return c.redirect(`/register?error=${encodeURIComponent(err.message)}`, 302);
        }
      }
      throw err;
    }
  });

  app.post("/auth/login", validateBody(credentialsSchema), async (c) => {
    const { email, password } = c.get("body") as { email: string; password: string };
    const target = c.req.query("next") ?? "";
    const next = /^\/(?![\/\\])/.test(target) && !/[\x00-\x1f]/.test(target) ? target : "/";

    try {
      const { user, sessionId } = await auth.login(email, password);
      setSession(c, sessionId, deps.cookieSecure);
      if (c.req.header("HX-Request")) {
        c.header("HX-Redirect", next);
        return c.html("");
      }
      if (isNativeFormPost(c)) return c.redirect(next, 302);
      return c.json({ user });
    } catch (err) {
      if (err instanceof AuthError) {
        if (c.req.header("HX-Request")) {
          return c.text(err.message, 400);
        }
        if (isNativeFormPost(c)) {
          const params = new URLSearchParams({ error: err.message });
          if (next !== "/") params.set("next", next);
          return c.redirect(`/login?${params.toString()}`, 302);
        }
      }
      throw err;
    }
  });

  app.post("/auth/logout", async (c) => {
    const sid = getCookie(c, SESSION_COOKIE);
    if (sid) await auth.logout(sid);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    if (c.req.header("HX-Request")) {
      c.header("HX-Redirect", "/login");
      return c.html("");
    }
    return c.json({ ok: true });
  });

  app.get("/auth/me", requireAuth(), (c) => c.json({ user: c.get("identity")!.user }));

  app.put("/auth/me", requireAuth(), validateBody(profileUpdateSchema), async (c) => {
    const body = c.get("body") as { email: string; password?: string };
    const identity = c.get("identity")!;
    const user = await auth.updateProfile(identity.user.id, body.email, body.password);
    return c.json({ user });
  });

  // ── App config (read-only: git + AI credentials come from CF Secrets) ──────
  app.get("/config", requireAuth(), async (c) => {
    return c.json(
      await loadPublicConfig(settingsRepo, deps.config.vcs, deps.githubTokenSet ?? false, deps.aiKeys)
    );
  });

  // ── AI models — 各プロバイダの live カタログ（キー未設定は候補に出ない）──────
  app.get("/models", requireAuth(), async (c) => {
    const provider = ports.ai.name;
    let models: AiModelInfo[] = [];
    try {
      models = (await ports.ai.listModels?.()) ?? [];
    } catch (err) {
      return c.json(publicError(err, "model_discovery_failed"), 502);
    }
    return c.json({ deployTarget: deps.deployTarget ?? "node", provider, models });
  });

  // ── Settings (weights/thresholds/schedule/registration) ──────
  app.get("/settings", requireAuth(), async (c) => {
    const raw = await settingsRepo.get(SETTINGS_KEY);
    const stored = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    return c.json({
      ...DEFAULT_SETTINGS,
      ...stored,
      registrationEnabled: await auth.isRegistrationEnabled(),
    });
  });

  app.put("/settings", requireAdmin, validateBody(settingsSchema), async (c) => {
    const body = c.get("body") as Record<string, unknown>;
    if (typeof body.registrationEnabled === "boolean") {
      await auth.setRegistrationEnabled(body.registrationEnabled);
    }
    const raw = await settingsRepo.get(SETTINGS_KEY);
    const existing = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const { registrationEnabled: _omit, ...rest } = body;
    const merged = { ...DEFAULT_SETTINGS, ...existing, ...rest };
    await settingsRepo.set(SETTINGS_KEY, JSON.stringify(merged));
    return c.json({ ...merged, registrationEnabled: await auth.isRegistrationEnabled() });
  });

  app.get("/settings/model", requireAuth(), async (c) => {
    const user = c.get("identity")!.user;
    const model = await auth.getModel(user.id);
    const routing = await getRoutingConfig(settingsRepo);
    return c.json({
      model: model,
      effectiveModel: model ?? routing.efficiencyModel,
      isDefault: model === null,
    });
  });

  app.put("/settings/model", requireAuth(), validateBody(modelSchema), async (c) => {
    const user = c.get("identity")!.user;
    const { model } = c.get("body") as { model: string | null };
    await auth.setModel(user.id, model);
    return c.json({ ok: true });
  });

  // ── AI モデル設定（テキスト生成はユーザー単位、ルーティングはシステム全体） ──
  app.get("/settings/models", requireAuth(), async (c) => {
    const user = c.get("identity")!.user;
    const model = await auth.getModel(user.id);
    const routing = await getRoutingConfig(settingsRepo);
    return c.json({
      model,
      effectiveModel: model ?? routing.efficiencyModel,
      routing,
      defaults: { model: DEFAULT_TEXT_MODEL, embeddingModel: DEFAULT_EMBEDDING_MODEL },
    });
  });

  app.put("/settings/models", requireAuth(), validateBody(userModelsSchema), async (c) => {
    const user = c.get("identity")!.user;
    const body = c.get("body") as { model?: string };
    if (body.model !== undefined) {
      await auth.setModel(user.id, body.model === "" ? null : body.model);
    }
    if (c.req.header("HX-Request")) {
      return c.html(
        `<div class="alert alert-success rounded-lg flex items-center gap-2"><i data-lucide="check-circle" class="w-5 h-5"></i><span>モデル設定を保存しました。</span></div><script>lucide.createIcons()</script>`
      );
    }
    return c.json({ ok: true });
  });

  // ── 用途別モデル設定（管理者のみ） ──
  app.put("/settings/routing", requireAdmin, async (c) => {
    // htmx の json-enc 拡張は JSON を送るが、拡張が未ロードの場合は form 形式になる
    const contentType = c.req.header("content-type") ?? "";
    let payload: unknown;
    if (contentType.includes("application/json")) {
      payload = await c.req.json().catch(() => null);
    } else {
      const form = await c.req.parseBody();
      const asRecord: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(form)) {
        if (typeof v === "string") {
          // チェックボックスは ON のときだけ文字列で飛んでくる
          asRecord[k] =
            k === "localFileSelection"
              ? v === "true" || v === "on"
              : k === "solThreshold"
                ? Number(v)
                : v;
        }
      }
      payload = asRecord;
    }
    const saved = await setRoutingConfig(settingsRepo, payload);
    if (c.req.header("HX-Request")) {
      return c.html(
        `<div class="alert alert-success rounded-lg flex items-center gap-2"><i data-lucide="check-circle" class="w-5 h-5"></i><span>モデル設定を保存しました。</span></div><script>lucide.createIcons()</script>`
      );
    }
    return c.json({ ok: true, routing: saved });
  });

  // ローカル Laya を実際の判定経路と同じ資格情報で確認する。
  app.post("/settings/decision-test", requireAdmin, async (c) => {
    const contentType = c.req.header("content-type") ?? "";
    let url = DEFAULT_ROUTING_CONFIG.localDecisionUrl;
    let model = DEFAULT_ROUTING_CONFIG.localDecisionModel;
    if (contentType.includes("application/json")) {
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      url = typeof body?.localDecisionUrl === "string" ? body.localDecisionUrl : url;
      model = typeof body?.localDecisionModel === "string" ? body.localDecisionModel : model;
    } else {
      const form = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>;
      const rawUrl = form.localDecisionUrl;
      const rawModel = form.localDecisionModel;
      if (typeof rawUrl === "string" && rawUrl) url = rawUrl;
      if (typeof rawModel === "string" && rawModel) model = rawModel;
    }
    const hx = c.req.header("HX-Request");
    try {
      if (!ports.ai.decide) throw new Error("Decision backend is unavailable");
      await ports.ai.decide({
        state: "Connection test",
        questions: { test: { type: "noul", instructions: "Is this a connection test?" } },
      }, { url, model });
      return hx ? c.html('<span class="text-success">接続できました。</span>') : c.json({ ok: true });
    } catch {
      const message = "Laya に接続できません。URL、モデル、Decision Model API Key を確認してください。";
      return hx ? c.html(`<span class="text-error">${message}</span>`) : c.json({ ok: false, error: message });
    }
  });

  // ── Inspection ─────────────────────────────────────────────────────────────
  app.post("/inspect", requireAuth(), heavyLimit, validateBody(inspectSchema), async (c) => {
    const userId = c.get("identity")!.user.id;
    const req = c.get("body") as InspectionRequest;
    const outcome = await runUserInspection({ ports, inspections, auth, log, userId, req });
    if (!outcome.ok) {
      return c.json({ error: { code: outcome.code, message: outcome.message, requestId: outcome.requestId } }, outcome.status);
    }
    return c.json(outcome.result);
  });

  app.post("/inspect/:id/cancel", requireAuth(), async (c) => {
    const userId = c.get("identity")!.user.id;
    const id = c.req.param("id")!;
    const row = await inspections.find(id, userId);
    if (!row) return c.json({ error: { code: "not_found", message: "inspection not found" } }, 404);
    const active = ["queued", "indexing", "searching", "analyzing"];
    if (!active.includes(row.status)) {
      return c.json({ error: { code: "not_active", message: `cannot cancel status: ${row.status}` } }, 400);
    }
    await inspections.updateStatus(id, userId, "canceled");
    return c.json({ ok: true, status: "canceled" });
  });

  app.get("/inspect/:id", requireAuth(), async (c) => {
    const row = await inspections.find(c.req.param("id")!, c.get("identity")!.user.id);
    if (!row) return c.json({ error: { code: "not_found", message: "inspection not found" } }, 404);
    return c.json(JSON.parse(row.result));
  });

  // History with score breakdown parsed from stored results (oldest → newest).
  app.get("/history", requireAuth(), async (c) => {
    const rows = await inspections.listByUser(c.get("identity")!.user.id, 50);
    return c.json(rows.map((r) => parseHistoryEntry(r)).reverse());
  });

  // ── Self-healing ─────────────────────────────────────────────────────────
  app.post("/healing", requireAuth(), heavyLimit, async (c) => {
    const body = healingOptions(await c.req.text());
    if (!body) return c.json({ error: { code: "invalid_body", message: "Invalid healing options" } }, 400);
    const out = await deps.triggerHealing({
      trigger: "api",
      userId: c.get("identity")!.user.id,
      dryRun: body.dryRun ?? false,
      autoFix: body.autoFix ?? false,
      phase: "analyze",
    });
    if (out.error) {
      return c.json({ error: { code: "healing_rejected", message: out.error } }, 400);
    }
    return c.json(out, 202);
  });

  app.post("/healing/:runId/fix", requireAuth(), heavyLimit, async (c) => {
    if (!await runs.find(c.req.param("runId")!, c.get("identity")!.user)) return c.notFound();
    const body = healingOptions(await c.req.text());
    if (!body) return c.json({ error: { code: "invalid_body", message: "Invalid healing options" } }, 400);
    const out = await deps.triggerHealing({
      trigger: "api",
      userId: c.get("identity")!.user.id,
      dryRun: body.dryRun ?? false,
      phase: "fix",
      runId: c.req.param("runId")!,
    });
    if (out.error) {
      return c.json({ error: { code: "healing_rejected", message: out.error } }, 400);
    }
    return c.json(out, 202);
  });

  app.post("/healing/:runId/cancel", requireAuth(), async (c) => {
    const runId = c.req.param("runId")!;
    if (!deps.cancelHealing) {
      return c.json({ error: { code: "not_supported", message: "cancel not available" } }, 503);
    }
    if (!await runs.find(runId, c.get("identity")!.user)) return c.notFound();
    const result = await deps.cancelHealing(runId);
    if (!result.ok) {
      return c.json({ error: { code: "cancel_failed", message: result.error ?? "cancel failed" } }, 400);
    }
    return c.json({ ok: true, status: "canceled" });
  });

  app.get("/healing", requireAuth(), async (c) => c.json({ runs: await runs.recent(50, 0, undefined, c.get("identity")!.user) }));

  // ── Metrics ─────────────────────────────────────────────────────────────
  app.get("/metrics", requireAuth(), async (c) => {
    return c.json(await buildMetricsData(inspections, runs, c.get("identity")!.user.id, c.get("identity")!.user.role));
  });

  // ── Code Mode ──────────────────────────────────────────────────────────────
  app.get("/code/sessions", requireAuth(), requireFlag(FLAGS.CODE_NEEDS_FIX, true), async (c) => {
    const userId = c.get("identity")!.user.id;
    const rows = await codeSessions.listByUser(userId);
    return c.json({ sessions: rows });
  });

  app.get("/code/sessions/:id", requireAuth(), requireFlag(FLAGS.CODE_NEEDS_FIX, true), async (c) => {
    const userId = c.get("identity")!.user.id;
    const row = await codeSessions.get(c.req.param("id")!, userId);
    if (!row) return c.json({ error: { code: "not_found", message: "session not found" } }, 404);
    return c.json({ session: row });
  });

  app.post("/code/sessions", requireAuth(), requireFlag(FLAGS.CODE_NEEDS_FIX, true), validateBody(codeSessionCreateSchema), async (c) => {
    const userId = c.get("identity")!.user.id;
    const body = c.get("body") as { repoUrl?: string; branch?: string; baseBranch?: string; title: string; instruction: string };
    const selected = deps.currentRepo ?? await getSelectedRepo(settingsRepo);
    const configured = selected ? repositoryUrl(selected) : "";
    const requested = body.repoUrl ? parseRepositoryUrl(body.repoUrl) : null;
    if (deps.currentRepo && body.repoUrl &&
        (!requested || repositoryUrl(requested).toLowerCase() !== configured.toLowerCase())) {
      return c.json({ error: { code: "invalid_repo", message: "Use the selected repository" } }, 400);
    }
    const repoUrl = configured || (deps.currentRepo ? "" : body.repoUrl ?? "");
    if (!repoUrl) {
      return c.json({ error: { code: "no_repo_selected", message: "no repository selected; set one in the dashboard" } }, 400);
    }
    const defaultBranch = selected?.defaultBranch ?? "main";
    const id = await codeManager.create({
      userId,
      repoUrl,
      branch: body.branch ?? defaultBranch,
      baseBranch: body.baseBranch ?? defaultBranch,
      title: body.title,
      instruction: body.instruction,
    });
    return c.json({ id }, 201);
  });

  app.post(
    "/code/sessions/:id/generate",
    requireAuth(),
    heavyLimit,
    requireFlag(FLAGS.CODE_NEEDS_FIX, true),
    validateBody(codeSessionActionSchema),
    async (c) => {
      const userId = c.get("identity")!.user.id;
      const sessionId = c.req.param("id")!;
      const row = await codeManager.get(sessionId, userId);
      if (!row) return c.json({ error: { code: "not_found", message: "session not found" } }, 404);
      if (deps.currentRepo && row.repo_url.toLowerCase() !== repositoryUrl(deps.currentRepo).toLowerCase()) {
        return c.json({ error: { code: "repo_changed", message: "The repository selection has changed" } }, 409);
      }
      if (row.status !== "ready" && row.status !== "failed") {
        return c.json({ error: { code: "invalid_status", message: `cannot generate from status: ${row.status}` } }, 400);
      }
      // 同期 AI 呼び出しを避け、Queue で非同期実行
      await ports.db.exec(
        `UPDATE code_sessions SET status = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
        ["generating", Date.now(), sessionId, userId]
      );
      await ports.emit({
        id: newId(),
        type: "codegen.requested",
        userId,
        payload: { sessionId, model: c.get("identity")?.user.model ?? undefined },
        enqueuedAt: Date.now(),
      });
      return c.json({ ok: true, status: "generating" }, 202);
    }
  );

  app.post("/code/sessions/:id/apply", requireAuth(), requireFlag(FLAGS.CODE_FIX_COMPLETE, true), validateBody(codeSessionActionSchema), async (c) => {
    const userId = c.get("identity")!.user.id;
    const result = await codeManager.apply(c.req.param("id")!, userId, ports.vcs);
    return c.json(result);
  });

  app.delete("/code/sessions/:id", requireAuth(), requireFlag(FLAGS.CODE_NEEDS_FIX, true), validateBody(codeSessionActionSchema), async (c) => {
    const userId = c.get("identity")!.user.id;
    await codeManager.dismiss(c.req.param("id")!, userId);
    return c.json({ ok: true });
  });

  // ── Refactor Mode ───────────────────────────────────────────────────────
  app.get("/refactor/proposals", requireAuth(), requireFlag(FLAGS.REFACTOR_APPROVED, true), async (c) => {
    const userId = c.get("identity")!.user.id;
    const rows = (await ports.db.query<{ status: string; created_at: number }>(
      `SELECT id, status, created_at as created_at FROM inspections WHERE user_id = ? AND status IN ('proposed', 'applied', 'dismissed') ORDER BY created_at DESC`,
      [userId]
    )) as { id: string; status: string; created_at: number }[];
    return c.json({ proposals: rows });
  });

  app.post("/refactor/:inspectionId/propose", requireAuth(), requireFlag(FLAGS.REFACTOR_APPROVED, true), async (c) => {
    const userId = c.get("identity")!.user.id;
    const manager = makeProposalManager();
    const model = await auth.resolveModel(userId);
    await manager.generateProposal(c.req.param("inspectionId")!, userId, model);
    return c.json({ ok: true });
  });

  app.post("/refactor/proposals/:inspectionId/apply", requireAuth(), requireFlag(FLAGS.REFACTOR_APPLIED, true), async (c) => {
    const userId = c.get("identity")!.user.id;
    const manager = makeProposalManager();
    const model = await auth.resolveModel(userId);
    const result = await manager.applyProposal(c.req.param("inspectionId")!, userId, ports.runner, model);
    return c.json(result);
  });

  app.post("/refactor/proposals/:inspectionId/dismiss", requireAuth(), requireFlag(FLAGS.REFACTOR_APPROVED, true), async (c) => {
    const userId = c.get("identity")!.user.id;
    const manager = makeProposalManager();
    await manager.dismissProposal(c.req.param("inspectionId")!, userId);
    return c.json({ ok: true });
  });

  return app;
}

function setSession(c: Context, sessionId: string, secure?: boolean): void {
  const autoSecure = new URL(c.req.url).protocol === "https:";
  setCookie(c, SESSION_COOKIE, sessionId, {
    httpOnly: true,
    secure: secure ?? autoSecure,
    sameSite: "Lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 7,
  });
}

/**
 * Mount the API on a root app at `/api/v1` (canonical) and `/api` (compat alias).
 * Hono does not inherit a sub-app's onError/notFound when mounted via route(),
 * so the unified error handlers are (re)applied to the root here.
 */
export function mountApi(root: Hono, deps: ApiDeps): void {
  const api = createApi(deps);
  root.route("/api/v1", api);
  root.route("/api", api);

  // Unmatched API routes must return a JSON 404, not fall through to the SPA
  // static fallback. Registered after the API routes (so defined routes win)
  // and before the entrypoint's static catch-all.
  root.all("/api/*", (c) => c.json({ error: { code: "not_found", message: "resource not found" } }, 404));

  root.onError((err, c) => {
    if (err instanceof AuthError) {
      return c.json({ error: { code: "auth_error", message: err.message } }, err.status as 400);
    }
    return c.json(publicError(err), 500);
  });
}
