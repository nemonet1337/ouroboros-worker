import type { SelectedRepo } from "../config/settings.keys";

export type RepositoryCredentials = string | {
  accessToken(): Promise<string>;
  rejected(token: string): Promise<void>;
};

export interface BranchCommit {
  branch: string;
  baseSha: string;
  message: string;
  files: Array<{ path: string; content: string }>;
}

export interface RepositoryVcs extends VcsProvider {
  getRepo(): Promise<VcsRepo>;
  getDefaultBranch(): Promise<string>;
  getRef(branch: string): Promise<string>;
  getRepoFiles(maxFiles?: number, ref?: string): Promise<Array<{ path: string; content: string }>>;
  readFileContent(path: string, ref?: string): Promise<{ path: string; content: string; sha: string } | null>;
  writeBranch(commit: BranchCommit): Promise<string>;
}

export type RepositoryClient = (repo: SelectedRepo) => RepositoryVcs;

export interface VcsPullRequest {
  number: number;
  url: string;
  branch: string;
  title: string;
}

export interface VcsOpenPR {
  number: number;
  branch: string;
  title: string;
}

export interface VcsIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: "open" | "closed";
}

export interface CreatePROptions {
  draft?: boolean;
  branch: string;
  baseBranch: string;
  title: string;
  body: string;
  labels?: string[];
}

export interface CreateIssueOptions {
  title: string;
  body: string;
  labels?: string[];
  assignees?: string[];
}

export interface VcsRepo {
  fullName: string;
  name: string;
  owner: string;
  private: boolean;
  description: string | null;
  defaultBranch: string;
}

/**
 * GitHub REST API for PRs, issues, and repo metadata.
 * Git object writes (blob/tree/commit/ref) live on GitHubProvider, used by RepoRunner.
 */
export interface VcsProvider {
  readonly name: string;
  createPR(opts: CreatePROptions): Promise<VcsPullRequest>;
  listOpenPRs(branchPrefix: string): Promise<VcsOpenPR[]>;
  createIssue(opts: CreateIssueOptions): Promise<number>;
  listIssues(labels: string[], state?: "open" | "closed" | "all"): Promise<VcsIssue[]>;
  updateIssue(number: number, patch: { state?: "open" | "closed"; body?: string }): Promise<void>;
  /** List repositories accessible with the configured token. */
  listRepos?(): Promise<VcsRepo[]>;
  getRepoFiles?(maxFiles?: number, ref?: string): Promise<Array<{ path: string; content: string }>>;
}

export interface GitHubConfig {
  token: RepositoryCredentials;
  owner: string;
  repo: string;
}

export interface ResolvedRepo {
  owner: string;
  repo: string;
  defaultBranch?: string;
}

/**
 * Fetch-based GitHub REST client implementing the VcsProvider port.
 * No Octokit dependency, so it runs on Node 24 only.
 */
export class GitHubProvider implements RepositoryVcs {
  readonly name = "github";
  private readonly base: string;

  /** Resolve the most recently updated GitHub repository for an existing token. */
  static async resolveRepoFromToken(token: string): Promise<ResolvedRepo | null> {
    const client = new GitHubProvider({ token, owner: "", repo: "" });
    try {
      const [repo] = await client.apiRoot<GhRepo[]>("/user/repos?sort=updated&per_page=1");
      return repo ? { owner: repo.owner.login, repo: repo.name, defaultBranch: repo.default_branch } : null;
    } catch {
      return null;
    }
  }

  constructor(private readonly cfg: GitHubConfig) {
    this.base = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
  }

  private ghHeaders(token: string, hasBody = false): Record<string, string> {
    return {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "ouroboros-self-healing",
      ...(hasBody ? { "content-type": "application/json" } : {}),
    };
  }

  private async request(url: string, init: RequestInit = {}, timeout = 30_000): Promise<Response> {
    const credential = this.cfg.token;
    const token = typeof credential === "string" ? credential : await credential.accessToken();
    if (!token) throw new Error("GitHub connection is not configured");
    const response = await fetch(url, {
      ...init,
      headers: this.ghHeaders(token, !!init.body),
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    });
    if (response.status === 401 && typeof credential !== "string") await credential.rejected(token);
    return response;
  }

  private async json<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await this.request(url, init);
    if (!res.ok) throw new GitHubApiError(res.status, init?.method ?? "GET", new URL(url).pathname);
    return res.status === 204 ? (undefined as T) : res.json() as Promise<T>;
  }

  private api<T>(path: string, init?: RequestInit): Promise<T> {
    return this.json(`${this.base}${path}`, init);
  }

  private apiRoot<T>(path: string): Promise<T> {
    return this.json(`https://api.github.com${path}`);
  }

  /**
   * リポジトリのテキストファイルを一括取得する（コードインデックス用）。
   * tarball を 1 リクエストで取得して展開する。blob 毎の API 呼び出しは
   * レート制限と転送量を食い潰すため使わない。
   * バイナリ拡張子・100KB 超・NUL を含むファイルはスキップ。
   */
  async getRepoFiles(maxFiles = 300, ref?: string): Promise<Array<{ path: string; content: string }>> {
    const path = `${this.base}/tarball${ref ? `/${encodeURIComponent(ref)}` : ""}`;
    let res = await this.request(path, {}, 60_000);
    if (res.status >= 300 && res.status < 400) {
      const location = new URL(res.headers.get("location") ?? "", path);
      if (location.origin !== "https://codeload.github.com") throw new Error("Unexpected GitHub archive redirect");
      res = await fetch(location, { redirect: "error", signal: AbortSignal.timeout(60_000) });
    }
    if (!res.ok || !res.body) throw new GitHubApiError(res.status, "GET", "archive");
    return readRepositoryArchive(res.body, maxFiles);
  }

  async createPR(opts: CreatePROptions): Promise<VcsPullRequest> {
    const title = opts.title.length > 255 ? opts.title.slice(0, 252) + "..." : opts.title;
    type PullRequest = { number: number; html_url: string; title: string };
    let pr: PullRequest;
    try {
      pr = await this.api<PullRequest>("/pulls", {
        method: "POST",
        body: JSON.stringify({ title, body: opts.body, head: opts.branch, base: opts.baseBranch, draft: opts.draft }),
      });
    } catch (error) {
      if (!(error instanceof GitHubApiError && error.status === 422)) throw error;
      const params = new URLSearchParams({ state: "open", head: `${this.cfg.owner}:${opts.branch}`, base: opts.baseBranch });
      const [existing] = await this.api<PullRequest[]>(`/pulls?${params}`);
      if (!existing) throw error;
      pr = existing;
    }
    if (opts.labels?.length) {
      try {
        await this.api(`/issues/${pr.number}/labels`, {
          method: "POST",
          body: JSON.stringify({ labels: opts.labels }),
        });
      } catch {
        // labels may not exist yet; non-fatal
      }
    }
    return { number: pr.number, url: pr.html_url, branch: opts.branch, title: pr.title };
  }

  async listOpenPRs(branchPrefix: string): Promise<VcsOpenPR[]> {
    const prs = await this.api<Array<{ number: number; title: string; head: { ref: string } }>>(
      `/pulls?state=open&per_page=100`
    );
    return prs
      .filter((p) => p.head.ref.startsWith(branchPrefix))
      .map((p) => ({ number: p.number, branch: p.head.ref, title: p.title }));
  }

  async createIssue(opts: CreateIssueOptions): Promise<number> {
    const issue = await this.api<{ number: number }>(`/issues`, {
      method: "POST",
      body: JSON.stringify({
        title: opts.title,
        body: opts.body,
        labels: opts.labels ?? [],
        assignees: opts.assignees ?? [],
      }),
    });
    return issue.number;
  }

  async listIssues(labels: string[], state: "open" | "closed" | "all" = "open"): Promise<VcsIssue[]> {
    const q = `?state=${state}&labels=${encodeURIComponent(labels.join(","))}&per_page=100`;
    const issues = await this.api<
      Array<{ number: number; title: string; body: string | null; state: string; labels: Array<{ name: string }>; pull_request?: unknown }>
    >(`/issues${q}`);
    return issues
      .filter((i) => !i.pull_request)
      .map((i) => ({
        number: i.number,
        title: i.title,
        body: i.body ?? "",
        labels: i.labels.map((l) => l.name),
        state: i.state === "closed" ? "closed" : "open",
      }));
  }

  async updateIssue(number: number, patch: { state?: "open" | "closed"; body?: string }): Promise<void> {
    await this.api(`/issues/${number}`, { method: "PATCH", body: JSON.stringify(patch) });
  }

  async listRepos(): Promise<VcsRepo[]> {
    const results: VcsRepo[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.apiRoot<GhRepo[]>(
        `/user/repos?type=all&sort=updated&per_page=50&page=${page}`
      );
      for (const r of batch) {
        results.push(githubRepo(r));
      }
      if (batch.length < 50) break;
    }
    return results;
  }

  // ── Git object write APIs（RepoRunner が PR ブランチ作成に使用）────────────

  async getRepo(): Promise<VcsRepo> {
    return githubRepo(await this.api<GhRepo>(""));
  }

  async writeBranch(commit: BranchCommit): Promise<string> {
    try {
      const existing = await this.getRef(commit.branch);
      const head = await this.api<{ parents: { sha: string }[] }>(`/git/commits/${existing}`);
      if (head.parents.length === 1 && head.parents[0].sha === commit.baseSha) {
        const files = await Promise.all(commit.files.map((file) => this.readFileContent(file.path, existing)));
        if (commit.files.every((file, index) => files[index]?.content === file.content)) return existing;
      }
      throw new Error("GitHub branch already exists with different changes");
    } catch (error) {
      if (!(error instanceof GitHubApiError && error.status === 404)) throw error;
    }
    const baseTree = await this.getCommitTreeSha(commit.baseSha);
    const entries = [];
    for (const file of commit.files) {
      entries.push({ path: file.path, sha: await this.createBlob(file.content) });
    }
    const tree = await this.createTree(baseTree, entries);
    const sha = await this.createCommit(commit.message, tree, [commit.baseSha]);
    await this.createOrUpdateRef(commit.branch, sha);
    return sha;
  }

  async getDefaultBranch(): Promise<string> {
    const result = await this.api<{ default_branch: string }>(``);
    return result.default_branch;
  }

  async getHeadSha(ref?: string): Promise<string> {
    const branch = ref || (await this.getDefaultBranch());
    return this.getRef(branch);
  }

  /** ブランチ HEAD の commit SHA を返す。 */
  async getRef(branch: string): Promise<string> {
    const result = await this.api<{ object: { sha: string } }>(
      `/git/refs/heads/${encodeURIComponent(branch)}`
    );
    return result.object.sha;
  }

  /** commit SHA から tree SHA を取る（createTree の base_tree 用）。 */
  async getCommitTreeSha(commitSha: string): Promise<string> {
    const result = await this.api<{ tree: { sha: string } }>(`/git/commits/${commitSha}`);
    return result.tree.sha;
  }

  /** 単一ファイルの contents API 取得（RepoRunner 用）。VcsProvider の optional とは別シグネチャ。 */
  async readFileContent(
    path: string,
    ref?: string
  ): Promise<{ path: string; content: string; sha: string } | null> {
    try {
      const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
      const result = await this.api<{ content: string; sha: string; encoding: string }>(
        `/contents/${path.split("/").map(encodeURIComponent).join("/")}${q}`
      );
      if (result.encoding !== "base64") throw new Error("unexpected encoding");
      return { path, content: Buffer.from(result.content, "base64").toString("utf8"), sha: result.sha };
    } catch (e: unknown) {
      if (e instanceof GitHubApiError && e.status === 404) return null;
      throw e;
    }
  }

  async createBlob(content: string): Promise<string> {
    const result = await this.api<{ sha: string }>(`/git/blobs`, {
      method: "POST",
      body: JSON.stringify({ content, encoding: "utf-8" }),
    });
    return result.sha;
  }

  async createTree(
    baseTreeSha: string,
    entries: { path: string; mode?: string; type?: "blob" | "tree"; sha: string }[]
  ): Promise<string> {
    const tree = entries.map((e) => ({
      path: e.path,
      mode: e.mode ?? "100644",
      type: e.type ?? "blob",
      sha: e.sha,
    }));
    const result = await this.api<{ sha: string }>(`/git/trees`, {
      method: "POST",
      body: JSON.stringify({ base_tree: baseTreeSha, tree }),
    });
    return result.sha;
  }

  async createCommit(message: string, treeSha: string, parents: string[]): Promise<string> {
    const result = await this.api<{ sha: string }>(`/git/commits`, {
      method: "POST",
      body: JSON.stringify({ message, tree: treeSha, parents }),
    });
    return result.sha;
  }

  /**
   * 新規ブランチは POST /git/refs、既存は PATCH。
   * 旧 runner は PATCH のみで新規ブランチ作成が常に失敗していた。
   */
  async createOrUpdateRef(branch: string, sha: string): Promise<void> {
    const createRes = await this.request(`${this.base}/git/refs`, {
      method: "POST",
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }),
    });
    if (createRes.ok) return;
    // 422 = ref already exists → update
    if (createRes.status === 422) {
      await this.api(`/git/refs/heads/${encodeURIComponent(branch)}`, {
        method: "PATCH",
        body: JSON.stringify({ sha, force: false }),
      });
      return;
    }
    throw new Error(
      `GitHub API POST /git/refs -> ${createRes.status}`
    );
  }
}

export async function readRepositoryArchive(body: ReadableStream<BufferSource>, maxFiles: number) {
  // ponytail: tarball 全体をメモリ展開。巨大リポジトリで溢れる場合はストリーミング解析へ
  const tar = new Uint8Array(
    await new Response(body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer()
  );

  const SKIP_EXT = /\.(png|jpe?g|gif|webp|ico|svg|woff2?|ttf|eot|zip|gz|tar|pdf|mp[34]|wasm|lock)$/i;
  const decoder = new TextDecoder();
  const NUL = String.fromCharCode(0);
  const cstr = (bytes: Uint8Array): string => decoder.decode(bytes).split(NUL)[0];

  const files: Array<{ path: string; content: string }> = [];
  let paxPath: string | undefined;
  let off = 0;
  while (off + 512 <= tar.length && files.length < maxFiles) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break; // アーカイブ終端
    const size = parseInt(cstr(header.subarray(124, 136)).trim(), 8) || 0;
    const type = String.fromCharCode(header[156]);
    const data = tar.subarray(off + 512, Math.min(off + 512 + size, tar.length));
    const name = cstr(header.subarray(0, 100));
    const prefix = cstr(header.subarray(345, 500));
    off += 512 + Math.ceil(size / 512) * 512;

    if (type === "x") {
      // pax 拡張ヘッダー（"NN path=<long path>\n"）: 次の通常エントリのパスを上書き
      paxPath = decoder.decode(data).match(/\d+ path=([^\n]+)\n/)?.[1];
      continue;
    }
    const fullName = paxPath ?? (prefix ? `${prefix}/${name}` : name);
    paxPath = undefined;
    if (type !== "0" && type !== NUL) continue; // 通常ファイル以外（ディレクトリ等）
    // tarball 先頭の "owner-repo-<sha>/" ディレクトリを剥がす
    const path = fullName.replace(/^[^/]+\//, "");
    if (!path || SKIP_EXT.test(path) || size > 100_000) continue;
    {
      const content = decoder.decode(data);
      // バイナリ判定: NUL を含むものは除外
      if (content.includes("\u0000")) continue;
      files.push({ path, content });
    }
  }
  return files;
}

class GitHubApiError extends Error {
  constructor(readonly status: number, method: string, path: string) {
    super(`GitHub API ${method} ${path} -> ${status}`);
  }
}

type GhRepo = {
  full_name: string; name: string; owner: { login: string };
  private: boolean; description: string | null; default_branch: string;
};

function githubRepo(repo: GhRepo): VcsRepo {
  return {
    fullName: repo.full_name,
    name: repo.name,
    owner: repo.owner.login,
    private: repo.private,
    description: repo.description,
    defaultBranch: repo.default_branch,
  };
}
