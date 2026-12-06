import { decode, verifyWithJwks } from "hono/jwt";
import type { CloudflareBindings } from "../env";

type AccessBindings = Pick<
  CloudflareBindings,
  "ACCESS_JWT_REQUIRED" | "ACCESS_TEAM_DOMAIN" | "ACCESS_AUD" | "ACCESS_ALLOWED_EMAIL"
>;
type SigningKey = JsonWebKey & { kid: string };

const TEAM_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const COMPACT_JWT = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const KEY_TTL_MS = 10 * 60_000;
const RETRY_INTERVAL_MS = 30_000;
const FETCH_TIMEOUT_MS = 5_000;

const keyCache = new Map<string, { keys: SigningKey[]; expiresAt: number; retryAt: number }>();

function isSigningKey(value: unknown): value is SigningKey {
  if (typeof value !== "object" || value === null) return false;
  const key = value as Record<string, unknown>;
  return key.kty === "RSA" && typeof key.kid === "string" && key.kid.trim() !== "" &&
    typeof key.n === "string" && key.n !== "" && typeof key.e === "string" && key.e !== "" &&
    (key.alg === undefined || key.alg === "RS256") && (key.use === undefined || key.use === "sig");
}

async function signingKeys(issuer: string, kid: string): Promise<SigningKey[] | undefined> {
  let cache = keyCache.get(issuer);
  if (!cache) {
    cache = { keys: [], expiresAt: 0, retryAt: 0 };
    keyCache.set(issuer, cache);
  }

  const now = Date.now();
  if (now < cache.expiresAt && cache.keys.some((key) => key.kid === kid)) return cache.keys;
  // Other requests may use fresh keys but must not wait on this request's fetch.
  if (now < cache.retryAt) return;
  cache.retryAt = now + RETRY_INTERVAL_MS;

  try {
    const response = await fetch(`${issuer}/cdn-cgi/access/certs`, {
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status !== 200) throw new Error("JWKS endpoint unavailable");
    const jwks = await response.json<{ keys?: unknown }>();
    const keys = jwks?.keys;
    if (!Array.isArray(keys) || keys.length === 0 || !keys.every(isSigningKey) ||
        new Set(keys.map((key) => key.kid)).size !== keys.length) {
      throw new Error("Invalid JWKS");
    }
    cache.keys = keys;
    cache.expiresAt = Date.now() + KEY_TTL_MS;
    return keys;
  } catch {
    console.warn("access_jwks_unavailable");
  }
}

function deny(status: 401 | 403): Response {
  return Response.json({ error: { code: "access_denied", message: "access denied" } }, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

export async function requireCloudflareAccess(request: Request, env: AccessBindings): Promise<Response | undefined> {
  const {
    ACCESS_JWT_REQUIRED: required,
    ACCESS_TEAM_DOMAIN: teamDomain,
    ACCESS_AUD: audience,
    ACCESS_ALLOWED_EMAIL: email,
  } = env;
  if ((required === undefined || required === "false") &&
      teamDomain === undefined && audience === undefined && email === undefined) return;

  if (required !== "true" || typeof teamDomain !== "string" ||
      teamDomain.trim() !== teamDomain || !TEAM_DOMAIN.test(teamDomain) ||
      typeof audience !== "string" || audience.length === 0 || /\s/.test(audience) ||
      (email !== undefined && (typeof email !== "string" || email.trim() !== email || !EMAIL.test(email)))) {
    console.warn("access_config_invalid");
    return deny(403);
  }

  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token || !COMPACT_JWT.test(token)) return deny(401);

  try {
    const { header } = decode(token);
    if (header?.alg !== "RS256" || typeof header.kid !== "string" || header.kid.trim() === "") return deny(401);

    const issuer = `https://${teamDomain}`;
    const keys = await signingKeys(issuer, header.kid);
    if (!keys) return deny(401);

    const claims = await verifyWithJwks(token, {
      keys,
      allowedAlgorithms: ["RS256"],
      verification: { iss: issuer, aud: audience },
    });
    // Hono checks these timestamps when present. Access requires both.
    if (typeof claims.exp !== "number" || typeof claims.nbf !== "number") return deny(401);
    if (Array.isArray(claims.aud) && !claims.aud.every((value) => typeof value === "string")) return deny(401);
    if (claims.type !== "app" ||
        (email !== undefined && (typeof claims.email !== "string" || claims.email.toLowerCase() !== email.toLowerCase()))) {
      return deny(403);
    }
  } catch {
    // Hono exceptions may include the assertion itself.
    return deny(401);
  }
}
