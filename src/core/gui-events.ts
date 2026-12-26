import { safeMessage } from "./errors";
import type { GuiEvent } from "./events";
import type { WorkerContext } from "../context";
import { HealingRunRepository, InspectionRepository, SettingsRepository } from "../db/repositories";
import { getRoutingConfig, parseRepositoryUrl, parseSelectedRepo, repositoryUrl } from "../config/settings.keys";
import { runInspectionPipeline } from "../inspection/pipeline";
import { CodeSessionManager } from "../code/session.manager";
import { mergeHealingSummary, parseHealingSummary } from "../healing/summary";
import { runHealingLifecycle } from "../healing/lifecycle";

/**
 * GUI 起点イベントの処理。Node の DeliveryQueue（逐次）または
 * Cloudflare の Queue consumer から呼ばれる。ctx は呼び出し側が
 * buildContext / buildContextFromBindings で組み立てたものを使う。
 * 配送に失敗した場合は呼び出し側が再試行の要否を判断する。
 */
export async function handleGuiEvents(events: GuiEvent[], baseContext: WorkerContext, attempt = 1): Promise<void> {
  const log = baseContext.logger.child("queue");

  for (const event of events) {
    try {
      const ctx = await baseContext.withRepository?.(true) ?? baseContext;
      const selected = repositoryUrl(ctx.currentRepo);
      switch (event.type) {
        case "healing.requested": {
          const runId = String(event.payload.runId ?? "");
          if (!runId) {
            await log.error("healing.requested missing runId", {});
            continue;
          }
          if (ctx.repositoryClient) {
            const runs = new HealingRunRepository(ctx.ports.db);
            const run = await runs.find(runId);
            if (!run || !["queued", "running", "scanning", "analyzing", "fixing"].includes(run.status)) break;
            if (run.status === "fixing" && attempt > 1 && run.workflow_id === event.id) {
              await runs.update(runId, {
                status: "failed", summary: mergeHealingSummary(run.summary, { error: "修復が中断されました。ブランチと PR を確認してください。" }),
              });
              break;
            }
            if (!selected || parseHealingSummary(run.summary).repoUrl !== selected || event.payload.repoUrl !== selected) {
              await runs.update(runId, {
                status: "failed",
                summary: mergeHealingSummary(run.summary, { error: "対象リポジトリが変わったか不明です。解析をやり直してください。" }),
              });
              break;
            }
          }
          await log.info("started healing job", {
            runId,
            phase: String(event.payload.phase ?? "analyze"),
          });
          await runHealingLifecycle(
            {
              runId, eventId: event.id, attempt,
              dryRun: Boolean(event.payload.dryRun),
              trigger: String(event.payload.trigger ?? "gui"),
              phase: event.payload.phase === "fix" ? "fix" : "analyze",
              autoFix: Boolean(event.payload.autoFix),
              instruction:
                typeof event.payload.instruction === "string" ? event.payload.instruction : undefined,
            },
            ctx
          );
          break;
        }
        case "inspection.requested": {
          const inspectionId = String(event.payload.inspectionId ?? "");
          const userId = event.userId ?? "";
          if (!inspectionId || !userId) {
            await log.error("inspection.requested missing inspectionId/userId", {});
            continue;
          }
          if (ctx.repositoryClient) {
            const inspections = new InspectionRepository(ctx.ports.db);
            const row = await inspections.find(inspectionId, userId);
            if (!row || ["canceled", "completed", "failed"].includes(row.status)) break;
            const target = row.target && (parseRepositoryUrl(row.target) ?? parseSelectedRepo(row.target));
            if (!selected || !target || repositoryUrl(target) !== selected ||
                (event.payload.repoUrl && event.payload.repoUrl !== selected)) {
              await inspections.updateProgress(inspectionId, userId, "failed", [{
                step: "failed", message: "対象リポジトリが変わったか不明です。解析をやり直してください。",
              }]);
              break;
            }
          }
          await runInspectionPipeline({
            attempt,
            ctx,
            log,
            inspectionId,
            userId,
            instruction: String(event.payload.instruction ?? ""),
          });
          break;
        }
        case "codegen.requested": {
          const sessionId = String(event.payload.sessionId ?? "");
          const userId = event.userId ?? "";
          if (!sessionId || !userId) {
            await log.error("codegen.requested missing sessionId/userId", {});
            continue;
          }
          const [session] = await ctx.ports.db.query<{ status: string }>(
            "SELECT status FROM code_sessions WHERE id=? AND user_id=?", [sessionId, userId]);
          if (session?.status !== "generating") break;
          const settings = new SettingsRepository(ctx.ports.db);
          const manager = new CodeSessionManager(ctx.ports.db, ctx.ports.runner);
          // モデルが明示されていれば判定を飛ばす。未指定なら Runner 側で判定する。
          const model = typeof event.payload.model === "string" ? event.payload.model : undefined;
          await manager.generate(sessionId, userId, {
            attempt,
            model,
            routing: await getRoutingConfig(settings),
            ...(model ? { modelOverride: true } : {}),
          });
          await log.info("codegen complete", { sessionId });
          break;
        }
        default:
          await log.info("processed gui event", { type: event.type, id: event.id });
      }
    } catch (err) {
      const reason = safeMessage(err);
      await log.error("gui event failed", { type: event.type, reason });
      throw err;
    }
  }
}
