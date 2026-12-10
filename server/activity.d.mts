// The legacy activity module is not typechecked directly. This edge exposes what the typed
// held-delivery and domain modules use.
import type { Sql } from './sql-types.mjs';

export interface ActivityInput {
  kind: 'dm' | 'mention' | 'request';
  id: string;
  created: string;
  recipient?: string;
  mentionRecipients?: string[];
}

export function enqueueActivity(sql: Sql, input: ActivityInput): number | Promise<number>;
