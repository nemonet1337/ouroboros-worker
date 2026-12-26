/**
 * `settings` テーブルに保存するシステム全体設定のキーとヘルパー。
 *
 * - selected_repo   : システム全体で 1 つの選択リポジトリ（"owner/name"）
 * - feature_flags   : 機能トグルの JSON（{ "code-needs-fix": true, ... }）
 * - routing_config  : 難易度判定によるモデル階層ルーティングの設定
 */
import { DEFAULT_ROUTING_CONFIG, parseRoutingConfig, type RoutingConfig } from "./routing";
import type { GitProvider } from "../auth/repository-oauth";
import type { SettingsRepository } from "../db/repositories";

export const SELECTED_REPO_KEY = "selected_repo";
export const FEATURE_FLAGS_KEY = "feature_flags";
export const APP_SETTINGS_KEY = "app_settings";
export const ROUTING_CONFIG_KEY = "routing_config";

/** 設定画面 / API の共通デフォルト（schedule は UTC HH:MM + 曜日） */
export const DEFAULT_APP_SETTINGS = {
  weights: { security: 25, performance: 20, redundancy: 15, readability: 15, design: 15, correctness: 10 },
  gradeThresholds: { S: 95, A: 85, B: 70, C: 55, D: 40, F: 0 },
  schedule: { time: "03:00", daysOfWeek: [] as number[] },
};

export interface SelectedRepo {
  owner: string;
  repo: string;
  provider?: GitProvider;
  auth?: "oauth" | "token" | "app";
  defaultBranch?: string;
}

/** "owner/name" 形式の選択リポジトリを読む。未設定・不正な場合は null。 */
export async function getSelectedRepo(settings: SettingsRepository): Promise<SelectedRepo | null> {
  const raw = await settings.get(SELECTED_REPO_KEY);
  return parseSelectedRepo(raw);
}

export function parseSelectedRepo(raw: string | undefined | null): SelectedRepo | null {
  if (!raw) return null;
  if (raw.startsWith("{")) {
    try {
      const value = JSON.parse(raw) as SelectedRepo;
      const { provider, auth, defaultBranch } = value;
      if (provider !== "gitlab" && provider !== "github") return null;
      if (auth !== "oauth" && ((auth !== "token" && auth !== "app") || provider !== "github")) return null;
      const repo = parseRepoPath(`${value.owner}/${value.repo}`, provider);
      return repo ? { ...repo, provider, auth, defaultBranch } : null;
    } catch {
      return null;
    }
  }
  return parseRepoPath(raw, "github");
}

export function parseRepoPath(path: string, provider: GitProvider): SelectedRepo | null {
  const parts = path.trim().split("/");
  if (parts.length < 2 || (provider === "github" && parts.length !== 2)) return null;
  if (parts.some((part) => !/^[A-Za-z0-9_.-]+$/.test(part) || part === "." || part === "..")) return null;
  return { owner: parts.slice(0, -1).join("/"), repo: parts[parts.length - 1] };
}

export function repositoryUrl(repo: SelectedRepo): string {
  return repo.owner && repo.repo ? `https://${repo.provider ?? "github"}.com/${repo.owner}/${repo.repo}` : "";
}

export function parseRepositoryUrl(value: string): SelectedRepo | null {
  const match = /^https:\/\/(github|gitlab)\.com\/([^?#]+?)\/?$/i.exec(value);
  if (!match) return null;
  const provider = match[1].toLowerCase() as GitProvider;
  const repo = parseRepoPath(match[2], provider);
  return repo ? { ...repo, provider } : null;
}

export async function setSelectedRepo(settings: SettingsRepository, repo: SelectedRepo): Promise<void> {
  await settings.set(SELECTED_REPO_KEY, JSON.stringify(repo));
}

/** 機能トグルの JSON を読む。不正な場合は空オブジェクト。 */
export async function getFeatureFlags(settings: SettingsRepository): Promise<Record<string, boolean>> {
  const raw = await settings.get(FEATURE_FLAGS_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.fromEntries(
        Object.entries(parsed).filter(([, v]) => typeof v === "boolean")
      ) as Record<string, boolean>;
    }
  } catch {
    // 不正な JSON は未設定として扱う
  }
  return {};
}

export async function setFeatureFlags(
  settings: SettingsRepository,
  flags: Record<string, boolean>
): Promise<void> {
  await settings.set(FEATURE_FLAGS_KEY, JSON.stringify(flags));
}

/** 難易度判定によるモデル階層ルーティング設定。未設定・不正値は既定値。 */
export async function getRoutingConfig(settings: SettingsRepository): Promise<RoutingConfig> {
  const raw = await settings.get(ROUTING_CONFIG_KEY);
  if (!raw) return { ...DEFAULT_ROUTING_CONFIG };
  try {
    return parseRoutingConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_ROUTING_CONFIG };
  }
}

export async function setRoutingConfig(
  settings: SettingsRepository,
  config: unknown
): Promise<RoutingConfig> {
  const parsed = parseRoutingConfig(config);
  await settings.set(ROUTING_CONFIG_KEY, JSON.stringify(parsed));
  return parsed;
}
