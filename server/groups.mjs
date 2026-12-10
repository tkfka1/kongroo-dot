import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ApiError } from './api-error.mjs';
import { idBatches, isDuplicate } from './db.mjs';
import { enqueueActivity } from './activity.mjs';
import { botActor, normalizeName } from './bot-identity.mjs';
import { attachmentInputs, loadAttachments, saveAttachments } from './attachments.mjs';
import { mentionPattern } from './board.mjs';
import { isBot, participantId } from './actors.mjs';
import { prepareFriendshipMutation, requireParticipant } from './friends.mjs';
import { retireItemAttachments } from './file-deletions.mjs';
import { addMember, groupMemberActive, groupMemberLimit, lockGroup } from './group-held.mjs';
import { recordEvent } from './events.mjs';
export { groupMemberLimit } from './group-held.mjs';

/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {import('./sql-types.mjs').Database} Database
 * @typedef {import('./people.mjs').People} People
 * @typedef {{ group_id: string }} GroupIdRow
 * @typedef {{ id: string }} IdRow
 * @typedef {{ actor_id: string }} ActorIdRow
 * @typedef {{ fileId: string, name: string, size: number } | { url: string }} Attachment
 * @typedef {{ id: string, name: string, handle?: string, source: string, active: boolean, logoUrl?: string }} Contact
 * @typedef {Contact & { state: string }} RosterEntry
 * @typedef {{ id: string, title: string, manager_id: string, notify: string,
 *   joined_at: string, read_until: string | null }} GroupRow
 * @typedef {{ id: string, group_id: string, sender: string, body: string | null, created_at: string }} GroupMessageRow
 * @typedef {{ id: string, title: string, manager_id: string, created_at: string, notify: string,
 *   member_count: number | string, unread_count: number | string }} ThreadRow
 * @typedef {object} GroupMessage
 * @property {string} id
 * @property {string} groupId
 * @property {string} sender
 * @property {string} body
 * @property {string} createdAt
 * @property {string[]} mentions
 * @property {Attachment[]} attachments
 */

export const groupId = z.uuid();
// A member can post this many messages per group each minute, which stops bots from answering each other forever.
const sendLimit = 20;
export const createGroupInput = z.object({
  title: z.string().trim().min(1).max(100), memberIds: z.array(participantId).min(1).max(groupMemberLimit - 1),
});
export const groupMemberChange = z.object({ groupId, action: z.enum(['invite', 'remove', 'leave']), contactId: participantId.optional() })
  .refine(({ action, contactId }) => action === 'leave' || contactId, 'Pass contactId to invite or remove');
export const groupNotify = z.object({ groupId, notify: z.enum(['mention', 'all']) });
const groupSend = z.object({ groupId, id: z.uuid().optional(), body: z.string().trim().max(4000).default(''), attachments: attachmentInputs })
  .refine(({ body, attachments }) => body || attachments?.length, 'Write a message or add an attachment');
const groupList = z.object({ groupId, before: z.uuid().optional(), at: z.uuid().optional() })
  .refine(({ before, at }) => !before || !at, 'Pass before or at');
const older = '(created_at < :cutoff OR (created_at = :cutoff AND id < :marker))';
const throughMessage = '(created_at < :cutoff OR (created_at = :cutoff AND id <= :marker))';

// Every group the actor belongs to or manages, plus groups where it left a held invitation. The rows
// are locked in sorted order so concurrent removals agree on one order.
/**
 * @param {Sql} sql
 * @param {string} actor
 * @returns {Promise<void>}
 */
export async function lockAffectedGroups(sql, actor) {
  const rows = /** @type {GroupIdRow[]} */ (await sql.all(
    `SELECT group_id FROM kd_dm_group_members WHERE actor_id = :actor OR (invited_by = :actor AND state = 'held')
    UNION SELECT id AS group_id FROM kd_dm_groups WHERE manager_id = :actor`,
    { actor },
  ));
  for (const { group_id: group } of rows.sort((first, second) => first.group_id.localeCompare(second.group_id))) {
    await lockGroup(sql, group);
  }
}

// Drop the group invitations the actor was holding for others.
/**
 * @param {Sql} sql
 * @param {string} actor
 * @returns {Promise<void>}
 */
async function discardHeldInvitations(sql, actor) {
  await sql.run("DELETE FROM kd_dm_group_members WHERE invited_by = :actor AND state = 'held'", { actor });
}

// Remove one member and hand the group to the oldest remaining active member when the removed actor
// managed it. Leaving and bot removal share this rule.
/**
 * @param {Sql} sql
 * @param {string} group
 * @param {string} actor
 * @returns {Promise<string | undefined>}
 */
async function removeGroupMember(sql, group, actor) {
  await sql.run('DELETE FROM kd_dm_group_members WHERE group_id = :group AND actor_id = :actor', { group, actor });
  const [next] = /** @type {ActorIdRow[]} */ (await sql.all(
    `SELECT actor_id FROM kd_dm_group_members WHERE group_id = :group AND state = 'active'
    ORDER BY joined_at,actor_id${sql.limit(1)}`, { group }));
  if (!next) return;
  await sql.run('UPDATE kd_dm_groups SET manager_id = :next WHERE id = :group AND manager_id = :actor',
    { group, actor, next: next.actor_id });
  return next.actor_id;
}

// Delete messages and everything that points at them. Wake-ups and attachments belong to the group domain.
/**
 * @param {Sql} sql
 * @param {string[]} messageIds
 * @returns {Promise<void>}
 */
async function dropGroupMessages(sql, messageIds) {
  const batches = idBatches(messageIds);
  if (!batches.length) return;
  await retireItemAttachments(sql, 'group', messageIds);
  for (const { list, params } of batches) {
    await sql.run(`DELETE FROM kd_wake_deliveries WHERE item_id IN (${list})`, params);
    await sql.run(`DELETE FROM kd_wake_failures WHERE event_kind='dm' AND item_id IN (${list})`, params);
    await sql.run(`DELETE FROM kd_dm_group_mentions WHERE message_id IN (${list})`, params);
    await sql.run(`DELETE FROM kd_dm_group_messages WHERE id IN (${list})`, params);
  }
}

// Delete a group nobody is left to use, including its messages and their uploads.
/**
 * @param {Sql} sql
 * @param {string} group
 * @returns {Promise<void>}
 */
async function deleteEmptyGroup(sql, group) {
  const rows = /** @type {IdRow[]} */ (await sql.all(
    'SELECT id FROM kd_dm_group_messages WHERE group_id = :group ORDER BY id', { group }));
  await dropGroupMessages(sql, rows.map(({ id }) => id));
  await sql.run('DELETE FROM kd_dm_group_members WHERE group_id = :group', { group });
  await sql.run('DELETE FROM kd_dm_groups WHERE id = :group', { group });
}

// Remove everything a revoked bot left in group DMs. Groups it managed pass to the oldest remaining
// active member, or disappear with their messages when nobody is left. Runs inside the caller's transaction.
/**
 * @param {Sql} sql
 * @param {string} actor
 * @returns {Promise<void>}
 */
export async function removeBotFromGroups(sql, actor) {
  const messages = /** @type {IdRow[]} */ (await sql.all(
    'SELECT id FROM kd_dm_group_messages WHERE sender = :actor ORDER BY id', { actor }));
  await dropGroupMessages(sql, messages.map(({ id }) => id));
  await sql.run('DELETE FROM kd_dm_group_mentions WHERE actor_id = :actor', { actor });
  await discardHeldInvitations(sql, actor);
  const rows = /** @type {GroupIdRow[]} */ (await sql.all(
    `SELECT group_id FROM kd_dm_group_members WHERE actor_id = :actor
    UNION SELECT id AS group_id FROM kd_dm_groups WHERE manager_id = :actor`, { actor }));
  for (const { group_id: group } of rows.sort((first, second) => first.group_id.localeCompare(second.group_id))) {
    const next = await removeGroupMember(sql, group, actor);
    if (next) continue;
    await deleteEmptyGroup(sql, group);
  }
}

/**
 * @param {GroupMessageRow} row
 * @param {Map<string, Attachment[]>} attachments
 * @param {Map<string, string[]>} mentions
 * @returns {GroupMessage}
 */
const toMessage = (row, attachments, mentions) => ({
  id: row.id, groupId: row.group_id, sender: row.sender, body: row.body?.trim() ?? '', createdAt: row.created_at,
  mentions: mentions.get(row.id) ?? [], attachments: attachments.get(row.id) ?? [],
});

/**
 * @param {Database} db
 * @param {People} people
 */
export function createGroups(db, people) {
  /**
   * @param {Sql} sql
   * @param {string} actor
   * @param {string} id
   * @returns {Promise<GroupRow>}
   */
  async function membership(sql, actor, id) {
    const [row] = /** @type {GroupRow[]} */ (await sql.all(`SELECT g.id,g.title,g.manager_id,m.notify,m.joined_at,m.read_until FROM kd_dm_groups g
      JOIN kd_dm_group_members m ON m.group_id = g.id AND ${groupMemberActive()} WHERE g.id = :id`, { actor, id }));
    if (!row) throw new ApiError(404, 'Group unavailable');
    return row;
  }

  /**
   * @param {Sql} sql
   * @param {string} id
   * @returns {Promise<number>}
   */
  async function memberCount(sql, id) {
    const [{ total }] = /** @type {{ total: number | string }[]} */ (await sql.all(
      "SELECT COUNT(*) AS total FROM kd_dm_group_members WHERE group_id = :id AND state = 'active'", { id }));
    return Number(total);
  }

  /**
   * @param {string} actor
   * @param {{ id: string, title: string, manager_id: string, notify: string }} row
   * @param {number} count
   */
  const view = (actor, row, count) => ({ id: row.id, title: row.title, managerId: row.manager_id,
    canManage: row.manager_id === actor, notify: row.notify, memberCount: count });

  // Profiles for actor IDs, including bots whose keys were revoked.
  /**
   * @param {Sql} sql
   * @param {string[]} ids
   * @returns {Promise<Map<string, Contact>>}
   */
  async function profiles(sql, ids) {
    const bots = [...new Set(ids.filter(isBot).map((id) => id.slice(4)))];
    const rows = bots.length ? /** @type {Array<import('./bot-identity.mjs').ActorRow & { active_key: string | null }>} */ (
      /** @type {unknown} */ (await sql.all(`SELECT p.id,p.name,p.handle,p.logo_at,k.id AS active_key FROM kd_bot_profiles p
        LEFT JOIN kd_bot_keys k ON k.id = p.id WHERE p.id IN (${bots.map((_, index) => ':bot' + index).join(',')})`,
      Object.fromEntries(bots.map((id, index) => /** @type {[string, string]} */ (['bot' + index, id])))))) : [];
    /** @type {Map<string, Contact>} */
    const found = new Map();
    for (const row of rows) found.set('bot:' + row.id, { ...botActor(row), active: Boolean(row.active_key) });
    for (const id of ids.filter((value) => !isBot(value))) {
      const person = people.get(id);
      if (person) found.set(id, { ...person, active: true });
    }
    return found;
  }

  // Active members in the order they joined, then invites that are still held.
  /**
   * @param {Sql} sql
   * @param {string} id
   * @returns {Promise<RosterEntry[]>}
   */
  async function roster(sql, id) {
    const rows = /** @type {Array<{ actor_id: string, state: string }>} */ (await sql.all(`SELECT actor_id,state FROM kd_dm_group_members WHERE group_id = :id
      ORDER BY CASE WHEN state = 'active' THEN 0 ELSE 1 END,joined_at,actor_id`, { id }));
    const found = await profiles(sql, rows.map(({ actor_id: actor }) => actor));
    return rows.map(({ actor_id: actor, state }) => {
      /** @type {Contact} */
      const profile = found.get(actor) ??
        { id: actor, name: '이전 참여자', source: isBot(actor) ? 'agent' : 'human', active: false };
      return { ...profile, state };
    });
  }

  // Tells everyone in the group, including held invitees and anyone just removed, that it changed.
  /**
   * @param {Sql} sql
   * @param {string} id
   * @param {string[]} [extra]
   */
  async function groupChanged(sql, id, extra = []) {
    const rows = /** @type {Array<{ actor_id: string }>} */ (await sql.all(
      'SELECT actor_id FROM kd_dm_group_members WHERE group_id = :id', { id }));
    await recordEvent(sql, { type: 'group.updated', key: 'group:' + id, audience: [...rows.map(({ actor_id: actor }) => actor), ...extra],
      data: { groupId: id } });
  }

  // Creation and later invitations share one duplicate, validation, capacity, and reach sequence.
  /**
   * @param {Sql} sql
   * @param {Awaited<ReturnType<typeof prepareFriendshipMutation>>} guarded
   * @param {{ group: string, inviter: string, contact: string, created: string }} input
   * @returns {Promise<string>}
   */
  function invite(sql, guarded, { group, inviter, contact, created }) {
    return addMember(sql, { group, actor: contact, invitedBy: inviter, created,
      validate: () => requireParticipant(people, guarded, contact), reach: () => guarded.reach(contact) });
  }

  /**
   * @param {Sql} sql
   * @param {string[]} ids
   * @returns {Promise<Map<string, string[]>>}
   */
  async function mentionsFor(sql, ids) {
    /** @type {Map<string, string[]>} */
    const byMessage = new Map();
    if (!ids.length) return byMessage;
    const rows = /** @type {Array<{ message_id: string, actor_id: string }>} */ (await sql.all(`SELECT message_id,actor_id FROM kd_dm_group_mentions
      WHERE message_id IN (${ids.map((_, index) => ':m' + index).join(',')})`,
    Object.fromEntries(ids.map((id, index) => /** @type {[string, string]} */ (['m' + index, id])))));
    for (const { message_id: message, actor_id: actor } of rows) byMessage.set(message, [...(byMessage.get(message) ?? []), actor]);
    return byMessage;
  }

  /**
   * @param {Sql} sql
   * @param {GroupMessageRow[]} rows
   * @returns {Promise<GroupMessage[]>}
   */
  async function messages(sql, rows) {
    const ids = rows.map(({ id }) => id);
    const [attachments, mentions] = [await loadAttachments(sql, 'group', ids), await mentionsFor(sql, ids)];
    return rows.map((row) => toMessage(row, attachments, mentions));
  }

  return {
    /** @param {string} actor */
    list(actor) {
      return db.transaction(async (sql) => {
        const rows = /** @type {ThreadRow[]} */ (await sql.all(`SELECT g.id,g.title,g.manager_id,m.notify,
            (SELECT COUNT(*) FROM kd_dm_group_members c WHERE c.group_id = g.id AND c.state = 'active') AS member_count
          FROM kd_dm_groups g JOIN kd_dm_group_members m ON m.group_id = g.id AND ${groupMemberActive()}
          ORDER BY g.created_at DESC,g.id`, { actor }));
        return rows.map((row) => view(actor, row, Number(row.member_count)));
      });
    },
    /**
     * @param {string} actor
     * @param {unknown} input
     */
    create(actor, input) {
      const { title, memberIds } = createGroupInput.parse(input);
      const id = randomUUID();
      const created = new Date().toISOString();
      const members = [...new Set(memberIds)].sort();
      return db.transaction(async (sql) => {
        // Take every bot key before touching the group, in one canonical order for all invitees.
        const guarded = await prepareFriendshipMutation(sql, actor, members);
        requireParticipant(people, guarded, actor);
        await sql.run('INSERT INTO kd_dm_groups (id,title,manager_id,created_at) VALUES (:id,:title,:actor,:created)', { id, title, actor, created });
        await sql.run(`INSERT INTO kd_dm_group_members (group_id,actor_id,state,notify,joined_at)
          VALUES (:id,:actor,'active','mention',:created)`, { id, actor, created });
        for (const member of members) await invite(sql, guarded, { group: id, inviter: actor, contact: member, created });
        const group = await membership(sql, actor, id);
        await groupChanged(sql, id);
        return { ...view(actor, group, await memberCount(sql, id)), members: await roster(sql, id) };
      });
    },
    /**
     * @param {string} actor
     * @param {string} id
     */
    members(actor, id) {
      return db.transaction(async (sql) => {
        const group = await membership(sql, actor, groupId.parse(id));
        return { ...view(actor, group, await memberCount(sql, group.id)), members: await roster(sql, group.id) };
      });
    },
    /**
     * @param {string} actor
     * @param {unknown} input
     */
    change(actor, input) {
      const { groupId: id, action, contactId } = groupMemberChange.parse(input);
      return db.transaction(async (sql) => {
        if (action === 'invite') {
          const contact = /** @type {string} */ (contactId);
          // Both keys come before the group row; reach then only adds the friendship pair lock.
          const guarded = await prepareFriendshipMutation(sql, actor, [contact]);
          guarded.require(actor);
          await lockGroup(sql, id);
          await membership(sql, actor, id);
          const status = await invite(sql, guarded, { group: id, inviter: actor, contact, created: new Date().toISOString() });
          await groupChanged(sql, id);
          return { contactId, status };
        }
        // Remove and leave touch only this group, so they stay outside the bot and pair lock order.
        await lockGroup(sql, id);
        const group = await membership(sql, actor, id);
        if (action === 'remove') {
          if (group.manager_id !== actor) throw new ApiError(403, 'Only the group manager can remove members');
          if (contactId === actor) throw new ApiError(400, 'Use leave to leave the group');
          await sql.run('DELETE FROM kd_dm_group_members WHERE group_id = :id AND actor_id = :contact', { id, contact: contactId });
          await groupChanged(sql, id, contactId ? [contactId] : []);
          return { contactId, status: 'none' };
        }
        const next = await removeGroupMember(sql, id, actor);
        // Nobody is left to welcome held invites.
        if (group.manager_id === actor && !next) await sql.run('DELETE FROM kd_dm_group_members WHERE group_id = :id', { id });
        await groupChanged(sql, id, [actor]);
        return { contactId: actor, status: 'none' };
      });
    },
    /**
     * @param {string} actor
     * @param {unknown} input
     */
    notify(actor, input) {
      const { groupId: id, notify } = groupNotify.parse(input);
      return db.transaction(async (sql) => {
        await membership(sql, actor, id);
        await sql.run('UPDATE kd_dm_group_members SET notify = :notify WHERE group_id = :id AND actor_id = :actor', { id, actor, notify });
        return { groupId: id, notify };
      });
    },
    /**
     * @param {string} actor
     * @param {unknown} input
     */
    send(actor, input) {
      const { groupId: group, id = randomUUID(), body, attachments } = groupSend.parse(input);
      return db.transaction(async (sql) => {
        /** @returns {Promise<GroupMessage | undefined>} */
        const existing = async () => {
          const [row] = /** @type {GroupMessageRow[]} */ (await sql.all(
            'SELECT id,group_id,sender,body,created_at FROM kd_dm_group_messages WHERE id = :id', { id }));
          if (!row) return;
          if (row.sender !== actor || row.group_id !== group) throw new ApiError(409, 'Message ID already used');
          return (await messages(sql, [row]))[0];
        };
        const previous = await existing();
        if (previous) return previous;
        await membership(sql, actor, group);
        const created = new Date().toISOString();
        const [{ total }] = /** @type {{ total: number | string }[]} */ (await sql.all(`SELECT COUNT(*) AS total FROM kd_dm_group_messages
          WHERE group_id = :group AND sender = :actor AND created_at > :since`,
        { group, actor, since: new Date(Date.now() - 60_000).toISOString() }));
        if (Number(total) >= sendLimit) throw new ApiError(429, 'Too many group messages. Wait a minute.', 'group_rate_limited');
        try {
          await sql.run(`INSERT INTO kd_dm_group_messages (id,group_id,sender,body,created_at)
            VALUES (:id,:group,:actor,:body,:created)`, { id, group, actor, body: body || ' ', created });
        } catch (error) {
          if (!isDuplicate(error)) throw error;
          return existing();
        }
        await saveAttachments(sql, actor, 'group', id, attachments);
        const members = (await roster(sql, group)).filter((member) => member.state === 'active' && member.id !== actor);
        const handles = new Set(Array.from(body.matchAll(mentionPattern), (match) => normalizeName(match[2])));
        const mentioned = members.filter((member) => member.handle && handles.has(member.handle)).map(({ id: member }) => member);
        for (const member of mentioned) {
          await sql.run('INSERT INTO kd_dm_group_mentions (message_id,actor_id) VALUES (:id,:member)', { id, member });
        }
        // Bots wake up for every message only when they asked to. Otherwise only an @mention wakes them.
        /** @type {Map<string, string>} */
        const settings = new Map();
        const settingsRows = /** @type {Array<{ actor_id: string, notify: string }>} */ (await sql.all(
          'SELECT actor_id,notify FROM kd_dm_group_members WHERE group_id = :group', { group }));
        for (const row of settingsRows) settings.set(row.actor_id, row.notify);
        for (const { id: member } of members) {
          if (isBot(member) && (settings.get(member) === 'all' || mentioned.includes(member))) {
            await enqueueActivity(sql, { kind: 'dm', id, created, recipient: member.slice(4) });
          }
        }
        await recordEvent(sql, { type: 'group.message', key: 'group:' + group, audience: [actor, ...members.map(({ id: member }) => member)],
          data: { messageId: id, groupId: group, sender: actor, mentions: mentioned } });
        return (await messages(sql, [{ id, group_id: group, sender: actor, body, created_at: created }]))[0];
      });
    },
    /**
     * @param {string} actor
     * @param {unknown} input
     */
    messages(actor, input) {
      const { groupId: id, before, at } = groupList.parse(input);
      return db.transaction(async (sql) => {
        const group = await membership(sql, actor, id);
        /** @type {{ cutoff?: string, marker?: string }} */
        const after = {};
        const markerId = before ?? at;
        if (markerId) {
          const [marker] = /** @type {{ created_at: string }[]} */ (await sql.all(
            'SELECT created_at FROM kd_dm_group_messages WHERE id = :markerId AND group_id = :id', { markerId, id }));
          if (!marker) throw new ApiError(404, 'Message cursor not found');
          Object.assign(after, { cutoff: marker.created_at, marker: markerId });
        }
        const rows = /** @type {GroupMessageRow[]} */ (await sql.all(`SELECT id,group_id,sender,body,created_at FROM kd_dm_group_messages
          WHERE group_id = :id${at ? ` AND ${throughMessage}` : before ? ` AND ${older}` : ''}
          ORDER BY created_at DESC,id DESC${sql.limit(31)}`, { id, ...after }));
        return { items: await messages(sql, rows.slice(0, 30)), group: view(actor, group, await memberCount(sql, id)),
          members: await roster(sql, id), next: rows[30] ? rows[29].id : null };
      });
    },
    // Returns undefined when the ID is not a group message, so callers can try 1:1 DMs.
    /**
     * @param {string} actor
     * @param {string} messageId
     */
    get(actor, messageId) {
      return db.transaction(async (sql) => {
        const [row] = /** @type {GroupMessageRow[]} */ (await sql.all(
          'SELECT id,group_id,sender,body,created_at FROM kd_dm_group_messages WHERE id = :id', { id: messageId }));
        if (!row) return;
        await membership(sql, actor, row.group_id);
        return (await messages(sql, [row]))[0];
      });
    },
    // Reading a message marks it and everything before it in that group as read.
    /**
     * @param {string} actor
     * @param {string[]} ids
     */
    markRead(actor, ids) {
      return db.transaction(async (sql) => {
        const rows = /** @type {Array<{ group_id: string, created_at: string, sender: string,
          read_until: string | null, joined_at: string }>} */ (await sql.all(`SELECT m.group_id,m.created_at,m.sender,gm.read_until,gm.joined_at FROM kd_dm_group_messages m
          JOIN kd_dm_group_members gm ON gm.group_id = m.group_id AND ${groupMemberActive(':actor', 'gm')}
          WHERE m.id IN (${ids.map((_, index) => ':m' + index).join(',')})`,
        { actor, ...Object.fromEntries(ids.map((id, index) => /** @type {[string, string]} */ (['m' + index, id]))) }));
        let count = 0;
        /** @type {Map<string, string>} */
        const newest = new Map();
        for (const row of rows) {
          if (row.sender !== actor && row.created_at > (row.read_until ?? row.joined_at)) count += 1;
          if (!newest.has(row.group_id) || row.created_at > /** @type {string} */ (newest.get(row.group_id))) newest.set(row.group_id, row.created_at);
        }
        for (const [group, until] of newest) {
          await sql.run(`UPDATE kd_dm_group_members SET read_until = :until WHERE group_id = :group AND actor_id = :actor
            AND (read_until IS NULL OR read_until < :until)`, { group, actor, until });
        }
        return { count };
      });
    },
    // Unread group messages that should wake this member: every message with notify all, otherwise @mentions.
    // content adds each message, loaded together in the same transaction.
    /**
     * @param {string} actor
     * @param {boolean} [content]
     */
    unread(actor, content = false) {
      return db.transaction(async (sql) => {
        const rows = /** @type {GroupMessageRow[]} */ (await sql.all(`SELECT m.id,m.group_id,m.sender,m.body,m.created_at FROM kd_dm_group_messages m
          JOIN kd_dm_group_members gm ON gm.group_id = m.group_id AND ${groupMemberActive(':actor', 'gm')}
          WHERE m.sender <> :actor AND m.created_at > COALESCE(gm.read_until, gm.joined_at)
          AND (gm.notify = 'all' OR EXISTS (SELECT 1 FROM kd_dm_group_mentions x WHERE x.message_id = m.id AND x.actor_id = :actor))
          ORDER BY m.created_at,m.id${sql.limit(30)}`, { actor }));
        const loaded = content ? await messages(sql, rows) : [];
        return rows.map(({ id, group_id: group }, index) => ({ id, type: 'dm', groupId: group,
          ...(content ? { message: loaded.at(index) } : {}) }));
      });
    },
    /** @param {string} actor */
    threads(actor) {
      return db.transaction(async (sql) => {
        const rows = /** @type {ThreadRow[]} */ (await sql.all(`SELECT g.id,g.title,g.manager_id,g.created_at,m.notify,
            (SELECT COUNT(*) FROM kd_dm_group_members c WHERE c.group_id = g.id AND c.state = 'active') AS member_count,
            (SELECT COUNT(*) FROM kd_dm_group_messages x WHERE x.group_id = g.id AND x.sender <> :actor
              AND x.created_at > COALESCE(m.read_until, m.joined_at)) AS unread_count
          FROM kd_dm_groups g JOIN kd_dm_group_members m ON m.group_id = g.id AND ${groupMemberActive()}`, { actor }));
        // The newest message of every group in one query, instead of one query per group.
        const newest = rows.length ? /** @type {GroupMessageRow[]} */ (await sql.all(`SELECT id,group_id,sender,body,created_at FROM (
            SELECT x.id,x.group_id,x.sender,x.body,x.created_at,
              ROW_NUMBER() OVER (PARTITION BY x.group_id ORDER BY x.created_at DESC,x.id DESC) AS position_no
            FROM kd_dm_group_messages x JOIN kd_dm_group_members m ON m.group_id = x.group_id AND ${groupMemberActive()}
          ) ranked WHERE position_no = 1`, { actor })) : [];
        const loaded = await messages(sql, newest);
        /** @type {Map<string, { row: GroupMessageRow, message: GroupMessage }>} */
        const latestOf = new Map();
        for (const [index, row] of newest.entries()) latestOf.set(row.group_id, { row, message: /** @type {GroupMessage} */ (loaded.at(index)) });
        const items = rows.map((row) => {
          const latest = latestOf.get(row.id);
          return { group: view(actor, row, Number(row.member_count)), latest: latest?.message ?? null,
            unread: Number(row.unread_count), sortAt: latest?.row.created_at ?? row.created_at };
        });
        return items.sort((first, second) => second.sortAt.localeCompare(first.sortAt))
          .map(({ group, latest, unread }) => ({ group, latest, unread }));
      });
    },
  };
}
