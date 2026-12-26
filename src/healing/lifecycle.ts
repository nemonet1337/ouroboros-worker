import { HealingRunRepository } from "../db/repositories";
import type { WorkerContext } from "../context";
import { classify, HealingError, retryJob, safeMessage } from "../core/errors";
import { inspectHealingRun, scanHealingRun } from "./analyze";
import { fixHealingRun } from "./fix";
import { mergeHealingSummary } from "./summary";

export interface HealingParams {
  runId: string;
  dryRun: boolean;
  trigger: string;
  phase: "analyze" | "fix";
  autoFix?: boolean;
  instruction?: string;
  eventId?: string;
  attempt?: number;
}

export interface HealingLifecycleOptions {
  params: HealingParams;
  ctx: WorkerContext;
  signal?: AbortSignal;
}

export class HealingLifecycle {
  constructor(private readonly opts: HealingLifecycleOptions) {}

  async run(): Promise<void> {
    const { ctx, params, signal } = this.opts;
    const { runId, dryRun, phase, autoFix, instruction, attempt = 1 } = params;
    const runs = new HealingRunRepository(ctx.ports.db);
    const job = params.eventId ?? crypto.randomUUID();
    const claimed = await ctx.ports.db.exec(
      `UPDATE healing_runs SET workflow_id=?,status='running',updated_at=? WHERE id=? AND
       ((status='queued' AND (workflow_id IS NULL OR workflow_id IN ('pending','sending',?))) OR
        (workflow_id=? AND status IN ('running','scanning','analyzing') AND ? > 1))`,
      [job, Date.now(), runId, job, job, attempt]);
    if (claimed === 0) return;
    const check = async () => {
      if (signal?.aborted) throw new HealingError(classify(null, signal));
      const run = await runs.find(runId);
      if (!run || run.status === "canceled" || run.status === "failed" || run.workflow_id !== job) throw new HealingError("canceled");
    };
    try {
      await check();
      ctx.usage.reset();
      if (phase !== "fix") {
        const findings = await scanHealingRun(ctx, runId);
        await check();
        await inspectHealingRun(ctx, runId, findings, instruction);
      }
      if (phase === "fix" || autoFix) {
        await check();
        await fixHealingRun(ctx, runId, dryRun, check, attempt);
      }
    } catch (error) {
      const kind = classify(error, signal);
      const current = await runs.find(runId);
      if (!current || current.status === "canceled" || current.workflow_id !== job) return;
      // Never replay a possibly published fix merely because an API request timed out.
      const retry = params.eventId && current.status !== "fixing" && retryJob(new HealingError(kind), attempt);
      await runs.update(runId, {
        status: retry ? "queued" : kind === "canceled" ? "canceled" : "failed",
        summary: mergeHealingSummary(current.summary, { error: safeMessage(new HealingError(kind)), retries: attempt - 1 }),
      });
      const log = retry || kind === "canceled" ? console.warn : console.error;
      log("[healing]", { runId, kind, attempt });
      if (retry) throw new HealingError(kind);
    }
  }
}

export async function runHealingLifecycle(params: HealingParams, ctx: WorkerContext): Promise<void> {
  await new HealingLifecycle({ params, ctx }).run();
}
