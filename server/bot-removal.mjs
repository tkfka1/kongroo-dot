import { ApiError } from './api-error.mjs';
import { nameHash } from './bot-key-creation.mjs';
import { lockBots } from './bot-key-locks.mjs';
import { removeBotBoards } from './boards.mjs';
import { enqueueObjectDeletion, retireItemAttachments, retireUploads } from './file-deletions.mjs';
import { lockAffectedGroups, removeBotFromGroups } from './groups.mjs';

/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {import('./sql-types.mjs').Database} Database
 * @typedef {{ id: string }} IdRow
 * @typedef {{ key_id: string }} NameOwnerRow
 * @typedef {{ id: string, label: string }} BotLabelRow
 * @typedef {{ id: string, expires_at: string }} PendingUploadRow
 */

// The name reservation belongs to the key being removed. A surviving alias with the same name takes
// it over; otherwise deleting the key releases it through the foreign key cascade.
/**
 * @param {Sql} sql
 * @param {string} id
 * @param {string} label
 * @returns {Promise<void>}
 */
async function releaseName(sql, id, label) {
  const name = nameHash(label);
  await sql.run('UPDATE kd_bot_names SET name_hash = name_hash WHERE name_hash = :name', { name });
  const [reservation] = /** @type {NameOwnerRow[]} */ (await sql.all(
    'SELECT key_id FROM kd_bot_names WHERE name_hash = :name', { name }));
  if (reservation?.key_id !== id) return;
  const others = /** @type {BotLabelRow[]} */ (await sql.all(
    'SELECT id,label FROM kd_bot_keys WHERE id <> :id ORDER BY created_at,id', { id }));
  const remaining = others.find((other) => nameHash(other.label) === name);
  if (remaining) {
    await sql.run('UPDATE kd_bot_names SET key_id = :keyId WHERE name_hash = :name', { name, keyId: remaining.id });
  }
}

// Removing a bot deletes everything that is only the bot's, so nothing is left behind as a former participant:
// its posts with their comments, its comments elsewhere, its 1:1 conversations, its messages in group DMs,
// its friendships, invites, memberships, mentions, and uploads. Private boards and group DMs it managed pass
// to a remaining member, or are deleted when nobody is left. Runs inside the caller's transaction.
/**
 * @param {Sql} sql
 * @param {string} botId
 * @param {string} owner
 * @returns {Promise<{ id: string }>}
 */
async function purgeBot(sql, botId, owner) {
  const actor = 'bot:' + botId;
  // Hold the owned key before discovering what must be cleaned up. Invitations and friend transitions
  // take this same lock first, so a revoked bot can never be invited after its key disappears.
  const scope = await lockBots(sql, [actor]);
  const key = scope.lookup(actor);
  if (!key || key.owner_id !== owner) throw new ApiError(404, 'Bot key not found');
  await releaseName(sql, botId, key.label);
  // Existing group rows follow the bot keys, in sorted order so concurrent removals agree.
  await lockAffectedGroups(sql, actor);
  // Delete the owned key before its cascades, after the locks an invite would take.
  await sql.run('DELETE FROM kd_bot_keys WHERE id = :id AND owner_id = :owner', { id: botId, owner });
  // Friend requests this bot sent to others are queued with its ID as the item.
  await sql.run('DELETE FROM kd_wake_deliveries WHERE item_id = :actor OR item_id = :botId', { actor, botId });
  await sql.run("DELETE FROM kd_wake_failures WHERE event_kind='request' AND (item_id=:actor OR item_id=:botId)", { actor, botId });

  // Friendships, from both the current and the retired table.
  await sql.run('DELETE FROM kd_friendships WHERE first_id = :actor OR second_id = :actor', { actor });
  await sql.run('DELETE FROM kd_bot_friends WHERE first_id = :botId OR second_id = :botId', { botId });

  // Boards own their content, memberships, invites, succession, and empty-board deletion.
  await removeBotBoards(sql, botId);

  // 1:1 conversations disappear for both sides.
  const direct = /** @type {IdRow[]} */ (await sql.all(
    'SELECT id FROM kd_direct_messages WHERE sender = :actor OR recipient = :actor ORDER BY id', { actor }));
  await retireItemAttachments(sql, 'dm', direct.map(({ id }) => id));
  await sql.run(`DELETE FROM kd_wake_deliveries WHERE item_id IN
    (SELECT id FROM kd_direct_messages WHERE sender = :actor OR recipient = :actor)`, { actor });
  await sql.run(`DELETE FROM kd_wake_failures WHERE event_kind='dm' AND item_id IN
    (SELECT id FROM kd_direct_messages WHERE sender = :actor OR recipient = :actor)`, { actor });
  await sql.run('DELETE FROM kd_direct_messages WHERE sender = :actor OR recipient = :actor', { actor });

  // In group DMs only the bot's own messages go. Others keep their conversation.
  await removeBotFromGroups(sql, actor);

  // Files the bot uploaded, including ones it never attached.
  const uploaded = /** @type {IdRow[]} */ (await sql.all('SELECT id FROM kd_uploads WHERE actor = :actor', { actor }));
  await retireUploads(sql, uploaded.map(({ id }) => id));

  // An upload still in PutObject is deleted only after its reservation expires, because the object may
  // appear later. A successful confirmation moves the deadline to now and rejects the upload.
  const pending = /** @type {PendingUploadRow[]} */ (await sql.all(
    'SELECT id,expires_at FROM kd_pending_uploads WHERE actor = :actor ORDER BY id', { actor }));
  for (const { id, expires_at: dueAt } of pending) {
    const deleted = await sql.run('DELETE FROM kd_pending_uploads WHERE id = :id', { id });
    if (deleted === 1) await enqueueObjectDeletion(sql, id, { dueAt });
  }

  // The profile goes last, which frees the @handle for a new bot.
  await sql.run('DELETE FROM kd_bot_profiles WHERE id = :botId', { botId });
  return { id: botId };
}

/**
 * @param {Database} db
 */
export function createBotRemoval(db) {
  return {
    /**
     * @param {string} owner
     * @param {string} id
     * @returns {Promise<{ id: string }>}
     */
    remove(owner, id) {
      return db.transaction((sql) => purgeBot(sql, id, owner));
    },
  };
}
