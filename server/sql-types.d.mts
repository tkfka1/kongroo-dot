// Type-only contracts for the small database helpers that run next to the large legacy modules.
// The runtime implementations stay in their .mjs files.

export type SqlValue = string | number | boolean | null | undefined | Buffer | Date;

export type SqlParams = Record<string, SqlValue>;

export interface SqlRow {
  [key: string]: unknown;
}

export interface Sql {
  all(query: string, params?: SqlParams): Promise<SqlRow[]>;
  // Reads rows under a write lock using FOR UPDATE.
  lock(query: string, params?: SqlParams): Promise<SqlRow[]>;
  run(query: string, params?: SqlParams): Promise<number>;
  limit(size: number): string;
  afterCommit?(callback: () => void): void;
}

export interface Database {
  transaction<T>(fn: (sql: Sql) => T | Promise<T>): Promise<T>;
  close?(): Promise<void> | void;
}
