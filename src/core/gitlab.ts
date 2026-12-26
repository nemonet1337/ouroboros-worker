import { readRepositoryArchive, type BranchCommit, type CreateIssueOptions, type CreatePROptions,
  type RepositoryCredentials, type RepositoryVcs, type VcsIssue, type VcsRepo } from "./vcs";

type Project = {
  path_with_namespace: string;
  path: string;
  visibility: string;
  description: string | null;
  default_branch: string;
};
type MergeRequest = { iid: number; source_branch: string; web_url: string; title: string };
type Issue = { iid: number; title: string; description: string | null; labels: string[]; state: string };

const API_ROOT = "https://gitlab.com/api/v4";

export class GitLabProvider implements RepositoryVcs {
  readonly name = "gitlab";
  private readonly project: string;

  constructor(owner: string, repo: string, private readonly credential: Exclude<RepositoryCredentials, string>) {
    this.project = `/projects/${encodeURIComponent(`${owner}/${repo}`)}`;
  }

  private async request(path: string, init: RequestInit = {}, timeout = 30_000) {
    const token = await this.credential.accessToken();
    const res = await fetch(`${API_ROOT}${path}`, {
      ...init, redirect: "error", signal: AbortSignal.timeout(timeout),
      headers: { authorization: `Bearer ${token}`, ...(init.body ? { "content-type": "application/json" } : {}) },
    });
    if (res.status === 401) await this.credential.rejected(token);
    return res;
  }

  private async json<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await this.request(path, init);
    if (!res.ok) throw new GitLabError(res.status, init?.method ?? "GET", path);
    return res.status === 204 ? undefined as T : res.json() as Promise<T>;
  }

  private async pages<T>(path: string): Promise<T[]> {
    const rows: T[] = [];
    const separator = path.includes("?") ? "&" : "?";
    for (let page = 1; ; page++) {
      const batch = await this.json<T[]>(`${path}${separator}per_page=100&page=${page}`);
      rows.push(...batch);
      if (batch.length < 100) return rows;
    }
  }

  async listRepos(): Promise<VcsRepo[]> {
    return (await this.pages<Project>("/projects?membership=true&archived=false")).map(toRepo);
  }

  async getRepo(): Promise<VcsRepo> {
    return toRepo(await this.json<Project>(this.project));
  }

  async getDefaultBranch(): Promise<string> {
    return (await this.getRepo()).defaultBranch;
  }

  async getRef(branch: string): Promise<string> {
    return (await this.json<{ commit: { id: string } }>(
      `${this.project}/repository/branches/${encodeURIComponent(branch)}`,
    )).commit.id;
  }

  async getRepoFiles(maxFiles = 300, ref?: string) {
    const query = new URLSearchParams({ include_lfs_blobs: "false" });
    if (ref) query.set("sha", ref);
    const res = await this.request(`${this.project}/repository/archive.tar.gz?${query}`, {}, 60_000);
    if (!res.ok || !res.body) throw new GitLabError(res.status, "GET", "archive");
    return readRepositoryArchive(res.body, maxFiles);
  }

  async readFileContent(path: string, ref = "HEAD") {
    try {
      const file = await this.json<{ content: string; blob_id: string; last_commit_id: string }>(
        `${this.project}/repository/files/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`,
      );
      return { path, content: Buffer.from(file.content, "base64").toString("utf8"), sha: file.last_commit_id };
    } catch (error) {
      if (error instanceof GitLabError && error.status === 404) return null;
      throw error;
    }
  }

  async writeBranch(commit: BranchCommit): Promise<string> {
    let existing: string | undefined;
    try {
      existing = await this.getRef(commit.branch);
    } catch (error) {
      if (!(error instanceof GitLabError && error.status === 404)) throw error;
    }
    if (existing) {
      const head = await this.json<{ parent_ids: string[] }>(`${this.project}/repository/commits/${existing}`);
      if (head.parent_ids.length === 1 && head.parent_ids[0] === commit.baseSha) {
        const files = await Promise.all(commit.files.map((file) => this.readFileContent(file.path, existing)));
        if (commit.files.every((file, index) => files[index]?.content === file.content)) return existing;
      }
      throw new Error("GitLab branch already exists with different changes");
    }
    const actions = [];
    for (const file of commit.files) {
      const original = await this.readFileContent(file.path, commit.baseSha);
      actions.push({
        action: original ? "update" : "create",
        file_path: file.path,
        content: file.content,
        ...(original ? { last_commit_id: original.sha } : {}),
      });
    }
    const created = await this.json<{ id: string }>(`${this.project}/repository/commits`, {
      method: "POST",
      body: JSON.stringify({ branch: commit.branch, start_sha: commit.baseSha, commit_message: commit.message, actions }),
    });
    return created.id;
  }

  async createPR(opts: CreatePROptions) {
    const params = new URLSearchParams({ state: "opened", source_branch: opts.branch, target_branch: opts.baseBranch });
    const path = `${this.project}/merge_requests`;
    const [existing] = await this.json<MergeRequest[]>(`${path}?${params}`);
    const mr = existing ?? await this.json<MergeRequest>(path, {
      method: "POST",
      body: JSON.stringify({
        title: ((opts.draft ? "Draft: " : "") + opts.title).slice(0, 255), description: opts.body,
        source_branch: opts.branch, target_branch: opts.baseBranch, labels: opts.labels?.join(","),
      }),
    });
    return { number: mr.iid, url: mr.web_url, title: mr.title, branch: mr.source_branch };
  }

  async listOpenPRs(branchPrefix: string) {
    const rows = await this.pages<MergeRequest>(`${this.project}/merge_requests?state=opened`);
    return rows.filter((mr) => mr.source_branch.startsWith(branchPrefix))
      .map((mr) => ({ number: mr.iid, title: mr.title, branch: mr.source_branch }));
  }

  async createIssue(opts: CreateIssueOptions): Promise<number> {
    const assigneeIds = [];
    for (const username of opts.assignees ?? []) {
      const [account] = await this.json<Array<{ id: number }>>(`/users?username=${encodeURIComponent(username)}`);
      if (account) assigneeIds.push(account.id);
    }
    const issue = await this.json<Issue>(`${this.project}/issues`, {
      method: "POST", body: JSON.stringify({
        title: opts.title, description: opts.body, labels: opts.labels?.join(","), assignee_ids: assigneeIds,
      }),
    });
    return issue.iid;
  }

  async listIssues(labels: string[], state: "open" | "closed" | "all" = "open"): Promise<VcsIssue[]> {
    const params = new URLSearchParams();
    if (labels.length) params.set("labels", labels.join(","));
    if (state !== "all") params.set("state", state === "open" ? "opened" : "closed");
    const rows = await this.pages<Issue>(`${this.project}/issues?${params}`);
    return rows.map((issue) => ({
      number: issue.iid, title: issue.title, body: issue.description ?? "",
      labels: issue.labels, state: issue.state === "closed" ? "closed" : "open",
    }));
  }

  async updateIssue(number: number, patch: { state?: "open" | "closed"; body?: string }): Promise<void> {
    await this.json(`${this.project}/issues/${number}`, {
      method: "PUT", body: JSON.stringify({
        description: patch.body, state_event: patch.state === "closed" ? "close" : patch.state === "open" ? "reopen" : undefined,
      }),
    });
  }
}

class GitLabError extends Error {
  constructor(readonly status: number, method: string, path: string) {
    super(`GitLab API ${method} ${path.split("?")[0]} -> ${status}`);
  }
}

function toRepo(project: Project): VcsRepo {
  return {
    fullName: project.path_with_namespace,
    name: project.path,
    owner: project.path_with_namespace.slice(0, -(project.path.length + 1)),
    private: project.visibility !== "public",
    description: project.description,
    defaultBranch: project.default_branch,
  };
}
