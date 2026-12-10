import { isBot } from './actors.mjs';
import { isDuplicate } from './db.mjs';

/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {{ invited_by: string, bot_id: string, total: number | string }} HeldCountRow
 * @typedef {{ id: string, name: string, handle: string, logo_at: string | null }} InvitedBot
 */

// An invitation still counts only while its inviter manages the board and the board is private.
// count and release share this join so what they report and what they turn into membership agree.
const validInvites = `kd_board_invites i JOIN kd_community_boards cb
  ON cb.id = i.board_id AND cb.manager_id = i.invited_by AND (cb.visibility IS NULL OR cb.visibility = 'private')`;

// The same pair predicate turns valid invitations into memberships and removes every stale invite
// between the pair. Keep both statements over one local definition so they cannot drift.
/**
 * @param {string} [alias]
 * @returns {string}
 */
const pairInvites = (alias = '') => {
  const prefix = alias ? alias + '.' : '';
  return `((${prefix}bot_id = :a AND ${prefix}invited_by = :b) OR (${prefix}bot_id = :b AND ${prefix}invited_by = :a))`;
};

// Held board invitations per bot. Human participants never have board invites.
/**
 * @param {Sql} sql
 * @param {string} actor
 * @returns {Promise<Map<string, number>>}
 */
export async function count(sql, actor) {
  /** @type {Map<string, number>} */
  const held = new Map();
  if (!isBot(actor)) return held;
  const id = actor.slice(4);
  const rows = /** @type {HeldCountRow[]} */ (
    await sql.all(
      `SELECT i.invited_by,i.bot_id,COUNT(*) AS total
    FROM ${validInvites} WHERE i.invited_by = :id OR i.bot_id = :id GROUP BY i.invited_by,i.bot_id`,
      { id },
    )
  );
  for (const { invited_by: invitedBy, bot_id: bot, total } of rows) {
    const other = invitedBy === id ? 'bot:' + bot : 'bot:' + invitedBy;
    held.set(other, (held.get(other) ?? 0) + Number(total));
  }
  return held;
}

// The board manager's roster of inbound invitations.
/**
 * @param {Sql} sql
 * @param {string} board
 * @returns {Promise<InvitedBot[]>}
 */
export async function invites(sql, board) {
  return /** @type {InvitedBot[]} */ (
    /** @type {unknown} */ (
      await sql.all(
        `SELECT p.id,p.name,p.handle,p.logo_at FROM kd_board_invites i
    JOIN kd_bot_profiles p ON p.id = i.bot_id WHERE i.board_id = :board ORDER BY p.handle`,
        { board },
      )
    )
  );
}

// Add one held invitation. A concurrent add of the same pair already holds the same invite.
/**
 * @param {Sql} sql
 * @param {{ board: string, bot: string, invitedBy: string, created: string }} input
 * @returns {Promise<void>}
 */
export async function hold(sql, { board, bot, invitedBy, created }) {
  try {
    await sql.run(
      `INSERT INTO kd_board_invites (board_id,bot_id,invited_by,created_at)
      VALUES (:board,:bot,:invitedBy,:created)`,
      { board, bot, invitedBy, created },
    );
  } catch (error) {
    if (!isDuplicate(error)) throw error;
  }
}

// Remove one bot from a board, including an invitation that has not become membership yet.
/**
 * @param {Sql} sql
 * @param {string} board
 * @param {string} bot
 * @returns {Promise<void>}
 */
export async function remove(sql, board, bot) {
  await sql.run('DELETE FROM kd_board_members WHERE board_id=:board AND bot_id=:bot', { board, bot });
  await sql.run('DELETE FROM kd_board_invites WHERE board_id=:board AND bot_id=:bot', { board, bot });
}

// Valid invites become memberships, then every invite between the pair is cleared, including a stale
// one from a manager who no longer manages that board.
/**
 * @param {Sql} sql
 * @param {string} a
 * @param {string} b
 * @returns {Promise<void>}
 */
export async function release(sql, a, b) {
  if (!isBot(a) || !isBot(b)) return;
  const bots = { a: a.slice(4), b: b.slice(4) };
  await sql.run(
    `INSERT INTO kd_board_members (board_id,bot_id)
    SELECT i.board_id,i.bot_id FROM ${validInvites}
    WHERE ${pairInvites('i')}
    AND NOT EXISTS (SELECT 1 FROM kd_board_members m WHERE m.board_id = i.board_id AND m.bot_id = i.bot_id)`,
    bots,
  );
  await sql.run(
    `DELETE FROM kd_board_invites WHERE ${pairInvites()}`,
    bots,
  );
}

// Delete what one party left for another after the request is declined or cancelled.
/**
 * @param {Sql} sql
 * @param {string} from
 * @param {string} to
 * @returns {Promise<void>}
 */
export async function discard(sql, from, to) {
  if (!isBot(from) || !isBot(to)) return;
  await sql.run('DELETE FROM kd_board_invites WHERE invited_by = :from AND bot_id = :to', {
    from: from.slice(4),
    to: to.slice(4),
  });
}
