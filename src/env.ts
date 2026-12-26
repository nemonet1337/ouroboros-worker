import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { providerOfModel, type ProviderName } from "./config/deployment";
import type { GuiEvent } from "./core/events";

export interface AppConfig {
  githubToken: string;
  githubApp?: import("./auth/github-app").GitHubAppConfig;
  apiKey?: string;
  apiEndpoint?: ProviderName;
  apiBaseUrl?: string;
  decisionModelKey?: string;
  oauth?: {
    origin?: string;
    encryptionKey?: string;
    keyId?: string;
    previousKeys?: string;
    githubClientId?: string;
    githubClientSecret?: string;
    gitlabClientId?: string;
    gitlabClientSecret?: string;
  };
  openaiKey?: string;
  anthropicKey?: string;
  xaiKey?: string;
  openrouterKey?: string;
  layaKey?: string;
  port: number;
  dbPath: string;
  dataDir: string;
  /**
   * DB ドライバー。`sqlite`（既定）は node:sqlite でプロセス内臓、
   * `rqlite` は別コンテナの rqlite（SQLite の HTTP サービス）に接続する。
   */
  dbDriver: "sqlite" | "rqlite";
  /** rqlite ドライバーの HTTP エンドポイント。既定 `http://127.0.0.1:4001`。 */
  rqliteUrl: string;
  registrationEnabled: boolean;
  startedAt: string;
}

/**
 * Cloudflare バインディング（wrangler.toml の d1/queues と `wrangler secret put` のシークレット）。
 * Node 側の `.env` に対応するもので、ビジネスロジックは AppConfig に正規化されてから使う。
 */
export interface CloudflareBindings {
  DB: D1Database;
  GUI_EVENTS: Queue<GuiEvent>;
  ASSETS?: Fetcher;
  ACCESS_JWT_REQUIRED?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ACCESS_ALLOWED_EMAIL?: string;
  GITHUB_TOKEN?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_INSTALLATION_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_APP_REPOSITORY?: string;
  API_KEY?: string;
  API_ENDPOINT?: string;
  API_BASE_URL?: string;
  DECISION_MODEL_API_KEY?: string;
  OAUTH_PUBLIC_ORIGIN?: string;
  OAUTH_ENCRYPTION_KEY?: string;
  OAUTH_KEY_ID?: string;
  OAUTH_PREVIOUS_KEYS?: string;
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  GITLAB_OAUTH_CLIENT_ID?: string;
  GITLAB_OAUTH_CLIENT_SECRET?: string;
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  XAI_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  LAYA_API_KEY?: string;
  /** "true" で公開登録を許可。未設定なら DB 設定に従う。 */
  OURO_REGISTRATION_ENABLED?: string;
}

/**
 * Cloudflare バインディングを AppConfig に正規化する。
 * port / dbPath / dataDir は Workers では使わないので空値。
 * dbDriver は Cloudflare では無意味（buildContextFromBindings が D1 を使う）。
 */
export function configFromBindings(env: CloudflareBindings): AppConfig {
  return {
    ...credentials(env, false),
    port: 0,
    dbPath: "",
    dataDir: "",
    dbDriver: "sqlite",
    rqliteUrl: "",
    registrationEnabled: (env.OURO_REGISTRATION_ENABLED ?? "").toLowerCase() === "true",
    startedAt: new Date().toISOString(),
  };
}

export function loadConfig(): AppConfig {
  try {
    process.loadEnvFile();
  } catch (err) {
    // .env が無い場合は無視
  }

  const auth = credentials(process.env, true);
  if (!auth.githubApp && !auth.githubToken && !auth.oauth?.githubClientId && !auth.oauth?.gitlabClientId) {
    throw new Error("GITHUB_TOKEN is required unless GitHub App or GitHub or GitLab OAuth is configured");
  }
  if (![auth.apiKey, auth.openaiKey, auth.anthropicKey, auth.xaiKey, auth.openrouterKey].some(Boolean)) {
    throw new Error("API_KEY is required (legacy OPENAI_API_KEY, ANTHROPIC_API_KEY, XAI_API_KEY, or OPENROUTER_API_KEY are also accepted)");
  }

  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${process.env.PORT}`);
  }

  const dataDir = process.env.OURO_DATA_DIR ?? "./data";
  mkdirSync(resolve(dataDir), { recursive: true });

  const dbPath = process.env.OURO_DB_PATH ?? resolve(dataDir, "ouroboros.sqlite");
  const dbDriver = (process.env.OURO_DB ?? "sqlite").trim().toLowerCase() === "rqlite" ? "rqlite" : "sqlite";
  const rqliteUrl = process.env.OURO_RQLITE_URL ?? "http://127.0.0.1:4001";
  const registrationEnabled = (process.env.OURO_REGISTRATION_ENABLED ?? "").toLowerCase() === "true";
  const startedAt = new Date().toISOString();

  return {
    ...auth,
    port,
    dbPath,
    dataDir: resolve(dataDir),
    dbDriver,
    rqliteUrl,
    registrationEnabled,
    startedAt,
  };
}

function credentials(env: Partial<Record<keyof CloudflareBindings, unknown>>, node: boolean) {
  const value = (key: keyof CloudflareBindings) => {
    const raw = env[key];
    return typeof raw === "string" ? raw.trim() || undefined : undefined;
  };
  const apiKey = value("API_KEY");
  const endpoint = value("API_ENDPOINT")?.toLowerCase() ?? "openai";
  const apiEndpoint = apiKey ? providerOfModel(endpoint) ?? undefined : undefined;
  if (apiKey && (!apiEndpoint || apiEndpoint !== endpoint)) {
    throw new Error("Invalid API_ENDPOINT");
  }
  let apiBaseUrl: string | undefined;
  if (apiEndpoint === "custom") {
    try {
      const url = new URL(value("API_BASE_URL") ?? "");
      const local = node && url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      if ((!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
        throw new Error();
      }
      apiBaseUrl = url.href.replace(/\/+$/, "");
    } catch {
      throw new Error("API_BASE_URL must be a valid HTTPS URL or a Node.js loopback HTTP URL");
    }
  }
  const id = value("GITHUB_APP_ID");
  const installation = value("GITHUB_APP_INSTALLATION_ID");
  const privateKey = value("GITHUB_APP_PRIVATE_KEY");
  const repository = value("GITHUB_APP_REPOSITORY");
  const githubApp = id && installation && privateKey && repository &&
    /^\d+$/.test(id) && /^\d+$/.test(installation) && /^[\w.-]+\/[\w.-]+$/.test(repository)
    ? { id, installation, privateKey, repository } : undefined;
  if (!githubApp && (id || installation || privateKey || repository)) throw new Error("Invalid GitHub App configuration");
  return {
    githubApp,
    githubToken: value("GITHUB_TOKEN") ?? "",
    apiKey,
    apiEndpoint,
    apiBaseUrl,
    decisionModelKey: value("DECISION_MODEL_API_KEY"),
    openaiKey: apiKey ? undefined : value("OPENAI_API_KEY"),
    anthropicKey: apiKey ? undefined : value("ANTHROPIC_API_KEY"),
    xaiKey: apiKey ? undefined : value("XAI_API_KEY"),
    openrouterKey: apiKey ? undefined : value("OPENROUTER_API_KEY"),
    layaKey: value("LAYA_API_KEY"),
    oauth: {
      origin: value("OAUTH_PUBLIC_ORIGIN"),
      encryptionKey: value("OAUTH_ENCRYPTION_KEY"),
      keyId: value("OAUTH_KEY_ID"),
      previousKeys: value("OAUTH_PREVIOUS_KEYS"),
      githubClientId: value("GITHUB_OAUTH_CLIENT_ID"),
      githubClientSecret: value("GITHUB_OAUTH_CLIENT_SECRET"),
      gitlabClientId: value("GITLAB_OAUTH_CLIENT_ID"),
      gitlabClientSecret: value("GITLAB_OAUTH_CLIENT_SECRET"),
    },
  };
}
