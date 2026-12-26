import type { DbAdapter } from "../db/adapter";
import type { AppConfig } from "../env";

export type GitProvider = "github" | "gitlab";

const endpoints = {
  github: {
    authorize: "https://github.com/login/oauth/authorize",
    token: "https://github.com/login/oauth/access_token",
    user: "https://api.github.com/user",
    scope: "repo",
  },
  gitlab: {
    authorize: "https://gitlab.com/oauth/authorize",
    token: "https://gitlab.com/oauth/token",
    user: "https://gitlab.com/api/v4/user",
    scope: "api",
  },
};

type Tokens = { access: string; refresh?: string };
type StoredConnection = {
  account: string | null;
  credentials: string | null;
  expires_at: number | null;
  version: string;
  refresh_claim: string | null;
};

const utf8 = new TextEncoder();
const nonce = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const digest = async (value: string) =>
  Buffer.from(await crypto.subtle.digest("SHA-256", utf8.encode(value))).toString("base64url");

export function isGitProvider(value: string): value is GitProvider {
  return value === "github" || value === "gitlab";
}

export class RepositoryOAuth {
  constructor(private readonly db: DbAdapter, private readonly config: AppConfig["oauth"]) {}

  get origin(): string | undefined {
    try {
      const url = new URL(this.config?.origin ?? "");
      const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) return;
      if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return;
      return url.origin;
    } catch {
      return undefined;
    }
  }

  private get keyId() {
    return this.config?.keyId ?? "default";
  }

  private client(provider: GitProvider) {
    const id = provider === "github" ? this.config?.githubClientId : this.config?.gitlabClientId;
    const secret = provider === "github" ? this.config?.githubClientSecret : this.config?.gitlabClientSecret;
    const key = Buffer.from(this.config?.encryptionKey ?? "", "base64");
    const origin = this.origin;
    if (!/^[a-zA-Z0-9_-]{1,48}$/.test(this.keyId) || !id || !secret || key.length !== 32 || !origin) return;
    return { id, secret, key, redirectUri: `${origin}/oauth/repositories/${provider}/callback` };
  }

  configured(provider: GitProvider): boolean {
    return Boolean(this.client(provider));
  }

  async status(provider: GitProvider) {
    const configured = this.configured(provider);
    const row = configured ? await this.connection(provider) : null;
    return { configured, rotationPending: !!row?.credentials && !row.credentials.startsWith(`v2.${this.keyId}.`), account: row?.credentials ? row.account : null, disconnected: !!row && !row.credentials };
  }

  async begin(provider: GitProvider, session: string): Promise<string> {
    const client = this.client(provider);
    if (!client) throw new Error("OAuth connection is not configured");
    const state = nonce();
    const verifier = nonce();
    const now = Date.now();
    const sessionHash = await digest(session);
    await this.db.batch([
      { sql: "DELETE FROM oauth_transactions WHERE expires_at <= ? OR (session_hash = ? AND provider = ?)",
        params: [now, sessionHash, provider] },
      { sql: `INSERT INTO oauth_transactions (state_hash, session_hash, provider, verifier, expires_at)
              VALUES (?, ?, ?, ?, ?)`,
        params: [await digest(state), sessionHash, provider, verifier, now + 600_000] },
    ]);
    const url = new URL(endpoints[provider].authorize);
    url.search = new URLSearchParams({
      client_id: client.id, redirect_uri: client.redirectUri, scope: endpoints[provider].scope,
      response_type: "code", state, code_challenge: await digest(verifier), code_challenge_method: "S256",
    }).toString();
    return url.href;
  }

  async complete(provider: GitProvider, session: string, state: string, code?: string): Promise<void> {
    const client = this.client(provider);
    if (!client || !/^[\w-]{43}$/.test(state)) throw new Error("Invalid OAuth transaction");
    const stateHash = await digest(state);
    const claim = nonce();
    await this.db.exec(
      `UPDATE oauth_transactions SET claim = ?
       WHERE state_hash = ? AND session_hash = ? AND provider = ? AND expires_at > ? AND claim IS NULL`,
      [claim, stateHash, await digest(session), provider, Date.now()],
    );
    const [transaction] = await this.db.query<{ verifier: string }>(
      "SELECT verifier FROM oauth_transactions WHERE state_hash = ? AND claim = ?", [stateHash, claim],
    );
    if (!transaction) throw new Error("Invalid or expired OAuth transaction");
    try {
      if (!code) throw new Error("OAuth access was declined");
      const { tokens, expires } = await this.exchange(provider, {
        client_id: client.id, client_secret: client.secret, grant_type: "authorization_code", code,
        redirect_uri: client.redirectUri, code_verifier: transaction.verifier,
      });
      const profile = await fetch(endpoints[provider].user, {
        headers: { authorization: `Bearer ${tokens.access}`, "user-agent": "ouroboros-worker" },
        redirect: "error", signal: AbortSignal.timeout(8000),
      });
      if (!profile.ok) throw new Error("Could not verify the OAuth account");
      const user = await profile.json() as { login?: string; username?: string };
      const account = provider === "github" ? user.login : user.username;
      if (!account) throw new Error("Could not verify the OAuth account");
      const version = nonce();
      await this.db.exec(
        `INSERT INTO repository_oauth (provider, account, credentials, expires_at, version)
         SELECT ?, ?, ?, ?, ? FROM oauth_transactions WHERE state_hash = ? AND claim = ? AND expires_at > ?
         ON CONFLICT(provider) DO UPDATE SET account = excluded.account, credentials = excluded.credentials,
           expires_at = excluded.expires_at, version = excluded.version, refresh_claim = NULL, refresh_until = NULL`,
        [provider, account, await this.seal(provider, client.key, tokens), expires, version, stateHash, claim, Date.now()],
      );
      if ((await this.connection(provider))?.version !== version) throw new Error("OAuth connection was superseded");
    } finally {
      await this.db.exec("DELETE FROM oauth_transactions WHERE state_hash = ? AND claim = ?", [stateHash, claim]);
    }
  }

  async disconnect(provider: GitProvider): Promise<boolean> {
    const client = this.client(provider);
    const row = await this.connection(provider);
    await this.db.batch([
      { sql: "DELETE FROM oauth_transactions WHERE provider = ?", params: [provider] },
      { sql: `UPDATE repository_oauth SET credentials = NULL, account = NULL, expires_at = NULL,
         version = ?, refresh_claim = NULL, refresh_until = NULL WHERE provider = ?`, params: [nonce(), provider] },
    ]);
    if (!row?.credentials) return true;
    if (!client) return false;
    try {
      const tokens = await this.open(provider, client.key, row.credentials);
      const signal = AbortSignal.timeout(8000);
      if (provider === "gitlab") {
        const res = await fetch("https://gitlab.com/oauth/revoke", {
          method: "POST", redirect: "error", signal,
          body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, token: tokens.refresh ?? tokens.access }),
        });
        return res.ok;
      }
      const res = await fetch(`https://api.github.com/applications/${encodeURIComponent(client.id)}/token`, {
        method: "DELETE", redirect: "error", signal,
        headers: {
          authorization: `Basic ${Buffer.from(`${client.id}:${client.secret}`).toString("base64")}`,
          "content-type": "application/json", "user-agent": "ouroboros-worker",
        },
        body: JSON.stringify({ access_token: tokens.access }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async accessToken(provider: GitProvider): Promise<string> {
    const client = this.client(provider);
    if (!client) throw new Error("OAuth connection is not configured");
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const row = await this.connection(provider);
      if (!row?.credentials) throw new Error(`${provider} OAuth needs to be connected in Admin`);
      const tokens = await this.open(provider, client.key, row.credentials);
      if (!row.expires_at || row.expires_at > Date.now() + 60_000) {
        if (!row.credentials.startsWith(`v2.${this.keyId}.`)) {
          const rotated = await this.seal(provider, client.key, tokens);
          const changed = await this.db.exec(
            "UPDATE repository_oauth SET credentials=?,version=? WHERE provider=? AND version=? AND (refresh_claim IS NULL OR refresh_until<=?)",
            [rotated, nonce(), provider, row.version, Date.now()]);
          if (changed === 0) {
            await new Promise(resolve => setTimeout(resolve, 250));
            continue;
          }
        }
        return tokens.access;
      }
      if (!tokens.refresh) throw new Error(`${provider} OAuth expired. Reconnect it in Admin`);
      const claim = nonce();
      const now = Date.now();
      await this.db.exec(
        `UPDATE repository_oauth SET refresh_claim = ?, refresh_until = ?
         WHERE provider = ? AND version = ? AND credentials IS NOT NULL
           AND (refresh_until IS NULL OR refresh_until <= ?)`,
        [claim, now + 20_000, provider, row.version, now],
      );
      if ((await this.connection(provider))?.refresh_claim !== claim) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      try {
        const next = await this.exchange(provider, {
          client_id: client.id, client_secret: client.secret, grant_type: "refresh_token",
          refresh_token: tokens.refresh, redirect_uri: client.redirectUri,
        });
        next.tokens.refresh ??= tokens.refresh;
        const version = nonce();
        await this.db.exec(
          `UPDATE repository_oauth SET credentials = ?, expires_at = ?, version = ?,
           refresh_claim = NULL, refresh_until = NULL WHERE provider = ? AND refresh_claim = ?`,
          [await this.seal(provider, client.key, next.tokens), next.expires, version, provider, claim],
        );
        if ((await this.connection(provider))?.version === version) return next.tokens.access;
      } catch (error) {
        if (error instanceof RevokedGrant) {
          await this.db.exec(
            `UPDATE repository_oauth SET credentials = NULL, account = NULL, expires_at = NULL, version = ?
             WHERE provider = ? AND refresh_claim = ?`, [nonce(), provider, claim],
          );
        }
        throw error;
      } finally {
        await this.db.exec(
          "UPDATE repository_oauth SET refresh_claim = NULL, refresh_until = NULL WHERE provider = ? AND refresh_claim = ?",
          [provider, claim],
        );
      }
    }
    throw new Error(`${provider} OAuth refresh is busy. Retry the operation`);
  }

  async invalidate(provider: GitProvider, access: string): Promise<void> {
    const client = this.client(provider);
    const row = await this.connection(provider);
    if (!client || !row?.credentials) return;
    const current = await this.open(provider, client.key, row.credentials);
    if (current.access !== access) return;
    await this.db.exec(
      `UPDATE repository_oauth SET credentials = NULL, account = NULL, expires_at = NULL,
       version = ?, refresh_claim = NULL, refresh_until = NULL WHERE provider = ? AND version = ? AND refresh_claim IS NULL`,
      [nonce(), provider, row.version],
    );
  }

  private async connection(provider: GitProvider): Promise<StoredConnection | undefined> {
    const [row] = await this.db.query<StoredConnection>(
      "SELECT account, credentials, expires_at, version, refresh_claim FROM repository_oauth WHERE provider = ?",
      [provider],
    );
    return row;
  }

  private async exchange(provider: GitProvider, params: Record<string, string>) {
    const res = await fetch(endpoints[provider].token, {
      method: "POST", headers: { accept: "application/json" }, body: new URLSearchParams(params),
      redirect: "error", signal: AbortSignal.timeout(8000),
    });
    const result = await res.json().catch(() => null) as {
      access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string;
    } | null;
    if (result?.error === "invalid_grant" || result?.error === "bad_refresh_token") {
      throw new RevokedGrant("OAuth grant expired or was revoked. Reconnect it in Admin");
    }
    if (!res.ok || result?.error || !result?.access_token) throw new Error("OAuth token exchange failed");
    if (params.grant_type === "authorization_code" &&
        !result.scope?.split(/[,\s]+/).includes(endpoints[provider].scope)) {
      throw new Error("OAuth repository permissions were not granted");
    }
    return {
      tokens: { access: result.access_token, refresh: result.refresh_token },
      expires: Number.isFinite(result.expires_in) ? Date.now() + result.expires_in! * 1000 : null,
    };
  }

  private async seal(provider: GitProvider, rawKey: Uint8Array<ArrayBuffer>, tokens: Tokens): Promise<string> {
    const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: utf8.encode(`v2.${this.keyId}.${provider}`) }, key, utf8.encode(JSON.stringify(tokens)),
    );
    return `v2.${this.keyId}.${Buffer.from(iv).toString("base64url")}.${Buffer.from(data).toString("base64url")}`;
  }

  private async open(provider: GitProvider, rawKey: Uint8Array<ArrayBuffer>, stored: string): Promise<Tokens> {
    const parts = stored.split(".");
    const legacy = parts.length === 2;
    const [version, id] = parts;
    if (!legacy && (version !== "v2" || parts.length !== 4)) throw new Error("Unsupported OAuth format");
    const [iv, data] = parts.slice(-2);
    const candidates = new Map([[this.keyId, rawKey]]);
    if (legacy || id !== this.keyId) {
      try {
        const previous = JSON.parse(this.config?.previousKeys ?? "{}");
        for (const [name, value] of Object.entries(previous)) {
          if (name === this.keyId || typeof value !== "string") continue;
          const bytes = Buffer.from(value, "base64");
          if (bytes.length === 32) candidates.set(name, bytes);
        }
      } catch {
        throw new Error("Invalid OAuth key configuration");
      }
    }
    for (const [name, bytes] of candidates) {
      if (!legacy && name !== id) continue;
      try {
        const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["decrypt"]);
        const clear = await crypto.subtle.decrypt({
          name: "AES-GCM", iv: Buffer.from(iv, "base64url"),
          additionalData: utf8.encode(legacy ? provider : `v2.${id}.${provider}`),
        }, key, Buffer.from(data, "base64url"));
        return JSON.parse(new TextDecoder().decode(clear)) as Tokens;
      } catch { /* legacy ciphertext has no key identifier */ }
    }
    throw new Error("OAuth credentials could not be read. Check previous keys");
  }
}

class RevokedGrant extends Error {}
