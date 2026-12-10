import { ApiError } from './api-error.mjs';
import { isBot } from './actors.mjs';

/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {{ id: string, owner_id: string, label: string }} BotKeyRow
 * @typedef {object} BotScope
 * @property {(actor: string) => BotKeyRow | undefined} lookup
 * @property {(actor: string) => void} require
 */

/**
 * @param {string[]} actors
 * @returns {string[]}
 */
const botIds = (actors) => [...new Set(actors.filter(isBot).map((actor) => actor.slice(4)))].sort();

// Serialize every mutation that can meet a revocation on the bot key it is about to use. The rows stay
// locked until the caller's transaction ends. Sorted unique IDs give all callers one lock order.
/**
 * @param {Sql} sql
 * @param {string[]} actors
 * @returns {Promise<BotScope>}
 */
export async function lockBots(sql, actors) {
  /** @type {Map<string, BotKeyRow>} */
  const found = new Map();
  for (const id of botIds(actors)) {
    const [row] = /** @type {BotKeyRow[]} */ (
      await sql.lock('SELECT id,owner_id,label FROM kd_bot_keys WHERE id = :id', { id })
    );
    if (row) found.set('bot:' + id, row);
  }
  return {
    lookup: (actor) => found.get(actor),
    require(actor) {
      if (isBot(actor) && !found.has(actor)) throw new ApiError(404, 'Bot unavailable');
    },
  };
}
