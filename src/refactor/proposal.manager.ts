import type { AiProvider } from "../ai/types";
import type { DbAdapter } from "../db/adapter";
import type { VcsProvider } from "../core/vcs";
import { parseRepositoryUrl, parseSelectedRepo, repositoryUrl } from "../config/settings.keys";
import type { CodeRunner } from "../core/runner";

export class ProposalManager {
  constructor(
    private readonly ai: AiProvider,
    private readonly db: DbAdapter,
    private readonly vcs: VcsProvider,
    private readonly repoUrl: string = "",
    private readonly defaultBranch: string = "main"
  ) {}

  async generateProposal(inspectionId: string, userId: string, model?: string): Promise<void> {
    const rows = (await this.db.query<{ id: string; user_id: string; result: string }>(
      `SELECT * FROM inspections WHERE id = ? AND user_id = ?`,
      [inspectionId, userId]
    )) as { id: string; user_id: string; result: string }[];
    if (!rows.length) throw new Error("inspection not found");

    const inspectionResult = rows[0].result;
    let compact = inspectionResult.slice(0, 4_000);
    try {
      const parsed = JSON.parse(inspectionResult) as {
        summary?: string;
        scoreCard?: { overall?: number; grade?: string };
        findings?: Array<{ title?: string; severity?: string; location?: { file?: string } }>;
      };
      compact = JSON.stringify({
        summary: parsed.summary,
        overall: parsed.scoreCard?.overall,
        grade: parsed.scoreCard?.grade,
        findings: (parsed.findings ?? []).slice(0, 8).map((f) => ({
          title: f.title,
          severity: f.severity,
          file: f.location?.file,
        })),
      });
    } catch {
      // keep truncated raw
    }
    const prompt = `Summarise these inspection findings as a refactor proposal.
Return ONLY JSON: {"summary":"string","priority":"low"|"medium"|"high"}

${compact}`;

    const aiRes = await this.ai.complete({
      model,
      system: "You are a refactoring assistant. You generate structured summaries of inspection findings.",
      prompt,
      maxTokens: 500,
    });

    let summary = "Refactor code";
    let priority = "medium";
    try {
      const parsed = JSON.parse(aiRes.trim());
      if (parsed.summary) summary = parsed.summary;
      if (parsed.priority) priority = parsed.priority;
    } catch {
      summary = aiRes.trim() || summary;
    }

    const resultData = JSON.parse(inspectionResult);
    resultData.proposal = { summary, priority };

    await this.db.exec(
      `UPDATE inspections SET status = ?, result = ? WHERE id = ? AND user_id = ?`,
      ["proposed", JSON.stringify(resultData), inspectionId, userId]
    );
  }

  async applyProposal(inspectionId: string, userId: string, runner: CodeRunner, model?: string): Promise<{ prNumber: number; prUrl: string }> {
    const rows = (await this.db.query<{ id: string; user_id: string; status: string; result: string; target: string | null }>(
      `SELECT * FROM inspections WHERE id = ? AND user_id = ?`,
      [inspectionId, userId]
    )) as { id: string; user_id: string; status: string; result: string; target: string | null }[];
    if (!rows.length) throw new Error("inspection not found");

    const row = rows[0];
    const target = row.target && (parseRepositoryUrl(row.target) ?? parseSelectedRepo(row.target));
    if (this.repoUrl && (!target || repositoryUrl(target).toLowerCase() !== this.repoUrl.toLowerCase())) {
      throw new Error("対象リポジトリが変わったか不明です。解析をやり直してください。");
    }
    const resultData = JSON.parse(row.result);
    const instruction = resultData.proposal?.summary || "Refactor code based on inspection findings";

    if (!this.repoUrl) throw new Error("対象リポジトリを選択してください。");
    const initial = await runner.init({
      repoUrl: this.repoUrl,
      branch: this.defaultBranch,
      sessionId: inspectionId,
    });

    if (!initial.success) throw new Error("Failed to initialize refactoring");

    const { patches, error } = await runner.generate({
      instruction,
      sessionId: inspectionId,
      model,
      modelOverride: !!model,
    });
    if (error) throw new Error(error);

    const branch = `refactor/${inspectionId.slice(0, 8)}`;
    await runner.publish({
      patches,
      sessionId: inspectionId,
      branch,
      message: `Refactor Proposal: ${instruction.slice(0, 70)}`,
      files: patches.map((patch) => ({ path: patch.file, content: patch.fixedContent })),
    });

    const pr = await this.vcs.createPR({
      draft: true,
      branch,
      baseBranch: this.defaultBranch,
      title: `Refactor Proposal: ${instruction.slice(0, 50)}`,
      body: `## Refactor Proposal\n\n${instruction}\n\nGenerated refactoring applied automatically.`,
    });

    resultData.pr = { number: pr.number, url: pr.url };

    await this.db.exec(
      `UPDATE inspections SET status = ?, result = ? WHERE id = ? AND user_id = ?`,
      ["applied", JSON.stringify(resultData), inspectionId, userId]
    );

    return { prNumber: pr.number, prUrl: pr.url };
  }

  async dismissProposal(inspectionId: string, userId: string): Promise<void> {
    await this.db.exec(
      `UPDATE inspections SET status = ? WHERE id = ? AND user_id = ?`,
      ["dismissed", inspectionId, userId]
    );
  }
}