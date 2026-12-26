import { safeMessage } from "../core/errors";
import type { WorkerContext } from "../context";
import { HealingRunRepository } from "../db/repositories";
import { PRDeduplicator } from "../core/pr";
import { FixCache } from "../core/fix.cache";
import { Escalator } from "../core/escalator";
import { buildPRBody, buildPRTitle } from "../core/pr";
import type { FindingGroup, Priority } from "../types";
import { type HealingSummary, parseHealingSummary, type HealingSummaryPr } from "./summary";
import { persistFixUsage } from "./persist";
import { assertNotCanceled } from "./analyze";
import { getRoutingConfig } from "../config/settings.keys";
import { SettingsRepository } from "../db/repositories";

async function hash(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Buffer.from(digest).toString("hex");
}

const PRIORITY_ORDER: Priority[] = ["critical", "high", "medium", "low", "info"];

export async function fixHealingRun(
  ctx: WorkerContext,
  runId: string,
  dryRun: boolean,
  check = async () => assertNotCanceled(runId, new HealingRunRepository(ctx.ports.db)),
  attempt = 1
): Promise<{ prsCreated: number }> {
  const runs = new HealingRunRepository(ctx.ports.db);
  await assertNotCanceled(runId, runs);
  await runs.update(runId, { status: "fixing" });

  const run = await runs.find(runId);
  if (!run) throw new Error("run not found");
  ctx.usage.reset();
  const summary = parseHealingSummary(run.summary);
  const groups = summary.groups ?? [];
  const model = await ctx.auth.resolveModel(run.user_id);

  const dedup = new PRDeduplicator(ctx.config, ctx.ports.vcs);
  const cache = new FixCache(ctx.ports.vcs);
  const escalator = new Escalator(ctx.ports.vcs);
  if (!dryRun) await Promise.all([dedup.loadOpenPRs(), cache.load()]);

  const sorted = [...groups].sort(
    (a, b) => PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority)
  );

  let prsCreated = 0;
  const audit: NonNullable<HealingSummary["audit"]> = [];
  const routing = await getRoutingConfig(new SettingsRepository(ctx.ports.db));
  const prs: HealingSummaryPr[] = [];
  for (const group of sorted) {
    await check();
    if (audit.length >= ctx.config.scan.maxPRsPerRun) break;
    if (!group.autoFixable || (!dryRun && (cache.has(group) || dedup.isDuplicate(group)))) {
      if (!dryRun && !group.autoFixable) await escalator.escalate(group);
      continue;
    }

    const started = Date.now();
    const fix = await ctx.ports.runner.applyFix({
      group,
      baseBranch: ctx.config.vcs.baseBranch,
      branchPrefix: ctx.config.vcs.branchPrefix,
      dryRun,
      model,
      contextLines: ctx.config.ai.contextLines,
      routing, expectedBase: summary.baseSha, beforeWrite: check,
      branchId: `${dedup.toSlug(group)}-${(await hash(runId + ":" + group.id)).slice(0, 16)}`,
    });

    await check();
    audit.push({
      model: fix.model ?? model, baseSha: fix.baseSha, promptVersion: "heal-v2",
      elapsedMs: Date.now() - started, repairs: Math.max(0, fix.iterations - 1),
      structural: fix.success, ci: "unverified", failure: fix.success ? undefined : fix.validationOutput,
      files: await Promise.all(fix.patches.map(async patch => ({
        path: patch.file, originalHash: await hash(patch.originalContent),
        patchHash: await hash(JSON.stringify([patch.file, patch.originalContent, patch.fixedContent])),
      }))),
    });
    if (dryRun) continue;

    await check();
    if (fix.success && fix.branch && fix.patches.length > 0) {
      try {
        const pr = await ctx.ports.vcs.createPR({
          branch: fix.branch, draft: true,
          baseBranch: ctx.config.vcs.baseBranch,
          title: buildPRTitle(group),
          body: buildPRBody(fix.patches, group, fix.iterations) + "\n\n構造検証のみ実施。ビルドとテストは未確認です。",
          labels: ["self-healing", group.priority, "automated-fix"],
        });
        dedup.register(pr.branch);
        await cache.record(group);
        prs.push({ number: pr.number, title: pr.title, branch: pr.branch, url: pr.url });
        prsCreated++;
      } catch (err) {
        await check();
        audit[audit.length - 1].failure = safeMessage(err);
        await escalator.escalate(group, safeMessage(err));
      }
    } else {
      const reason = fix.validationOutput || "auto-fix failed";
      await escalator.escalate(group, reason);
    }
  }

  const latest = await runs.find(runId);
  if (latest) await persistFixUsage(runs, latest, ctx.usage.snapshot(), model);

  await check();
  const error = audit.find(entry => entry.failure)?.failure;
  await runs.update(runId, {
    status: error ? "failed" : "done",
    summary: JSON.stringify({
      ...parseHealingSummary((await runs.find(runId))?.summary),
      error, dryRun, audit, retries: attempt - 1, prsCreated,
      prs,
    }),
  });

  return { prsCreated };
}

export function canStartFix(status: string, groups: FindingGroup[] | undefined): boolean {
  return status === "analyzed" && Array.isArray(groups);
}
