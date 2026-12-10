import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import express from 'express';
import { createActivity, enqueueActivity } from '../activity.mjs';
import { ApiError } from '../api-error.mjs';
import { createBotKeys } from '../bot-keys.mjs';
import { createBotRemoval } from '../bot-removal.mjs';
import { openDatabase } from '../db.mjs';
import { createOAuth } from '../oauth.mjs';
import { approvalCode, oauthApproval } from '../test-support/oauth.mjs';
import { sessionId, waitForRowLock } from '../test-support/oracle-lock.mjs';

const configured = Boolean(process.env.ORACLE_CONNECT_STRING);
const claim = /UPDATE kd_oauth_requests SET code_hash\s*=.*code_hash IS NULL/is;
const botLock = /UPDATE kd_bot_keys SET .*owner_id\s*=/is;
const botDelete = /DELETE FROM kd_bot_keys WHERE id\s*=/i;
const botRevokeLock = /SELECT .* FROM kd_bot_keys WHERE id\s*=/i;

async function fixture(t) {
  const db = await openDatabase(process.env);
  let intercept;
  const observed = {
    transaction(fn) {
      return db.transaction((sql) => {
        const wrap = (method) => (query, params) => {
          const execute = () => sql[method](query, params);
          return intercept ? intercept(sql, query, params, execute) : execute();
        };
        return fn({ ...sql, run: wrap('run'), lock: wrap('lock') });
      });
    },
  };
  const owner = 'test-' + randomUUID();
  const label = 'oracle-' + randomUUID().slice(0, 12);
  const botKeys = await createBotKeys(observed);
  const app = express();
  const listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(async () => {
    await new Promise((resolve) => listener.close(resolve));
    await db.close();
  });
  const port = listener.address().port;
  const origin = 'http://127.0.0.1:' + port;
  const mcpOrigin = 'http://localhost:' + port;
  const oauth = createOAuth(observed, origin, mcpOrigin + '/mcp');
  app.use(oauth.router);
  app.use('/oauth/consent', (req, _res, next) => { req.member = { id: owner }; next(); }, oauth.consent);
  app.use((error, _req, res, _next) => {
    res.status(error instanceof ApiError ? error.status : 500).json({ error: error.message });
  });
  const register = (redirectUri) => oauthApproval(origin, mcpOrigin, { redirectUri });
  const start = await register();
  return {
    db, origin, start, register, label,
    list: () => botKeys.list(owner),
    issue: (keyLabel) => botKeys.issue(owner, { label: keyLabel, preset: 'nuri' }),
    revoke: (id) => createBotRemoval(observed).remove(owner, id),
    logo: (id) => botKeys.logo(id),
    observe: (fn) => { intercept = fn; },
  };
}

// Hold the first connection after its lock until Oracle reports the second session waiting on it.
async function overlap(f, firstQuery, first, secondQuery, second, beforeRelease = () => {}) {
  const firstLocked = Promise.withResolvers();
  const secondStarted = Promise.withResolvers();
  const release = Promise.withResolvers();
  let firstSeen = false;
  let secondSeen = false;
  f.observe(async (sql, query, _params, execute) => {
    if (!firstSeen && firstQuery.test(query)) {
      firstSeen = true;
      const id = await sessionId(sql);
      const result = await execute();
      firstLocked.resolve(id);
      await release.promise;
      return result;
    }
    if (firstSeen && !secondSeen && secondQuery.test(query)) {
      secondSeen = true;
      const id = await sessionId(sql);
      const running = execute();
      secondStarted.resolve(id);
      return running;
    }
    return execute();
  });
  const winner = first();
  let contender;
  try {
    const firstId = await Promise.race([firstLocked.promise, winner.then(() => assert.fail('first statement did not lock'))]);
    contender = second();
    const secondId = await Promise.race([secondStarted.promise, contender.then(() => assert.fail('second statement did not start'))]);
    assert.notEqual(firstId, secondId);
    await waitForRowLock(f.db, firstId, secondId);
    await beforeRelease();
  } finally {
    release.resolve();
    await Promise.allSettled([winner, contender]);
    f.observe(undefined);
  }
  return Promise.all([winner, contender]);
}

test('Oracle OAuth serializes duplicate approvals for a new or existing bot', { skip: !configured, timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  for (const existing of [false, true]) {
    const bot = existing ? await f.issue(f.label + '-old') : undefined;
    const form = await f.start();
    const first = { bot: bot?.id ?? 'new', ...(!bot && { name: f.label }), preset: 'bbo', notify: 'on', mentions: 'on' };
    const second = { bot: first.bot, ...(!bot && { name: f.label }), preset: 'fox', notify: 'on' };
    const [winner, loser] = await overlap(f, claim, () => form.submit(first), claim, () => form.submit(second));
    assert.equal(winner.status, existing ? 303 : 200);
    assert.equal(loser.status, 404);
    const code = await approvalCode(winner);

    const bots = await f.list();
    assert.equal(bots.length, existing ? 2 : 1);
    const updated = bots.find(({ label }) => label === (bot?.label ?? f.label));
    assert.equal(updated.notifyPending, 'all');
    if (bot) assert.notEqual(updated.logoUrl, bot.logoUrl);
    const { bytes } = await f.logo(updated.id);
    assert.deepEqual(bytes, await readFile(new URL('../presets/bbo.png', import.meta.url)));
    assert.equal((await form.exchange(code)).status, 200);
    assert.equal((await form.exchange(code)).status, 400);
  }
});

test('Oracle OAuth rolls back new and existing bot changes after writing notifications', { skip: !configured, timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  const existing = await f.issue(f.label + '-old');
  const initial = await f.start();
  assert.equal((await initial.submit({ bot: existing.id, notify: 'on' })).status, 303);
  const activity = createActivity(f.db);
  const priorSetup = await activity.setup(existing.id);
  assert.equal(priorSetup.provider, 'grok');
  const startOther = await f.register('https://example.test/oauth-return');
  const { bytes: priorLogo } = await f.logo(existing.id);
  for (const bot of ['new', existing.id]) {
    const prior = await f.list();
    assert.equal(prior.find(({ id }) => id === existing.id).notifyPending, 'dm');
    const form = await startOther();
    const choice = { bot, ...(bot === 'new' && { name: f.label }), preset: 'fox', notify: 'on', mentions: 'on' };
    f.observe(async (sql, query, params, execute) => {
      const changed = await execute();
      if (/^UPDATE kd_bot_profiles SET wake_request=:request,/i.test(query)) {
        assert.equal(changed, 1);
        const [profile] = await sql.all('SELECT wake_request,wake_provider FROM kd_bot_profiles WHERE id=:id', { id: params.botId });
        assert.deepEqual(profile, { wake_request: 'all', wake_provider: null });
        throw new Error('test approval failure after writing notifications');
      }
      return changed;
    });
    try {
      const failure = await form.submit(choice);
      assert.equal(failure.status, 500);
      assert.equal((await failure.json()).error, 'test approval failure after writing notifications');
      assert.deepEqual(await f.list(), prior);
      assert.deepEqual((await f.logo(existing.id)).bytes, priorLogo);
      assert.deepEqual(await activity.setup(existing.id), priorSetup);
    } finally {
      f.observe(undefined);
    }
    const winner = await form.submit(choice);
    assert.equal(winner.status, bot === 'new' ? 200 : 303);
    await approvalCode(winner);
    const updated = (await f.list()).find(({ label }) => label === (bot === 'new' ? f.label : existing.label));
    assert.equal(updated.notifyPending, 'all');
    assert.equal((await activity.setup(updated.id)).provider, undefined);
  }
});

test('Oracle keeps queued notifications when a newer Grok replacement supersedes an in-flight test', {
  skip: !configured, timeout: 30_000,
}, async (t) => {
  const f = await fixture(t);
  const bot = await f.issue(f.label);
  const oldUrl = 'https://old.example/routine';
  const slowUrl = 'https://slow.example/routine';
  const newUrl = 'https://new.example/routine';
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const dm = randomUUID();
  const attempts = [];
  const activity = createActivity(f.db, { send: async (url, body) => {
    const { id, type } = JSON.parse(body);
    if (url === slowUrl) {
      started.resolve();
      await resume.promise;
    }
    if (type === 'dm' && id === dm) attempts.push(url);
    return { status: type === 'dm' && url === oldUrl ? 503 : 200 };
  } });
  await activity.prepareGrok(bot.id, { url: oldUrl });
  assert.ok((await activity.test(bot.id, { provider: 'grok' })).testedAt);
  await f.db.transaction(async (sql) => {
    const created = new Date().toISOString();
    await sql.run(`INSERT INTO kd_direct_messages (id,sender,recipient,body,created_at)
      VALUES (:id,'user:oracle-webhook',:recipient,:body,:created)`,
    { id: dm, recipient: 'bot:' + bot.id, body: 'Queued notification', created });
    await enqueueActivity(sql, { kind: 'dm', id: dm, created, recipient: bot.id });
  });
  await activity.run();
  assert.equal((await activity.status(bot.id))[0].lastDelivery.status, 503);

  const first = await activity.prepareGrok(bot.id, { url: slowUrl });
  const testing = activity.test(bot.id, { provider: 'grok', replacementId: first.replacementId });
  try {
    await Promise.race([started.promise, testing.then(() => { throw new Error('Expected the slow routine to receive a test'); })]);
    const next = await activity.prepareGrok(bot.id, { url: newUrl });
    resume.resolve();
    assert.deepEqual(await testing, { status: 200, testedAt: null });
    assert.equal((await activity.status(bot.id))[0].url, oldUrl);
    assert.ok((await activity.test(bot.id, { provider: 'grok', replacementId: next.replacementId })).testedAt);
    await activity.run();
    assert.deepEqual(attempts, [oldUrl, newUrl]);
    const [current] = await activity.status(bot.id);
    assert.equal(current.url, newUrl);
    assert.equal(current.lastDelivery.status, 200);
  } finally {
    resume.resolve();
    await testing.catch(() => {});
  }
});

test('Oracle preserves terminal webhook failures and serializes retries for the same item', {
  skip: !configured, timeout: 30_000,
}, async (t) => {
  const f = await fixture(t);
  const bot = await f.issue(f.label);
  const provider = 'paseo';
  const dm = randomUUID();
  let status = 410;
  let sends = 0;
  const resume = Promise.withResolvers();
  const activity = createActivity(f.db, { send: async (_url, body) => {
    if (JSON.parse(body).id !== dm) return { status: 200 };
    sends++;
    if (status === 202) await resume.promise;
    return { status };
  } });
  await activity.configure(bot.id, { provider, url: 'https://webhook.example/trigger', secret: 'test-secret' });
  assert.ok((await activity.test(bot.id, { provider })).testedAt);
  await f.db.transaction(async (sql) => {
    const created = new Date().toISOString();
    await sql.run(`INSERT INTO kd_direct_messages (id,sender,recipient,body,created_at)
      VALUES (:id,'user:oracle-webhook',:recipient,:body,:created)`,
    { id: dm, recipient: 'bot:' + bot.id, body: 'Oracle failure test', created });
    await enqueueActivity(sql, { kind: 'dm', id: dm, created, recipient: bot.id });
  });
  await activity.run();
  const [failure] = (await activity.failures(bot.id, { provider })).items;
  assert.deepEqual([failure.itemId, failure.status, failure.preview], [dm, 410, 'Oracle failure test']);

  status = 202;
  const retry = () => activity.retry(bot.id, { provider, failureId: failure.failureId });
  try {
    assert.deepEqual(await Promise.all([retry(), retry()]), [{ state: 'queued' }, { state: 'queued' }]);
    assert.equal((await activity.failures(bot.id, { provider })).items[0].state, 'queued');
  } finally {
    resume.resolve();
  }
  await activity.run();
  await activity.close();
  assert.equal(sends, 2);
  assert.equal((await activity.failures(bot.id, { provider })).items[0].state, 'delivered');
  await f.revoke(bot.id);
  assert.deepEqual(await activity.failures(bot.id, { provider }), { items: [], next: null });
});

test('Oracle OAuth and bot deletion coordinate on the owned bot row', { skip: !configured, timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  const removed = await f.issue(f.label + '-removed');
  const afterDelete = await f.start();
  const [, unavailable] = await overlap(f,
    botDelete, () => f.revoke(removed.id),
    botLock, () => afterDelete.submit({ bot: removed.id, preset: 'fox', notify: 'on' }));
  assert.equal(unavailable.status, 303);
  assert.equal(new URL(unavailable.headers.get('Location'), f.origin).searchParams.get('error'), 'bot_unavailable');

  const owned = await f.issue(f.label + '-owned');
  const [approved] = await overlap(f,
    botLock, () => afterDelete.submit({ bot: owned.id, preset: 'fox', notify: 'on' }),
    botRevokeLock, () => f.revoke(owned.id));
  assert.equal(approved.status, 303);
  const code = await approvalCode(approved);
  assert.deepEqual(await f.list(), []);
  assert.equal((await afterDelete.exchange(code)).status, 400);
});

test('Oracle OAuth rechecks expiry after waiting for a rolled back claim', { skip: !configured, timeout: 30_000 }, async (t) => {
  const f = await fixture(t);
  const form = await f.start();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const expires = now + 60_000;
  await f.db.transaction((sql) => sql.run('UPDATE kd_oauth_requests SET expires_at=:time WHERE id=:id',
    { id: form.request, time: new Date(expires).toISOString() }));
  const choice = { bot: 'new', name: f.label, preset: 'fox', notify: 'on' };
  // Advance past expiry while Oracle has the second submission waiting on the uncommitted claim.
  const [first, contender] = await overlap(f,
    claim, () => form.submit({ ...choice, name: '' }),
    claim, () => form.submit(choice),
    () => {
      now = expires + 1;
    });
  assert.equal(first.status, 404);
  assert.equal(contender.status, 404);
  assert.deepEqual(await f.list(), []);
  assert.equal((await (await f.start()).submit(choice)).status, 200);
});
