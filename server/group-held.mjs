import { ApiError } from './api-error.mjs';

/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {{ invited_by: string, actor_id: string, total: number | string }} HeldCountRow
 */

export const groupMemberLimit = 20;

// Lock an existing group row so membership edits for that group serialize before they read or change members.
/**
 * @param {Sql} sql
 * @param {string} group
 * @returns {Promise<void>}
 */
export async function lockGroup(sql, group) {
  await sql.lock('SELECT id FROM kd_dm_groups WHERE id = :group', { group });
}

// SQL condition over a membership alias: this actor is an active member of that row's group.
/**
 * @param {string} [actor]
 * @param {string} [member]
 * @returns {string}
 */
export const groupMemberActive = (actor = ':actor', member = 'm') =>
  `${member}.actor_id = ${actor} AND ${member}.state = 'active'`;

// SQL condition over kd_dm_group_messages m: the actor is an active member of the message's group.
/**
 * @param {string} [actor]
 * @returns {string}
 */
export const groupMessageVisible = (actor = ':actor') =>
  `EXISTS (SELECT 1 FROM kd_dm_group_members gm
    WHERE gm.group_id = m.group_id AND ${groupMemberActive(actor, 'gm')})`;

// Held group invitations per inviter or invitee.
/**
 * @param {Sql} sql
 * @param {string} actor
 * @returns {Promise<Map<string, number>>}
 */
export async function count(sql, actor) {
  const rows = /** @type {HeldCountRow[]} */ (
    await sql.all(
      `SELECT invited_by,actor_id,COUNT(*) AS total FROM kd_dm_group_members
    WHERE state = 'held' AND (invited_by = :actor OR actor_id = :actor) GROUP BY invited_by,actor_id`,
      { actor },
    )
  );
  /** @type {Map<string, number>} */
  const held = new Map();
  for (const { invited_by: invitedBy, actor_id: member, total } of rows) {
    const other = invitedBy === actor ? member : invitedBy;
    held.set(other, (held.get(other) ?? 0) + Number(total));
  }
  return held;
}

// Pending or active membership for one actor, checked before an invitation.
/**
 * @param {Sql} sql
 * @param {string} group
 * @param {string} actor
 * @returns {Promise<string | undefined>}
 */
async function memberState(sql, group, actor) {
  const [row] = /** @type {{ state: string }[]} */ (
    await sql.all('SELECT state FROM kd_dm_group_members WHERE group_id = :group AND actor_id = :actor', {
      group,
      actor,
    })
  );
  return row?.state;
}

// Add a member or hold the invitation until the inviter reaches the invitee. Existing memberships keep
// their state without another reach. Capacity counts held invitations too, so nobody can bypass the
// limit while waiting for a friend request. Competing edits serialize on the group row.
/**
 * @param {Sql} sql
 * @param {{ group: string, actor: string, invitedBy: string, created: string,
 *   validate: () => void | Promise<void>, reach: () => boolean | Promise<boolean> }} input
 * @returns {Promise<string>}
 */
export async function addMember(sql, { group, actor, invitedBy, created, validate, reach }) {
  if (actor === invitedBy) return 'active';
  const existing = await memberState(sql, group, actor);
  if (existing) return existing;
  await validate();
  const [{ total }] = /** @type {{ total: number | string }[]} */ (
    await sql.all('SELECT COUNT(*) AS total FROM kd_dm_group_members WHERE group_id = :group', { group })
  );
  if (Number(total) >= groupMemberLimit) {
    throw new ApiError(409, `A group can have up to ${groupMemberLimit} members`, 'group_full');
  }
  const state = (await reach()) ? 'active' : 'held';
  await sql.run(
    `INSERT INTO kd_dm_group_members (group_id,actor_id,invited_by,state,notify,joined_at)
    VALUES (:group,:actor,:invitedBy,:state,'mention',:created)`,
    { group, actor, invitedBy, state, created },
  );
  return state;
}

// Turn held invitations into memberships. joined_at stays at acceptance time, so older messages are
// readable but do not arrive as a backlog of unread notifications.
/**
 * @param {Sql} sql
 * @param {string} a
 * @param {string} b
 * @param {string} created
 * @returns {Promise<void>}
 */
export async function release(sql, a, b, created) {
  await sql.run(
    `UPDATE kd_dm_group_members SET state = 'active', joined_at = :created
    WHERE state = 'held' AND ((actor_id = :a AND invited_by = :b) OR (actor_id = :b AND invited_by = :a))`,
    { a, b, created },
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
  await sql.run("DELETE FROM kd_dm_group_members WHERE state = 'held' AND invited_by = :from AND actor_id = :to", {
    from,
    to,
  });
}
