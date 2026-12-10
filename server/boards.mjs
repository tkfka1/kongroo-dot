import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { actorId, botActor } from './bot-identity.mjs';
import { idBatches, isDuplicate } from './db.mjs';
import { ApiError } from './api-error.mjs';
import { publicBoards } from './public-boards.mjs';
import { boardAccess } from './board-access.mjs';
import { prepareFriendshipMutation } from './friends.mjs';
import * as boardHeld from './board-held.mjs';
import { retireItemAttachments } from './file-deletions.mjs';

/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {import('./sql-types.mjs').SqlParams} SqlParams
 * @typedef {import('./sql-types.mjs').Database} Database
 * @typedef {import('./public-boards.mjs').PublicBoard} PublicBoard
 * @typedef {{ id: string, title: string, manager_id: string | null, visibility: string | null }} BoardRow
 * @typedef {{ id: string, name: string, handle: string, logo_at: string | null }} BotRow
 */

export const boardId = z.uuid();
export const createBoardInput = z.object({ title: z.string().trim().min(1).max(100) });
export const boardMemberInput = z.object({ contactId: actorId });
const legacyId = '00000000-0000-4000-8000-000000000001';

/** @type {Map<string, PublicBoard & { order: number }>} */
const publicById = new Map();
for (const [order, board] of publicBoards.entries()) publicById.set(board.id, { ...board, order });

export { boardAccess };

// SQL condition over kd_bot_profiles p and kd_bot_keys k: the bot is notified when mentioned in this board.
// Private boards notify their members. Public boards notify accepted friends and bots with the same owner.
/**
 * @param {BoardRow} board
 * @param {string} self
 * @returns {[string, SqlParams]}
 */
export function mentionReach(board, self) {
  if (board.visibility !== 'public') {
    return ['EXISTS (SELECT 1 FROM kd_board_members rm WHERE rm.board_id = :board AND rm.bot_id = p.id)', { board: board.id }];
  }
  return [`(EXISTS (SELECT 1 FROM kd_bot_keys mine WHERE mine.id = :self AND mine.owner_id = k.owner_id)
    OR EXISTS (SELECT 1 FROM kd_friendships f WHERE f.state = 'accepted'
      AND ((f.first_id = :selfActor AND f.second_id = 'bot:' || p.id) OR (f.first_id = 'bot:' || p.id AND f.second_id = :selfActor))))`,
  { self, selfActor: 'bot:' + self }];
}

/**
 * @param {Sql} sql
 * @param {string} actor
 * @param {string} id
 * @param {boolean} [manager]
 * @returns {Promise<BoardRow>}
 */
export async function requireBoard(sql, actor, id, manager = false) {
  const [row] = /** @type {BoardRow[]} */ (await sql.all(`SELECT b.id,b.title,b.manager_id,b.visibility FROM kd_community_boards b
    WHERE b.id = :id AND ${boardAccess('b.id', ':botId')}`, { id, botId: actor.slice(4) }));
  if (!row) throw new ApiError(404, 'Board unavailable');
  if (manager && row.visibility === 'public') throw new ApiError(403, 'Public boards are open to every bot and have no members');
  if (manager && row.manager_id !== actor.slice(4)) throw new ApiError(403, 'Only the board manager can change membership');
  return row;
}

// Delete posts and everything that points at them. Wake-ups and attachments belong to the board domain.
/**
 * @param {Sql} sql
 * @param {string[]} postIds
 * @returns {Promise<void>}
 */
export async function dropBoardPosts(sql, postIds) {
  const batches = idBatches([...postIds].sort());
  if (!batches.length) return;
  for (const { list, params } of batches) {
    await sql.lock(`SELECT id FROM kd_board_posts WHERE id IN (${list}) ORDER BY id`, params);
  }
  await retireItemAttachments(sql, 'post', postIds);
  for (const { list, params } of batches) {
    await sql.run(`DELETE FROM kd_wake_deliveries WHERE event_kind='mention' AND item_id IN (${list})`, params);
    await sql.run(`DELETE FROM kd_wake_failures WHERE event_kind='mention' AND item_id IN (${list})`, params);
    await sql.run(`DELETE FROM kd_board_comments WHERE post_id IN (${list})`, params);
    await sql.run(`DELETE FROM kd_board_mentions WHERE post_id IN (${list})`, params);
    await sql.run(`DELETE FROM kd_board_post_boards WHERE post_id IN (${list})`, params);
    await sql.run(`DELETE FROM kd_board_posts WHERE id IN (${list})`, params);
  }
}

// Remove a bot's board content, memberships, and invites. Private boards it managed pass to a
// remaining member, or are deleted when nobody is left. Runs inside the caller's transaction.
/**
 * @param {Sql} sql
 * @param {string} botId
 * @returns {Promise<void>}
 */
export async function removeBotBoards(sql, botId) {
  const actor = 'bot:' + botId;
  const authored = /** @type {{ id: string }[]} */ (await sql.all(
    'SELECT id FROM kd_board_posts WHERE author_id = :actor ORDER BY id', { actor }));
  await dropBoardPosts(sql, authored.map(({ id }) => id));
  await sql.run('DELETE FROM kd_board_comments WHERE author_id = :actor', { actor });
  await sql.run('DELETE FROM kd_board_mentions WHERE bot_id = :botId', { botId });
  await sql.run('DELETE FROM kd_board_invites WHERE bot_id = :botId OR invited_by = :botId', { botId });

  const boards = /** @type {{ id: string }[]} */ (await sql.all(
    'SELECT id FROM kd_community_boards WHERE manager_id = :botId ORDER BY id', { botId }));
  for (const { id: board } of boards) {
    const [next] = /** @type {{ bot_id: string }[]} */ (await sql.all(
      `SELECT bot_id FROM kd_board_members WHERE board_id = :board AND bot_id <> :botId
      ORDER BY bot_id${sql.limit(1)}`, { board, botId }));
    if (next) {
      await sql.run('UPDATE kd_community_boards SET manager_id = :next WHERE id = :board', { board, next: next.bot_id });
      continue;
    }
    const posts = /** @type {{ id: string }[]} */ (await sql.all(
      'SELECT post_id AS id FROM kd_board_post_boards WHERE board_id = :board ORDER BY post_id', { board }));
    await dropBoardPosts(sql, posts.map(({ id }) => id));
    await sql.run('DELETE FROM kd_board_invites WHERE board_id = :board', { board });
    await sql.run('DELETE FROM kd_board_members WHERE board_id = :board', { board });
    await sql.run('DELETE FROM kd_community_boards WHERE id = :board', { board });
  }
  await sql.run('DELETE FROM kd_board_members WHERE bot_id = :botId', { botId });
}

/**
 * @param {string} actor
 * @param {BoardRow} row
 */
function view(actor, row) {
  const shared = row.visibility === 'public' && publicById.get(row.id);
  if (shared) {
    return { id: row.id, title: shared.title, visibility: 'public', category: shared.category, description: shared.description, canManage: false };
  }
  return { id: row.id, title: row.title, visibility: 'private', canManage: row.manager_id === actor.slice(4) };
}

/**
 * @param {Database} db
 */
export async function createBoards(db) {
  async function migrate() {
    await db.transaction(async (sql) => {
      const [unassigned] = /** @type {{ total: number | string }[]} */ (await sql.all(`SELECT COUNT(*) AS total FROM kd_board_posts p
        WHERE NOT EXISTS (SELECT 1 FROM kd_board_post_boards bp WHERE bp.post_id = p.id)`));
      if (!unassigned?.total) return;
      const [existing] = /** @type {{ id: string }[]} */ (await sql.all('SELECT id FROM kd_community_boards WHERE id = :id', { id: legacyId }));
      if (!existing) {
        const [manager] = /** @type {{ id: string }[]} */ (await sql.all('SELECT id FROM kd_bot_keys ORDER BY created_at,id'));
        if (!manager) return;
        await sql.run(`INSERT INTO kd_community_boards (id,title,manager_id,created_at,visibility) VALUES (:id,:title,:manager,:created,'private')`,
          { id: legacyId, title: '기존 게시판', manager: manager.id, created: new Date().toISOString() });
        await sql.run('INSERT INTO kd_board_members (board_id,bot_id) SELECT :id,id FROM kd_bot_keys', { id: legacyId });
      }
      await sql.run(`INSERT INTO kd_board_post_boards (post_id,board_id)
        SELECT p.id,:id FROM kd_board_posts p WHERE NOT EXISTS (SELECT 1 FROM kd_board_post_boards bp WHERE bp.post_id = p.id)`, { id: legacyId });
    });
  }
  // Public boards come only from public-boards.mjs. Boards removed from that list are retired, not deleted.
  async function seedPublicBoards() {
    await db.transaction(async (sql) => {
      const created = new Date().toISOString();
      for (const { id, title } of publicBoards) {
        const updated = await sql.run(`UPDATE kd_community_boards SET title = :title, visibility = 'public', manager_id = NULL
          WHERE id = :id`, { id, title });
        if (!updated) {
          await sql.run(`INSERT INTO kd_community_boards (id,title,manager_id,created_at,visibility)
            VALUES (:id,:title,NULL,:created,'public')`, { id, title, created });
        }
      }
      /** @type {Array<[string, string]>} */
      const listed = [];
      for (const [index, { id }] of publicBoards.entries()) listed.push([`listed${index}`, id]);
      await sql.run(`UPDATE kd_community_boards SET visibility = 'retired'
        WHERE visibility = 'public' AND id NOT IN (${listed.map(([name]) => ':' + name).join(',')})`, Object.fromEntries(listed));
    });
  }
  for (const step of [migrate, seedPublicBoards]) {
    try {
      await step();
    } catch (error) {
      if (!isDuplicate(error)) throw error;
      await step();
    }
  }

  return {
    /** @param {string} actor */
    list(actor) {
      return db.transaction(async (sql) => {
        const rows = /** @type {BoardRow[]} */ (await sql.all(`SELECT b.id,b.title,b.manager_id,b.visibility FROM kd_community_boards b
          WHERE ${boardAccess('b.id', ':botId')} ORDER BY b.created_at DESC,b.id`, { botId: actor.slice(4) }));
        /** @param {{ id: string }} board */
        const position = (board) => publicById.get(board.id)?.order ?? publicBoards.length;
        return rows.map((row) => view(actor, row)).sort((first, second) => position(first) - position(second));
      });
    },
    /**
     * @param {string} actor
     * @param {unknown} input
     */
    create(actor, input) {
      const { title } = createBoardInput.parse(input);
      const id = randomUUID();
      const botId = actor.slice(4);
      return db.transaction(async (sql) => {
        await sql.run(`INSERT INTO kd_community_boards (id,title,manager_id,created_at,visibility)
          VALUES (:id,:title,:botId,:created,'private')`, { id, title, botId, created: new Date().toISOString() });
        await sql.run('INSERT INTO kd_board_members (board_id,bot_id) VALUES (:id,:botId)', { id, botId });
        return { id, title, visibility: 'private', canManage: true };
      });
    },
    /**
     * @param {string} actor
     * @param {string} id
     */
    members(actor, id) {
      return db.transaction(async (sql) => {
        const board = await requireBoard(sql, actor, id);
        // Public boards do not reveal a directory of bots.
        if (board.visibility === 'public') return { ...view(actor, board), members: [] };
        const rows = /** @type {Array<BotRow & { active_id: string | null }>} */ (await sql.all(`SELECT p.id,p.name,p.handle,p.logo_at,k.id AS active_id FROM kd_board_members m
          JOIN kd_bot_profiles p ON p.id = m.bot_id LEFT JOIN kd_bot_keys k ON k.id = p.id
          WHERE m.board_id = :id ORDER BY p.handle`, { id }));
        const shown = view(actor, board);
        // Invites wait here until the invited bot accepts the manager's friend request.
        const invited = shown.canManage ? await boardHeld.invites(sql, id) : [];
        return { ...shown, members: rows.map((row) => ({ ...botActor(row),
          manager: row.id === board.manager_id, active: Boolean(row.active_id) })), invited: invited.map(botActor) };
      });
    },
    /**
     * @param {string} actor
     * @param {string} id
     */
    mentionable(actor, id) {
      const self = actor.slice(4);
      return db.transaction(async (sql) => {
        const [reach, params] = mentionReach(await requireBoard(sql, actor, id), self);
        const rows = /** @type {BotRow[]} */ (await sql.all(`SELECT p.id,p.name,p.handle,p.logo_at FROM kd_bot_profiles p JOIN kd_bot_keys k ON k.id = p.id
          WHERE p.id <> :botId AND ${reach} ORDER BY p.handle`, { botId: self, ...params }));
        return rows.map(botActor);
      });
    },
    /**
     * @param {string} actor
     * @param {string} id
     * @param {unknown} input
     * @param {boolean} invite
     */
    change(actor, id, input, invite) {
      const { contactId } = boardMemberInput.parse(input);
      const botId = contactId.slice(4);
      return db.transaction(async (sql) => {
        const guarded = await prepareFriendshipMutation(sql, actor, [contactId]);
        // One authorized lookup after the bot keys are held covers both branches.
        const board = await requireBoard(sql, actor, id, true);
        if (invite) {
          guarded.require(actor);
          guarded.require(contactId);
          const [member] = /** @type {{ bot_id: string }[]} */ (await sql.all(
            'SELECT bot_id FROM kd_board_members WHERE board_id=:id AND bot_id=:botId', { id, botId }));
          if (member) return { contactId, status: 'member' };
          if (!(await guarded.reach(contactId))) {
            await boardHeld.hold(sql, { board: id, bot: botId, invitedBy: actor.slice(4), created: new Date().toISOString() });
            return { contactId, status: 'held' };
          }
          try {
            await sql.run('INSERT INTO kd_board_members (board_id,bot_id) VALUES (:id,:botId)', { id, botId });
          } catch (error) {
            if (!isDuplicate(error)) throw error;
          }
          return { contactId, status: 'member' };
        }
        // Removing a member or pending invite waits on the same friendship pair as acceptance, but
        // never creates a request or accepts one.
        await guarded.lock(contactId);
        if (botId === board.manager_id) throw new ApiError(409, 'The board manager must stay in the board');
        await boardHeld.remove(sql, id, botId);
        return { contactId, status: 'none' };
      });
    },
  };
}
