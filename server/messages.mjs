import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { botActor } from './bot-keys.mjs';
import { enqueueActivity } from './activity.mjs';
import { ApiError } from './api-error.mjs';
import { isBot, isHuman, participantId } from './actors.mjs';
import { attachmentInputs, loadAttachments, saveAttachments } from './attachments.mjs';
import { friendshipOf, reach } from './friends.mjs';
import { dmRecipientVisible, dmVisible, store } from './dm-held.mjs';
import { groupMessageVisible } from './group-held.mjs';
import { pairKey, recordEvent } from './events.mjs';

/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {import('./sql-types.mjs').SqlParams} SqlParams
 * @typedef {import('./sql-types.mjs').Database} Database
 * @typedef {import('./people.mjs').People} People
 * @typedef {{ fileId: string, name: string, size: number } | { url: string }} Attachment
 * @typedef {{ id: string, sender: string, recipient: string, body: string | null, created_at: string,
 *   read_at: string | null, held_at: string | null }} MessageRow
 * @typedef {{ id: string, contact_id: string, unread_count: number | string }} ThreadRow
 * @typedef {object} Message
 * @property {string} id
 * @property {string} sender
 * @property {string} recipient
 * @property {string} body
 * @property {string} createdAt
 * @property {string | null} readAt
 * @property {true} [held]
 * @property {Attachment[]} attachments
 * @typedef {{ id: string, name: string, handle?: string, source: string, active: boolean, friendship?: string, logoUrl?: string }} Contact
 */

const messageId = z.uuid();
// Plain account IDs are DMs from before people and bots had separate identities.
const actorId = z.union([z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), participantId]);
export const dmContact = z.object({ contactId: actorId });
export const dmThreads = z.object({ before: messageId.optional() });
// groupId reads or sends a group DM instead of a 1:1 conversation.
export const dmList = dmThreads.extend({ contactId: actorId.optional(), groupId: z.uuid().optional(),
  unreadOnly: z.boolean().optional(), at: messageId.optional() })
  .refine(({ before, at }) => !before || !at, 'Pass before or at');
export const dmSend = z.object({ contactId: participantId.optional(), groupId: z.uuid().optional(), id: messageId.optional(),
  body: z.string().trim().max(4000).default(''), attachments: attachmentInputs })
  .refine(({ body, attachments }) => body || attachments?.length, 'Write a message or add an attachment')
  .refine(({ contactId, groupId }) => Boolean(contactId) !== Boolean(groupId), 'Pass either contactId or groupId');
export const dmRead = z.object({ ids: z.array(messageId).min(1).max(30) });
export const messageKind = z.enum(['dm', 'group']);
export const dmGet = z.object({ messageId, kind: messageKind.optional() });
const searchMarker = z.tuple([z.iso.datetime(), messageId, messageKind]);
export const dmSearch = z.object({
  q: z.string().trim().min(1).max(100).describe('Text to find in message bodies.'),
  before: z.string().regex(/^[A-Za-z0-9_-]+$/).max(160).optional().describe('The next cursor returned by the previous search page.'),
});

// A held DM waits for the recipient to accept the sender's friend request. Only the sender can see it.
const participant = dmVisible();
// The conversation filter is the visible-message rule narrowed to one contact in either direction.
const between = `(${dmVisible(':actor')} AND ((sender = :actor AND recipient = :contact)
  OR (sender = :contact AND recipient = :actor)))`;
const older = '(created_at < :cutoff OR (created_at = :cutoff AND id < :marker))';
const throughMessage = '(created_at < :cutoff OR (created_at = :cutoff AND id <= :marker))';
const messageColumns = 'id,sender,recipient,body,created_at,read_at,held_at';

/**
 * @param {string | undefined} value
 * @returns {z.infer<typeof searchMarker> | undefined}
 */
function decodeSearchCursor(value) {
  if (!value) return;
  try {
    return searchMarker.parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
  } catch {
    throw new ApiError(400, 'Invalid DM search cursor');
  }
}

/** @typedef {{ id: string, created_at: string, body: string | null, contact_id: string }} DirectMatch */
/** @typedef {{ id: string, created_at: string, body: string | null, group_id: string, title: string }} GroupMatch */
/** @typedef {(DirectMatch & { kind: 'dm' }) | (GroupMatch & { kind: 'group' })} SearchMatch */

/** @param {string} body @param {string} needle */
function snippet(body, needle) {
  const match = body.toLowerCase().indexOf(needle);
  const characters = Array.from(body);
  const start = Math.max(0, Array.from(body.slice(0, Math.max(0, match))).length - 45);
  const excerpt = characters.slice(start, start + 180).join('').trim();
  return (start ? '…' : '') + excerpt + (start + 180 < characters.length ? '…' : '');
}

/**
 * @param {MessageRow} row
 * @param {Map<string, Attachment[]>} attachments
 * @returns {Message}
 */
const toMessage = ({ id, sender, recipient, body, created_at, read_at, held_at }, attachments) =>
  ({ id, sender, recipient, body: body?.trim() ?? '', createdAt: created_at, readAt: read_at,
    ...(held_at ? { held: true } : {}), attachments: attachments.get(id) ?? [] });

/**
 * @param {string[]} values
 * @returns {string}
 */
const contains = (values) => values.map((_, index) => `:item${index}`).join(',');

/**
 * @param {string[]} values
 * @returns {SqlParams}
 */
const binds = (values) => Object.fromEntries(values.map((value, index) =>
  /** @type {[string, string]} */ ([`item${index}`, value])));

/**
 * @param {Database} db
 * @param {People} people
 */
export function createMessages(db, people) {
  /**
   * @param {Sql} sql
   * @param {string[]} ids
   * @returns {Promise<Contact[]>}
   */
  async function contacts(sql, ids) {
    const bots = [...new Set(ids.filter((id) => id.startsWith('bot:')).map((id) => id.slice(4)))];
    const rows = bots.length ? /** @type {Array<import('./bot-identity.mjs').ActorRow & { active_key: string | null }>} */ (
      /** @type {unknown} */ (await sql.all(`SELECT p.id,p.name,p.handle,p.logo_at,k.id AS active_key
        FROM kd_bot_profiles p LEFT JOIN kd_bot_keys k ON k.id = p.id
        WHERE p.id IN (${contains(bots)})`, binds(bots)))) : [];
    /** @type {Map<string, Contact>} */
    const found = new Map();
    for (const row of rows) found.set('bot:' + row.id, { ...botActor(row), active: Boolean(row.active_key) });
    for (const id of ids.filter(isHuman)) {
      const person = people.get(id);
      if (person) found.set(id, { ...person, active: true });
    }
    return ids.map((id) => found.get(id) ??
      { id, name: '이전 대화 상대', source: isBot(id) ? 'agent' : 'human', active: false });
  }

  /**
   * @param {Sql} sql
   * @param {string | undefined} id
   * @param {string} where
   * @param {SqlParams} params
   * @returns {Promise<{ cutoff?: string, marker?: string }>}
   */
  async function cursor(sql, id, where, params) {
    if (!id) return {};
    const [row] = /** @type {{ created_at: string }[]} */ (await sql.all(
      `SELECT created_at FROM kd_direct_messages WHERE id = :id AND ${where}`, { id, ...params }));
    if (!row) throw new ApiError(404, 'Message cursor not found');
    return { cutoff: row.created_at, marker: id };
  }

  return {
    /**
     * @param {string} actor
     * @param {unknown} input
     */
    search(actor, input) {
      const { q, before } = dmSearch.parse(input);
      const needle = q.toLowerCase();
      const marker = decodeSearchCursor(before);
      return db.transaction(async (sql) => {
        const firstBefore = marker ? ` AND ${older}` : '';
        // A direct and a group message can share a UUID. The group result follows the direct one on a tie.
        const groupBefore = marker ? ` AND ${marker[2] === 'dm' ? throughMessage : older}` : '';
        const params = { actor, needle, ...(marker && { cutoff: marker[0], marker: marker[1] }) };
        const direct = /** @type {DirectMatch[]} */ (await sql.all(`SELECT id,created_at,body,
            CASE WHEN sender=:actor THEN recipient ELSE sender END AS contact_id
          FROM kd_direct_messages WHERE ${participant} AND INSTR(LOWER(body), :needle) > 0${firstBefore}
          ORDER BY created_at DESC,id DESC${sql.limit(31)}`, params));
        const group = /** @type {GroupMatch[]} */ (await sql.all(`SELECT id,created_at,body,group_id,
            (SELECT g.title FROM kd_dm_groups g WHERE g.id=m.group_id) AS title
          FROM kd_dm_group_messages m WHERE ${groupMessageVisible()} AND INSTR(LOWER(body), :needle) > 0${groupBefore}
          ORDER BY created_at DESC,id DESC${sql.limit(31)}`, params));
        /** @type {SearchMatch[]} */
        const matches = [
          ...direct.map((row) => ({ ...row, kind: /** @type {const} */ ('dm') })),
          ...group.map((row) => ({ ...row, kind: /** @type {const} */ ('group') })),
        ];
        matches.sort((left, right) => {
          if (left.created_at !== right.created_at) return left.created_at > right.created_at ? -1 : 1;
          if (left.id !== right.id) return left.id > right.id ? -1 : 1;
          return left.kind === right.kind ? 0 : left.kind === 'dm' ? -1 : 1;
        });
        const page = matches.slice(0, 30);
        const peers = await contacts(sql, [...new Set(page.flatMap((row) => row.kind === 'dm' ? [row.contact_id] : []))]);
        const byId = new Map(peers.map((peer) => [peer.id, peer.name]));
        const last = page.at(-1);
        return {
          items: page.map((row) => ({
            id: row.id, kind: row.kind, createdAt: row.created_at, snippet: snippet(row.body ?? '', needle),
            ...(row.kind === 'dm' ? { contactId: row.contact_id, title: byId.get(row.contact_id) }
              : { groupId: row.group_id, title: row.title }),
          })),
          next: matches[30] && last ? Buffer.from(JSON.stringify([last.created_at, last.id, last.kind])).toString('base64url') : null,
        };
      });
    },
    /**
     * @param {string} actor
     * @param {string} id
     */
    get(actor, id) {
      return db.transaction(async (sql) => {
        const [row] = /** @type {MessageRow[]} */ (await sql.all(
          `SELECT ${messageColumns} FROM kd_direct_messages WHERE id=:id AND ${participant}`, { actor, id }));
        if (!row) throw new ApiError(404, 'Message unavailable');
        return toMessage(row, await loadAttachments(sql, 'dm', [id]));
      });
    },
    /**
     * @param {string} actor
     * @param {unknown} input
     */
    threads(actor, input) {
      const { before } = dmThreads.parse(input);
      return db.transaction(async (sql) => {
        const after = await cursor(sql, before, participant, { actor });
        const rows = /** @type {ThreadRow[]} */ (await sql.all(`WITH parties AS (
          SELECT id,created_at, CASE WHEN sender = :actor THEN recipient ELSE sender END AS contact_id,
            CASE WHEN ${dmRecipientVisible()} AND read_at IS NULL THEN 1 ELSE 0 END AS unseen
          FROM kd_direct_messages WHERE ${participant}
        ), ranked AS (
          SELECT id,created_at,contact_id,
            SUM(unseen) OVER (PARTITION BY contact_id) AS unread_count,
            ROW_NUMBER() OVER (PARTITION BY contact_id ORDER BY created_at DESC,id DESC) AS position_no
          FROM parties
        )
        SELECT id,contact_id,unread_count FROM ranked WHERE position_no = 1${before ? ` AND ${older}` : ''}
        ORDER BY created_at DESC,id DESC${sql.limit(31)}`, { actor, ...after }));
        const page = rows.slice(0, 30);
        const messages = page.length ? /** @type {MessageRow[]} */ (await sql.all(`SELECT ${messageColumns} FROM kd_direct_messages
          WHERE id IN (${contains(page.map(({ id }) => id))})`, binds(page.map(({ id }) => id)))) : [];
        const attachments = await loadAttachments(sql, 'dm', messages.map(({ id }) => id));
        /** @type {Map<string, Message>} */
        const byId = new Map();
        for (const row of messages) byId.set(row.id, toMessage(row, attachments));
        const peers = await contacts(sql, page.map(({ contact_id: contact }) => contact));
        return {
          items: page.map((row, index) => ({ contact: /** @type {Contact} */ (peers.at(index)), latest: byId.get(row.id), unread: row.unread_count })),
          next: rows[30] ? page[29].id : null,
        };
      });
    },
    /**
     * @param {string} actor
     * @param {unknown} input
     */
    list(actor, input) {
      const { contactId: contact, before, at, unreadOnly } = dmList.parse(input);
      return db.transaction(async (sql) => {
        const where = contact ? between : participant;
        /** @type {SqlParams} */
        const params = { actor };
        if (contact) params.contact = contact;
        const after = await cursor(sql, before ?? at, where, params);
        const unread = unreadOnly ? ` AND ${dmRecipientVisible()} AND read_at IS NULL` : '';
        const rows = /** @type {MessageRow[]} */ (await sql.all(`SELECT ${messageColumns} FROM kd_direct_messages
          WHERE ${where}${unread}${at ? ` AND ${throughMessage}` : before ? ` AND ${older}` : ''}
          ORDER BY created_at DESC,id DESC${sql.limit(31)}`,
        { ...params, ...after }));
        const peers = await contacts(sql, contact ? [contact] :
          [...new Set(rows.slice(0, 30).map((row) => row.sender === actor ? row.recipient : row.sender))]);
        if (contact && (isBot(contact) || isHuman(contact))) peers[0].friendship = await friendshipOf(sql, actor, contact);
        const page = rows.slice(0, 30);
        const attachments = await loadAttachments(sql, 'dm', page.map(({ id }) => id));
        return { items: page.map((row) => toMessage(row, attachments)), contacts: peers, next: rows[30] ? rows[29].id : null };
      });
    },
    /**
     * @param {string} actor
     * @param {unknown} input
     */
    send(actor, input) {
      const { id = randomUUID(), contactId, body, attachments } = dmSend.parse(input);
      if (!contactId) throw new ApiError(400, 'Pass contactId');
      if (actor === contactId) throw new ApiError(400, 'Choose another DM recipient');
      return db.transaction(async (sql) => {
        /** @returns {Promise<Message | undefined>} */
        async function existing() {
          const [row] = /** @type {MessageRow[]} */ (await sql.all(
            `SELECT ${messageColumns} FROM kd_direct_messages WHERE id = :id`, { id }));
          if (!row) return;
          if (row.sender !== actor || row.recipient !== contactId) throw new ApiError(409, 'Message ID already used');
          return toMessage(row, await loadAttachments(sql, 'dm', [id]));
        }
        const previous = await existing();
        if (previous) return previous;
        const [contact] = await contacts(sql, [contactId]);
        if (!contact.active) throw new ApiError(404, 'DM recipient unavailable');
        const delivered = await reach(sql, actor, contactId);
        // A retry may have waited behind the first attempt. Return that message instead of counting it as new.
        const replay = await existing();
        if (replay) return replay;
        const stored = await store(sql, { id, sender: actor, recipient: contactId, body, delivered });
        if (!stored) return existing();
        const { created, heldAt } = stored;
        await saveAttachments(sql, actor, 'dm', id, attachments);
        if (delivered && isBot(contactId)) await enqueueActivity(sql, { kind: 'dm', id, created, recipient: contactId.slice(4) });
        await recordEvent(sql, { type: 'dm.created', key: pairKey('dm', actor, contactId), audience: delivered ? [actor, contactId] : [actor],
          data: { messageId: id, sender: actor, recipient: contactId, held: !delivered } });
        return toMessage({ id, sender: actor, recipient: contactId, body, created_at: created, read_at: null, held_at: heldAt },
          await loadAttachments(sql, 'dm', [id]));
      });
    },
    /**
     * @param {string} actor
     * @param {unknown} input
     */
    markRead(actor, input) {
      const ids = [...new Set(dmRead.parse(input).ids)];
      return db.transaction(async (sql) => {
        const count = await sql.run(`UPDATE kd_direct_messages SET read_at = :seen
          WHERE ${dmRecipientVisible()} AND read_at IS NULL AND id IN (${contains(ids)})`,
        { actor, seen: new Date().toISOString(), ...binds(ids) });
        return { count };
      });
    },
  };
}
