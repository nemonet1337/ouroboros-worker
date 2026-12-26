import { GitHubApp } from "./auth/github-app";
import { RepositoryOAuth } from "./auth/repository-oauth";
import { GitLabProvider } from "./core/gitlab";
import { GitHubProvider, type RepositoryClient, type RepositoryVcs } from "./core/vcs";
import { AuthService } from "./auth/service";
import { Logger } from "./core/logger";
import { defaultHealingConfig } from "./config/healing.config";
import type { DbAdapter } from "./db/adapter";
import type { AiProvider } from "./ai/types";
import type { VcsProvider } from "./core/vcs";
import type { HealingRunner, CodeRunner } from "./core/runner";
import type { HealingConfig } from "./config/healing.config";
import type { AppConfig, CloudflareBindings } from "./env";
import { configFromBindings } from "./env";
import { MemoryRateLimiter } from "./core/ratelimit";
import { RqliteAdapter } from "./db/rqlite";
import { LlmGateway } from "./ai/gateway";
import { handleGuiEvents } from "./core/gui-events";
import type { GuiEvent } from "./core/events";
import { DeliveryQueue } from "./core/delivery";
import { UsageAccumulator } from "./core/usage";
import { SettingsRepository } from "./db/repositories";
import { getSelectedRepo, type SelectedRepo } from "./config/settings.keys";
import { RepoRunner } from "./healing/repo.runner";

/** �N���^�[�Q�b�g�B/version �� /models ���񍐂���B */
export type DeployTarget = "node" | "cloudflare";

/**
 * The full set of platform adapters an Ouroboros deployment wires up.
 * Node �� EventDispatcher �o�R�� in-process �����z���ACloudflare ��
 * Queue �o�C���f�B���O�ւ� send �� `emit` �ɕ������߂�B
 */
export interface Ports {
  ai: AiProvider;
  vcs: VcsProvider;
  db: DbAdapter;
  /** GUI �N�_�C�x���g�̓����iNode: ���� dispatch / Cloudflare: CF Queues�j�B */
  emit(event: GuiEvent): Promise<void>;
  /** RepoRunner �� HealingRunner �� CodeRunner ������������i����C���X�^���X�j�B */
  runner: HealingRunner & CodeRunner;
  rateLimiter: MemoryRateLimiter;
}

export interface WorkerContext {
  ports: Ports;
  config: HealingConfig;
  auth: AuthService;
  logger: Logger;
  /**
   * OURO_REGISTRATION_ENABLED �ɂ��㏑���B���ݒ�ifalse�j�Ȃ� DB �ݒ�ɏ]��
   */
  registrationEnabled?: boolean;
  githubTokenSet: boolean;
  githubAppRepo?: string;
  /** Node / Cloudflare �̂ǂ���őg�ݗ��Ă�ꂽ���B */
  deployTarget: DeployTarget;
  /** ���̃R���e�L�X�g������ AI �g�[�N�����v�B */
  usage: UsageAccumulator;
  /** �N�������iversion �\���p�j�B */
  startedAt: string;
  /** ���݂̑Ώۃ��|�W�g���isettings.selected_repo �D��ŉ����ς݁j�B */
  currentRepo: SelectedRepo;
  repositoryOAuth?: RepositoryOAuth;
  repositoryClient?: RepositoryClient;
  withRepository?: (job?: boolean) => Promise<WorkerContext>;
  /** �v���Z�X��~���ɕ��� */
  close(): Promise<void>;
}

/**
 * Node / Cloudflare ���ʂ� AI �Q�[�g�E�F�C�B�L�[�� config�iNode �� `.env`�A
 * Cloudflare �� env �o�C���f�B���O�� secret�j����ǂށB
 */
export function createLlmGateway(config: AppConfig, usage: UsageAccumulator): LlmGateway {
  return new LlmGateway({
    apiKey: config.apiKey,
    apiEndpoint: config.apiEndpoint,
    apiBaseUrl: config.apiBaseUrl,
    decisionModelKey: config.decisionModelKey,
    openaiKey: config.openaiKey,
    anthropicKey: config.anthropicKey,
    xaiKey: config.xaiKey,
    openrouterKey: config.openrouterKey,
    layaKey: config.layaKey,
    onUsage: (event) => usage.record(event),
  });
}

/** �Ώۃ��|�W�g���̉�����: settings.selected_repo �� GITHUB_TOKEN �������o�B */
async function resolveCurrentRepo(
  db: DbAdapter,
  githubToken: string
): Promise<SelectedRepo> {
  const selected = await getSelectedRepo(new SettingsRepository(db)).catch(() => null);
  const resolved =
    selected ?? (githubToken ? await GitHubProvider.resolveRepoFromToken(githubToken) : null);
  return resolved ?? { owner: "", repo: "" };
}

/**
 * Node / Cloudflare ���ʂ� WorkerContext �g�ݗ��āB
 * Adapter�idb / emit / rateLimiter / ai / vcs�j�̓^�[�Q�b�g�ʂ� build* �֐���
 * �������Ē�������Bvcs �� RepoRunner ����̂� GitHubProvider ��v������̂�
 * ���̌^�Ŏ󂯂�i���^�[�Q�b�g�œ�����������L����j�B
 */
export function assemble(opts: {
  db: DbAdapter;
  emit: (event: GuiEvent) => Promise<void>;
  rateLimiter: MemoryRateLimiter;
  ai: AiProvider;
  usage: UsageAccumulator;
  config: AppConfig;
  deployTarget: DeployTarget;
  currentRepo: SelectedRepo;
  /** �V���b�g�_�E���O�ɃC�x���g�z���� drain ����iNode �� EventDispatcher �p�j�B */
  closeEvents?: () => Promise<void>;
}): WorkerContext {
  const { db, emit, rateLimiter, ai, usage, config, deployTarget, currentRepo, closeEvents } = opts;

  const logger = new Logger({ minLevel: "info" });
  const auth = new AuthService(db);
  const app = config.githubApp && new GitHubApp(config.githubApp);
  const repositoryOAuth = new RepositoryOAuth(db, config.oauth);
  const repositoryClient: RepositoryClient = (repo) => {
    const provider = repo.provider ?? "github";
    const credentials = {
      accessToken: () => repositoryOAuth.accessToken(provider),
      rejected: (token: string) => repositoryOAuth.invalidate(provider, token),
    };
    if (provider === "gitlab") return new GitLabProvider(repo.owner, repo.repo, credentials);
    return new GitHubProvider({
      owner: repo.owner, repo: repo.repo, token: repo.auth === "oauth" ? credentials :
        repo.auth === "app" ? app?.credentials(`${repo.owner}/${repo.repo}`) ?? "" : config.githubToken,
    });
  };

  function scope(repo: SelectedRepo, repository: RepositoryVcs, gateway = ai) {
    const healingConfig: HealingConfig = {
      ...defaultHealingConfig,
      vcs: { ...defaultHealingConfig.vcs, ...repo, baseBranch: repo.defaultBranch || defaultHealingConfig.vcs.baseBranch },
    };
    const ports: Ports = {
      ai: gateway, vcs: repository, db, emit, runner: new RepoRunner(repository, gateway, db, repo), rateLimiter,
    };
    return { ports, config: healingConfig, currentRepo: repo };
  }

  const context: WorkerContext = {
    ...scope(currentRepo, repositoryClient(currentRepo)),
    auth,
    logger,
    registrationEnabled: config.registrationEnabled,
    githubTokenSet: !!config.githubToken,
    githubAppRepo: config.githubApp?.repository,
    deployTarget,
    usage,
    startedAt: config.startedAt,
    repositoryOAuth,
    repositoryClient,
    withRepository: async (job = false) => {
      const selected = await getSelectedRepo(new SettingsRepository(db)) ?? currentRepo;
      const meter = job ? new UsageAccumulator() : usage;
      const gateway = job ? createLlmGateway(config, meter) : ai;
      return { ...context, usage: meter, ...scope(selected, repositoryClient(selected), gateway) };
    },
    close: async () => {
      // Node �� EventDispatcher �� drain ���Ē�~�BCloudflare �� Queue ���z������B
      await closeEvents?.();
      rateLimiter.close();
      // SqliteAdapter �� DatabaseSync �����BD1 / rqlite �͐ڑ��Ǘ��s�v�B
      db.close?.();
    },
  };
  return context;
}

/** Node ��p�G���g���BDB �h���C�o�[�ɉ����� Adapter ��g�ݗ��Ă�B */
export async function buildContext(config: AppConfig): Promise<WorkerContext> {
  let db: DbAdapter;
  if (config.dbDriver === "rqlite") {
    // SQLite ��ʃR���e�i�� rqlite �œ������\���iDocker �� DB �T�[�r�X�j
    db = new RqliteAdapter({ url: config.rqliteUrl });
  } else {
    // node:sqlite �� Workers �ɖ������� Cloudflare �o���h���֓���Ȃ��悤���I import ����B
    const { SqliteAdapter } = await import("./db/sqlite");
    db = new SqliteAdapter(config.dbPath);
  }
  // �}�C�O���[�V������ node:fs ���g������ Cloudflare �o���h���֓���Ȃ��悤
  // ���I import ����iwrangler ���� `wrangler d1 migrations apply` ���S���j�B
  const { runMigrations } = await import("./db/migrate");
  await runMigrations(db);

  const usage = new UsageAccumulator();
  const ai = createLlmGateway(config, usage);

  // �L���[�͓��� context ���g���񂷁iassemble �̃X�R�[�v�O�Ɏ����o���Ȃ��̂�
  // �ォ�� assign ����z���_����ĎQ�Ƃ���j
  const ctxHolder: { ctx?: WorkerContext } = {};
  const dispatcher = new DeliveryQueue(db, (event, attempt) =>
    handleGuiEvents([event], ctxHolder.ctx!, attempt));
  const emit = (event: GuiEvent): Promise<void> => dispatcher.send(event);
  const rateLimiter = new MemoryRateLimiter();

  const currentRepo = await resolveCurrentRepo(db, config.githubToken);


  const wctx = assemble({
    db,
    emit,
    rateLimiter,
    ai,
    usage,
    config,
    deployTarget: "node",
    currentRepo,
    closeEvents: async () => {
      await dispatcher.stop();
    },
  });
  ctxHolder.ctx = wctx;
  dispatcher.start();
  return wctx;
}

/**
 * Cloudflare ��p�G���g���BD1Adapter + MemoryRateLimiter ��g�ݗ��Ă�B
 * �}�C�O���[�V������ `wrangler d1 migrations apply` ���K�p�ς݂̑O��Ȃ̂�
 * runMigrations() �͌Ă΂Ȃ��i0013 �� ALTER TABLE �͔�p���œ�d�K�p�Ŏ��s����j�B
 */
export async function buildContextFromBindings(env: CloudflareBindings): Promise<WorkerContext> {
  const { D1Adapter } = await import("./db/d1");
  const db = new D1Adapter(env.DB);
  const rateLimiter = new MemoryRateLimiter();

  const config = configFromBindings(env);
  const usage = new UsageAccumulator();
  const ai = createLlmGateway(config, usage);

  const currentRepo = await resolveCurrentRepo(db, config.githubToken);


  return assemble({
    db,
    emit: async (event: GuiEvent) => {
      await env.GUI_EVENTS.send(event);
    },
    rateLimiter,
    ai,
    usage,
    config,
    deployTarget: "cloudflare",
    currentRepo,
  });
}
