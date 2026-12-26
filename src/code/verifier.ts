import type { Patch } from "../types";

export interface VerifyResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export const MAX_FILES = 10;
export const MAX_BYTES = 256 * 1024;
const protectedPath = /(^|\/)(\.git|\.github|\.gitlab|\.circleci|\.ssh|\.aws|\.env|\.npmrc|\.netrc|\.gitlab-ci|id_(?:rsa|ed25519)|credentials|secrets?|package(?:-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|requirements\.txt|pyproject\.toml|Cargo\.toml|go\.mod|Dockerfile|wrangler)(?:$|[./])|\.(?:key|pem|p12|pfx)$/i;

export function allowedPath(path: string): boolean {
  return typeof path === "string" && path.length > 0 && path.length <= 512 && path.trim() === path &&
    !/[\\:%?#\x00-\x1f\x7f]/.test(path) && !protectedPath.test(path) &&
    !path.split("/").some(part => !part || part === "." || part === "..");
}

function unsafeChange(before: string, after: string): boolean {
  const guards = /\b(?:assert\w*|expect|it|test|describe|\w*auth\w*|verify\w*|\w*permission\w*|csrf|cors|helmet|requireAdmin|\w*role\w*)\b/i;
  const risky = /\b(?:fetch|axios|XMLHttpRequest|WebSocket|eval|exec|spawn|sendBeacon|require|import\s*\()\b|https?:\/\/|\.skip\b|\.todo\b|rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED|@ts-ignore|@ts-nocheck/i;
  const lines = (text: string) => text.split(/\r?\n/).map(line => line.trim());
  const a = lines(before), b = lines(after);
  if (a.some(line => /\b(?:assert\w*|expect|describe|test|it)\s*\(/.test(line)) && before !== after) return true;
  if (a.filter(line => guards.test(line)).join("\n") !== b.filter(line => guards.test(line)).join("\n")) return true;
  const old = new Set(a);
  return b.some(line => !old.has(line) && risky.test(line));
}

export function verifyPatches(
  patches: Patch[],
  files: Array<{ path: string; content: string }>,
  repoMap: string[] = []
): VerifyResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const byPath = new Map(files.map((f) => [f.path, f.content]));
  const known = new Set([...byPath.keys(), ...repoMap]);

  if (patches.length === 0) {
    return { ok: false, errors: ["patches が空です"], warnings };
  }

  if (patches.length > MAX_FILES) return { ok: false, errors: ["変更ファイル数超過"], warnings };
  const seen = new Set<string>();
  for (const patch of patches) {
    if (!patch?.file) {
      errors.push("file が無いパッチがあります");
      continue;
    }
    if (!allowedPath(patch.file)) {
      errors.push("不正なパス、秘密情報、保護された設定は変更できません");
      continue;
    }
    if (typeof patch.fixedContent !== "string") {
      errors.push(`${patch.file}: fixedContent がありません`);
      continue;
    }

    const path = patch.file.normalize().toLowerCase();
    if (seen.has(path)) errors.push("対象ファイルが重複しています");
    seen.add(path);
    const existing = byPath.get(patch.file);
    if (!patch.fixedContent.trim() || new TextEncoder().encode(patch.fixedContent).length > MAX_BYTES ||
        (existing && new TextEncoder().encode(existing).length > MAX_BYTES)) {
      errors.push("空またはサイズ上限を超える変更です");
      continue;
    }
    if (existing === undefined && known.has(patch.file)) errors.push("元ファイルが未取得です");
    if (existing !== undefined && /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\./.test(path)) {
      errors.push("既存テストの変更には手動確認が必要です");
    }
    if (unsafeChange(existing ?? "", patch.fixedContent)) errors.push("テスト、認証または外部通信の変更には手動確認が必要です");
    if (path.endsWith(".json")) {
      try { JSON.parse(patch.fixedContent); } catch { errors.push("JSON 構文エラー"); }
    }
    const isNew = existing === undefined && !known.has(patch.file);
    if (isNew) {
      if (patch.originalContent !== undefined && patch.originalContent !== "") {
        errors.push(`${patch.file}: 新規ファイルなのに originalContent があります`);
      }
    } else if (existing !== undefined) {
      const original = patch.originalContent ?? "";
      if (original !== existing) {
        errors.push(`${patch.file}: originalContent が実ファイルと一致しません`);
      }
      if (patch.fixedContent.replace(/\r\n/g, "\n").trim() === existing.replace(/\r\n/g, "\n").trim()) {
        errors.push(`${patch.file}: 変更がありません`);
      }
    }

    if (!isBalanced(patch.fixedContent)) {
      errors.push(`${patch.file}: 括弧の対応が取れていません`);
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

export function verifyFix(fixedContent: string, wholeFile?: string): VerifyResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!fixedContent.trim()) {
    errors.push("置換結果が空です");
  }
  if (!isBalanced(fixedContent)) {
    errors.push("置換結果の括弧の対応が取れていません");
  }
  if (wholeFile !== undefined && !isBalanced(wholeFile)) {
    errors.push("置換後ファイルの括弧の対応が取れていません");
  }
  return { ok: errors.length === 0, errors, warnings };
}

export function isBalanced(text: string): boolean {
  const stack: string[] = [];
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  let inStr: string | null = null;
  let escape = false;
  for (const ch of text) {
    if (inStr) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      stack.push(ch);
    } else if (ch === ")" || ch === "]" || ch === "}") {
      const open = stack.pop();
      if (!open || pairs[open] !== ch) return false;
    }
  }
  return stack.length === 0;
}
