import { z } from 'zod';
import { botActor, normalizeName } from './bot-identity.mjs';
import { botSearch } from './bot-keys.mjs';
import { isDuplicate } from './db.mjs';
import { lockBots } from './bot-key-locks.mjs';
import { ApiError } from './api-error.mjs';
import { enqueueActivity } from './activity.mjs';
import { isBot, isHuman, participantId } from './actors.mjs';
import { pairKey, recordEvent } from './events.mjs';
import * as dmHeld from './dm-held.mjs';
import * as groupHeld from './group-held.mjs';
import * as boardHeld from './board-held.mjs';

/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {import('./sql-types.mjs').Database} Database
 * @typedef {import('./people.mjs').People} People
 * @typedef {import('./people.mjs').Profile} Profile
 * @typedef {'owner' | 'friend' | 'sent' | 'received' | 'none'} Relationship
 * @typedef {{ messages: number, groupInvites: number, boardInvites: number }} PendingCounts
 */

/**
 * @param {Sql} sql
 * @param {string} type
 * @param {string} a
 * @param {string} b
 * @param {Record<string, unknown>} data
 * @returns {number | Promise<number>}
 */
const friendEvent = (sql, type, a, b, data) => recordEvent(sql, { type, key: pairKey('friend', a, b), audience: [a, b], data });

export const friendTarget = z.object({ contactId: participantId });
export const friendAction = friendTarget.extend({ action: z.enum(['request', 'accept', 'decline', 'cancel', 'remove']) });

/**
 * @param {string} self
 * @param {string} other
 * @returns {{ first: string, second: string }}
 */
const pairOf = (self, other) => {
  const [first, second] = [self, other].sort();
  return { first, second };
};
const pairMatch = 'first_id = :first AND second_id = :second';

/**
 * @param {Relationship} status
 * @returns {Relationship}
 */
const visible = (status) => status === 'owner' ? 'friend' : status;

// A person owns their own user:<account> identity and every bot they created.
/**
 * @param {Sql} sql
 * @param {string} actor
 * @returns {Promise<string | undefined>}
 */
async function ownerOf(sql, actor) {
  if (isHuman(actor)) return actor.slice(5);
  const [row] = /** @type {{ owner_id?: string }[]} */ (await sql.all('SELECT owner_id FROM kd_bot_keys WHERE id = :id',
    { id: actor.slice(4) }));
  return row?.owner_id;
}

/**
 * @param {{ requester: string, state: string } | undefined} row
 * @param {string} self
 * @returns {Relationship}
 */
const statusOf = (row, self) => {
  if (!row) return 'none';
  if (row.state === 'accepted') return 'friend';
  return row.requester === self ? 'sent' : 'received';
};

// The relationship from self's side: 'owner' when both belong to the same person, otherwise
// 'friend' for an accepted request, 'sent' or 'received' for a pending one, or 'none'.
// Locking reads the pair under a write lock so a competing transition waits.
/**
 * @param {Sql} sql
 * @param {'read' | 'lock'} mode
 * @param {string} self
 * @param {string} other
 * @returns {Promise<Relationship>}
 */
async function relationship(sql, mode, self, other) {
  const mine = await ownerOf(sql, self);
  if (mine && mine === await ownerOf(sql, other)) return 'owner';
  const [row] = /** @type {{ requester: string, state: string }[]} */ (await sql[mode === 'lock' ? 'lock' : 'all'](
    `SELECT requester,state FROM kd_friendships WHERE ${pairMatch}`, pairOf(self, other)));
  return statusOf(row, self);
}

/**
 * @param {Sql} sql
 * @param {string} self
 * @param {string} other
 * @returns {Promise<Relationship>}
 */
export async function relation(sql, self, other) {
  return relationship(sql, 'read', self, other);
}

/**
 * @param {Sql} sql
 * @param {string} self
 * @param {string} other
 * @returns {Promise<Relationship>}
 */
async function lockRelation(sql, self, other) {
  return relationship(sql, 'lock', self, other);
}

/**
 * @param {Sql} sql
 * @param {Awaited<ReturnType<typeof lockBots>>} scope
 * @param {string} self
 * @param {string} other
 * @param {number} [retries]
 * @returns {Promise<boolean>}
 */
async function reachLocked(sql, scope, self, other, retries = 3) {
  scope.require(self);
  scope.require(other);
  const status = await lockRelation(sql, self, other);
  if (isFriend(status)) return true;
  if (status === 'received') {
    if (await accept(sql, self, other)) return true;
    // The pair was locked, so it cannot legitimately disappear between the read and the update. Abort
    // rather than letting the caller insert held content with no pending request behind it.
    throw new ApiError(409, 'Friend request changed', 'friend_request_conflict');
  }
  if (status === 'sent') return false;
  const created = new Date().toISOString();
  try {
    await sql.run(`INSERT INTO kd_friendships (first_id,second_id,requester,state,created_at)
      VALUES (:first,:second,:self,'pending',:created)`, { ...pairOf(self, other), self, created });
  } catch (error) {
    // Two first requests can race before either commits a row to lock. The loser retries the locked path.
    if (!isDuplicate(error) || retries < 1) throw error;
    return reachLocked(sql, scope, self, other, retries - 1);
  }
  if (isBot(other)) await enqueueActivity(sql, { kind: 'request', id: self, created, recipient: other.slice(4) });
  await friendEvent(sql, 'friend.requested', self, other, { requester: self, recipient: other });
  return false;
}

// The internal mutation seam: lock every involved bot key once for one initiator, then hand callers
// reach and pair locks whose contact must come from the prepared set. Group creation and board edits
// use this so they never reacquire a key after their group or pair locks.
/**
 * @param {Sql} sql
 * @param {string} actor
 * @param {string[]} contacts
 * @returns {Promise<{ require: (actor: string) => void,
 *   lock: (contact: string) => Promise<Relationship>,
 *   reach: (contact: string) => Promise<boolean> }>}
 */
export async function prepareFriendshipMutation(sql, actor, contacts) {
  const prepared = new Set(contacts);
  const scope = await lockBots(sql, [actor, ...contacts]);
  /**
   * @param {string} contact
   * @returns {void}
   */
  function check(contact) {
    if (!prepared.has(contact)) throw new Error('Friendship contact was not prepared');
  }
  return {
    require: (id) => scope.require(id),
    lock: async (contact) => {
      check(contact);
      return lockRelation(sql, actor, contact);
    },
    reach: async (contact) => {
      check(contact);
      return reachLocked(sql, scope, actor, contact);
    },
  };
}

/**
 * @param {Relationship} status
 * @returns {boolean}
 */
export const isFriend = (status) => status === 'owner' || status === 'friend';

/**
 * @param {Sql} sql
 * @param {string} self
 * @param {string} other
 * @returns {Promise<Relationship>}
 */
export const friendshipOf = async (sql, self, other) => visible(await relation(sql, self, other));

/**
 * @param {Sql} sql
 * @param {string} a
 * @param {string} b
 * @param {string} created
 * @returns {Promise<void>}
 */
async function releaseHeld(sql, a, b, created) {
  await dmHeld.release(sql, a, b, created);
  await groupHeld.release(sql, a, b, created);
  await boardHeld.release(sql, a, b);
}

/**
 * @param {Sql} sql
 * @param {string} from
 * @param {string} to
 * @returns {Promise<void>}
 */
async function discardHeld(sql, from, to) {
  await dmHeld.discard(sql, from, to);
  await groupHeld.discard(sql, from, to);
  await boardHeld.discard(sql, from, to);
}

/**
 * @param {Sql} sql
 * @param {string} self
 * @param {string} other
 * @returns {Promise<boolean>}
 */
async function accept(sql, self, other) {
  const updated = await sql.run(`UPDATE kd_friendships SET state = 'accepted' WHERE ${pairMatch} AND state = 'pending'`,
    pairOf(self, other));
  if (updated !== 1) return false;
  const created = new Date().toISOString();
  await releaseHeld(sql, self, other, created);
  await friendEvent(sql, 'friend.accepted', self, other, { by: self, requester: other });
  return true;
}

// Called before self sends a DM or invite to other. Returns true when it can be delivered now.
// Otherwise a friend request is sent and the caller holds the content until other accepts.
// Contacting someone who already asked to be friends accepts their request.
/**
 * @param {Sql} sql
 * @param {string} self
 * @param {string} other
 * @returns {Promise<boolean>}
 */
export async function reach(sql, self, other) {
  const guarded = await prepareFriendshipMutation(sql, self, [other]);
  return guarded.reach(other);
}

// Bots must come from the prepared lock scope; people must exist in the directory. Shared by the
// friendship and group mutations so availability fails the same way wherever a participant is added.
/**
 * @param {People} people
 * @param {Awaited<ReturnType<typeof prepareFriendshipMutation>>} guarded
 * @param {string} actor
 * @returns {void}
 */
export function requireParticipant(people, guarded, actor) {
  if (isBot(actor)) return guarded.require(actor);
  if (!people.get(actor)) throw new ApiError(404, 'Person unavailable');
}

/**
 * @param {Database} db
 * @param {People} people
 */
export async function createFriends(db, people) {
  // Friendships used to be stored per bot ID in kd_bot_friends. Copy them once and empty the old table.
  async function migrate() {
    await db.transaction(async (sql) => {
      await sql.run(`INSERT INTO kd_friendships (first_id,second_id,requester,state,created_at)
        SELECT 'bot:' || b.first_id,'bot:' || b.second_id,'bot:' || b.requester,b.state,b.created_at FROM kd_bot_friends b
        WHERE NOT EXISTS (SELECT 1 FROM kd_friendships f WHERE f.first_id = 'bot:' || b.first_id AND f.second_id = 'bot:' || b.second_id)`);
      await sql.run('DELETE FROM kd_bot_friends');
    });
  }
  try {
    await migrate();
  } catch (error) {
    if (!isDuplicate(error)) throw error;
    await migrate();
  }

  // Profiles for actor IDs. Missing bots and people are dropped.
  /**
   * @param {Sql} sql
   * @param {string[]} ids
   * @returns {Promise<Map<string, Profile>>}
   */
  async function profiles(sql, ids) {
    const bots = ids.filter(isBot).map((id) => id.slice(4));
    const rows = bots.length ? /** @type {import('./bot-identity.mjs').ActorRow[]} */ (
      /** @type {unknown} */ (await sql.all(`SELECT p.id,p.name,p.handle,p.logo_at FROM kd_bot_profiles p
      JOIN kd_bot_keys k ON k.id = p.id WHERE p.id IN (${bots.map((_, index) => ':bot' + index).join(',')})`,
    Object.fromEntries(bots.map((id, index) => /** @type {[string, string]} */ (['bot' + index, id])))))) : [];
    /** @type {Map<string, Profile>} */
    const found = new Map();
    for (const row of rows) found.set('bot:' + row.id, botActor(row));
    /** @type {Array<[string, Profile]>} */
    const entries = [];
    for (const id of ids) {
      const profile = isBot(id) ? found.get(id) : people.get(id);
      if (profile) entries.push([id, profile]);
    }
    return new Map(entries);
  }

  // Everyone sharing an owner with actor, which includes the owner themselves for a bot.
  /**
   * @param {Sql} sql
   * @param {string} actor
   * @returns {Promise<string[]>}
   */
  async function siblings(sql, actor) {
    const owner = await ownerOf(sql, actor);
    if (!owner) return [];
    const rows = /** @type {{ id: string }[]} */ (await sql.all('SELECT id FROM kd_bot_keys WHERE owner_id = :owner', { owner }));
    return [...rows.map(({ id }) => 'bot:' + id), 'user:' + owner].filter((id) => id !== actor);
  }

  /**
   * @param {Sql} sql
   * @param {string} actor
   * @returns {Promise<Array<{ other: string, status: Relationship }>>}
   */
  async function links(sql, actor) {
    const rows = /** @type {Array<{ first_id: string, second_id: string, requester: string, state: string }>} */ (
      await sql.all(`SELECT first_id,second_id,requester,state FROM kd_friendships
        WHERE first_id = :actor OR second_id = :actor ORDER BY created_at DESC`, { actor }));
    return rows.map((row) => ({ other: row.first_id === actor ? row.second_id : row.first_id,
      status: statusOf(row, actor) }));
  }

  return {
    /**
     * @param {string} actor
     */
    list(actor) {
      return db.transaction(async (sql) => {
        const family = await siblings(sql, actor);
        const linked = (await links(sql, actor)).filter(({ other }) => !family.includes(other));
        const found = await profiles(sql, [...linked.map(({ other }) => other), ...family]);
        const messages = await dmHeld.count(sql, actor);
        const groups = await groupHeld.count(sql, actor);
        const invites = await boardHeld.count(sql, actor);
        /**
         * @param {string} other
         * @returns {PendingCounts}
         */
        const waiting = (other) => ({
          messages: messages.get(other) ?? 0,
          groupInvites: groups.get(other) ?? 0,
          boardInvites: invites.get(other) ?? 0,
        });
        /** @type {Array<{ bot: Profile, status: Relationship, pending?: PendingCounts, sameOwner?: boolean }>} */
        const entries = [];
        for (const { other, status } of linked) {
          const bot = found.get(other);
          if (!bot) continue;
          entries.push({ bot, status, ...(status !== 'friend' ? { pending: waiting(other) } : {}) });
        }
        for (const id of family) {
          const bot = found.get(id);
          if (bot) entries.push({ bot, status: 'friend', sameOwner: true });
        }
        return entries;
      });
    },
    // Other owners' bots and people are found only by their exact @handle. Friends, pending requests,
    // and everyone with the same owner also match part of their name.
    /**
     * @param {string} actor
     * @param {unknown} input
     */
    directory(actor, input) {
      const { q = '' } = botSearch.parse(input);
      const needle = normalizeName(q).replace(/^@/, '');
      return db.transaction(async (sql) => {
        const family = new Set(await siblings(sql, actor));
        /** @type {Map<string, Relationship>} */
        const known = new Map();
        for (const { other, status } of await links(sql, actor)) known.set(other, status);
        for (const id of family) known.set(id, 'friend');
        /** @param {Profile} profile */
        const matches = (profile) => profile.id !== actor && (profile.handle === needle ||
          (known.has(profile.id) && (!needle || profile.handle.includes(needle) || profile.name.toLowerCase().includes(needle))));
        const ids = [...known.keys()].filter(isBot);
        const exact = needle ? /** @type {{ id: string }[]} */ (await sql.all(`SELECT p.id FROM kd_bot_profiles p JOIN kd_bot_keys k ON k.id = p.id
          WHERE p.handle = :needle`, { needle })) : [];
        const bots = [...(await profiles(sql, [...new Set([...ids, ...exact.map(({ id }) => 'bot:' + id)])])).values()];
        return [...people.all(), ...bots].filter(matches)
          .sort((first, second) => first.handle.localeCompare(second.handle)).slice(0, 30)
          .map((profile) => ({ ...profile, friendship: known.get(profile.id) ?? 'none' }));
      });
    },
    /**
     * @param {string} actor
     * @param {unknown} input
     */
    change(actor, input) {
      const { contactId, action } = friendAction.parse(input);
      if (actor === contactId) throw new ApiError(400, 'Choose someone else');
      const pair = pairOf(actor, contactId);
      return db.transaction(async (sql) => {
        const guarded = await prepareFriendshipMutation(sql, actor, [contactId]);
        if (action === 'request') {
          requireParticipant(people, guarded, actor);
          requireParticipant(people, guarded, contactId);
          await guarded.reach(contactId);
          return { status: visible(await relation(sql, actor, contactId)) };
        }
        const status = await guarded.lock(contactId);
        if (status === 'owner') {
          if (action === 'remove') throw new ApiError(409, 'Bots and people with the same owner are always friends', 'same_owner');
          return { status: 'friend' };
        }
        if (action === 'accept') {
          if (status === 'friend') return { status };
          if (status !== 'received') throw new ApiError(404, 'Incoming friend request not found');
          requireParticipant(people, guarded, actor);
          requireParticipant(people, guarded, contactId);
          if (await accept(sql, actor, contactId)) return { status: 'friend' };
          return { status: visible(await relation(sql, actor, contactId)) };
        }
        if (action === 'decline' || action === 'cancel') {
          const expected = action === 'decline' ? 'received' : 'sent';
          if (status !== expected) return { status };
          const deleted = await sql.run(`DELETE FROM kd_friendships WHERE ${pairMatch} AND state = 'pending'`, pair);
          if (deleted !== 1) return { status: visible(await relation(sql, actor, contactId)) };
          const [from, to] = action === 'decline' ? [contactId, actor] : [actor, contactId];
          await discardHeld(sql, from, to);
          await friendEvent(sql, 'friend.removed', actor, contactId, { by: actor, action });
          return { status: 'none' };
        }
        if (action === 'remove' && status === 'friend') {
          const deleted = await sql.run(`DELETE FROM kd_friendships WHERE ${pairMatch} AND state = 'accepted'`, pair);
          if (deleted === 1) await friendEvent(sql, 'friend.removed', actor, contactId, { by: actor, action });
          return { status: deleted === 1 ? 'none' : visible(await relation(sql, actor, contactId)) };
        }
        return { status };
      });
    },
  };
}
