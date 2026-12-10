import { ApiError } from './api-error.mjs';
import { enqueueActivity } from './activity.mjs';
import { isBot } from './actors.mjs';
import { isDuplicate } from './db.mjs';
import { retireUploads } from './file-deletions.mjs';

/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {{ sender: string, recipient: string, total: number | string }} HeldCountRow
 * @typedef {{ id: string, recipient: string }} HeldMessageRow
 * @typedef {{ id: string }} HeldIdRow
 * @typedef {{ created: string, heldAt: string | null }} StoredMessage
 */

// A sender can leave this many DMs for someone who has not accepted its friend request yet.
export const heldMessageLimit = 3;

// SQL condition for DMs a recipient may see: never one still held for them. `actor` is a bind
// expression such as ':actor'.
/**
 * @param {string} [actor]
 * @returns {string}
 */
export const dmRecipientVisible = (actor = ':actor') => `(recipient = ${actor} AND held_at IS NULL)`;

// SQL condition for DMs the actor may read. Senders see their own held messages; recipients do not.
/**
 * @param {string} [actor]
 * @returns {string}
 */
export const dmVisible = (actor = ':actor') => `(sender = ${actor} OR ${dmRecipientVisible(actor)})`;

// Held DMs per conversation partner. Both directions are counted, so either side can see the tally.
/**
 * @param {Sql} sql
 * @param {string} actor
 * @returns {Promise<Map<string, number>>}
 */
export async function count(sql, actor) {
  const rows = /** @type {HeldCountRow[]} */ (
    await sql.all(
      `SELECT sender,recipient,COUNT(*) AS total FROM kd_direct_messages
    WHERE held_at IS NOT NULL AND (sender = :actor OR recipient = :actor) GROUP BY sender,recipient`,
      { actor },
    )
  );
  /** @type {Map<string, number>} */
  const held = new Map();
  for (const { sender, recipient, total } of rows) {
    const other = sender === actor ? recipient : sender;
    held.set(other, (held.get(other) ?? 0) + Number(total));
  }
  return held;
}

// A sender waiting for a friend request cannot leave more than the limit.
/**
 * @param {Sql} sql
 * @param {string} actor
 * @param {string} recipient
 * @returns {Promise<void>}
 */
async function requireRoom(sql, actor, recipient) {
  const [{ total }] = /** @type {{ total: number | string }[]} */ (
    await sql.all(
      `SELECT COUNT(*) AS total FROM kd_direct_messages
    WHERE sender = :actor AND recipient = :recipient AND held_at IS NOT NULL`,
      { actor, recipient },
    )
  );
  if (Number(total) >= heldMessageLimit) {
    throw new ApiError(429, 'Wait until the recipient accepts your friend request', 'friend_request_pending');
  }
}

// Store one DM, held for the recipient until the sender reaches them. Holding also enforces the cap.
// Undefined means the ID was already inserted; the caller reads that message back instead.
/**
 * @param {Sql} sql
 * @param {{ id: string, sender: string, recipient: string, body: string, delivered: boolean }} input
 * @returns {Promise<StoredMessage | undefined>}
 */
export async function store(sql, { id, sender, recipient, body, delivered }) {
  if (!delivered) await requireRoom(sql, sender, recipient);
  const created = new Date().toISOString();
  const heldAt = delivered ? null : created;
  try {
    await sql.run(
      `INSERT INTO kd_direct_messages (id,sender,recipient,body,created_at,held_at)
    VALUES (:id,:sender,:recipient,:body,:created,:heldAt)`,
      { id, sender, recipient, body: body || ' ', created, heldAt },
    );
  } catch (error) {
    if (isDuplicate(error)) return;
    throw error;
  }
  return { created, heldAt };
}

// Deliver every held DM between two parties that just became friends.
/**
 * @param {Sql} sql
 * @param {string} a
 * @param {string} b
 * @param {string} created
 * @returns {Promise<void>}
 */
export async function release(sql, a, b, created) {
  const between = '((sender = :a AND recipient = :b) OR (sender = :b AND recipient = :a)) AND held_at IS NOT NULL';
  const held = /** @type {HeldMessageRow[]} */ (
    await sql.all(
      `SELECT id,recipient FROM kd_direct_messages
    WHERE ${between} ORDER BY created_at,id`,
      { a, b },
    )
  );
  if (!held.length) return;
  await sql.run(`UPDATE kd_direct_messages SET held_at = NULL WHERE ${between}`, { a, b });
  for (const { id, recipient } of held) {
    if (isBot(recipient)) await enqueueActivity(sql, { kind: 'dm', id, created, recipient: recipient.slice(4) });
  }
}

// Delete what one party left for another after the request is declined or cancelled.
/**
 * @param {Sql} sql
 * @param {string} from
 * @param {string} to
 * @returns {Promise<void>}
 */
export async function discard(sql, from, to) {
  const held = /** @type {HeldIdRow[]} */ (
    await sql.all(
      'SELECT id FROM kd_direct_messages WHERE sender = :from AND recipient = :to AND held_at IS NOT NULL',
      { from, to },
    )
  );
  /** @type {string[]} */
  const files = [];
  for (const { id } of held) {
    const rows = /** @type {{ file_id: string }[]} */ (await sql.all(
      "SELECT file_id FROM kd_item_attachments WHERE item_kind = 'dm' AND item_id = :id AND file_id IS NOT NULL",
      { id },
    ));
    files.push(...rows.map(({ file_id: file }) => file));
    await sql.run("DELETE FROM kd_item_attachments WHERE item_kind = 'dm' AND item_id = :id", { id });
  }
  await sql.run('DELETE FROM kd_direct_messages WHERE sender = :from AND recipient = :to AND held_at IS NOT NULL', {
    from,
    to,
  });
  await retireUploads(sql, files);
}
