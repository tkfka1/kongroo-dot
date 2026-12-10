import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createAttachments } from '../attachments.mjs';
import { createBoards } from '../boards.mjs';
import { createBotKeys } from '../bot-keys.mjs';
import { createBotRemoval } from '../bot-removal.mjs';
import { openDatabase } from '../db.mjs';
import { createFileDeletionWorker, enqueueObjectDeletion } from '../file-deletions.mjs';
import { createGroups } from '../groups.mjs';
import { createApplication } from '../index.mjs';
import { createPeople } from '../people.mjs';
import { sessionId, waitForRowLock } from '../test-support/oracle-lock.mjs';

const options = { skip: !process.env.ORACLE_CONNECT_STRING, timeout: 30_000 };
const botLock = /^SELECT\b.*\bFROM kd_bot_keys\b/i;
const claim = /^UPDATE kd_file_deletions SET\b[\s\S]*attempts\s*=\s*attempts\s*\+/i;

async function fixture(t) {
  const db = await openDatabase(process.env);
  t.after(() => db.close());
  let intercept;
  const observed = {
    transaction: (fn) =>
      db.transaction((sql) => {
        const wrap = (method) => (query, params) => {
          const execute = () => sql[method](query, params);
          return intercept ? intercept(sql, method, query, execute) : execute();
        };
        return fn({ ...sql, lock: wrap('lock'), run: wrap('run') });
      }),
  };
  const bots = await createBotKeys(observed);
  const removal = createBotRemoval(observed);
  const owner = randomUUID();
  const issue = (label = 'bot-' + randomUUID().slice(0, 12)) => bots.issue(owner, { label, preset: 'nuri' });
  const jobs = (fileId) =>
    db.transaction((sql) => sql.all('SELECT * FROM kd_file_deletions WHERE file_id = :fileId', { fileId }));
  return {
    db,
    observed,
    bots,
    owner,
    issue,
    jobs,
    revoke: (id) => removal.remove(owner, id),
    observe(fn) {
      intercept = fn;
    },
  };
}

// Hold a real row lock while the other call reaches its conflicting SQL statement on a separate session.
async function overlap(f, firstQuery, first, secondQuery, second, firstMethod = 'run', secondMethod = 'lock') {
  const locked = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  let phase = 0;
  f.observe(async (sql, method, query, execute) => {
    if (phase === 0 && method === firstMethod && firstQuery.test(query)) {
      phase = 1;
      const sid = await sessionId(sql);
      const result = await execute();
      locked.resolve(sid);
      await release.promise;
      return result;
    }
    if (phase === 1 && method === secondMethod && secondQuery.test(query)) {
      phase = 2;
      const sid = await sessionId(sql);
      const result = execute();
      waiting.resolve(sid);
      return result;
    }
    return execute();
  });
  const failIfDone = (operation, message) => operation.then(() => assert.fail(message));
  const a = first();
  let b;
  try {
    const firstSid = await Promise.race([locked.promise, failIfDone(a, 'First operation finished without its lock')]);
    b = second();
    const secondSid = await Promise.race([waiting.promise, failIfDone(b, 'Second operation finished without waiting')]);
    assert.notEqual(firstSid, secondSid);
    await waitForRowLock(f.db, firstSid, secondSid);
  } finally {
    release.resolve();
    await Promise.allSettled([a, b]);
    f.observe(undefined);
  }
  return Promise.allSettled([a, b]);
}

async function storageEndpoint(t, { beforeResponse, onDelete } = {}) {
  const keys = [];
  const bucket = createServer(async (req, res) => {
    if (req.method === 'DELETE' && onDelete) {
      res.writeHead(204).end();
      onDelete(new URL(req.url, 'http://localhost').pathname.split('/').at(-1));
      return;
    }
    if (req.method !== 'PUT') return res.writeHead(405).end();
    for await (const chunk of req) assert.ok(chunk.length > 0);
    const key = new URL(req.url, 'http://localhost').pathname.split('/').at(-1);
    keys.push(key);
    await beforeResponse?.(key);
    res.writeHead(200).end();
  }).listen(0, '127.0.0.1');
  await once(bucket, 'listening');
  t.after(() => new Promise((resolve) => bucket.close(resolve)));
  return {
    keys,
    env: {
      KONGROO_OBJECT_ENDPOINT: 'http://127.0.0.1:' + bucket.address().port,
      KONGROO_OBJECT_BUCKET: 'oracle-test',
      KONGROO_OBJECT_ACCESS_KEY: 'fixture',
      KONGROO_OBJECT_SECRET_KEY: 'fixture-secret',
    },
  };
}

test('Oracle serializes upload finalization and revocation in both lock orders', options, async (t) => {
  const f = await fixture(t);
  const storage = await storageEndpoint(t);
  const files = await createAttachments(f.observed, storage.env);
  t.after(() => files.close());
  const upload = (id) => files.upload('bot:' + id, 'test.txt', '1', Readable.from([Buffer.from('x')]));

  const first = await f.issue();
  const putReached = Promise.withResolvers();
  const finishPut = Promise.withResolvers();
  const paused = await storageEndpoint(t, {
    async beforeResponse(fileId) {
      putReached.resolve(fileId);
      await finishPut.promise;
    },
  });
  const pausedFiles = await createAttachments(f.observed, paused.env);
  t.after(() => pausedFiles.close());
  const delayed = pausedFiles.upload('bot:' + first.id, 'test.txt', '1', Readable.from([Buffer.from('x')]));
  const rejected = assert.rejects(delayed, { status: 404, message: 'Bot unavailable' });
  let firstFile;
  const removal = /^DELETE FROM kd_bot_keys\b/i;
  try {
    firstFile = await Promise.race([putReached.promise, delayed.then(() => assert.fail('PUT did not pause'))]);
    const [revoked, result] = await overlap(
      f,
      removal,
      () => f.revoke(first.id),
      botLock,
      () => {
        finishPut.resolve();
        return rejected;
      },
    );
    assert.deepEqual(revoked, { status: 'fulfilled', value: { id: first.id } });
    assert.equal(result.status, 'fulfilled');
  } finally {
    finishPut.resolve();
    await rejected;
  }

  const second = await f.issue();
  const [finalized, removed] = await overlap(
    f,
    /^INSERT INTO kd_uploads\b/i,
    () => upload(second.id),
    botLock,
    () => f.revoke(second.id),
  );
  assert.equal(finalized.status, 'fulfilled', finalized.reason?.stack);
  assert.deepEqual(removed, { status: 'fulfilled', value: { id: second.id } });
  assert.equal(finalized.value.fileId, storage.keys[0]);
  for (const fileId of [firstFile, finalized.value.fileId]) {
    const [job] = await f.jobs(fileId);
    assert.ok(job.due_at <= new Date().toISOString());
    assert.deepEqual(
      await f.db.transaction((sql) => sql.all('SELECT id FROM kd_uploads WHERE id = :fileId', { fileId })),
      [],
    );
    await f.db.transaction((sql) => sql.run('DELETE FROM kd_file_deletions WHERE file_id = :fileId', { fileId }));
  }
});

test('Oracle serializes renaming and revocation and releases both name reservations', options, async (t) => {
  const f = await fixture(t);
  const bot = await f.issue();
  const renamed = 'renamed-' + randomUUID().slice(0, 12);
  const [profile, removal] = await overlap(
    f,
    botLock,
    () => f.bots.setProfile(f.owner, bot.id, { name: renamed }),
    botLock,
    () => f.revoke(bot.id),
    'lock',
  );
  assert.equal(profile.status, 'fulfilled', profile.reason?.stack);
  assert.equal(profile.value.handle, renamed);
  assert.deepEqual(removal, { status: 'fulfilled', value: { id: bot.id } });
  assert.equal((await f.issue(bot.label)).label, bot.label);
  assert.equal((await f.issue(renamed)).label, renamed);
});

test('Oracle allows only one worker to claim a due deletion', options, async (t) => {
  const f = await fixture(t);
  const fileId = randomUUID();
  await f.db.transaction((sql) => enqueueObjectDeletion(sql, fileId));
  const calls = [];
  const workers = ['first', 'second'].map((worker) =>
    createFileDeletionWorker(f.observed, {
      async deleteObject(id) {
        calls.push({ worker, id });
      },
    }),
  );
  t.after(() => Promise.all(workers.map((worker) => worker.close())));
  const [first, second] = await overlap(
    f,
    claim,
    () => workers[0].flush(),
    claim,
    () => workers[1].flush(),
    'run',
    'run',
  );
  assert.equal(first.status, 'fulfilled', first.reason?.stack);
  assert.equal(second.status, 'fulfilled', second.reason?.stack);
  assert.deepEqual(calls, [{ worker: 'first', id: fileId }]);
  assert.deepEqual(await f.jobs(fileId), []);
});

for (const staleFailure of [false, true]) {
  test(
    'Oracle recovers an expired lease and fences a stale ' + (staleFailure ? 'failure' : 'completion'),
    options,
    async (t) => {
      const f = await fixture(t);
      const fileId = randomUUID();
      await f.db.transaction((sql) => enqueueObjectDeletion(sql, fileId));
      const firstCalled = Promise.withResolvers();
      const resumeFirst = Promise.withResolvers();
      const secondCalled = Promise.withResolvers();
      const resumeSecond = Promise.withResolvers();
      const leaseMs = 60_000;
      let now = Date.now();
      const makeWorker = (called, resume, shouldFail) =>
        createFileDeletionWorker(
          f.db,
          {
            async deleteObject(id) {
              called.resolve(id);
              await resume.promise;
              if (shouldFail) throw Object.assign(new Error('Late storage response'), { name: 'ServiceUnavailable' });
            },
          },
          { leaseMs, now: () => now },
        );
      const first = makeWorker(firstCalled, resumeFirst, staleFailure);
      const second = makeWorker(secondCalled, resumeSecond, false);
      t.after(() => Promise.all([first.close(), second.close()]));
      const stale = first.flush();
      let current;
      try {
        assert.equal(
          await Promise.race([firstCalled.promise, stale.then(() => assert.fail('Worker did not claim the job'))]),
          fileId,
        );
        const [lease] = await f.jobs(fileId);
        assert.equal(lease.attempts, 1);
        now += leaseMs + 1;
        current = second.flush();
        assert.equal(
          await Promise.race([secondCalled.promise, current.then(() => assert.fail('Worker did not reclaim the job'))]),
          fileId,
        );
        const [reclaimed] = await f.jobs(fileId);
        assert.equal(reclaimed.attempts, 2);
        assert.notEqual(reclaimed.lease_token, lease.lease_token);

        resumeFirst.resolve();
        await stale;
        assert.deepEqual(await f.jobs(fileId), [reclaimed]);
      } finally {
        resumeFirst.resolve();
        resumeSecond.resolve();
        await Promise.allSettled([stale, current]);
      }
      await current;
      assert.deepEqual(await f.jobs(fileId), []);
    },
  );
}

test('Oracle re-registration fences a still-running worker whose lease has expired', options, async (t) => {
  const f = await fixture(t);
  const fileId = randomUUID();
  let now = Date.now();
  const leaseMs = 60_000;
  await f.db.transaction((sql) => enqueueObjectDeletion(sql, fileId, { dueAt: new Date(now).toISOString() }));
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const calls = [];
  const worker = createFileDeletionWorker(
    f.db,
    {
      async deleteObject(id) {
        calls.push(id);
        entered.resolve();
        await finish.promise;
      },
    },
    { now: () => now, leaseMs },
  );
  t.after(() => worker.close());
  const stale = worker.flush();
  try {
    await Promise.race([entered.promise, stale.then(() => assert.fail('Worker did not claim the job'))]);
    now += leaseMs + 1;
    await f.db.transaction((sql) => enqueueObjectDeletion(sql, fileId, { dueAt: new Date(now).toISOString() }));
    assert.equal((await f.jobs(fileId))[0].lease_token, null);
  } finally {
    finish.resolve();
    await stale;
  }
  await worker.flush();
  assert.deepEqual(calls, [fileId, fileId]);
  assert.deepEqual(await f.jobs(fileId), []);
});

test('a production app starts processing persisted Oracle deletion jobs at startup', options, async (t) => {
  const f = await fixture(t);
  const fileId = randomUUID();
  await f.db.transaction((sql) => enqueueObjectDeletion(sql, fileId));
  const deleted = Promise.withResolvers();
  const deadline = AbortSignal.timeout(10_000);
  deadline.addEventListener('abort', () => deleted.reject(deadline.reason), { once: true });
  deleted.promise.catch(() => {}); // The startup SQL can outlive the deadline.
  const storage = await storageEndpoint(t, { onDelete: deleted.resolve });
  const app = await createApplication({
    ...process.env,
    ...storage.env,
    KONGROO_KAFKA_BROKERS: undefined,
    KONGROO_ORIGIN: 'https://web.example.test',
    KONGROO_MCP_ORIGIN: 'https://tools.example.test',
    CF_ACCESS_ISSUER: 'https://access.example.test',
    CF_ACCESS_AUD: 'test',
  });
  try {
    assert.equal(await deleted.promise, fileId);
  } finally {
    await app.close();
  }
  assert.deepEqual(await f.jobs(fileId), []);
});

test('Oracle rolls revocation and ownership changes back when deletion registration fails', options, async (t) => {
  const f = await fixture(t);
  const bot = await f.issue();
  const peer = await f.issue();
  const actor = 'bot:' + bot.id;
  const peerActor = 'bot:' + peer.id;
  const people = await createPeople(f.db);
  const boards = await createBoards(f.observed);
  const groups = createGroups(f.observed, people);
  const board = await boards.create(actor, { title: 'Shared board' });
  await boards.change(actor, board.id, { contactId: peerActor }, true);
  const group = await groups.create(actor, { title: 'Shared group', memberIds: [peerActor] });
  const fileId = randomUUID();
  await f.db.transaction((sql) =>
    sql.run(
      'INSERT INTO kd_uploads (id, actor, filename, byte_count, created_at) VALUES (:id, :actor, :name, 1, :now)',
      { id: fileId, actor, name: 'test.txt', now: new Date().toISOString() },
    ),
  );
  f.observe((sql, method, query, execute) => {
    if (method === 'run' && /^(?:INSERT INTO|MERGE INTO) kd_file_deletions\b/i.test(query)) {
      throw new Error('Deletion registration failed');
    }
    return execute();
  });
  try {
    await assert.rejects(f.revoke(bot.id), /Deletion registration failed/);
  } finally {
    f.observe(undefined);
  }
  assert.ok((await f.bots.list(f.owner)).some(({ id }) => id === bot.id));
  await assert.rejects(f.issue(bot.label), { status: 409 });
  assert.equal((await boards.list(actor)).find(({ id }) => id === board.id).canManage, true);
  assert.equal((await groups.messages(actor, { groupId: group.id })).group.managerId, actor);
  assert.equal(
    (await f.db.transaction((sql) => sql.all('SELECT id FROM kd_uploads WHERE id = :fileId', { fileId })))[0].id,
    fileId,
  );
  assert.deepEqual(await f.jobs(fileId), []);
});
