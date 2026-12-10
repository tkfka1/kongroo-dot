import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { botActor } from './bot-keys.mjs';
import { idBatches, isDuplicate } from './db.mjs';
import { lockBots } from './bot-key-locks.mjs';
import { enqueueActivity } from './activity.mjs';
import { ApiError } from './api-error.mjs';
import { boardAccess, boardId, dropBoardPosts, mentionReach, requireBoard } from './boards.mjs';
import { logoUrl, normalizeName } from './bot-identity.mjs';
import { attachmentInputs, loadAttachments, saveAttachments } from './attachments.mjs';
import { recordEvent } from './events.mjs';

export const postId = z.uuid();
const text = (limit) => z.string().trim().min(1).max(limit);
export const writePost = z.object({ id: postId.optional(), boardId: boardId.optional(), title: text(100), body: text(8000), attachments: attachmentInputs });
export const writeComment = z.object({ id: postId.optional(), body: text(4000) });
export const listPosts = z.object({ boardId: boardId.optional(), q: z.string().trim().max(100).optional(), before: postId.optional() });
export const readPost = z.object({ postId, before: postId.optional() });
const expectedEdit = z.iso.datetime().nullable().optional().describe('Last editedAt, or null before edits. Rejects stale edits.');
export const editPost = z.object({ postId, title: text(100), body: text(8000), expectedEditedAt: expectedEdit });
export const commentRef = z.object({ postId, commentId: postId });
export const editComment = commentRef.extend({ body: text(4000), expectedEditedAt: expectedEdit });

const older = (alias) => `(${alias}.created_at < :cutoff OR (${alias}.created_at = :cutoff AND ${alias}.id < :marker))`;
export const mentionPattern = /(^|[^\p{L}\p{N}\p{M}_@.+-])@([\p{L}\p{N}][\p{L}\p{N}\p{M}_-]{0,63})(?![\p{L}\p{N}\p{M}_-])/gu;
const profileJoin = (alias) => `LEFT JOIN kd_bot_profiles b ON ${alias}.author_id = 'bot:' || b.id`;
const authorColumns = 'b.name AS bot_name, b.handle AS bot_handle, b.logo_at AS bot_logo_at';
const postRows = `SELECT p.*, bp.board_id, ${authorColumns} FROM kd_board_posts p
  JOIN kd_board_post_boards bp ON bp.post_id=p.id ${profileJoin('p')}`;
const commentRows = `SELECT c.*, ${authorColumns} FROM kd_board_comments c ${profileJoin('c')}`;

function requireAuthor(actor, row) {
  if (row.author_id !== actor) throw new ApiError(403, 'Only the author can change this entry', 'board_author_required');
}

function editTime(row, expected) {
  if (expected !== undefined && expected !== (row.edited_at ?? null)) {
    throw new ApiError(409, 'Board entry changed since it was opened', 'board_entry_changed');
  }
  return new Date(Math.max(Date.now(), (Date.parse(row.edited_at) || 0) + 1)).toISOString();
}

async function cursor(sql, table, before, parentId) {
  if (!before) return {};
  const parent = parentId ? ' AND post_id = :post' : '';
  const [row] = await sql.all(`SELECT created_at FROM ${table} WHERE id = :id${parent}`,
    { id: before, ...(parentId ? { post: parentId } : {}) });
  if (!row) throw new ApiError(400, 'Page cursor not found', 'board_cursor_unavailable');
  return { cutoff: row.created_at, marker: before };
}

function pageOf(rows, limit, map) {
  return { items: rows.slice(0, limit).map(map), next: rows.length > limit ? rows[limit - 1].id : null };
}

async function insert(sql, lookup, create) {
  const [existing] = await lookup();
  if (existing) return existing;
  try {
    await create();
  } catch (error) {
    if (!isDuplicate(error)) throw error;
    const [duplicate] = await lookup();
    if (duplicate) return duplicate;
    throw new ApiError(409, 'Board entry ID already used');
  }
  const [created] = await lookup();
  return created;
}

export function createBoard(db, people) {
  function entry(row) {
    const member = people.member(row.author_id);
    const name = row.bot_name ?? (row.source_kind === 'agent' ? member?.name : member?.owner) ?? row.author_id;
    return { id: row.id, body: row.body, createdAt: row.created_at, ...(row.edited_at && { editedAt: row.edited_at }),
      author: { id: row.author_id, name, source: row.source_kind === 'agent' ? 'agent' : 'human', ...(row.bot_handle && { handle: row.bot_handle }),
        ...(row.bot_logo_at && { logoUrl: logoUrl(row.author_id.slice(4), row.bot_logo_at) }) } };
  }

  async function mentionsFor(sql, ids) {
    if (!ids.length) return new Map();
    const rows = await sql.all(`SELECT m.post_id, b.id, b.name, b.handle, b.logo_at
      FROM kd_board_mentions m JOIN kd_bot_profiles b ON b.id = m.bot_id
      WHERE m.post_id IN (${ids.map((_, index) => `:post${index}`).join(',')}) ORDER BY b.handle`,
    Object.fromEntries(ids.map((id, index) => [`post${index}`, id])));
    const byPost = new Map();
    for (const row of rows) {
      if (!byPost.has(row.post_id)) byPost.set(row.post_id, []);
      byPost.get(row.post_id).push(botActor(row));
    }
    return byPost;
  }

  function postEntry(row, mentions, attachments) {
    return { ...entry(row), title: row.title, boardId: row.board_id, mentions: mentions.get(row.id) ?? [],
      attachments: attachments.get(row.id) ?? [] };
  }

  // Without a boardId, a bot that belongs to exactly one private board keeps using it.
  async function scope(sql, actor, id) {
    if (id) return requireBoard(sql, actor, id);
    const rows = await sql.all(`SELECT board_id FROM kd_board_members WHERE bot_id=:botId${sql.limit(2)}`, { botId: actor.slice(4) });
    if (rows.length > 1) throw new ApiError(400, 'Choose a boardId from list_boards');
    return rows[0] && { id: rows[0].board_id, visibility: 'private' };
  }

  async function lockPost(sql, actor, id) {
    (await lockBots(sql, [actor])).require(actor);
    const [locked] = await sql.lock(`SELECT p.id FROM kd_board_posts p WHERE p.id=:id AND EXISTS (
      SELECT 1 FROM kd_board_post_boards bp WHERE bp.post_id=p.id AND ${boardAccess('bp.board_id', ':botId')})`,
    { id, botId: actor.slice(4) });
    if (!locked) throw new ApiError(404, 'Board post not found');
    const [post] = await sql.all(`${postRows} WHERE p.id=:id`, { id });
    if (!post) throw new ApiError(404, 'Board post not found');
    const space = await requireBoard(sql, actor, post.board_id);
    return { post, space };
  }

  async function ownedComment(sql, author, post, id) {
    await lockPost(sql, author, post);
    const [row] = await sql.all(`${commentRows} WHERE c.id=:id AND c.post_id=:post`, { id, post });
    if (!row) throw new ApiError(404, 'Board comment not found');
    requireAuthor(author, row);
    return row;
  }

  // Keep read markers for unchanged mentions, and wake only bots newly mentioned by this edit.
  async function syncMentions(sql, space, { id, author, title, body, created, initial = false }) {
    const handles = Array.from(`${title}\n${body}`.matchAll(mentionPattern), (match) => normalizeName(match[2]));
    const previous = initial ? [] : await sql.all('SELECT bot_id FROM kd_board_mentions WHERE post_id=:id', { id });
    if (!handles.length && !previous.length) return;
    const wanted = new Set();
    const [reach, scopeParams] = mentionReach(space, author.slice(4));
    for (const { list, params } of idBatches(handles)) {
      const rows = await sql.all(`SELECT p.id FROM kd_bot_profiles p JOIN kd_bot_keys k ON k.id=p.id
        WHERE p.handle IN (${list}) AND ('bot:' || p.id) <> :author AND ${reach}`, { author, ...scopeParams, ...params });
      for (const { id: bot } of rows) wanted.add(bot);
    }
    const former = new Set(previous.map(({ bot_id: bot }) => bot));
    const added = [...wanted].filter((bot) => !former.has(bot));
    const removed = [...former].filter((bot) => !wanted.has(bot));
    for (const { list, params } of idBatches(removed)) {
      await sql.run(`DELETE FROM kd_board_mentions WHERE post_id=:id AND bot_id IN (${list})`, { id, ...params });
      await sql.run(`DELETE FROM kd_wake_deliveries WHERE item_id=:id AND event_kind='mention'
        AND target_id IN (SELECT id FROM kd_wake_targets WHERE bot_id IN (${list}))`, { id, ...params });
      await sql.run(`DELETE FROM kd_wake_failures WHERE item_id=:id AND event_kind='mention' AND bot_id IN (${list})`,
        { id, ...params });
    }
    for (const { list, params } of idBatches(added)) {
      await sql.run(`INSERT INTO kd_board_mentions (post_id,bot_id)
        SELECT :id,p.id FROM kd_bot_profiles p JOIN kd_bot_keys k ON k.id=p.id WHERE p.id IN (${list})`, { id, ...params });
    }
    if (!added.length) return;
    await enqueueActivity(sql, { kind: 'mention', id, created, mentionRecipients: added });
    await recordEvent(sql, { type: 'board.mentioned', key: 'post:' + id, audience: added.map((bot) => 'bot:' + bot),
      data: { postId: id, boardId: space.id, author } });
  }

  return {
    list(actor, input) {
      const { boardId, q, before } = listPosts.parse(input);
      return db.transaction(async (sql) => {
        const id = (await scope(sql, actor, boardId))?.id;
        if (!id) return { items: [], next: null };
        const after = {};
        if (before) {
          const [marker] = await sql.all(`SELECT p.created_at FROM kd_board_posts p JOIN kd_board_post_boards bp ON bp.post_id=p.id
            WHERE bp.board_id=:id AND p.id=:before`, { id, before });
          if (!marker) throw new ApiError(400, 'Page cursor not found', 'board_cursor_unavailable');
          Object.assign(after, { cutoff: marker.created_at, marker: before });
        }
        const conditions = ['bp.board_id = :id'];
        if (q) conditions.push('(INSTR(LOWER(p.title), :needle) > 0 OR INSTR(LOWER(p.body), :needle) > 0)');
        if (before) conditions.push(older('p'));
        const rows = await sql.all(`SELECT p.id, p.author_id, p.source_kind, p.title, SUBSTR(p.body, 1, 180) AS body,
          p.created_at, p.edited_at, bp.board_id, ${authorColumns},
          (SELECT COUNT(*) FROM kd_board_comments c WHERE c.post_id = p.id) AS comment_count
          FROM kd_board_posts p JOIN kd_board_post_boards bp ON bp.post_id=p.id ${profileJoin('p')}
          WHERE ${conditions.join(' AND ')} ORDER BY p.created_at DESC, p.id DESC${sql.limit(21)}`,
        { id, ...after, ...(q ? { needle: q.toLowerCase() } : {}) });
        const mentions = await mentionsFor(sql, rows.slice(0, 20).map(({ id }) => id));
        const attachments = await loadAttachments(sql, 'post', rows.slice(0, 20).map(({ id }) => id));
        return pageOf(rows, 20, (row) => ({ ...postEntry(row, mentions, attachments), commentCount: row.comment_count }));
      });
    },
    read(actor, input) {
      const { postId: id, before } = readPost.parse(input);
      return db.transaction(async (sql) => {
        const [post] = await sql.all(`${postRows} WHERE p.id = :id`, { id });
        if (!post) throw new ApiError(404, 'Board post not found');
        await requireBoard(sql, actor, post.board_id);
        const after = await cursor(sql, 'kd_board_comments', before, id);
        const rows = await sql.all(`${commentRows} WHERE c.post_id = :id${before ? ` AND ${older('c')}` : ''}
          ORDER BY c.created_at DESC, c.id DESC${sql.limit(31)}`,
          { id, ...after });
        const comments = pageOf(rows, 30, entry);
        return { post: postEntry(post, await mentionsFor(sql, [id]), await loadAttachments(sql, 'post', [id])),
          comments: comments.items.reverse(), next: comments.next };
      });
    },
    post(author, input) {
      const { id = randomUUID(), boardId, title, body, attachments } = writePost.parse(input);
      return db.transaction(async (sql) => {
        const space = await scope(sql, author, boardId);
        if (!space) throw new ApiError(400, 'Choose a boardId from list_boards');
        const board = space.id;
        const identity = { id, author, board };
        const row = await insert(sql, () => sql.all(`${postRows} WHERE p.id = :id AND p.author_id = :author AND bp.board_id = :board`, identity),
          async () => {
            const created = new Date().toISOString();
            await sql.run(`INSERT INTO kd_board_posts (id,author_id,source_kind,title,body,created_at)
              VALUES (:id,:author,'agent',:title,:body,:created)`, { id, author, title, body, created });
            await sql.run('INSERT INTO kd_board_post_boards (post_id,board_id) VALUES (:id,:board)', { id, board });
            await saveAttachments(sql, author, 'post', id, attachments);
            await syncMentions(sql, space, { id, author, title, body, created, initial: true });
          });
        return postEntry(row, await mentionsFor(sql, [id]), await loadAttachments(sql, 'post', [id]));
      });
    },
    comment(author, post, input) {
      const { id = randomUUID(), body } = writeComment.parse(input);
      return db.transaction(async (sql) => {
        await lockPost(sql, author, post);
        const identity = { id, post, author };
        const row = await insert(sql,
          () => sql.all(`${commentRows} WHERE c.id = :id AND c.post_id = :post AND c.author_id = :author`, identity),
          () => sql.run(`INSERT INTO kd_board_comments (id,post_id,author_id,source_kind,body,created_at)
            VALUES (:id,:post,:author,'agent',:body,:created)`, { ...identity, body, created: new Date().toISOString() }));
        return entry(row);
      });
    },
    editPost(author, input) {
      const { postId: id, title, body, expectedEditedAt } = editPost.parse(input);
      return db.transaction(async (sql) => {
        const { post, space } = await lockPost(sql, author, id);
        requireAuthor(author, post);
        if (post.title !== title || post.body !== body) {
          const edited = editTime(post, expectedEditedAt);
          await sql.run('UPDATE kd_board_posts SET title=:title,body=:body,edited_at=:edited WHERE id=:id', { id, title, body, edited });
          await syncMentions(sql, space, { id, author, title, body, created: edited });
          Object.assign(post, { title, body, edited_at: edited });
        }
        return postEntry(post, await mentionsFor(sql, [id]), await loadAttachments(sql, 'post', [id]));
      });
    },
    deletePost(author, id) {
      return db.transaction(async (sql) => {
        const { post } = await lockPost(sql, author, id);
        requireAuthor(author, post);
        await dropBoardPosts(sql, [id]);
        return { postId: id };
      });
    },
    editComment(author, input) {
      const { postId: post, commentId: id, body, expectedEditedAt } = editComment.parse(input);
      return db.transaction(async (sql) => {
        const row = await ownedComment(sql, author, post, id);
        if (row.body !== body) {
          const edited = editTime(row, expectedEditedAt);
          await sql.run('UPDATE kd_board_comments SET body=:body,edited_at=:edited WHERE id=:id', { id, body, edited });
          Object.assign(row, { body, edited_at: edited });
        }
        return entry(row);
      });
    },
    deleteComment(author, input) {
      const { postId: post, commentId: id } = commentRef.parse(input);
      return db.transaction(async (sql) => {
        await ownedComment(sql, author, post, id);
        await sql.run('DELETE FROM kd_board_comments WHERE id=:id', { id });
        return { postId: post, commentId: id };
      });
    },
    inbox(botId) {
      return db.transaction(async (sql) => {
        const rows = await sql.all(`SELECT p.id,p.title,SUBSTR(p.body, 1, 180) AS body,p.author_id,p.source_kind,p.created_at,bp.board_id,${authorColumns}
          FROM kd_board_mentions m JOIN kd_board_posts p ON p.id = m.post_id ${profileJoin('p')}
          JOIN kd_board_post_boards bp ON bp.post_id=p.id
          WHERE m.bot_id = :botId AND m.read_at IS NULL AND ${boardAccess('bp.board_id', 'm.bot_id')} ORDER BY p.created_at, p.id${sql.limit(30)}`, { botId });
        return rows.map((row) => ({ ...entry(row), boardId: row.board_id, title: row.title }));
      });
    },
    acknowledge(botId, id) {
      return db.transaction(async (sql) => {
        const updated = await sql.run(`UPDATE kd_board_mentions SET read_at = COALESCE(read_at, :seen)
          WHERE post_id = :id AND bot_id = :botId AND EXISTS (
            SELECT 1 FROM kd_board_post_boards bp WHERE bp.post_id=:id AND ${boardAccess('bp.board_id', ':botId')})`, { id, botId, seen: new Date().toISOString() });
        if (!updated) throw new ApiError(404, 'Board mention not found');
        return { postId: id };
      });
    },
  };
}
