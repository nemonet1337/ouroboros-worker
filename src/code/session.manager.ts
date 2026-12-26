import { retryJob, safeMessage } from "../core/errors";
import type { DbAdapter } from "../db/adapter";
import type { CodeRunner } from "../core/runner";
import type { CodeSessionStatus, CodeSessionRow, Patch } from "../types";
import type { VcsProvider } from "../core/vcs";
import type { RoutingConfig } from "../config/routing";
import { repositoryUrl, type SelectedRepo } from "../config/settings.keys";
import type { RouteDecision } from "../ai/router";

export interface CreateSessionOpts {
  userId: string;
  repoUrl: string;
  branch: string;
  baseBranch: string;
  title: string;
  instruction: string;
}

export interface GenerateOpts {
  attempt?: number;
  /** 難易度判定を無視して固定モデルを使う場合の指定。 */
  model?: string;
  reasoningEffort?: RouteDecision["reasoningEffort"];
  /** codegen に渡すルーティング設定。省略時は Runner の既定を使う。 */
  routing?: RoutingConfig;
  /** model が明示されていることを Runner に伝える。 */
  modelOverride?: boolean;
}

export class CodeSessionManager {
  constructor(
    private readonly db: DbAdapter,
    private readonly runner: CodeRunner,
    private readonly selectedRepo?: SelectedRepo,
  ) {}

  async create(opts: CreateSessionOpts): Promise<string> {
    const id = crypto.randomUUID();
    const now = Date.now();
    const row: CodeSessionRow = {
      id,
      user_id: opts.userId,
      repo_url: opts.repoUrl,
      branch: opts.branch,
      base_branch: opts.baseBranch,
      title: opts.title,
      instruction: opts.instruction,
      status: "initializing",
      generated_patches: null,
      applied_branch: null,
      pr_number: null,
      pr_url: null,
      created_at: now,
      updated_at: now,
    };

    await this.db.exec(
      `INSERT INTO code_sessions
         (id, user_id, repo_url, branch, base_branch, title, instruction, status,
          generated_patches, applied_branch, pr_number, pr_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.user_id,
        row.repo_url,
        row.branch,
        row.base_branch,
        row.title,
        row.instruction,
        row.status,
        row.generated_patches,
        row.applied_branch,
        row.pr_number,
        row.pr_url,
        row.created_at,
        row.updated_at,
      ]
    );

    try {
      await this.runner.init({
        repoUrl: opts.repoUrl,
        branch: opts.branch,
        sessionId: id,
      });
    } catch (err) {
      // initializing のままスタックさせず、失敗として記録した上でエラーを表示させる
      const reason = safeMessage(err);
      await this.setError(id, row.user_id, `セッション初期化に失敗しました: ${reason}`);
      throw err;
    }

    await this.updateStatus(id, row.user_id, "ready");
    return id;
  }

  private static readonly STALE_MS = 10 * 60 * 1000; // 10 分

  /** generating/applying が 10 分超なら failed に自己回復させる */
  private async recoverStale(row: CodeSessionRow): Promise<CodeSessionRow> {
    if (
      (row.status === "generating" || row.status === "applying") &&
      row.updated_at < Date.now() - CodeSessionManager.STALE_MS
    ) {
      const updated = await this.db.exec(
        `UPDATE code_sessions SET status = ?, error_message = ?, updated_at = ? WHERE id = ? AND user_id = ?
         AND updated_at=? AND NOT EXISTS (SELECT 1 FROM event_delivery WHERE target=code_sessions.id AND state='pending')`,
        [
          "failed",
          "生成がタイムアウトしました。再実行してください",
          Date.now(),
          row.id,
          row.user_id,
          row.updated_at,
        ]
      );
      if (updated === 0) return row;
      return { ...row, status: "failed", error_message: "生成がタイムアウトしました。再実行してください" };
    }
    return row;
  }

  async get(id: string, userId: string): Promise<CodeSessionRow | undefined> {
    const rows = (await this.db.query<CodeSessionRow>(
      `SELECT * FROM code_sessions WHERE id = ? AND user_id = ?`,
      [id, userId]
    )) as CodeSessionRow[];
    if (!rows[0]) return undefined;
    return this.recoverStale(rows[0]);
  }

  async list(userId: string): Promise<CodeSessionRow[]> {
    const rows = (await this.db.query<CodeSessionRow>(
      `SELECT * FROM code_sessions WHERE user_id = ? ORDER BY created_at DESC`,
      [userId]
    )) as CodeSessionRow[];
    return Promise.all(rows.map((r) => this.recoverStale(r)));
  }

  /**
   * Plan フェーズは廃止済み。検索コンテキストを組み立て、難易度判定でモデル階層を
   * 決めてから直接 codegen へ渡す。
   */
  async generate(id: string, userId: string, opts: GenerateOpts = {}): Promise<void> {
    const row = await this.get(id, userId);
    if (!row) throw new Error("code session not found");

    // ready/failed から開始。Queue 経由では既に generating に遷移済みの場合もある。
    if (row.status !== "ready" && row.status !== "failed" && row.status !== "generating") {
      throw new Error(`cannot generate from status: ${row.status}`);
    }

    if (row.status !== "generating") {
      await this.updateStatus(id, userId, "generating");
    }

    try {
      const result = await this.runner.generate({
        instruction: row.instruction,
        sessionId: id,
        model: opts.model,
        reasoningEffort: opts.reasoningEffort,
        routing: opts.routing,
        modelOverride: !!opts.model,
      });
      const patches = result.patches;

      if (!patches.length) {
        const reason = result.error ?? "生成されたパッチが空でした。";
        await this.setError(id, userId, reason);
        return;
      }

      await this.db.exec(
        `UPDATE code_sessions SET generated_patches = ?, status = ?, error_message = NULL, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'generating'`,
        [JSON.stringify(patches), "generated", Date.now(), id, userId]
      );
      await this.saveRoute(id, userId, result.route);
    } catch (err) {
      if (opts.attempt && retryJob(err, opts.attempt)) throw err;
      const reason = safeMessage(err);
      await this.setError(id, userId, `パッチ生成に失敗しました: ${reason}`);
    }
  }

  async apply(
    id: string,
    userId: string,
    vcs: VcsProvider
  ): Promise<{ prNumber: number; prUrl: string }> {
    const row = await this.get(id, userId);
    if (!row) throw new Error("code session not found");
    if (row.status !== "generated") throw new Error(`cannot apply from status: ${row.status}`);
    if (!row.generated_patches) throw new Error("no patches to apply");
    if (this.selectedRepo && row.repo_url.toLowerCase() !== repositoryUrl(this.selectedRepo).toLowerCase()) {
      throw new Error("対象リポジトリの選択が変更されました。");
    }

    const patches: Patch[] = JSON.parse(row.generated_patches);
    const branch = `code/${id.slice(0, 8)}`;

    const claimedAt = Date.now();
    const claimed = await this.db.exec(
      "UPDATE code_sessions SET status = 'applying', updated_at = ? WHERE id = ? AND user_id = ? AND status = 'generated'",
      [claimedAt, id, userId],
    );
    if (claimed === 0) throw new Error("code session is already being applied");
    try {
      await this.runner.publish({
        sessionId: id, patches,
        branch,
        message: `${row.title}\n\n${row.instruction}`,
        files: patches.map((patch) => ({ path: patch.file, content: patch.fixedContent })),
      });

      const pr = await vcs.createPR({
        draft: true,
        branch,
        baseBranch: row.base_branch,
        title: row.title,
        body: `## Code Mode\n\n${row.instruction}\n\nGenerated patches applied automatically.`,
      });

      await this.db.exec(
        `UPDATE code_sessions SET status = ?, applied_branch = ?, pr_number = ?, pr_url = ?, updated_at = ?
         WHERE id = ? AND user_id = ? AND status = 'applying' AND updated_at = ?`,
        ["applied", branch, pr.number, pr.url, Date.now(), id, userId, claimedAt]
      );

      return { prNumber: pr.number, prUrl: pr.url };
    } catch (err) {
      await this.db.exec(
        `UPDATE code_sessions SET status = 'generated', updated_at = ?
         WHERE id = ? AND user_id = ? AND status = 'applying' AND updated_at = ?`,
        [Date.now(), id, userId, claimedAt],
      );
      throw err;
    }
  }

  async dismiss(id: string, userId: string): Promise<void> {
    const row = await this.get(id, userId);
    if (!row) throw new Error("code session not found");
    if (row.status === "applied") throw new Error("cannot dismiss applied session");
    await this.updateStatus(id, userId, "dismissed");
  }

  private async saveRoute(id: string, userId: string, route: RouteDecision | undefined): Promise<void> {
    if (!route) return;
    await this.db.exec(
      `UPDATE code_sessions SET difficulty = ?, tier = ?, route_model = ?, route_effort = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`,
      [route.difficulty, route.tier, route.model, route.reasoningEffort, Date.now(), id, userId]
    );
  }

  private async updateStatus(id: string, userId: string, status: CodeSessionStatus): Promise<void> {
    await this.db.exec(
      `UPDATE code_sessions SET status = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
      [status, Date.now(), id, userId]
    );
  }

  private async setError(id: string, userId: string, errorMessage: string): Promise<void> {
    await this.db.exec(
      `UPDATE code_sessions SET status = ?, error_message = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
      ["failed", errorMessage, Date.now(), id, userId]
    );
  }
}
