import { classify, retryDelay, publicError } from "./core/errors";
import type { MessageBatch, ExecutionContext, ScheduledController } from "@cloudflare/workers-types";
import { buildApp } from "./app";
import { requireCloudflareAccess } from "./auth/cloudflare-access";
import { buildContextFromBindings } from "./context";
import { handleGuiEvents } from "./core/gui-events";
import { runScheduledTick } from "./cron";
import { configFromBindings, type CloudflareBindings } from "./env";
import type { GuiEvent } from "./core/events";

/**
 * Cloudflare Worker エントリポイント。
 * ルートは共有の buildApp、コンテキストは D1 + CF Queues で組み立てる。
 * Workflows は使わず、healing は Queue consumer 内で直列に実行する。
 * マイグレーションは `wrangler d1 migrations apply` が適用済みの前提
 * （0013 の ALTER TABLE は非冪等なので runMigrations() は呼ばない）。
 */

let baseContext: Awaited<ReturnType<typeof buildContextFromBindings>> | undefined;

async function getApp(env: CloudflareBindings) {
  baseContext ??= await buildContextFromBindings(env);
  const context = await baseContext.withRepository?.() ?? baseContext;
  return buildApp(configFromBindings(env), context, null);
}

export default {
  async fetch(request: Request, env: CloudflareBindings, ctx: ExecutionContext): Promise<Response> {
    const denied = await requireCloudflareAccess(request, env);
    if (denied) return denied;

    try {
      if (env.ASSETS && (request.method === "GET" || request.method === "HEAD") &&
          new URL(request.url).pathname === "/assets/tailwind.css") {
        const asset = await env.ASSETS.fetch(request);
        const response = new Response(asset.body, asset);
        response.headers.set("cache-control", "private, no-cache");
        return response;
      }
      const app = await getApp(env);
      return await app.fetch(request, env, ctx);
    } catch (err: unknown) {
      return Response.json(publicError(err, "worker_error"), { status: 500 });
    }
  },
  async queue(batch: MessageBatch<GuiEvent>, env: CloudflareBindings): Promise<void> {
    const wctx = await buildContextFromBindings(env);
    for (const message of batch.messages) {
      try {
        await handleGuiEvents([message.body], wctx, message.attempts);
        message.ack();
      } catch (error) {
        const delay = retryDelay(classify(error), message.attempts - 1);
        if (delay === undefined) message.ack();
        else message.retry({ delaySeconds: Math.ceil(delay / 1000) });
      }
    }
  },
  async scheduled(
    event: ScheduledController,
    env: CloudflareBindings,
    _ctx: ExecutionContext
  ): Promise<void> {
    const wctx = await buildContextFromBindings(env);
    // Node の cron.ts と同一の tick を共有する（stale sweep + 定期 healing）。
    await runScheduledTick(configFromBindings(env), wctx, new Date(event.scheduledTime));
  },
};
