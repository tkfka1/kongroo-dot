// The legacy events module is not typechecked directly. This edge exposes the event outbox helpers.
import type { Sql } from './sql-types.mjs';

export interface RecordedEvent {
  type: string;
  key: string;
  audience: string[];
  data?: Record<string, unknown>;
}

export function recordEvent(sql: Sql, event: RecordedEvent): number | Promise<number>;
export function pairKey(prefix: string, first: string, second: string): string;
