import { classify, HealingError } from "../core/errors";

export interface GitHubAppConfig {
  id: string;
  installation: string;
  privateKey: string;
  repository: string;
}

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

export class GitHubApp {
  private cached?: { token: string; until: number };
  private refreshing?: Promise<string>;
  constructor(private config: GitHubAppConfig) {}

  credentials(repository: string) {
    return {
      accessToken: async () => {
        if (repository.toLowerCase() !== this.config.repository.toLowerCase()) throw new HealingError("authorization");
        if (this.cached && this.cached.until > Date.now()) return this.cached.token;
        this.refreshing ??= this.issue().finally(() => { this.refreshing = undefined; });
        return this.refreshing;
      },
      rejected: async (token: string) => {
        if (token === this.cached?.token) this.cached = undefined;
      },
    };
  }

  private async issue() {
    const { id, installation, privateKey, repository } = this.config;
    const now = Math.floor(Date.now() / 1000);
    const header = encode({ alg: "RS256", typ: "JWT" });
    const claims = encode({ iss: id, iat: now - 60, exp: now + 540 });
    const input = header + "." + claims;
    const bytes = Buffer.from(privateKey.replace(/-----(BEGIN|END) PRIVATE KEY-----|\s/g, ""), "base64");
    const key = await crypto.subtle.importKey("pkcs8", bytes,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
    const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(input));
    const jwt = input + "." + Buffer.from(signature).toString("base64url");
    const response = await fetch(`https://api.github.com/app/installations/${installation}/access_tokens`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
      headers: {
        authorization: "Bearer " + jwt, "user-agent": "ouroboros-worker",
        accept: "application/vnd.github+json", "content-type": "application/json",
      },
      body: JSON.stringify({
        repositories: [repository.split("/")[1]],
        permissions: { contents: "write", pull_requests: "write", issues: "write" },
      }),
    });
    if (!response.ok) throw new HealingError(classify(response));
    const result = await response.json() as { token: string; expires_at: string; repositories?: { full_name: string }[] };
    const until = Date.parse(result.expires_at) - 60_000;
    if (!result.token || !(until > Date.now()) || result.repositories?.length !== 1 ||
        result.repositories[0].full_name.toLowerCase() !== repository.toLowerCase()) {
      throw new HealingError("authorization");
    }
    this.cached = { token: result.token, until };
    return result.token;
  }
}
