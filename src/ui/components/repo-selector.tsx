import type { FC } from "hono/jsx";
import type { SelectedRepo } from "../../config/settings.keys";
import type { VcsRepo } from "../../core/vcs";

interface RepoSelectorProps {
  repos: Array<VcsRepo & { provider: string; auth: string }>;
  sources: Array<{ provider: string; auth: string }>;
  canSelect: boolean;
  selected: SelectedRepo | null;
  error?: string;
}

/**
 * 対象リポジトリの選択 UI。ネイティブの datalist で検索でき、任意の owner/name も
 * 直接入力できる。選択はシステム全体で 1 つ（settings.selected_repo）。
 */
export const RepoSelector: FC<RepoSelectorProps> = ({ repos, selected, sources, canSelect, error }) => {
  const current = selected?.owner && selected.repo ? `${selected.owner}/${selected.repo}` : "";
  return (
    <div class="card-body p-6" id="repo-selector-body">
      <h2 class="card-title text-lg font-bold flex items-center gap-2">
        <i data-lucide="github" class="w-5 h-5 text-primary" />
        <span>対象リポジトリ</span>
      </h2>
      <p class="text-xs opacity-60 mb-2">
        コード解析・自己修復・コード編集の対象となるリポジトリをシステム全体で 1 つ選択します。
      </p>

      {error && (
        <div class="alert alert-error rounded-lg flex items-center gap-2 text-sm mb-2">
          <i data-lucide="alert-circle" class="w-4 h-4" />
          <span>{error}</span>
        </div>
      )}

      <div class="text-xs opacity-70 mb-3">
        現在の選択:{" "}
        {current ? (
          <span class="font-mono font-bold text-primary">{selected?.provider === "gitlab" ? "GitLab" : "GitHub"} / {current}</span>
        ) : (
          <span class="text-warning">未選択</span>
        )}
      </div>

      {canSelect && sources.length > 0 && <form
        hx-post="/ui/fragments/repos/select"
        hx-target="#repo-selector-body"
        hx-swap="outerHTML"
        hx-disabled-elt="button[type='submit']"
        class="flex flex-col sm:flex-row gap-2 items-stretch"
      >
        <select name="source" aria-label="リポジトリの接続方式" class="select rounded-xl">
          {sources.map(({ provider, auth }) => (
            <option value={`${provider}:${auth}`}
              selected={provider === (selected?.provider ?? "github") && auth === (selected?.auth ?? "token")}>
              {provider === "gitlab" ? "GitLab" : "GitHub"} {auth === "oauth" ? "OAuth" : auth === "app" ? "App" : "Token"}
            </option>
          ))}
        </select>
        <input
          type="text"
          name="repo"
          list="repo-list"
          aria-label="リポジトリのパス"
          placeholder="group/project を検索または入力"
          value={current}
          class="input flex-1 input-glow rounded-xl text-sm font-mono"
          required
        />
        <datalist id="repo-list">
          {repos.map((r) => (
            <option value={r.fullName}>{`${r.provider} (${r.auth}) — ${r.description ?? r.fullName}`}</option>
          ))}
        </datalist>
        <button type="submit" class="btn btn-gradient rounded-xl gap-2">
          <i data-lucide="check" class="w-4 h-4" />
          <span>選択</span>
        </button>
      </form>}
      {canSelect && sources.length === 0 && (
        <a class="link text-sm" href="/admin">管理画面でリポジトリに接続する</a>
      )}
    </div>
  );
};
