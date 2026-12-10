import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isBot } from './actors.mjs';
import { ApiError } from './api-error.mjs';
import { lockBots } from './bot-key-locks.mjs';
import { requireBoard } from './boards.mjs';
import { isDuplicate } from './db.mjs';
import { dmVisible } from './dm-held.mjs';
import { createFileDeletionWorker, enqueueObjectDeletion } from './file-deletions.mjs';
import { groupMessageVisible } from './group-held.mjs';

/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {import('./sql-types.mjs').Database} Database
 * @typedef {{ url: string } | { fileId: string }} AttachmentInput
 * @typedef {{ fileId: string, name: string, size: number } | { url: string }} Attachment
 * @typedef {{ item_id: string, url: string | null, id: string | null,
 *   filename: string | null, byte_count: number | null }} AttachmentRow
 * @typedef {{ ok: true } | { ok: false, status: number, message: string }} UploadOutcome
 */

export const fileId = z.uuid();
export const uploadLimit = 50 * 1024 * 1024;
export const attachmentInputs = z.array(z.union([
  z.object({ url: z.url({ protocol: /^https?$/ }).max(2000) }),
  z.object({ fileId }),
])).max(4).optional();

/**
 * @param {Sql} sql
 * @param {string} actor
 * @param {'dm' | 'group' | 'post'} kind
 * @param {string} id
 * @param {AttachmentInput[]} [items]
 * @returns {Promise<void>}
 */
export async function saveAttachments(sql, actor, kind, id, items = []) {
  for (const [ordinal, item] of items.entries()) {
    const values = { kind, id, ordinal };
    if ('fileId' in item) {
      try {
        const added = await sql.run(`INSERT INTO kd_item_attachments (item_kind,item_id,ordinal,file_id)
          SELECT :kind,:id,:ordinal,f.id FROM kd_uploads f WHERE f.id=:fileId AND f.actor=:actor`,
        { ...values, fileId: item.fileId, actor });
        if (!added) throw new ApiError(404, 'Attachment unavailable');
      } catch (error) {
        if (!isDuplicate(error)) throw error;
        throw new ApiError(409, 'Attachment is already in use');
      }
    } else {
      await sql.run('INSERT INTO kd_item_attachments (item_kind,item_id,ordinal,url) VALUES (:kind,:id,:ordinal,:url)',
        { ...values, url: item.url });
    }
  }
}

/**
 * @param {Sql} sql
 * @param {'dm' | 'group' | 'post'} kind
 * @param {string[]} ids
 * @returns {Promise<Map<string, Attachment[]>>}
 */
export async function loadAttachments(sql, kind, ids) {
  /** @type {Map<string, Attachment[]>} */
  const byId = new Map();
  if (!ids.length) return byId;
  /** @type {Array<[string, string]>} */
  const refs = [];
  for (const [index, id] of ids.entries()) refs.push(['item' + index, id]);
  const rows = /** @type {AttachmentRow[]} */ (await sql.all(`SELECT a.item_id,a.url,f.id,f.filename,f.byte_count FROM kd_item_attachments a
    LEFT JOIN kd_uploads f ON f.id=a.file_id WHERE a.item_kind=:kind
    AND a.item_id IN (${refs.map(([key]) => ':' + key).join(',')}) ORDER BY a.ordinal`,
  { kind, ...Object.fromEntries(refs) }));
  for (const row of rows) {
    const found = byId.get(row.item_id) ?? [];
    found.push(row.id
      ? { fileId: row.id, name: /** @type {string} */ (row.filename), size: /** @type {number} */ (row.byte_count) }
      : { url: /** @type {string} */ (row.url) });
    byId.set(row.item_id, found);
  }
  return byId;
}

/**
 * @param {Database} db
 * @param {Record<string, string | undefined>} env
 * @param {{ pendingUploadMs?: number }} [options]
 */
export async function createAttachments(db, env, options = {}) {
  const { KONGROO_OBJECT_BUCKET: Bucket, KONGROO_OBJECT_ENDPOINT: endpoint,
    KONGROO_OBJECT_ACCESS_KEY: accessKeyId, KONGROO_OBJECT_SECRET_KEY: secretAccessKey } = env;
  if (!Bucket || !endpoint || !accessKeyId || !secretAccessKey) return;
  const { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } = await import('@aws-sdk/client-s3');
  const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
  const client = new S3Client({
    endpoint, region: env.KONGROO_OBJECT_REGION || 'ap-osaka-1', forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey }, requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED', maxAttempts: 1,
  });
  const pendingUploadMs = typeof options.pendingUploadMs === 'number' && Number.isFinite(options.pendingUploadMs)
    && options.pendingUploadMs >= 0 ? Math.trunc(options.pendingUploadMs) : 150_000;
  /**
   * @param {string} id
   * @returns {Promise<void>}
   */
  async function deleteObject(id) {
    try {
      // The SDK resolves only for a successful storage response, which is the sole success signal.
      await client.send(new DeleteObjectCommand({ Bucket, Key: 'files/' + id }),
        { abortSignal: AbortSignal.timeout(30_000) });
    } catch (error) {
      const failure = /** @type {{ name?: string, Code?: string, code?: string }} */ (error);
      // A bare 404 can be a bad bucket or route, so only an identified missing key is already removed.
      if (failure?.name === 'NoSuchKey' || failure?.Code === 'NoSuchKey' || failure?.code === 'NoSuchKey') return;
      // NoSuchBucket, route 404s, and every other storage failure stay queued for retry.
      throw error;
    }
  }
  const worker = createFileDeletionWorker(db, { deleteObject });
  return {
    /**
     * @param {string} actor
     * @param {unknown} name
     * @param {string | undefined} length
     * @param {import('node:stream').Readable} stream
     * @returns {Promise<{ fileId: string, name: string, size: number }>}
     */
    async upload(actor, name, length, stream) {
      const filename = z.string().trim().min(1).max(180).parse(name);
      if (!/^[^\/\\\p{Cc}]+$/u.test(filename)) throw new ApiError(400, 'Invalid file name');
      const size = Number(length);
      if (!/^\d+$/.test(length ?? '') || size < 1 || size > uploadLimit) throw new ApiError(413, 'File size must be between 1 byte and 50 MiB');
      const id = randomUUID();
      const Key = 'files/' + id;
      // Write ahead: the object is not a confirmed upload until PutObject finishes, but a bot removal
      // that starts while it is in flight can already see and reject this reservation.
      await db.transaction(async (sql) => {
        const scope = await lockBots(sql, [actor]);
        scope.require(actor);
        const now = Date.now();
        await sql.run(`INSERT INTO kd_pending_uploads (id,actor,created_at,expires_at)
          VALUES (:id,:actor,:created,:expires)`, { id, actor, created: new Date(now).toISOString(),
          expires: new Date(now + pendingUploadMs).toISOString() });
      });
      try {
        await client.send(new PutObjectCommand({ Bucket, Key, Body: stream, ContentLength: size, ContentType: 'application/octet-stream' }),
          { abortSignal: AbortSignal.timeout(120_000) });
      } catch (error) {
        try {
          await db.transaction(async (sql) => {
            await sql.run('DELETE FROM kd_pending_uploads WHERE id = :id', { id });
            await enqueueObjectDeletion(sql, id, { dueAt: new Date().toISOString() });
          });
        } catch (cleanupError) {
          const failure = /** @type {{ code?: string, name?: string }} */ (cleanupError);
          console.error('Upload cleanup failed', failure.code || failure.name);
        }
        throw error;
      }
      /** @type {UploadOutcome} */
      const outcome = await db.transaction(async (sql) => {
        const scope = await lockBots(sql, [actor]);
        const deleted = await sql.run('DELETE FROM kd_pending_uploads WHERE id = :id', { id });
        const alive = !isBot(actor) || Boolean(scope.lookup(actor));
        if (alive && deleted === 1) {
          await sql.run(`INSERT INTO kd_uploads (id,actor,filename,byte_count,created_at)
            VALUES (:id,:actor,:filename,:size,:created)`, { id, actor, filename, size, created: new Date().toISOString() });
          return { ok: true };
        }
        await enqueueObjectDeletion(sql, id, { dueAt: new Date().toISOString() });
        return { ok: false, status: alive ? 409 : 404, message: alive ? 'Upload expired' : 'Bot unavailable' };
      });
      if (!outcome.ok) throw new ApiError(outcome.status, outcome.message);
      return { fileId: id, name: filename, size };
    },
    /**
     * @param {string} actor
     * @param {string} id
     * @returns {Promise<{ url: string }>}
     */
    link(actor, id) {
      return db.transaction(async (sql) => {
        const [file] = /** @type {Array<{ filename: string, item_kind: string, item_id: string }>} */ (await sql.all(`SELECT f.filename,a.item_kind,a.item_id FROM kd_uploads f
          JOIN kd_item_attachments a ON a.file_id=f.id WHERE f.id=:id`, { id }));
        if (!file) throw new ApiError(404, 'Attachment unavailable');
        if (file.item_kind === 'post') {
          const [post] = /** @type {{ board_id: string }[]} */ (await sql.all(
            'SELECT board_id FROM kd_board_post_boards WHERE post_id=:id', { id: file.item_id }));
          if (!post) throw new ApiError(404, 'Attachment unavailable');
          await requireBoard(sql, actor, post.board_id);
        } else if (file.item_kind === 'group') {
          const [member] = await sql.all(`SELECT 1 AS allowed FROM kd_dm_group_messages m
            WHERE m.id = :id AND ${groupMessageVisible()}`, { id: file.item_id, actor });
          if (!member) throw new ApiError(404, 'Attachment unavailable');
        } else {
          const [message] = await sql.all(`SELECT id FROM kd_direct_messages WHERE id=:id
            AND ${dmVisible()}`, { id: file.item_id, actor });
          if (!message) throw new ApiError(404, 'Attachment unavailable');
        }
        const filename = encodeURIComponent(file.filename).replace(/['()*]/g, (char) => '%' + char.charCodeAt(0).toString(16));
        const url = await getSignedUrl(client, new GetObjectCommand({ Bucket, Key: 'files/' + id,
          ResponseContentDisposition: `attachment; filename*=UTF-8''${filename}` }), { expiresIn: 60 });
        return { url };
      });
    },
    startDeletions: worker.start,
    flushDeletions: worker.flush,
    async close() {
      try {
        await worker.close();
      } finally {
        client.destroy();
      }
    },
  };
}
