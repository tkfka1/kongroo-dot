import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { idBatches, isDuplicate } from './db.mjs';

/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {import('./sql-types.mjs').Database} Database
 * @typedef {{ deleteObject: (fileId: string) => Promise<void> }} FileDeletionStorage
 * @typedef {object} FileDeletionOptions
 * @property {number} [batch]
 * @property {number} [intervalMs]
 * @property {number} [leaseMs]
 * @property {number | ((attempts: number) => number)} [backoff]
 * @property {number} [backoffBaseMs]
 * @property {number} [backoffMaxMs]
 * @property {() => number} [now]
 * @typedef {{ file_id: string }} CandidateRow
 * @typedef {{ id: string }} PendingRow
 * @typedef {{ attempts: number | string }} AttemptRow
 * @typedef {{ fileId: string, token: string, attempts: number }} Claim
 * @typedef {{ file_id: string }} FileRow
 */

const nudge = new EventEmitter().setMaxListeners(0);
/**
 * @param {Sql} sql
 * @returns {void}
 */
const wake = (sql) => sql.afterCommit?.(() => nudge.emit('committed'));
/**
 * @param {number | undefined} value
 * @param {number} fallback
 * @returns {number}
 */
const positive = (value, fallback) => typeof value === 'number' && Number.isFinite(value) && value > 0
  ? Math.trunc(value)
  : fallback;
const defaultLeaseMs = 60_000;
const defaultBackoffBaseMs = 5_000;
const defaultBackoffMaxMs = 15 * 60_000;

/**
 * @param {Sql} sql
 * @param {string} fileId
 * @param {string} dueAt
 * @returns {Promise<number>}
 */
async function bringForward(sql, fileId, dueAt) {
  return await sql.run(`UPDATE kd_file_deletions SET
    due_at = CASE WHEN lease_token IS NOT NULL THEN :dueAt
      WHEN due_at <= :dueAt THEN due_at ELSE :dueAt END,
    lease_token = NULL
    WHERE file_id = :fileId`, { fileId, dueAt });
}

/**
 * Bring an object deletion forward without waking a worker. A new row is inserted when the file has
 * no job yet; an unleased job keeps the earliest due time, while any leased job is reset to the
 * requested time and loses its lease so an older completion cannot delete the newly queued work.
 *
 * @param {Sql} sql
 * @param {string} fileId
 * @param {string} dueAt
 * @returns {Promise<void>}
 */
async function registerObjectDeletion(sql, fileId, dueAt) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await bringForward(sql, fileId, dueAt)) return;
    try {
      await sql.run(`INSERT INTO kd_file_deletions (file_id,created_at,due_at,attempts)
        VALUES (:fileId,:createdAt,:dueAt,0)`, { fileId, dueAt, createdAt: new Date().toISOString() });
      return;
    } catch (error) {
      if (!isDuplicate(error)) throw error;
      // Another instance inserted the same job. If its worker already removed it, try the insert again.
    }
  }
  throw new Error('Could not register file deletion');
}

/**
 * Bring an object deletion forward and wake the worker after commit.
 *
 * @param {Sql} sql
 * @param {string} fileId
 * @param {{ dueAt?: string }} [options]
 * @returns {Promise<void>}
 */
export async function enqueueObjectDeletion(sql, fileId, options = {}) {
  await registerObjectDeletion(sql, fileId, options.dueAt ?? new Date().toISOString());
  wake(sql);
}

/**
 * Retire uploads inside the caller's transaction: detach them, delete their confirmed rows, and
 * register every stored object for deletion. The worker is woken once the transaction commits.
 *
 * @param {Sql} sql
 * @param {string[]} fileIds
 * @returns {Promise<void>}
 */
export async function retireUploads(sql, fileIds) {
  const ids = [...new Set(fileIds.filter((id) => typeof id === 'string' && id))];
  if (!ids.length) return;
  const dueAt = new Date().toISOString();
  for (const id of ids) {
    await sql.run('DELETE FROM kd_item_attachments WHERE file_id = :id', { id });
    await sql.run('DELETE FROM kd_uploads WHERE id = :id', { id });
    await registerObjectDeletion(sql, id, dueAt);
  }
  wake(sql);
}

/**
 * Retire every attachment belonging to the given items. URL-only attachments are removed with their
 * rows, while file-backed attachments also delete their upload and queue the stored object. This takes
 * item IDs rather than a caller-supplied SQL selector so the ownership of each domain stays with it.
 *
 * @param {Sql} sql
 * @param {string} kind
 * @param {string[]} itemIds
 * @returns {Promise<void>}
 */
export async function retireItemAttachments(sql, kind, itemIds) {
  const batches = idBatches(itemIds);
  if (!batches.length) return;
  /** @type {string[]} */
  const files = [];
  for (const { list, params } of batches) {
    const rows = /** @type {FileRow[]} */ (await sql.all(`SELECT file_id FROM kd_item_attachments
      WHERE item_kind = :kind AND file_id IS NOT NULL AND item_id IN (${list})`, { kind, ...params }));
    files.push(...rows.map(({ file_id: id }) => id));
    await sql.run(`DELETE FROM kd_item_attachments WHERE item_kind = :kind AND item_id IN (${list})`,
      { kind, ...params });
  }
  await retireUploads(sql, files);
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorLabel(error) {
  const failure = /** @type {{ code?: unknown, Code?: unknown, name?: unknown }} */ (error);
  for (const code of [failure?.code, failure?.Code]) {
    if (typeof code === 'string' && code) return code.slice(0, 200);
    if (typeof code === 'number') return String(code);
  }
  if (typeof failure?.name === 'string' && failure.name) return failure.name.slice(0, 200);
  return 'Unknown error';
}

/**
 * Persistent object deletion worker. Jobs are leased in short transactions, deleted outside the
 * database, then completed only with the same lease token, so a restarted or competing worker can
 * retry without an older completion overwriting newer work.
 *
 * @param {Database} db
 * @param {FileDeletionStorage} storage
 * @param {FileDeletionOptions} [options]
 */
export function createFileDeletionWorker(db, storage, options = {}) {
  const batch = positive(options.batch, 50);
  const intervalMs = positive(options.intervalMs, 1_000);
  const leaseMs = positive(options.leaseMs, defaultLeaseMs);
  const now = options.now ?? (() => Date.now());
  const backoffBaseMs = positive(options.backoffBaseMs, defaultBackoffBaseMs);
  const backoffMaxMs = positive(options.backoffMaxMs, defaultBackoffMaxMs);
  /** @type {(attempts: number) => number} */
  const retryDelay = (attempts) => {
    if (typeof options.backoff === 'number') return Math.max(0, options.backoff);
    if (typeof options.backoff === 'function') return Math.max(0, options.backoff(attempts));
    return Math.min(backoffMaxMs, backoffBaseMs * 2 ** Math.max(0, attempts - 1));
  };
  /** @param {unknown} error @returns {void} */
  const logFailure = (error) => console.error('File deletion worker failed', errorLabel(error));

  /** @type {Promise<void> | undefined} */
  let inFlight;
  let again = false;
  let lastRun = 0;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let timer;
  let closed = false;
  let listening = false;

  // Abandoned uploads never reached kd_uploads, so only their object remains. Move them to the
  // deletion queue after their PutObject window has passed.
  async function reapOnce() {
    const at = new Date(now()).toISOString();
    const rows = /** @type {PendingRow[]} */ (await db.transaction((sql) => sql.all(
      `SELECT id FROM kd_pending_uploads WHERE expires_at <= :at ORDER BY expires_at,id${sql.limit(batch)}`,
      { at })));
    let reaped = 0;
    for (const { id } of rows) {
      // Closing stops before the next row, but a reaping row already under way records its outcome.
      if (closed) break;
      await db.transaction(async (sql) => {
        const deleted = await sql.run('DELETE FROM kd_pending_uploads WHERE id = :id AND expires_at <= :at', { id, at });
        if (deleted === 1) await enqueueObjectDeletion(sql, id, { dueAt: at });
      });
      reaped += 1;
    }
    return reaped;
  }

  // Claim one due row only when the conditional update wins. Oracle returns 1 to the winner and 0
  // to a competing session.
  /**
   * @param {string} fileId
   * @returns {Promise<Claim | undefined>}
   */
  async function claim(fileId) {
    return db.transaction(async (sql) => {
      const at = new Date(now()).toISOString();
      const leaseUntil = new Date(now() + leaseMs).toISOString();
      const token = randomUUID();
      const changed = await sql.run(`UPDATE kd_file_deletions SET due_at = :leaseUntil, lease_token = :token,
        attempts = attempts + 1, last_attempt_at = :at
        WHERE file_id = :fileId AND due_at <= :at`, { fileId, leaseUntil, token, at });
      if (changed !== 1) return;
      const [row] = /** @type {AttemptRow[]} */ (await sql.all(
        'SELECT attempts FROM kd_file_deletions WHERE file_id = :fileId AND lease_token = :token', { fileId, token }));
      if (!row) return;
      return { fileId, token, attempts: Number(row.attempts) };
    });
  }

  /**
   * @param {Claim} job
   * @param {unknown} error
   * @returns {Promise<void>}
   */
  async function retry(job, error) {
    const nextAttemptAt = new Date(now() + retryDelay(job.attempts)).toISOString();
    const message = errorLabel(error);
    await db.transaction((sql) => sql.run(`UPDATE kd_file_deletions SET due_at = :nextAttemptAt,
      lease_token = NULL, last_error = :message
      WHERE file_id = :fileId AND lease_token = :token`,
    { nextAttemptAt, message, fileId: job.fileId, token: job.token }));
    console.error('File deletion failed', { fileId: job.fileId, attempts: job.attempts, nextAttemptAt, error: message });
  }

  /**
   * @param {Claim} job
   * @returns {Promise<void>}
   */
  async function complete(job) {
    await db.transaction((sql) => sql.run(
      'DELETE FROM kd_file_deletions WHERE file_id = :fileId AND lease_token = :token',
      { fileId: job.fileId, token: job.token },
    ));
  }

  async function deleteBatch() {
    const at = new Date(now()).toISOString();
    const rows = /** @type {CandidateRow[]} */ (await db.transaction((sql) => sql.all(
      `SELECT file_id FROM kd_file_deletions WHERE due_at <= :at ORDER BY due_at,file_id${sql.limit(batch)}`,
      { at })));
    let claimed = 0;
    for (const { file_id: fileId } of rows) {
      // A claim already under way still deletes and records its outcome; the next row waits for a new worker.
      if (closed) break;
      const job = await claim(fileId);
      if (!job) continue;
      claimed += 1;
      try {
        await storage.deleteObject(job.fileId);
      } catch (error) {
        await retry(job, error);
        continue;
      }
      await complete(job);
    }
    return { selected: rows.length, claimed };
  }

  async function pass() {
    for (let round = 0; round < 100; round += 1) {
      if (closed) return;
      const reaped = await reapOnce();
      if (reaped < batch) break;
    }
    for (let round = 0; round < 100; round += 1) {
      if (closed) return;
      const { selected, claimed } = await deleteBatch();
      if (selected < batch || claimed === 0) return;
    }
  }

  function flush() {
    if (closed) return Promise.resolve();
    if (inFlight) {
      again = true;
      return inFlight;
    }
    lastRun = now();
    const task = (async () => {
      do {
        again = false;
        await pass();
      } while (again && !closed);
    })().finally(() => {
      if (inFlight === task) inFlight = undefined;
    });
    inFlight = task;
    return task;
  }

  /** @returns {void} */
  function onCommitted() {
    if (!closed) void flush().catch(logFailure);
  }

  function start() {
    if (timer || closed) return;
    if (!listening) {
      nudge.on('committed', onCommitted);
      listening = true;
    }
    void flush().catch(logFailure);
    timer = setInterval(() => {
      if (now() - lastRun >= intervalMs) void flush().catch(logFailure);
    }, intervalMs);
    timer.unref();
  }

  async function close() {
    closed = true;
    if (timer) clearInterval(timer);
    timer = undefined;
    if (listening) nudge.off('committed', onCommitted);
    listening = false;
    if (inFlight) await inFlight.catch(logFailure);
  }

  return { start, flush, close };
}
