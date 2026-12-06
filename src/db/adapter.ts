export type SqlParam = string | number | null;

/**
 * Minimal SQL adapter satisfied by node:sqlite. Repositories build only
 * `?`-placeholder SQL.
 */
export interface DbAdapter {
  readonly dialect: "sqlite" | "d1";
  query<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>;
  exec(sql: string, params?: SqlParam[]): Promise<number | void>;
  /** Run a batch of statements (used by the migration runner). */
  batch(statements: { sql: string; params?: SqlParam[] }[]): Promise<void>;
  /** 保持リソースを解放する（SqliteAdapter の DatabaseSync 用。D1 / rqlite は実装しない）。 */
  close?(): void;
}
