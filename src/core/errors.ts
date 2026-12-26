const messages = {
  authentication: "認証情報を確認してください。",
  authorization: "必要な権限がありません。",
  quota_exceeded: "利用枠を確認してください。",
  rate_limited: "アクセスが集中しています。しばらくしてから再試行してください。",
  network: "外部サービスに接続できません。",
  timeout: "処理がタイムアウトしました。",
  canceled: "処理をキャンセルしました。",
  context_length: "入力がモデルの上限を超えています。",
  validation: "検証に失敗しました。",
  conflict: "対象が変更されました。再解析してください。",
  unknown: "処理に失敗しました。",
};
export type HealingErrorKind = keyof typeof messages;

export class HealingError extends Error {
  constructor(readonly kind: HealingErrorKind) { super(messages[kind]); }
}

export function classify(error: unknown, signal?: AbortSignal): HealingErrorKind {
  if (signal?.aborted) return signal.reason?.name === "TimeoutError" ? "timeout" : "canceled";
  if (error instanceof HealingError) return error.kind;
  const { status, code, name } = (error ?? {}) as { status?: number; code?: unknown; name?: string };
  if (name === "TimeoutError" || code === "ETIMEDOUT") return "timeout";
  if (name === "AbortError") return "canceled";
  if (code === 2021 || code === "2021" || code === "insufficient_quota" || status === 402) return "quota_exceeded";
  if (code === "context_length_exceeded" || status === 413) return "context_length";
  if (status === 401) return "authentication";
  if (status === 403) return "authorization";
  if (status === 429) return "rate_limited";
  if (status === 408 || status === 504) return "timeout";
  if (status === 409 || status === 412) return "conflict";
  if (status && status >= 500) return "network";
  if (status && status >= 400) return "validation";
  if (code === "ECONNRESET" || code === "ECONNREFUSED" || code === "ENOTFOUND") return "network";
  if (error instanceof Error) {
    if (/^cancel(l)?ed$/i.test(error.message)) return "canceled";
    if (/\b2021\b|insufficient.*credits?/i.test(error.message)) return "quota_exceeded";
    if (/fetch failed|network error/i.test(error.message)) return "network";
  }
  return "unknown";
}

export function retryDelay(kind: HealingErrorKind, attempt: number): number | undefined {
  if (!["rate_limited", "network", "timeout", "unknown"].includes(kind)) return;
  return Math.min(300_000, (kind === "rate_limited" ? 30_000 : 1000) * 2 ** attempt);
}

export function retryJob(error: unknown, attempt: number) {
  const kind = classify(error);
  return attempt < 3 && kind !== "unknown" && retryDelay(kind, attempt - 1) !== undefined;
}

export function safeMessage(error: unknown) {
  return messages[classify(error)];
}

export function publicError(error: unknown, code = "internal_error") {
  const requestId = crypto.randomUUID();
  console.error({ code, requestId, kind: classify(error) });
  return { error: { code, requestId, message: safeMessage(error) } };
}
