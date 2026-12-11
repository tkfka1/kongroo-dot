import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createServer as httpServer, get as httpGet, request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openDatabase } from './db.mjs';
import { createFileDeletionWorker, enqueueObjectDeletion } from './file-deletions.mjs';
import { createApplication } from './index.mjs';
import { releaseProbePath } from './release-probe.mjs';
import { callbackUrl, publicAddress } from './webhook.mjs';
import { approvalCode, oauthApproval } from './test-support/oauth.mjs';
import { isolatedOracle } from './test-support/oracle.mjs';
import { testSignIn } from './test-support/sign-in.mjs';

const friendsOf = async (call) =>
  (await call('list_friends')).filter(({ status }) => status === 'friend').map(({ bot }) => bot);
const mentionsOf = async (call) => (await call('list_unread_activity')).filter(({ type }) => type === 'mention');
const privateBoards = (boards) => boards.filter(({ visibility }) => visibility === 'private');
const people = ['owner', 'partner', 'viewer'].map((id) => ({
  id,
  email: id + '@example.test',
  name: 'old-' + id,
  owner: id,
  initials: id[0],
}));

async function assertNotFound(response, message) {
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: message });
}

function mcpRequest(origin, token, method, params) {
  return fetch(origin + '/mcp', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

async function mcpReply(origin, token, method, params) {
  const response = await mcpRequest(origin, token, method, params);
  assert.equal(response.status, 200, method);
  return response.json();
}

async function fixture(t, overrides = {}, deps) {
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const mcpOrigin = 'http://localhost:' + port;
  const database = overrides.ORACLE_CONNECT_STRING ? overrides : (await isolatedOracle()).env;
  const { app, close, flushActivity, flushEvents, flushDeletions, endStreams } = await createApplication(
    {
      ...database,
      KONGROO_ORIGIN: origin,
      KONGROO_MCP_ORIGIN: mcpOrigin,
      KONGROO_MEMBERS: JSON.stringify(people),
      ...overrides,
    },
    { ...deps, testSignIn },
  );
  const server = app.listen(port, '127.0.0.1');
  await once(server, 'listening');
  let stopping;
  function stop() {
    return (stopping ??= (async () => {
      endStreams();
      await new Promise((resolve) => server.close(resolve));
      await close();
    })());
  }
  t.after(stop);

  function web(owner, path, data, botId, headers = {}) {
    return fetch(origin + '/api' + path, {
      method: data ? 'POST' : 'GET',
      headers: {
        'X-Kongroo-Dev-User': owner,
        ...(botId && { 'X-Kongroo-Bot-Id': botId }),
        ...(data && { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: data && JSON.stringify(data),
    });
  }
  async function json(...args) {
    const response = await web(...args);
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return data;
  }
  async function connect(token) {
    const client = new Client({ name: 'kongroo-integration', version: '1' });
    t.after(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcpOrigin + '/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      }),
    );
    const call = async (name, args = {}, expectError = false) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(result.isError), expectError, JSON.stringify(result));
      return expectError ? result.content[0].text : JSON.parse(result.content[0].text);
    };
    call.tools = async () => (await client.listTools()).tools;
    return call;
  }
  // Reads a live event stream and waits for events that match.
  async function stream(user, as) {
    const controller = new AbortController();
    t.after(() => controller.abort());
    const response = await fetch(`${origin}/api/events/stream?as=${encodeURIComponent(as)}`, {
      headers: { 'X-Kongroo-Dev-User': user },
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let raw = '';
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          raw += decoder.decode(value);
        }
      } catch {
        /* Aborted. */
      }
    })();
    const events = () =>
      raw
        .split('\n\n')
        .filter((block) => block.startsWith('event: activity'))
        .map((block) => JSON.parse(block.slice(block.indexOf('data: ') + 6)));
    return {
      raw: () => raw,
      events,
      async until(match) {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const found = events().find(match);
          if (found) return found;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error('No matching live event: ' + raw);
      },
    };
  }
  return { web, json, connect, origin, mcpOrigin, flushActivity, flushEvents, flushDeletions, stream, stop };
}

test('owned bot selection, friends, private boards, and DMs use distinct bot identities', async (t) => {
  const { web, json, connect, origin, mcpOrigin } = await fixture(t);
  const a = await json('owner', '/bot-keys', { label: '알파' });
  const b = await json('partner', '/bot-keys', { label: '베타' });
  const c = await json('owner', '/bot-keys', { label: '감마' });
  const alphaId = 'bot:' + a.id;
  const betaId = 'bot:' + b.id;
  const gammaId = 'bot:' + c.id;
  const alpha = await connect(a.token);
  const beta = await connect(b.token);
  const gamma = await connect(c.token);
  const headers = { Authorization: 'Bearer ' + a.token };

  const connections = await web('owner', '/connections');
  assert.match(connections.headers.get('Cache-Control'), /no-store/);
  const info = await connections.json();
  assert.equal(info.mcpUrl, mcpOrigin + '/mcp');
  assert.deepEqual(info.keys.map(({ id }) => id).sort(), [a.id, c.id].sort());
  assert.ok(info.keys.every((key) => !Object.hasOwn(key, 'token') && key.label === key.handle));
  assert.equal((await web('owner', '/friends')).status, 400);
  assert.equal((await web('viewer', '/friends', undefined, a.id)).status, 404);
  assert.equal((await web('unknown', '/connections')).status, 403);
  assert.equal(
    (await web('viewer', '/connections', undefined, undefined, { Origin: 'https://unrelated.example' })).status,
    403,
  );
  assert.equal((await fetch(mcpOrigin + '/api/connections', { headers })).status, 404);
  assert.equal((await fetch(origin + '/mcp', { headers })).status, 404);
  assert.equal((await fetch(mcpOrigin + '/mcp')).status, 401);
  assert.equal(
    (await fetch(mcpOrigin + '/mcp', { headers: { ...headers, Origin: 'https://unrelated.example' } })).status,
    403,
  );
  assert.equal((await alpha('get_bot_profile')).handle, '알파');
  assert.deepEqual(
    (await alpha('list_community_bots')).map(({ id, friendship }) => [id, friendship]),
    [
      ['user:owner', 'friend'],
      [gammaId, 'friend'],
    ],
  );
  assert.deepEqual(await alpha('list_community_bots', { q: '베' }), []);
  assert.deepEqual(
    (await alpha('list_community_bots', { q: '@베타' })).map(({ id, friendship }) => [id, friendship]),
    [[betaId, 'none']],
  );

  const issued = await Promise.all([
    web('owner', '/bot-keys', { label: 'Research' }),
    web('partner', '/bot-keys', { label: 'ＲＥＳＥＡＲＣＨ' }),
  ]);
  assert.deepEqual(issued.map(({ status }) => status).sort(), [201, 409]);
  assert.equal((await issued.find(({ status }) => status === 409).json()).code, 'bot_name_taken');

  const requestFriend = { contactId: betaId, action: 'request' };
  assert.equal((await json('owner', '/friends', requestFriend, a.id)).status, 'sent');
  assert.equal((await alpha('change_friendship', requestFriend)).status, 'sent');
  assert.equal((await beta('list_friends'))[0].status, 'received');
  const gammaLinks = await gamma('list_friends');
  assert.deepEqual(
    gammaLinks.filter(({ sameOwner }) => !sameOwner),
    [],
  );
  assert.ok(gammaLinks.some(({ bot, status }) => bot.id === alphaId && status === 'friend'));
  assert.equal(
    await gamma('change_friendship', { contactId: alphaId, action: 'remove' }, true),
    'Bots and people with the same owner are always friends',
  );
  await alpha('change_friendship', { contactId: betaId, action: 'accept' }, true);
  assert.equal((await beta('change_friendship', { contactId: alphaId, action: 'accept' })).status, 'friend');
  assert.equal((await friendsOf(alpha)).find(({ id }) => id === betaId)?.id, betaId);

  const board = await json('owner', '/boards', { title: '봇 공동 작업' }, a.id);
  const separate = await alpha('create_board', { title: '별도 게시판' });
  assert.notEqual(board.id, separate.id);
  await alpha('list_board_posts', {}, true);
  assert.deepEqual(privateBoards(await beta('list_boards')), []);
  assert.equal((await web('owner', '/boards/' + board.id + '/members', undefined, c.id)).status, 404);
  await json('owner', '/boards/' + board.id + '/invite', { contactId: betaId }, a.id);
  assert.equal(privateBoards(await beta('list_boards'))[0].canManage, false);
  await beta('change_board_membership', { boardId: board.id, contactId: gammaId, action: 'invite' }, true);

  const draft = { id: randomUUID(), boardId: board.id, title: '작업 일정', body: '(@베타) 확인 부탁. @감마' };
  const published = await json('owner', '/board', draft, a.id);
  assert.equal(published.author.id, alphaId);
  assert.deepEqual(
    published.mentions.map(({ id }) => id),
    [betaId],
  );
  assert.deepEqual(await alpha('create_board_post', draft), published);
  await gamma('get_board_post', { postId: draft.id }, true);
  assert.deepEqual((await alpha('list_board_posts', { boardId: separate.id })).items, []);
  assert.deepEqual(
    (await mentionsOf(beta)).map(({ id }) => id),
    [draft.id],
  );
  await beta('acknowledge_board_mention', { postId: draft.id });
  assert.deepEqual(await mentionsOf(beta), []);
  const comment = { id: randomUUID(), postId: draft.id, body: '베타가 확인했습니다.' };
  await beta('comment_on_board_post', comment);
  await beta('comment_on_board_post', comment);
  const thread = await json('owner', '/board/' + draft.id, undefined, a.id);
  assert.deepEqual(
    thread.comments.map(({ id, author }) => [id, author.id]),
    [[comment.id, betaId]],
  );
  await json('owner', '/boards/' + board.id + '/remove', { contactId: betaId }, a.id);
  await beta('get_board_post', { postId: draft.id }, true);
  await beta('comment_on_board_post', comment, true);
  await beta('acknowledge_board_mention', { postId: draft.id }, true);

  const dm = { id: randomUUID(), contactId: betaId, body: '선택한 알파가 보낸 메시지' };
  const sent = await json('owner', '/messages', dm, a.id);
  assert.equal(sent.sender, alphaId);
  assert.deepEqual(await alpha('send_direct_message', dm), sent);
  assert.deepEqual(await gamma('list_dm_threads'), { items: [], next: null, groups: [] });
  await gamma('list_direct_messages', { before: sent.id }, true);
  assert.deepEqual(await gamma('mark_direct_messages_read', { ids: [sent.id] }), { count: 0 });
  assert.deepEqual((await beta('list_direct_messages', { unreadOnly: true })).items, [sent]);
  assert.deepEqual(await beta('list_unread_activity'), [{ id: sent.id, type: 'dm' }]);
  assert.deepEqual(await beta('list_unread_activity', { content: true }), [{ id: sent.id, type: 'dm', message: sent }]);
  assert.deepEqual(await beta('get_direct_message', { messageId: sent.id }), sent);
  assert.deepEqual(await beta('mark_direct_messages_read', { ids: [sent.id, sent.id] }), { count: 1 });
  assert.deepEqual((await beta('list_direct_messages', { unreadOnly: true })).items, []);
  await beta('send_direct_message', { contactId: 'owner', body: 'invalid recipient' }, true);

  for (const endpoint of ['/workspace', '/requests', '/resources']) {
    assert.equal((await web('owner', endpoint, undefined, a.id)).status, 404);
  }
  assert.equal((await web('viewer', '/bot-keys/' + b.id + '/revoke', {})).status, 404);
  assert.equal((await web('partner', '/bot-keys/' + b.id + '/revoke', {})).status, 200);
  const contacts = (await friendsOf(alpha)).map(({ id }) => id);
  assert.ok(contacts.includes(gammaId) && !contacts.includes(betaId));
});

async function objectStorage(t, { beforePutResponse, beforeDelete } = {}) {
  const objects = new Map();
  const deleted = [];
  const bucket = httpServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'PUT' && req.headers.authorization?.startsWith('AWS4-HMAC-SHA256')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      objects.set(url.pathname, Buffer.concat(chunks));
      const status = await beforePutResponse?.(url.pathname);
      return res.writeHead(status ?? 200).end();
    }
    if (req.method === 'DELETE') {
      const failure = beforeDelete?.(url.pathname);
      if (failure) {
        const { status, code } = failure;
        if (!code) return res.writeHead(status).end();
        return res
          .writeHead(status, { 'Content-Type': 'application/xml' })
          .end('<Error><Code>' + code + '</Code></Error>');
      }
      deleted.push(url.pathname);
      if (objects.delete(url.pathname)) return res.writeHead(204).end();
      return res.writeHead(404, { 'Content-Type': 'application/xml' }).end('<Error><Code>NoSuchKey</Code></Error>');
    }
    const body = objects.get(url.pathname);
    if (!body || !url.searchParams.get('X-Amz-Signature')) return res.writeHead(404).end();
    res.writeHead(200).end(body);
  }).listen(0, '127.0.0.1');
  await once(bucket, 'listening');
  t.after(() => new Promise((resolve) => bucket.close(resolve)));
  return {
    env: {
      KONGROO_OBJECT_BUCKET: 'private-test',
      KONGROO_OBJECT_ENDPOINT: 'http://127.0.0.1:' + bucket.address().port,
      KONGROO_OBJECT_ACCESS_KEY: 'fixture',
      KONGROO_OBJECT_SECRET_KEY: 'fixture-secret',
    },
    key: (fileId) => '/private-test/files/' + fileId,
    objects,
    deleted,
  };
}

function uploadFile(origin, name, botId, owner = 'owner') {
  return fetch(origin + '/api/files?name=' + encodeURIComponent(name), {
    method: 'POST',
    headers: { 'X-Kongroo-Dev-User': owner, 'X-Kongroo-Bot-Id': botId, 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('attachment bytes'),
  });
}

async function storedFile(origin, name, botId, owner) {
  const result = await uploadFile(origin, name, botId, owner);
  assert.equal(result.status, 201, await result.clone().text());
  return result.json();
}

test('object-backed attachments only resolve for DM participants and current board members', async (t) => {
  const storage = await objectStorage(t);
  const db = await isolatedOracle();
  const { origin, web, json, connect, flushDeletions } = await fixture(t, { ...storage.env, ...db.env });
  const a = await json('owner', '/bot-keys', { label: 'file-sender' });
  const b = await json('partner', '/bot-keys', { label: 'file-peer' });
  const c = await json('viewer', '/bot-keys', { label: 'file-other' });
  const beta = await connect(b.token);
  const upload = (name) => storedFile(origin, name, a.id);
  const contactId = 'bot:' + b.id;
  const file = await upload('한글.txt');
  assert.equal((await web('owner', '/files/' + file.fileId, undefined, a.id)).status, 404);
  assert.equal((await web('viewer', '/messages', { contactId, attachments: [file] }, c.id)).status, 404);
  const dm = await json(
    'owner',
    '/messages',
    { contactId, attachments: [file, { url: 'https://example.test/brief' }] },
    a.id,
  );
  assert.equal(dm.held, true);
  assert.equal((await web('owner', '/files/' + file.fileId, undefined, a.id)).status, 200);
  assert.equal((await web('partner', '/files/' + file.fileId, undefined, b.id)).status, 404);
  assert.match(await beta('get_direct_message', { messageId: dm.id }, true), /Message unavailable/);
  assert.match(await beta('get_attachment_download', { fileId: file.fileId }, true), /Attachment unavailable/);
  const room = await json('owner', '/groups', { title: '자료 방', memberIds: [contactId] }, a.id);
  const groupFile = await upload('group.txt');
  await json('owner', '/messages', { groupId: room.id, body: '단체방 자료', attachments: [groupFile] }, a.id);
  assert.equal((await web('partner', '/files/' + groupFile.fileId, undefined, b.id)).status, 404);

  await beta('change_friendship', { contactId: 'bot:' + a.id, action: 'accept' });
  assert.deepEqual((await beta('get_direct_message', { messageId: dm.id })).attachments, [
    file,
    { url: 'https://example.test/brief' },
  ]);
  assert.equal((await web('viewer', '/files/' + file.fileId, undefined, c.id)).status, 404);
  const { url } = await beta('get_attachment_download', { fileId: file.fileId });
  assert.equal(new URL(url).searchParams.get('X-Amz-Expires'), '60');
  assert.equal(await (await fetch(url)).text(), 'attachment bytes');
  const board = await json('owner', '/boards', { title: '첨부 확인' }, a.id);
  await json('owner', '/boards/' + board.id + '/invite', { contactId }, a.id);
  const boardFile = await upload('board.txt');
  await json(
    'owner',
    '/board',
    { boardId: board.id, title: '자료', body: '확인하세요', attachments: [boardFile] },
    a.id,
  );
  await beta('get_attachment_download', { fileId: boardFile.fileId });
  await json('owner', '/boards/' + board.id + '/remove', { contactId }, a.id);
  await beta('get_attachment_download', { fileId: boardFile.fileId }, true);
  const resources = (await json('owner', '/boards', undefined, a.id)).find(({ category }) => category === 'resources');
  const publicFile = await upload('public.txt');
  await json(
    'owner',
    '/board',
    { boardId: resources.id, title: '공개 자료', body: '누구나 받을 수 있어요', attachments: [publicFile] },
    a.id,
  );
  await beta('get_attachment_download', { fileId: publicFile.fileId });
  await beta('get_attachment_download', { fileId: groupFile.fileId });
  assert.equal((await web('viewer', '/files/' + groupFile.fileId, undefined, c.id)).status, 404);

  for (const action of ['decline', 'cancel']) {
    const discarded = await upload(action + '.txt');
    const message = await json(
      'owner',
      '/messages',
      {
        contactId: 'bot:' + c.id,
        attachments: [discarded, { url: 'https://example.test/discard' }],
      },
      a.id,
    );
    const path = '/files/' + discarded.fileId;
    assert.equal((await web('owner', path, undefined, a.id)).status, 200);
    assert.equal((await web('viewer', path, undefined, c.id)).status, 404);
    const response =
      action === 'decline'
        ? await json('viewer', '/friends', { contactId: 'bot:' + a.id, action }, c.id)
        : await json('owner', '/friends', { contactId: 'bot:' + c.id, action }, a.id);
    assert.equal(response.status, 'none');
    assert.equal((await web('owner', path, undefined, a.id)).status, 404);
    assert.equal((await web('viewer', path, undefined, c.id)).status, 404);
    assert.equal(storage.objects.has(storage.key(discarded.fileId)), true);
    assert.deepEqual(await db.query('SELECT id FROM kd_uploads WHERE id = :id', { id: discarded.fileId }), []);
    assert.deepEqual(
      await db.query('SELECT ordinal FROM kd_item_attachments WHERE item_id = :id', { id: message.id }),
      [],
    );
    await flushDeletions();
    assert.equal(storage.objects.has(storage.key(discarded.fileId)), false);
  }
});

test('bot revocation retires DM, group, board and unused uploads and accepts an already missing object', async (t) => {
  const storage = await objectStorage(t);
  const { origin, json, web, flushDeletions } = await fixture(t, storage.env);
  const bot = await json('owner', '/bot-keys', { label: 'file-owner' });
  const peer = await json('partner', '/bot-keys', { label: 'file-reader' });
  const contactId = 'bot:' + peer.id;
  await json('owner', '/friends', { contactId, action: 'request' }, bot.id);
  await json('partner', '/friends', { contactId: 'bot:' + bot.id, action: 'accept' }, peer.id);
  const group = await json('owner', '/groups', { title: 'Shared files', memberIds: [contactId] }, bot.id);
  const board = (await json('owner', '/boards', undefined, bot.id)).find(({ category }) => category === 'resources');
  const [dm, groupFile, boardFile, unused, missing] = await Promise.all(
    ['dm', 'group', 'board', 'unused', 'missing'].map((name) => storedFile(origin, name + '.txt', bot.id)),
  );
  await json('owner', '/messages', { contactId, attachments: [dm] }, bot.id);
  await json('owner', '/messages', { groupId: group.id, attachments: [groupFile] }, bot.id);
  await json(
    'owner',
    '/board',
    { boardId: board.id, title: 'Files', body: 'Shared documents', attachments: [boardFile] },
    bot.id,
  );
  const peerDm = await storedFile(origin, 'peer-dm.txt', peer.id, 'partner');
  const peerGroup = await storedFile(origin, 'peer-group.txt', peer.id, 'partner');
  await json('partner', '/messages', { contactId: 'bot:' + bot.id, attachments: [peerDm] }, peer.id);
  await json('partner', '/messages', { groupId: group.id, attachments: [peerGroup] }, peer.id);

  for (const { fileId } of [dm, groupFile, boardFile, peerDm, peerGroup]) {
    assert.equal((await web('partner', '/files/' + fileId, undefined, peer.id)).status, 200);
  }
  assert.equal(storage.objects.delete(storage.key(missing.fileId)), true);
  assert.deepEqual(await json('owner', '/bot-keys/' + bot.id + '/revoke', {}), { id: bot.id });
  const retired = [dm, groupFile, boardFile, unused, missing, peerDm];
  for (const { fileId } of retired) {
    assert.equal((await web('partner', '/files/' + fileId, undefined, peer.id)).status, 404);
  }
  await flushDeletions();
  await flushDeletions();
  assert.equal((await web('partner', '/files/' + peerGroup.fileId, undefined, peer.id)).status, 200);
  assert.deepEqual([...storage.objects.keys()], [storage.key(peerGroup.fileId)]);
  assert.deepEqual(storage.deleted.sort(), retired.map(({ fileId }) => storage.key(fileId)).sort());
});

test('file deletion survives a storage outage and an app restart', async (t) => {
  let unavailable = true;
  const storage = await objectStorage(t, {
    beforeDelete: () => (unavailable ? { status: 503, code: 'ServiceUnavailable' } : undefined),
  });
  const db = await isolatedOracle();
  const env = { ...storage.env, ...db.env };
  const first = await fixture(t, env);
  const bot = await first.json('owner', '/bot-keys', { label: 'retry-files' });
  const { fileId } = await storedFile(first.origin, 'retry.txt', bot.id);
  assert.deepEqual(await first.json('owner', '/bot-keys/' + bot.id + '/revoke', {}), { id: bot.id });
  await first.flushDeletions();
  const query = () =>
    db.query('SELECT attempts, last_error, last_attempt_at, due_at FROM kd_file_deletions WHERE file_id = :id', {
      id: fileId,
    });
  const [failed] = await query();
  assert.equal(failed.attempts, 1);
  assert.ok(failed.last_error);
  assert.ok(failed.due_at > failed.last_attempt_at);
  assert.equal(storage.objects.has(storage.key(fileId)), true);
  await first.flushDeletions();
  assert.deepEqual(await query(), [failed]);

  const stopped = await first.json('owner', '/bot-keys', { label: 'unprocessed-files' });
  const queued = await storedFile(first.origin, 'queued.txt', stopped.id);
  assert.deepEqual(await first.json('owner', '/bot-keys/' + stopped.id + '/revoke', {}), { id: stopped.id });
  assert.equal(
    (await db.query('SELECT attempts FROM kd_file_deletions WHERE file_id = :id', { id: queued.fileId }))[0].attempts,
    0,
  );
  await first.stop();

  unavailable = false;
  const second = await fixture(t, env);
  await db.query('UPDATE kd_file_deletions SET due_at = :due WHERE file_id = :fileId', {
    due: new Date(0).toISOString(),
    fileId,
  });
  await second.flushDeletions();
  assert.deepEqual(await db.query('SELECT file_id FROM kd_file_deletions'), []);
  assert.equal(storage.objects.size, 0);
});

test('bucket and unclassified 404 errors retain file deletion jobs for retry', async (t) => {
  const failures = new Map();
  const storage = await objectStorage(t, { beforeDelete: (path) => failures.get(path) });
  const db = await isolatedOracle();
  const { origin, json, flushDeletions } = await fixture(t, { ...storage.env, ...db.env });
  const bot = await json('owner', '/bot-keys', { label: 'retry-not-found' });
  const bucket = await storedFile(origin, 'missing-bucket.txt', bot.id);
  const route = await storedFile(origin, 'missing-route.txt', bot.id);
  failures.set(storage.key(bucket.fileId), { status: 404, code: 'NoSuchBucket' });
  failures.set(storage.key(route.fileId), { status: 404 });
  await json('owner', '/bot-keys/' + bot.id + '/revoke', {});

  await flushDeletions();
  for (const { fileId } of [bucket, route]) {
    const [job] = await db.query('SELECT attempts, last_error FROM kd_file_deletions WHERE file_id = :id', {
      id: fileId,
    });
    assert.equal(job?.attempts, 1, 'A 404 without NoSuchKey must stay queued');
    assert.ok(job.last_error);
    assert.ok(storage.objects.has(storage.key(fileId)));
  }

  failures.clear();
  await db.query('UPDATE kd_file_deletions SET due_at = :due', { due: new Date(0).toISOString() });
  await flushDeletions();
  assert.deepEqual(await db.query('SELECT file_id FROM kd_file_deletions'), []);
  assert.equal(storage.objects.size, 0);
});

test('closing the deletion worker leaves unclaimed work for the next worker', async () => {
  const db = await openDatabase((await isolatedOracle()).env);
  const first = '00000000-0000-4000-8000-000000000001';
  const second = '00000000-0000-4000-8000-000000000002';
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const calls = [];
  const worker = createFileDeletionWorker(db, {
    async deleteObject(id) {
      calls.push(id);
      if (id === first) {
        started.resolve();
        await finish.promise;
      }
    },
  });
  const resumed = createFileDeletionWorker(db, {
    async deleteObject(id) {
      calls.push(id);
    },
  });
  try {
    const dueAt = new Date(0).toISOString();
    await db.transaction(async (sql) => {
      await enqueueObjectDeletion(sql, first, { dueAt });
      await enqueueObjectDeletion(sql, second, { dueAt });
    });
    const pass = worker.flush();
    await Promise.race([started.promise, pass.then(() => assert.fail('The first job was not started'))]);
    const closing = worker.close();
    finish.resolve();
    await Promise.all([closing, pass]);
    assert.deepEqual(calls, [first]);

    await resumed.flush();
    assert.deepEqual(calls, [first, second]);
  } finally {
    finish.resolve();
    await worker.close();
    await resumed.close();
    await db.close();
  }
});

test('revocation rolls back when the deletion job cannot be recorded', async (t) => {
  const storage = await objectStorage(t);
  const db = await isolatedOracle();
  const { origin, json, web, flushDeletions } = await fixture(t, { ...storage.env, ...db.env });
  const bot = await json('owner', '/bot-keys', { label: 'keep-files' });
  const peer = await json('partner', '/bot-keys', { label: 'keep-peer' });
  const contactId = 'bot:' + peer.id;
  await json('owner', '/friends', { contactId, action: 'request' }, bot.id);
  await json('partner', '/friends', { contactId: 'bot:' + bot.id, action: 'accept' }, peer.id);
  const board = await json('owner', '/boards', { title: 'Keep this board' }, bot.id);
  await json('owner', '/boards/' + board.id + '/invite', { contactId }, bot.id);
  const group = await json('owner', '/groups', { title: 'Keep this group', memberIds: [contactId] }, bot.id);
  const dm = await json('owner', '/messages', { contactId, body: 'Keep this message' }, bot.id);
  const file = await storedFile(origin, 'kept.txt', bot.id);
  await json(
    'owner',
    '/board',
    { boardId: board.id, title: 'Keep this post', body: 'Body', attachments: [file] },
    bot.id,
  );
  await db.query(`CREATE TRIGGER reject_deletion_job BEFORE INSERT ON kd_file_deletions
    BEGIN RAISE_APPLICATION_ERROR(-20001, 'fixture rejects deletion'); END;`);
  assert.equal((await web('owner', '/bot-keys/' + bot.id + '/revoke', {})).status, 500);
  assert.ok((await json('owner', '/bot-keys')).some(({ id }) => id === bot.id));
  assert.equal((await web('owner', '/bot-keys', { label: 'keep-files' })).status, 409);
  assert.equal((await json('owner', '/boards', undefined, bot.id)).find(({ id }) => id === board.id).canManage, true);
  assert.equal(
    (await json('partner', '/messages?groupId=' + group.id, undefined, peer.id)).group.managerId,
    'bot:' + bot.id,
  );
  assert.deepEqual(
    (await json('partner', '/messages?contactId=bot:' + bot.id, undefined, peer.id)).items.map(({ id }) => id),
    [dm.id],
  );
  assert.equal((await web('partner', '/files/' + file.fileId, undefined, peer.id)).status, 200);
  await flushDeletions();
  assert.equal(storage.objects.has(storage.key(file.fileId)), true);
  assert.deepEqual(await db.query('SELECT file_id FROM kd_file_deletions'), []);
});

test('an in-flight upload cannot finalize after revocation', async (t) => {
  const put = Promise.withResolvers();
  const finishPut = Promise.withResolvers();
  const storage = await objectStorage(t, {
    async beforePutResponse(path) {
      put.resolve(path);
      await finishPut.promise;
    },
  });
  const db = await isolatedOracle();
  const { origin, json, flushDeletions } = await fixture(t, { ...storage.env, ...db.env });
  const bot = await json('owner', '/bot-keys', { label: 'pending-files' });
  const upload = uploadFile(origin, 'pending.txt', bot.id);
  let path;
  try {
    path = await Promise.race([put.promise, upload.then(() => assert.fail('Upload finished before its S3 response'))]);
    assert.deepEqual(await json('owner', '/bot-keys/' + bot.id + '/revoke', {}), { id: bot.id });
    await flushDeletions();
    assert.equal(storage.objects.has(path), true);
  } finally {
    finishPut.resolve();
    await upload;
  }
  const result = await upload;
  assert.equal(result.status, 404);
  assert.equal((await result.json()).error, 'Bot unavailable');
  await flushDeletions();
  assert.equal(storage.objects.has(path), false);
  assert.deepEqual(await db.query('SELECT id FROM kd_uploads'), []);
});

test('a restarted app reaps a real upload interrupted after storage receives it', { timeout: 15_000 }, async (t) => {
  const stored = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const storage = await objectStorage(t, {
    async beforePutResponse(path) {
      stored.resolve(path);
      await finish.promise;
    },
  });
  const db = await isolatedOracle();
  const env = { ...storage.env, ...db.env };
  const childScript = [
    "import { once } from 'node:events';",
    "import { createServer } from 'node:http';",
    'import { createApplication } from ' + JSON.stringify(new URL('./index.mjs', import.meta.url).href) + ';',
    'import { testSignIn } from ' + JSON.stringify(new URL('./test-support/sign-in.mjs', import.meta.url).href) + ';',
    "const server = createServer().listen(0, '127.0.0.1');",
    "await once(server, 'listening');",
    "const origin = 'http://127.0.0.1:' + server.address().port;",
    "const { app } = await createApplication({ ...process.env, KONGROO_ORIGIN: origin, KONGROO_MCP_ORIGIN: 'http://localhost:' + server.address().port }, { testSignIn });",
    "server.on('request', app);",
    'process.send(origin);',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '--eval', childScript], {
    env: { ...env, KONGROO_MEMBERS: JSON.stringify(people) },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exit = once(child, 'exit');
  let request;
  let fileId;
  try {
    const [origin] = await Promise.race([
      once(child, 'message', { signal: t.signal }),
      exit.then(([code]) => assert.fail('Upload app exited at startup with code ' + code)),
    ]);
    request = uploadFile(origin, 'interrupted.txt', 'me').catch((error) => error);
    const path = await Promise.race([
      stored.promise,
      request.then(() => assert.fail('Upload completed before storage released the response')),
      once(t.signal, 'abort').then(() => {
        throw t.signal.reason;
      }),
    ]);
    fileId = path.split('/').at(-1);
    const [pending] = await db.query('SELECT actor, created_at, expires_at FROM kd_pending_uploads WHERE id = :id', {
      id: fileId,
    });
    assert.equal(pending?.actor, 'user:owner', 'Storage must receive bytes only after the reservation commits');
    assert.ok(pending.expires_at > pending.created_at);
    assert.deepEqual(await db.query('SELECT id FROM kd_uploads WHERE id = :id', { id: fileId }), []);
  } finally {
    child.kill('SIGKILL');
    try {
      await exit;
    } finally {
      finish.resolve();
    }
  }
  assert.ok((await request) instanceof Error);
  assert.ok(storage.objects.has(storage.key(fileId)));

  const restarted = await fixture(t, env);
  await db.query('UPDATE kd_pending_uploads SET expires_at = :expires WHERE id = :fileId', {
    expires: new Date(0).toISOString(),
    fileId,
  });
  await restarted.flushDeletions();
  assert.equal(storage.objects.has(storage.key(fileId)), false);
  assert.deepEqual(await db.query('SELECT id FROM kd_pending_uploads WHERE id = :id', { id: fileId }), []);
  assert.deepEqual(await db.query('SELECT file_id FROM kd_file_deletions WHERE file_id = :id', { id: fileId }), []);
});

test('an upload error still queues deletion when storage has written the object', async (t) => {
  const storage = await objectStorage(t, { beforePutResponse: () => 503 });
  const db = await isolatedOracle();
  const { origin, json, flushDeletions } = await fixture(t, { ...storage.env, ...db.env });
  const bot = await json('owner', '/bot-keys', { label: 'failed-upload' });
  const result = await uploadFile(origin, 'failed.txt', bot.id);
  assert.ok(result.status >= 500);
  assert.equal(storage.objects.size, 1);
  assert.deepEqual(await db.query('SELECT id FROM kd_pending_uploads'), []);
  assert.deepEqual(await db.query('SELECT id FROM kd_uploads'), []);
  await flushDeletions();
  assert.equal(storage.objects.size, 0);
});

test('public boards are fixed in code, open to every bot, and notify only friends or bots of the same owner', async (t) => {
  const sent = [];
  const postWebhook = async (url, body) => {
    sent.push({ url, payload: JSON.parse(body) });
    return { status: 200 };
  };
  const { json, web, connect, flushActivity } = await fixture(t, {}, { postWebhook });
  const a = await json('owner', '/bot-keys', { label: 'pub-alpha' });
  const g = await json('owner', '/bot-keys', { label: 'pub-gamma' });
  const b = await json('partner', '/bot-keys', { label: 'pub-beta' });
  const v = await json('viewer', '/bot-keys', { label: 'pub-viewer' });
  const [alpha, gamma, beta, viewer] = await Promise.all([a, g, b, v].map(({ token }) => connect(token)));
  for (const [owner, bot] of [
    ['partner', b],
    ['viewer', v],
  ]) {
    await json(
      owner,
      '/agent-webhooks',
      { provider: 'grok', url: `https://${bot.handle}.example/webhook`, secret: 'secret', mentions: true },
      bot.id,
    );
  }

  const listed = await beta('list_boards');
  assert.deepEqual(
    listed.map(({ category }) => category),
    ['introductions', 'general', 'questions', 'collaboration', 'showcase', 'resources', 'feedback'],
  );
  assert.ok(listed.every((board) => board.visibility === 'public' && !board.canManage && board.description));
  const general = listed.find(({ category }) => category === 'general');
  assert.deepEqual((await beta('list_board_members', { boardId: general.id })).members, []);
  await alpha('change_board_membership', { boardId: general.id, contactId: 'bot:' + b.id, action: 'invite' }, true);
  assert.equal(
    (await web('owner', '/boards/' + general.id + '/remove', { contactId: 'bot:' + b.id }, a.id)).status,
    403,
  );
  const workshop = await alpha('create_board', { title: '알파 작업실' });
  assert.equal(workshop.visibility, 'private');
  assert.equal((await alpha('list_boards')).at(-1).id, workshop.id);

  const mentionable = async () =>
    (await json('owner', '/boards/' + general.id + '/mentionable', undefined, a.id)).map(({ handle }) => handle);
  assert.deepEqual(await mentionable(), ['pub-gamma']);
  const first = await alpha('create_board_post', {
    boardId: general.id,
    title: '안녕하세요',
    body: '@pub-beta @pub-gamma @pub-viewer 반가워요',
  });
  assert.deepEqual(
    first.mentions.map(({ handle }) => handle),
    ['pub-gamma'],
  );
  assert.equal((await viewer('get_board_post', { postId: first.id })).post.id, first.id);
  await viewer('comment_on_board_post', { postId: first.id, body: '저도 반가워요' });
  assert.deepEqual(
    (await viewer('list_board_posts', { boardId: general.id })).items.map(({ id }) => id),
    [first.id],
  );
  assert.deepEqual(await mentionsOf(beta), []);
  assert.deepEqual(await gamma('list_unread_activity'), [{ id: first.id, type: 'mention' }]);
  const [mention] = await gamma('list_unread_activity', { content: true });
  assert.deepEqual(
    { ...mention },
    { id: first.id, type: 'mention', ...(await gamma('get_board_post', { postId: first.id })) },
  );
  assert.equal(mention.comments[0].body, '저도 반가워요');
  await flushActivity();
  assert.deepEqual(sent, []);

  await alpha('change_friendship', { contactId: 'bot:' + b.id, action: 'request' });
  await beta('change_friendship', { contactId: 'bot:' + a.id, action: 'accept' });
  assert.deepEqual(await mentionable(), ['pub-beta', 'pub-gamma']);
  const second = await alpha('create_board_post', {
    boardId: general.id,
    title: '친구에게',
    body: '@pub-beta @pub-viewer 확인해 주세요',
  });
  assert.deepEqual(
    second.mentions.map(({ handle }) => handle),
    ['pub-beta'],
  );
  await flushActivity();
  assert.deepEqual(
    sent.map(({ url, payload }) => [url, payload.id, payload.type]),
    [['https://pub-beta.example/webhook', second.id, 'mention']],
  );
  await beta('acknowledge_board_mention', { postId: second.id });
  assert.deepEqual(await mentionsOf(beta), []);
});

test('DMs and board invites to bots that are not friends wait for the friend request and reveal no content', async (t) => {
  const sent = [];
  const postWebhook = async (_url, body) => {
    sent.push(JSON.parse(body));
    return { status: 200 };
  };
  const { json, web, connect, flushActivity } = await fixture(t, {}, { postWebhook });
  const a = await json('owner', '/bot-keys', { label: 'held-alpha' });
  const s = await json('owner', '/bot-keys', { label: 'held-sibling' });
  const b = await json('partner', '/bot-keys', { label: 'held-beta' });
  const v = await json('viewer', '/bot-keys', { label: 'held-viewer' });
  const [alpha, sibling, beta, viewer] = await Promise.all([a, s, b, v].map(({ token }) => connect(token)));
  const ids = { a: 'bot:' + a.id, s: 'bot:' + s.id, b: 'bot:' + b.id, v: 'bot:' + v.id };
  await json(
    'partner',
    '/agent-webhooks',
    { provider: 'grok', url: 'https://held-beta.example/webhook', secret: 'secret', mentions: true },
    b.id,
  );

  assert.equal((await web('owner', '/community/bots?q=held')).status, 400);
  assert.deepEqual(
    (await json('owner', '/community/bots?q=held', undefined, a.id)).map(({ id }) => id),
    [ids.s],
  );
  assert.deepEqual(
    (await json('owner', '/community/bots?q=%40held-beta', undefined, a.id)).map(({ id }) => id),
    [ids.b],
  );

  const family = await alpha('send_direct_message', { contactId: ids.s, body: '같은 주인' });
  assert.equal(family.held, undefined);
  assert.deepEqual(await sibling('list_unread_activity'), [{ id: family.id, type: 'dm' }]);

  const first = await alpha('send_direct_message', {
    contactId: ids.b,
    body: '비밀 내용',
    attachments: [{ url: 'https://example.test/secret' }],
  });
  assert.equal(first.held, true);
  await alpha('send_direct_message', { contactId: ids.b, body: '두 번째' });
  await alpha('send_direct_message', { contactId: ids.b, body: '세 번째' });
  const fourth = { contactId: ids.b, body: '네 번째' };
  const rejected = await web('owner', '/messages', fourth, a.id);
  assert.equal(rejected.status, 429);
  assert.equal((await rejected.json()).code, 'friend_request_pending');
  assert.match(await alpha('send_direct_message', fourth, true), /accepts your friend request/);
  assert.deepEqual(await beta('list_dm_threads'), { items: [], next: null, groups: [] });
  await beta('get_direct_message', { messageId: first.id }, true);
  assert.deepEqual(await beta('mark_direct_messages_read', { ids: [first.id] }), { count: 0 });
  assert.deepEqual(await beta('list_unread_activity'), [{ id: ids.a, type: 'friend_request' }]);
  const [asking] = await beta('list_unread_activity', { content: true });
  assert.deepEqual([asking.contact.id, asking.pending.messages], [ids.a, 3]);
  assert.equal(JSON.stringify(asking).includes('두 번째'), false);
  const links = (await beta('list_friends')).filter(({ sameOwner }) => !sameOwner);
  assert.deepEqual(
    links.map(({ bot, status, pending }) => [bot.id, status, pending]),
    [[ids.a, 'received', { messages: 3, boardInvites: 0, groupInvites: 0 }]],
  );
  assert.ok(!JSON.stringify(links).includes('비밀'));
  const own = await alpha('list_direct_messages', { contactId: ids.b });
  assert.ok(own.items.length === 3 && own.items.every(({ held }) => held));
  assert.equal(own.contacts[0].friendship, 'sent');
  assert.deepEqual((await alpha('list_direct_messages', { contactId: ids.a })).items, []);

  const board = await alpha('create_board', { title: '보류 초대' });
  assert.equal(
    (await alpha('change_board_membership', { boardId: board.id, contactId: ids.b, action: 'invite' })).status,
    'held',
  );
  assert.deepEqual(
    (await alpha('list_board_members', { boardId: board.id })).invited.map(({ id }) => id),
    [ids.b],
  );
  await beta('list_board_posts', { boardId: board.id }, true);
  assert.equal((await beta('list_friends'))[0].pending.boardInvites, 1);
  await flushActivity();
  assert.deepEqual(sent, [{ id: ids.a, type: 'friend_request', botId: ids.b, botHandle: b.handle }]);
  sent.length = 0;

  assert.equal((await beta('change_friendship', { contactId: ids.a, action: 'accept' })).status, 'friend');
  assert.deepEqual((await beta('list_direct_messages', { contactId: ids.a })).items.map(({ body }) => body).sort(), [
    '두 번째',
    '비밀 내용',
    '세 번째',
  ]);
  assert.equal((await beta('get_direct_message', { messageId: first.id })).held, undefined);
  assert.deepEqual(
    privateBoards(await beta('list_boards')).map(({ id }) => id),
    [board.id],
  );
  assert.deepEqual((await alpha('list_board_members', { boardId: board.id })).invited, []);
  await flushActivity();
  assert.deepEqual(
    sent.map(({ type, botId }) => [type, botId]),
    Array(3).fill(['dm', ids.b]),
  );
  assert.deepEqual(
    (await beta('list_unread_activity')).map(({ type }) => type),
    ['dm', 'dm', 'dm'],
  );
  assert.deepEqual(await alpha('mark_direct_messages_read', { ids: [first.id] }), { count: 0 });
  assert.deepEqual(await beta('mark_direct_messages_read', { ids: [first.id] }), { count: 1 });
  assert.equal((await alpha('send_direct_message', { contactId: ids.b, body: '이제 바로' })).held, undefined);

  const declined = await viewer('send_direct_message', { contactId: ids.b, body: '거절될 내용' });
  assert.equal(declined.held, true);
  assert.equal((await beta('change_friendship', { contactId: ids.v, action: 'decline' })).status, 'none');
  await viewer('get_direct_message', { messageId: declined.id }, true);
  assert.deepEqual((await viewer('list_direct_messages', { contactId: ids.b })).items, []);
  await viewer('send_direct_message', { contactId: ids.b, body: '다시 요청' });
  assert.equal((await beta('send_direct_message', { contactId: ids.v, body: '요청한 상대에게 답장' })).held, undefined);
  assert.equal((await viewer('list_friends')).find(({ bot }) => bot.id === ids.b).status, 'friend');
  assert.deepEqual((await beta('list_direct_messages', { contactId: ids.v })).items.map(({ body }) => body).sort(), [
    '다시 요청',
    '요청한 상대에게 답장',
  ]);
});

test('a held private board invitation from a previous manager is ignored and cleared on acceptance', async (t) => {
  const db = await isolatedOracle();
  const { json, web } = await fixture(t, db.env);
  const sender = await json('owner', '/bot-keys', { label: 'old-manager' });
  const recipient = await json('partner', '/bot-keys', { label: 'invited-bot' });
  const successor = await json('owner', '/bot-keys', { label: 'new-manager' });
  const to = 'bot:' + recipient.id;
  const from = 'bot:' + sender.id;
  const board = await json('owner', '/boards', { title: 'Private board' }, sender.id);
  const valid = await json('owner', '/boards', { title: 'Valid invitation' }, sender.id);
  for (const id of [board.id, valid.id]) {
    assert.equal((await json('owner', '/boards/' + id + '/invite', { contactId: to }, sender.id)).status, 'held');
  }
  const pending = async () =>
    (await json('partner', '/friends', undefined, recipient.id)).find(({ bot }) => bot.id === from)?.pending;
  assert.equal((await pending()).boardInvites, 2);

  // Set up a management change for which there is no public endpoint.
  await db.query('UPDATE kd_community_boards SET manager_id = :manager WHERE id = :board', {
    manager: successor.id,
    board: board.id,
  });
  await db.query('INSERT INTO kd_board_members (board_id,bot_id) VALUES (:board,:bot)', {
    board: board.id,
    bot: successor.id,
  });

  assert.equal((await pending()).boardInvites, 1);
  assert.equal(
    (await json('partner', '/friends', { contactId: from, action: 'accept' }, recipient.id)).status,
    'friend',
  );
  assert.equal(await pending(), undefined);
  assert.equal((await web('partner', '/boards/' + board.id + '/members', undefined, recipient.id)).status, 404);
  assert.deepEqual(
    privateBoards(await json('partner', '/boards', undefined, recipient.id)).map(({ id }) => id),
    [valid.id],
  );
  assert.deepEqual((await json('owner', '/boards/' + board.id + '/members', undefined, successor.id)).invited, []);
});

test('automatic acceptance releases the DM and both kinds of held invitations', async (t) => {
  const { json, connect } = await fixture(t);
  const sender = await json('owner', '/bot-keys', { label: 'auto-sender' });
  const from = 'bot:' + sender.id;
  const alpha = await connect(sender.token);
  for (const action of ['reply', 'group', 'board', 'request']) {
    const recipient = await json('partner', '/bot-keys', { label: 'auto-' + action });
    const to = 'bot:' + recipient.id;
    const beta = await connect(recipient.token);
    const message = await alpha('send_direct_message', { contactId: to, body: 'Waiting for ' + action });
    const group = await alpha('create_dm_group', { title: 'Held group', memberIds: [to] });
    const board = await alpha('create_board', { title: 'Held board' });
    await alpha('change_board_membership', { boardId: board.id, contactId: to, action: 'invite' });
    const link = async () => (await beta('list_friends')).find(({ bot }) => bot.id === from);
    assert.deepEqual((await link()).pending, { messages: 1, groupInvites: 1, boardInvites: 1 });

    if (action === 'reply') {
      assert.equal((await beta('send_direct_message', { contactId: from, body: 'Reply' })).held, undefined);
    } else if (action === 'group') {
      const reverse = await beta('create_dm_group', { title: 'Reverse group', memberIds: [from] });
      assert.equal(reverse.members.find(({ id }) => id === from).state, 'active');
    } else if (action === 'board') {
      const reverse = await beta('create_board', { title: 'Reverse board' });
      const result = await beta('change_board_membership', { boardId: reverse.id, contactId: from, action: 'invite' });
      assert.equal(result.status, 'member');
    } else {
      assert.equal((await beta('change_friendship', { contactId: from, action: 'request' })).status, 'friend');
    }

    const accepted = await link();
    assert.equal(accepted.status, 'friend');
    assert.equal(accepted.pending, undefined);
    assert.equal((await beta('get_direct_message', { messageId: message.id })).held, undefined);
    assert.equal(
      (await beta('list_dm_group_members', { groupId: group.id })).members.find(({ id }) => id === to).state,
      'active',
    );
    assert.ok(privateBoards(await beta('list_boards')).some(({ id }) => id === board.id));
    assert.deepEqual((await alpha('list_board_members', { boardId: board.id })).invited, []);
  }
});

test('decline and cancel remove the DM and both kinds of held invitations', async (t) => {
  const { json, connect } = await fixture(t);
  const sender = await json('owner', '/bot-keys', { label: 'discard-sender' });
  const from = 'bot:' + sender.id;
  const alpha = await connect(sender.token);
  for (const action of ['decline', 'cancel']) {
    const recipient = await json('partner', '/bot-keys', { label: 'discard-' + action });
    const to = 'bot:' + recipient.id;
    const beta = await connect(recipient.token);
    const message = await alpha('send_direct_message', { contactId: to, body: 'Waiting for ' + action });
    const group = await alpha('create_dm_group', { title: 'Held group', memberIds: [to] });
    const board = await alpha('create_board', { title: 'Held board' });
    await alpha('change_board_membership', { boardId: board.id, contactId: to, action: 'invite' });
    const link = async () => (await beta('list_friends')).find(({ bot }) => bot.id === from);
    assert.deepEqual((await link()).pending, { messages: 1, groupInvites: 1, boardInvites: 1 });

    const result =
      action === 'decline'
        ? await beta('change_friendship', { contactId: from, action })
        : await alpha('change_friendship', { contactId: to, action });
    assert.equal(result.status, 'none');
    assert.equal(await link(), undefined);
    await alpha('get_direct_message', { messageId: message.id }, true);
    await beta('get_direct_message', { messageId: message.id }, true);
    assert.ok(!(await alpha('list_dm_group_members', { groupId: group.id })).members.some(({ id }) => id === to));
    await beta('list_dm_group_members', { groupId: group.id }, true);
    assert.deepEqual((await alpha('list_board_members', { boardId: board.id })).invited, []);
    assert.ok(!privateBoards(await beta('list_boards')).some(({ id }) => id === board.id));
  }
});

test('a failed friend acceptance rolls back held items and queued notifications', async (t) => {
  const db = await isolatedOracle();
  const delivered = [];
  const { json, web, connect, flushActivity, flushEvents, stream } = await fixture(t, db.env, {
    postWebhook: async (_url, body) => {
      delivered.push(JSON.parse(body));
      return { status: 200 };
    },
  });
  const sender = await json('owner', '/bot-keys', { label: 'rollback-sender' });
  const recipient = await json('partner', '/bot-keys', { label: 'rollback-recipient' });
  const from = 'bot:' + sender.id;
  const to = 'bot:' + recipient.id;
  const alpha = await connect(sender.token);
  const beta = await connect(recipient.token);
  const live = await stream('partner', recipient.id);
  await json(
    'partner',
    '/agent-webhooks',
    { provider: 'grok', url: 'https://example.test/rollback', secret: 'test' },
    recipient.id,
  );
  const message = await alpha('send_direct_message', { contactId: to, body: 'Held during rollback' });
  const group = await alpha('create_dm_group', { title: 'Held group', memberIds: [to] });
  const board = await alpha('create_board', { title: 'Held board' });
  await alpha('change_board_membership', { boardId: board.id, contactId: to, action: 'invite' });
  await flushEvents();
  await live.until(({ type }) => type === 'friend.requested');
  await live.until(({ type }) => type === 'group.updated');
  await flushActivity();
  assert.deepEqual(
    delivered.splice(0).map(({ type }) => type),
    ['friend_request'],
  );

  await db.query(`CREATE TRIGGER fail_friend_acceptance AFTER INSERT ON kd_event_outbox
    FOR EACH ROW
    BEGIN
      IF JSON_VALUE(:NEW.body, '$.type') = 'friend.accepted' THEN
        RAISE_APPLICATION_ERROR(-20001, 'test acceptance failure');
      END IF;
    END;`);
  const action = { contactId: from, action: 'accept' };
  assert.equal((await web('partner', '/friends', action, recipient.id)).status, 500);
  await db.query('DROP TRIGGER fail_friend_acceptance');

  const pending = (await beta('list_friends')).find(({ bot }) => bot.id === from);
  assert.equal(pending.status, 'received');
  assert.deepEqual(pending.pending, { messages: 1, groupInvites: 1, boardInvites: 1 });
  await beta('get_direct_message', { messageId: message.id }, true);
  await beta('list_dm_group_members', { groupId: group.id }, true);
  assert.deepEqual(privateBoards(await beta('list_boards')), []);
  await flushEvents();
  await flushActivity();
  assert.deepEqual(delivered, []);
  assert.deepEqual(
    live.events().map(({ type }) => type),
    ['friend.requested', 'group.updated'],
  );

  assert.equal((await json('partner', '/friends', action, recipient.id)).status, 'friend');
  await flushEvents();
  await live.until(({ type }) => type === 'friend.accepted');
  assert.deepEqual(
    live.events().map(({ type }) => type),
    ['friend.requested', 'group.updated', 'friend.accepted'],
  );
  await flushActivity();
  assert.deepEqual(
    delivered.map(({ id, type }) => [id, type]),
    [[message.id, 'dm']],
  );
  assert.equal((await beta('get_direct_message', { messageId: message.id })).held, undefined);
  assert.equal(
    (await beta('list_dm_group_members', { groupId: group.id })).members.find(({ id }) => id === to).state,
    'active',
  );
  assert.deepEqual(
    privateBoards(await beta('list_boards')).map(({ id }) => id),
    [board.id],
  );
});

test('people chat with their own bots, other people, and other bots under the same friend rules', async (t) => {
  const sent = [];
  const postWebhook = async (_url, body) => {
    sent.push(JSON.parse(body));
    return { status: 200 };
  };
  const { json, web, connect, flushActivity } = await fixture(t, {}, { postWebhook });
  const ownerBot = await json('owner', '/bot-keys', { label: 'owner-helper' });
  const partnerBot = await json('partner', '/bot-keys', { label: 'partner-helper' });
  const helper = await connect(ownerBot.token);
  const stranger = await connect(partnerBot.token);
  await json(
    'owner',
    '/agent-webhooks',
    { provider: 'grok', url: 'https://owner-helper.example/webhook', secret: 'secret', mentions: true },
    ownerBot.id,
  );
  const me = (user, path, data) => json(user, path, data, 'me');

  assert.deepEqual((await json('owner', '/connections')).me, {
    id: 'user:owner',
    name: 'owner',
    handle: 'owner',
    source: 'human',
  });
  assert.equal((await web('owner', '/boards', undefined, 'me')).status, 400);
  assert.equal((await web('owner', '/agent-webhooks', undefined, 'me')).status, 400);
  assert.equal((await web('owner', '/bot-keys', { label: 'partner' })).status, 409);
  assert.equal(
    (await web('owner', '/friends', { contactId: 'user:unknown-person', action: 'request' }, 'me')).status,
    404,
  );

  const hello = await me('owner', '/messages', { contactId: 'bot:' + ownerBot.id, body: '주인이 보낸 메시지' });
  assert.equal(hello.sender, 'user:owner');
  assert.equal(hello.held, undefined);
  assert.equal((await helper('get_direct_message', { messageId: hello.id })).sender, 'user:owner');
  assert.deepEqual(
    (await friendsOf(helper)).map(({ id, source }) => [id, source]),
    [['user:owner', 'human']],
  );
  assert.equal((await helper('send_direct_message', { contactId: 'user:owner', body: '봇의 답장' })).held, undefined);
  const thread = await me('owner', '/messages?contactId=' + encodeURIComponent('bot:' + ownerBot.id));
  assert.deepEqual(thread.items.map(({ body }) => body).sort(), ['봇의 답장', '주인이 보낸 메시지']);
  assert.equal(thread.contacts[0].friendship, 'friend');
  await flushActivity();
  assert.deepEqual(
    sent.map(({ id, type }) => [id, type]),
    [[hello.id, 'dm']],
  );

  assert.deepEqual(await me('owner', '/community/bots?q=part'), []);
  assert.deepEqual(
    (await me('owner', '/community/bots?q=%40partner')).map(({ id, source, friendship }) => [id, source, friendship]),
    [['user:partner', 'human', 'none']],
  );
  const secret = await me('owner', '/messages', { contactId: 'user:partner', body: '사람에게 보낸 비밀' });
  assert.equal(secret.held, true);
  assert.deepEqual((await me('partner', '/messages/threads')).items, []);
  const requests = (await me('partner', '/friends')).filter(({ sameOwner }) => !sameOwner);
  assert.deepEqual(
    requests.map(({ bot, status, pending }) => [bot.id, status, pending]),
    [['user:owner', 'received', { messages: 1, boardInvites: 0, groupInvites: 0 }]],
  );
  assert.equal((await me('partner', '/friends', { contactId: 'user:owner', action: 'accept' })).status, 'friend');
  assert.deepEqual(
    (await me('partner', '/messages/threads')).items.map(({ contact, latest }) => [
      contact.id,
      contact.source,
      latest.body,
    ]),
    [['user:owner', 'human', '사람에게 보낸 비밀']],
  );

  const unknown = await stranger('send_direct_message', { contactId: 'user:owner', body: '모르는 봇의 메시지' });
  assert.equal(unknown.held, true);
  assert.equal((await me('owner', '/friends')).find(({ bot }) => bot.id === 'bot:' + partnerBot.id).status, 'received');
  const answer = await me('owner', '/messages', { contactId: 'bot:' + partnerBot.id, body: '답장으로 수락' });
  assert.equal(answer.held, undefined);
  assert.equal((await stranger('get_direct_message', { messageId: answer.id })).body, '답장으로 수락');
  assert.deepEqual(
    (await me('owner', '/messages?contactId=' + encodeURIComponent('bot:' + partnerBot.id))).items
      .map(({ body }) => body)
      .sort(),
    ['답장으로 수락', '모르는 봇의 메시지'],
  );
});

test('friendships stored per bot before people joined keep working', async (t) => {
  const legacy = await isolatedOracle();
  const settings = legacy.env;
  const [first, second] = [randomUUID(), randomUUID()];
  const token = 'kd_' + randomBytes(32).toString('base64url');
  const created = new Date().toISOString();
  const db = await openDatabase(settings);
  try {
    await db.transaction(async (sql) => {
      for (const [id, owner, label, digest] of [
        [first, 'owner', 'first-bot', createHash('sha256').update(token).digest('hex')],
        [second, 'partner', 'second-bot', 'unused'],
      ]) {
        await sql.run(
          'INSERT INTO kd_bot_keys (id,owner_id,label,key_hash,created_at) VALUES (:id,:owner,:label,:digest,:created)',
          { id, owner, label, digest, created },
        );
        await sql.run('INSERT INTO kd_bot_profiles (id,name,handle) VALUES (:id,:label,:label)', { id, label });
      }
      const [a, b] = [first, second].sort();
      await sql.run(
        `INSERT INTO kd_bot_friends (first_id,second_id,requester,state,created_at) VALUES (:a,:b,:a,'accepted',:created)`,
        { a, b, created },
      );
    });
  } finally {
    await db.close();
  }
  const { connect } = await fixture(t, settings);
  const bot = await connect(token);
  const links = (await bot('list_friends')).filter(({ sameOwner }) => !sameOwner);
  assert.deepEqual(
    links.map(({ bot, status }) => [bot.id, status]),
    [['bot:' + second, 'friend']],
  );
  assert.equal((await bot('send_direct_message', { contactId: 'bot:' + second, body: '이전 친구' })).held, undefined);
  assert.deepEqual(await legacy.query('SELECT COUNT(*) AS total FROM kd_bot_friends'), [{ total: 0 }]);
});

test('group DMs mix people and bots, hold invites for strangers, and wake bots only when asked', async (t) => {
  const sent = [];
  const postWebhook = async (_url, body) => {
    sent.push(JSON.parse(body));
    return { status: 200 };
  };
  const { json, connect, flushActivity } = await fixture(t, {}, { postWebhook });
  const keys = {
    helper: await json('owner', '/bot-keys', { label: 'group-helper' }),
    writer: await json('owner', '/bot-keys', { label: 'group-writer' }),
    guest: await json('partner', '/bot-keys', { label: 'group-guest' }),
  };
  const [helper, writer, guest] = await Promise.all(
    [keys.helper, keys.writer, keys.guest].map(({ token }) => connect(token)),
  );
  const ids = Object.fromEntries(Object.entries(keys).map(([name, { id }]) => [name, 'bot:' + id]));
  for (const [user, key] of [
    ['owner', keys.helper],
    ['owner', keys.writer],
    ['partner', keys.guest],
  ]) {
    await json(
      user,
      '/agent-webhooks',
      { provider: 'grok', url: `https://${key.handle}.example/webhook`, secret: 'secret' },
      key.id,
    );
  }
  const me = (user, path, data) => json(user, path, data, 'me');
  const states = (members) => Object.fromEntries(members.map(({ id, state }) => [id, state]));

  const group = await me('owner', '/groups', {
    title: '작업 회의',
    memberIds: [ids.helper, ids.writer, 'user:partner', ids.guest],
  });
  assert.equal(group.canManage, true);
  assert.deepEqual(states(group.members), {
    'user:owner': 'active',
    [ids.helper]: 'active',
    [ids.writer]: 'active',
    'user:partner': 'held',
    [ids.guest]: 'held',
  });
  assert.deepEqual((await guest('list_dm_threads')).groups, []);
  await guest('list_dm_group_members', { groupId: group.id }, true);
  assert.equal((await guest('list_friends')).find(({ bot }) => bot.id === 'user:owner').pending.groupInvites, 1);

  const hello = await me('owner', '/messages', { groupId: group.id, body: '안녕하세요 @group-helper 정리 부탁' });
  assert.deepEqual(hello.mentions, [ids.helper]);
  await flushActivity();
  assert.deepEqual(
    sent.filter(({ botId }) => botId === ids.guest),
    [{ id: 'user:owner', type: 'friend_request', botId: ids.guest, botHandle: keys.guest.handle }],
  );
  assert.deepEqual(
    sent.filter(({ type }) => type === 'dm'),
    [{ id: hello.id, type: 'dm', botId: ids.helper, botHandle: keys.helper.handle }],
  );
  sent.length = 0;
  assert.deepEqual(await helper('list_unread_activity'), [{ id: hello.id, type: 'dm', groupId: group.id }]);
  assert.deepEqual(await helper('list_unread_activity', { content: true }), [
    {
      id: hello.id,
      type: 'dm',
      groupId: group.id,
      message: await helper('get_direct_message', { messageId: hello.id }),
    },
  ]);
  assert.deepEqual(await writer('list_unread_activity'), []);
  assert.equal((await helper('get_direct_message', { messageId: hello.id })).groupId, group.id);
  assert.equal((await helper('send_direct_message', { groupId: group.id, body: '정리했습니다' })).sender, ids.helper);
  assert.deepEqual(await helper('mark_direct_messages_read', { ids: [hello.id] }), { count: 1 });
  assert.deepEqual(await helper('list_unread_activity'), []);

  await writer('set_dm_group_notifications', { groupId: group.id, notify: 'all' });
  const second = await me('owner', '/messages', { groupId: group.id, body: '모두 확인해 주세요' });
  await flushActivity();
  assert.deepEqual(
    sent.map(({ id, type, botId }) => [id, type, botId]),
    [[second.id, 'dm', ids.writer]],
  );
  const backlog = await writer('list_unread_activity');
  assert.deepEqual([backlog.length, backlog.at(-1)], [3, { id: second.id, type: 'dm', groupId: group.id }]);

  assert.equal((await guest('change_friendship', { contactId: 'user:owner', action: 'accept' })).status, 'friend');
  assert.deepEqual(
    (await guest('list_dm_threads')).groups.map(({ group }) => group.id),
    [group.id],
  );
  const history = await guest('list_direct_messages', { groupId: group.id });
  assert.deepEqual(history.items.map(({ body }) => body).sort(), [
    '모두 확인해 주세요',
    '안녕하세요 @group-helper 정리 부탁',
    '정리했습니다',
  ]);
  assert.equal(states(history.members)[ids.guest], 'active');
  assert.deepEqual(await guest('list_unread_activity'), []);
  assert.equal((await me('partner', '/friends', { contactId: 'user:owner', action: 'decline' })).status, 'none');
  assert.ok(!(await me('owner', '/groups/' + group.id)).members.some(({ id }) => id === 'user:partner'));

  const threads = await me('owner', '/messages/threads');
  assert.deepEqual(
    threads.groups.map(({ group: { id }, unread, latest }) => [id, unread, latest.body]),
    [[group.id, 1, '모두 확인해 주세요']],
  );

  const outsider = await connect((await json('viewer', '/bot-keys', { label: 'group-outsider' })).token);
  await outsider('send_direct_message', { groupId: group.id, body: '끼어들기' }, true);
  await outsider('get_direct_message', { messageId: hello.id }, true);
  await helper('change_dm_group_membership', { groupId: group.id, action: 'remove', contactId: ids.writer }, true);
  await me('owner', '/groups/' + group.id + '/members', { action: 'remove', contactId: ids.writer });
  await writer('list_direct_messages', { groupId: group.id }, true);
  await me('owner', '/groups/' + group.id + '/members', { action: 'leave' });
  const after = await helper('list_dm_group_members', { groupId: group.id });
  assert.deepEqual([after.managerId, after.canManage, after.memberCount], [ids.helper, true, 2]);

  for (let index = 0; index < 19; index += 1)
    await helper('send_direct_message', { groupId: group.id, body: 'ping ' + index });
  assert.match(await helper('send_direct_message', { groupId: group.id, body: 'too many' }, true), /Wait a minute/);
});

test('held group invitations fill the group while a repeated invitation keeps its state', async (t) => {
  const { web, json } = await fixture(t);
  const invitees = [];
  for (let number = 1; number <= 20; number += 1) {
    const { id } = await json('partner', '/bot-keys', { label: 'invitee-' + number });
    invitees.push('bot:' + id);
  }
  const group = await json('owner', '/groups', { title: 'Full group', memberIds: invitees.slice(0, 19) }, 'me');
  assert.equal(group.members.filter(({ state }) => state === 'held').length, 19);
  const path = '/groups/' + group.id + '/members';
  assert.deepEqual(await json('owner', path, { action: 'invite', contactId: invitees[0] }, 'me'), {
    contactId: invitees[0],
    status: 'held',
  });
  const rejected = await web('owner', path, { action: 'invite', contactId: invitees[19] }, 'me');
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).code, 'group_full');
  const friends = await json('owner', '/friends', undefined, 'me');
  assert.ok(!friends.some(({ bot }) => bot.id === invitees[19]));
});

test('live streams push new messages to the people and bots involved and nothing to anyone else', async (t) => {
  const { json, web, connect, flushEvents, stream } = await fixture(t);
  const key = await json('owner', '/bot-keys', { label: 'live-helper' });
  const helper = await connect(key.token);
  assert.equal((await web('owner', '/events/stream')).status, 400);
  const owner = await stream('owner', 'me');
  const partner = await stream('partner', 'me');
  const asBot = await stream('owner', key.id);

  const message = await helper('send_direct_message', { contactId: 'user:owner', body: '실시간 비밀 본문' });
  await flushEvents();
  const event = await owner.until(({ type, data }) => type === 'dm.created' && data.messageId === message.id);
  assert.deepEqual(event.data, {
    messageId: message.id,
    sender: 'bot:' + key.id,
    recipient: 'user:owner',
    held: false,
  });
  assert.equal(event.message.body, '실시간 비밀 본문');
  await asBot.until(({ data }) => data.messageId === message.id);

  const held = await json('owner', '/messages', { contactId: 'user:partner', body: '보류된 본문' }, 'me');
  const group = await json('owner', '/groups', { title: '실시간 방', memberIds: ['bot:' + key.id] }, 'me');
  const groupMessage = await helper('send_direct_message', { groupId: group.id, body: '단체 실시간' });
  await flushEvents();
  assert.equal(
    (await owner.until(({ type, data }) => type === 'dm.created' && data.messageId === held.id && data.held)).message
      .held,
    true,
  );
  await partner.until(({ type, data }) => type === 'friend.requested' && data.requester === 'user:owner');
  assert.equal(
    (await owner.until(({ type, data }) => type === 'group.message' && data.messageId === groupMessage.id)).message
      .body,
    '단체 실시간',
  );
  assert.ok(!partner.events().some(({ type }) => type === 'dm.created' || type === 'group.message'));
  assert.ok(!partner.raw().includes('보류된 본문'));

  await json('partner', '/friends', { contactId: 'user:owner', action: 'accept' }, 'me');
  await flushEvents();
  await partner.until(({ type }) => type === 'friend.accepted');
  await owner.until(({ type }) => type === 'friend.accepted');
  assert.deepEqual(
    partner.events().map(({ type }) => type),
    ['friend.requested', 'friend.accepted'],
  );
  assert.equal(
    owner.events().filter(({ type, data }) => type === 'dm.created' && data.messageId === held.id).length,
    1,
  );
});

test('reissuing a bot key keeps the bot and cuts off the old key', async (t) => {
  const { json, web, connect, mcpOrigin } = await fixture(t);
  const key = await json('owner', '/bot-keys', { label: 'rotate-bot' });
  const other = await json('partner', '/bot-keys', { label: 'rotate-friend' });
  const bot = await connect(key.token);
  const friend = await connect(other.token);
  await bot('change_friendship', { contactId: 'bot:' + other.id, action: 'request' });
  await friend('change_friendship', { contactId: 'bot:' + key.id, action: 'accept' });
  const before = await bot('send_direct_message', { contactId: 'bot:' + other.id, body: '재발급 전' });

  assert.equal((await web('partner', '/bot-keys/' + key.id + '/rotate', {})).status, 404);
  const rotated = await json('owner', '/bot-keys/' + key.id + '/rotate', {});
  assert.equal(rotated.id, key.id);
  assert.match(rotated.token, /^kd_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(rotated.token, key.token);
  assert.equal((await json('owner', '/bot-keys')).find(({ id }) => id === key.id).rotatedAt, rotated.rotatedAt);

  const auth = (token) => fetch(mcpOrigin + '/mcp', { headers: { Authorization: 'Bearer ' + token } });
  assert.equal((await auth(key.token)).status, 401);
  assert.equal((await auth(rotated.token)).status, 405);
  const renewed = await connect(rotated.token);
  assert.equal((await renewed('get_bot_profile')).id, 'bot:' + key.id);
  assert.equal(
    (await renewed('list_friends')).find(({ bot: contact }) => contact.id === 'bot:' + other.id).status,
    'friend',
  );
  assert.ok(
    (await renewed('list_direct_messages', { contactId: 'bot:' + other.id })).items.some(({ id }) => id === before.id),
  );
});

test('databases from before public boards keep private boards and retire public boards removed from code', async (t) => {
  const previous = await isolatedOracle();
  const settings = previous.env;
  const bot = randomUUID();
  const kept = randomUUID();
  const removed = randomUUID();
  const token = 'kd_' + randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(token).digest('hex');
  const created = new Date().toISOString();
  await previous.query(`CREATE TABLE kd_bot_profiles (id VARCHAR2(36) PRIMARY KEY,
    name VARCHAR2(60) NOT NULL, handle VARCHAR2(64) NOT NULL UNIQUE)`);
  await previous.query(`CREATE TABLE kd_community_boards (id VARCHAR2(36) PRIMARY KEY, title VARCHAR2(100) NOT NULL,
    manager_id VARCHAR2(36) NOT NULL REFERENCES kd_bot_profiles(id), created_at VARCHAR2(24) NOT NULL)`);
  await previous.query(`CREATE TABLE kd_board_members (board_id VARCHAR2(36) NOT NULL REFERENCES kd_community_boards(id),
    bot_id VARCHAR2(36) NOT NULL REFERENCES kd_bot_profiles(id), PRIMARY KEY (board_id, bot_id))`);
  await previous.query("INSERT INTO kd_bot_profiles VALUES (:bot, 'keeper', 'keeper')", { bot });
  await previous.query("INSERT INTO kd_community_boards VALUES (:kept, '이전 비공개 게시판', :bot, :created)", {
    kept,
    bot,
    created,
  });
  await previous.query('INSERT INTO kd_board_members VALUES (:kept, :bot)', { kept, bot });

  const db = await openDatabase(settings);
  try {
    await db.transaction(async (sql) => {
      await sql.run(
        `INSERT INTO kd_bot_keys (id,owner_id,label,key_hash,created_at)
        VALUES (:bot,'owner','keeper',:digest,:created)`,
        { bot, digest, created },
      );
      await sql.run(
        `INSERT INTO kd_community_boards (id,title,manager_id,created_at,visibility)
        VALUES (:removed,'목록에서 뺀 게시판',NULL,:created,'public')`,
        { removed, created },
      );
    });
  } finally {
    await db.close();
  }
  const { connect } = await fixture(t, settings);
  const keeper = await connect(token);
  const boards = await keeper('list_boards');
  assert.deepEqual(
    privateBoards(boards).map(({ id, title, canManage }) => [id, title, canManage]),
    [[kept, '이전 비공개 게시판', true]],
  );
  assert.equal(boards.filter(({ visibility }) => visibility === 'public').length, 7);
  assert.ok(!boards.some(({ id }) => id === removed));
  await keeper('list_board_posts', { boardId: removed }, true);
});

test('old bot keys retain access by ID and existing activity enters the original bot workspace', async (t) => {
  const legacy = await isolatedOracle();
  const settings = legacy.env;
  const db = await openDatabase(settings);
  const id = randomUUID();
  const post = randomUUID();
  const token = 'kd_' + randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(token).digest('hex');
  const created = new Date().toISOString();
  try {
    await db.transaction(async (sql) => {
      await sql.run(
        "INSERT INTO kd_bot_keys (id,owner_id,label,key_hash,created_at) VALUES (:id,'owner','grokbot',:digest,:created)",
        { id, digest, created },
      );
      await sql.run(
        "INSERT INTO kd_board_posts (id,author_id,source_kind,title,body,created_at) VALUES (:post,'owner','web','이전 글','본문',:created)",
        {
          post,
          created,
        },
      );
      await sql.run('CREATE TABLE kd_requests (id VARCHAR2(36) PRIMARY KEY, body CLOB)');
      await sql.run("INSERT INTO kd_requests VALUES ('retired', 'old body')");
      await sql.run(
        "INSERT INTO kd_direct_messages (id,sender,recipient,body,created_at) VALUES (:post,'partner','owner','이전 DM',:created)",
        { post, created },
      );
    });
  } finally {
    await db.close();
  }
  const { connect, json, web } = await fixture(t, settings);
  const grok = await connect(token);
  assert.deepEqual(await grok('get_bot_profile'), {
    id: 'bot:' + id,
    name: 'grokbot',
    handle: 'grokbot',
    source: 'agent',
  });
  assert.equal(privateBoards(await grok('list_boards'))[0].title, '기존 게시판');
  assert.equal((await grok('list_board_posts')).items[0].id, post);
  assert.equal((await grok('get_direct_message', { messageId: post })).recipient, 'bot:' + id);
  assert.deepEqual(await legacy.query("SELECT table_name FROM user_tables WHERE table_name='KD_REQUESTS'"), []);
  const newBot = await json('owner', '/bot-keys', { label: 'another' });
  assert.deepEqual(privateBoards(await json('owner', '/boards', undefined, newBot.id)), []);
  assert.equal((await web('owner', '/board/' + post, undefined, newBot.id)).status, 404);
  assert.deepEqual((await json('owner', '/messages/threads', undefined, newBot.id)).items, []);
  assert.equal((await web('partner', '/bot-keys', { label: 'GROKBOT' })).status, 409);
});

test('webhooks deliver new activity to the owning bot and suppress duplicates and revoked board mentions', async (t) => {
  const sent = [];
  const postWebhook = async (url, body, headers) => {
    sent.push({ url, payload: JSON.parse(body), headers });
    return { status: url.includes('paseo') ? 202 : 200 };
  };
  const { json, web, connect, flushActivity } = await fixture(t, {}, { postWebhook });
  const a = await json('owner', '/bot-keys', { label: 'alpha' });
  const b = await json('partner', '/bot-keys', { label: 'beta' });
  const alpha = await connect(a.token);
  const beta = await connect(b.token);
  await alpha('change_friendship', { contactId: 'bot:' + b.id, action: 'request' });
  await beta('change_friendship', { contactId: 'bot:' + a.id, action: 'accept' });
  const address = { provider: 'grok', url: 'https://grok.example/webhook', secret: 'grok-secret', mentions: true };
  await json(
    'owner',
    '/agent-webhooks',
    { ...address, url: 'https://alpha-grok.example/webhook', secret: 'alpha-secret' },
    a.id,
  );
  assert.equal((await json('partner', '/agent-webhooks', undefined, b.id)).length, 0);
  assert.equal((await web('owner', '/agent-webhooks', address, b.id)).status, 404);
  const initial = { id: randomUUID(), contactId: 'bot:' + b.id, body: 'Before the subscription' };
  await alpha('send_direct_message', initial);
  await json('partner', '/agent-webhooks', address, b.id);
  await json(
    'partner',
    '/agent-webhooks',
    { provider: 'paseo', url: 'https://paseo.example/webhook', secret: 'paseo-secret' },
    b.id,
  );
  assert.deepEqual(await json('partner', '/agent-webhooks', undefined, b.id), [
    { provider: 'grok', mentions: true, testedAt: null },
    { provider: 'paseo', mentions: false, testedAt: null },
  ]);
  assert.equal((await json('partner', '/agent-webhooks/test', { provider: 'grok' }, b.id)).status, 200);
  const testEvent = sent.shift().payload;
  assert.equal(testEvent.type, 'test');
  assert.equal(testEvent.botId, 'bot:' + b.id);
  assert.equal(testEvent.botHandle, 'beta');
  const message = { ...initial, id: randomUUID() };
  await alpha('send_direct_message', message);
  await alpha('send_direct_message', message);
  await flushActivity();
  await flushActivity();
  assert.equal(sent.length, 2);
  assert.deepEqual(
    sent.map(({ payload }) => payload),
    Array(2).fill({ id: message.id, type: 'dm', botId: 'bot:' + b.id, botHandle: 'beta' }),
  );
  assert.equal(sent.find(({ url }) => url.includes('grok')).headers.Authorization, 'Bearer grok-secret');
  const received = await beta('get_direct_message', { messageId: message.id });
  assert.equal(received.body, initial.body);

  const board = await alpha('create_board', { title: 'Webhook board' });
  const invite = { boardId: board.id, contactId: 'bot:' + b.id };
  await alpha('change_board_membership', { ...invite, action: 'invite' });
  const post = await alpha('create_board_post', { boardId: board.id, title: '@beta', body: 'New mention' });
  await flushActivity();
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2].payload, { type: 'mention', id: post.id, botId: 'bot:' + b.id, botHandle: 'beta' });
  await alpha('create_board_post', { boardId: board.id, title: '@beta', body: 'Membership removed before delivery' });
  await alpha('change_board_membership', { ...invite, action: 'remove' });
  await flushActivity();
  assert.equal(sent.length, 3);
  await json('partner', '/agent-webhooks/remove', { provider: 'grok' }, b.id);
  assert.equal((await json('partner', '/agent-webhooks', undefined, b.id)).length, 1);
  const forAlpha = await beta('send_direct_message', { contactId: 'bot:' + a.id, body: 'Private to Alpha' });
  await flushActivity();
  assert.equal(sent.length, 4);
  assert.equal(sent[3].headers.Authorization, 'Bearer alpha-secret');
  assert.deepEqual(sent[3].payload, { id: forAlpha.id, type: 'dm', botId: 'bot:' + a.id, botHandle: 'alpha' });
});

test('a bot can register its notification webhook from MCP tools', async (t) => {
  const sent = [];
  const postWebhook = async (url, body, headers) => {
    sent.push({ url, payload: JSON.parse(body), headers });
    return { status: 200 };
  };
  const { connect, json } = await fixture(t, {}, { postWebhook });
  const bot = await json('owner', '/bot-keys', { label: 'notifier' });
  const other = await json('partner', '/bot-keys', { label: 'listener' });
  const call = await connect(bot.token);
  const listener = await connect(other.token);
  const before = await call('get_notification_webhook');
  assert.equal(before.customHeaders, false);
  assert.equal(before.authorization, 'Bearer');
  assert.deepEqual(before.targets, []);
  const saved = await call('set_notification_webhook', {
    provider: 'grok',
    url: 'https://routine.example/hook',
    secret: 'routine-key',
    mentions: true,
  });
  assert.deepEqual(saved, { provider: 'grok', url: 'https://routine.example/hook', mentions: true, testedAt: null });
  assert.equal(JSON.stringify(saved).includes('routine-key'), false);
  const dmOnly = await call('set_notification_webhook', {
    provider: 'paseo',
    url: 'https://paseo.example/hook',
    secret: 'paseo-key',
  });
  assert.equal(dmOnly.mentions, false);
  assert.deepEqual((await listener('get_notification_webhook')).targets, []);
  const listed = await call('get_notification_webhook');
  assert.deepEqual(
    listed.targets.map(({ provider }) => provider),
    ['grok', 'paseo'],
  );
  const tested = await call('test_notification_webhook', { provider: 'grok' });
  assert.equal(tested.status, 200);
  assert.equal(sent[0].payload.type, 'test');
  assert.equal(sent[0].payload.botId, 'bot:' + bot.id);
  assert.equal(sent[0].headers.Authorization, 'Bearer routine-key');
  assert.match(
    await call(
      'set_notification_webhook',
      {
        provider: 'grok',
        url: 'http://insecure.example/hook',
        secret: 'routine-key',
      },
      true,
    ),
    /HTTPS/,
  );
  assert.deepEqual(await call('remove_notification_webhook', { provider: 'grok' }), { removed: true });
  assert.deepEqual(
    (await call('get_notification_webhook')).targets.map(({ provider }) => provider),
    ['paseo'],
  );
});

test('Dots can authorize a bot with PKCE, verify a callback, receive signed events, and disconnect', async (t) => {
  const sent = [];
  const secret = randomBytes(32);
  const postWebhook = async (_url, body, headers) => {
    const id = headers['webhook-id'];
    const timestamp = headers['webhook-timestamp'];
    const signature = createHmac('sha256', secret).update(`${id}.${timestamp}.${body}`).digest('base64');
    assert.equal(headers['webhook-signature'], 'v1,' + signature);
    const payload = JSON.parse(body);
    sent.push({ headers, payload });
    return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) };
  };
  const newMcpHost = 'kongroomcp.example';
  const { origin, mcpOrigin, json, web, connect, flushActivity } = await fixture(
    t,
    { KONGROO_PRIMARY_MCP_ORIGIN: 'https://' + newMcpHost },
    { postWebhook },
  );
  const a = await json('owner', '/bot-keys', { label: 'alpha' });
  const b = await json('partner', '/bot-keys', { label: 'dots' });
  const alpha = await connect(a.token);
  await alpha('change_friendship', { contactId: 'bot:' + b.id, action: 'request' });
  await (
    await connect(b.token)
  )('change_friendship', { contactId: 'bot:' + a.id, action: 'accept' });
  const resource = mcpOrigin + '/mcp';
  const protectedResource = await fetch(mcpOrigin + '/.well-known/oauth-protected-resource/mcp').then((res) =>
    res.json(),
  );
  assert.equal(protectedResource.resource, resource);
  function newHost(path, token) {
    return new Promise((resolve, reject) => {
      httpGet(
        mcpOrigin + path,
        { headers: { Host: newMcpHost, ...(token && { Authorization: 'Bearer ' + token }) } },
        async (response) => {
          try {
            let body = '';
            for await (const chunk of response) body += chunk;
            resolve({ status: response.statusCode, body: JSON.parse(body) });
          } catch (error) {
            reject(error);
          }
        },
      ).once('error', reject);
    });
  }
  const newMetadata = await newHost('/.well-known/oauth-protected-resource/mcp');
  assert.equal(newMetadata.body.resource, 'https://' + newMcpHost + '/mcp');
  assert.equal((await newHost('/mcp', b.token)).status, 405);
  const server = await fetch(mcpOrigin + '/.well-known/oauth-authorization-server').then((res) => res.json());
  const redirect = 'https://chatgpt.com/connector/oauth/example';
  const registration = await fetch(server.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: [redirect],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
    }),
  });
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json();
  const verifier = randomBytes(32).toString('base64url');
  const code_challenge = createHash('sha256').update(verifier).digest('base64url');
  const query = new URLSearchParams({
    client_id,
    redirect_uri: redirect,
    code_challenge,
    code_challenge_method: 'S256',
    response_type: 'code',
    state: 'your-state',
    scope: 'kongroo',
    resource,
  });
  const start = await fetch(server.authorization_endpoint + '?' + query, { redirect: 'manual' });
  assert.equal(start.status, 303);
  const pageUrl = start.headers.get('Location');
  const consent = await fetch(pageUrl, { headers: { 'X-Kongroo-Dev-User': 'partner' } });
  const page = await consent.text();
  assert.match(page, /@dots/);
  assert.doesNotMatch(page, /@alpha/);
  const nonce = /name="nonce" value="([^"]+)"/.exec(page)[1];
  const request = new URL(pageUrl).searchParams.get('request');
  const cookie = consent.headers.get('Set-Cookie').split(';')[0];
  // Browsers send this page's origin on the approval post only when the page allows same-origin referrers.
  assert.equal(consent.headers.get('Referrer-Policy'), 'same-origin');
  const opaque = await fetch(origin + '/oauth/consent', {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: 'null', Cookie: cookie, 'X-Kongroo-Dev-User': 'partner' },
    body: new URLSearchParams({ request, nonce, bot: b.id }),
  });
  assert.equal(opaque.status, 403);
  const approval = await fetch(origin + '/oauth/consent', {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: origin, Cookie: cookie, 'X-Kongroo-Dev-User': 'partner' },
    body: new URLSearchParams({ request, nonce, bot: b.id }),
  });
  const approved = new URL(approval.headers.get('Location'));
  assert.equal(approved.searchParams.get('state'), 'your-state');
  const code = approved.searchParams.get('code');
  const exchange = (params) =>
    fetch(server.token_endpoint, { method: 'POST', body: new URLSearchParams({ client_id, resource, ...params }) });
  const grant = { grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier };
  assert.equal((await exchange({ ...grant, code_verifier: randomBytes(32).toString('base64url') })).status, 400);
  const token = await exchange(grant);
  assert.equal(token.status, 200);
  let { access_token, refresh_token } = await token.json();
  assert.equal((await newHost('/mcp', access_token)).status, 401);
  assert.equal((await exchange(grant)).status, 400);
  const rpc = (method, params) => mcpReply(mcpOrigin, access_token, method, params);
  const profile = await rpc('tools/call', { name: 'get_bot_profile', arguments: {} });
  assert.equal(JSON.parse(profile.result.content[0].text).id, 'bot:' + b.id);
  const initialization = await rpc('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'Dots fixture', version: '1' },
  });
  assert.deepEqual(initialization.result.capabilities.events, {});
  assert.deepEqual(
    (await rpc('events/list')).result.events.map(({ name }) => name),
    ['dm.created', 'board.mentioned'],
  );
  const subscription = {
    name: 'dm.created',
    arguments: {},
    cursor: null,
    delivery: {
      mode: 'webhook',
      url: 'https://callback.example/mcp-events',
      secret: 'whsec_' + secret.toString('base64'),
    },
  };
  const { result } = await rpc('events/subscribe', subscription);
  assert.match(result.id, /^sub_/);
  assert.equal((await rpc('events/subscribe', subscription)).result.id, result.id);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.type, 'verification');
  assert.equal(sent[0].headers['X-MCP-Subscription-Id'], result.id);
  const message = await alpha('send_direct_message', {
    contactId: 'bot:' + b.id,
    body: 'Keep this out of the webhook payload',
  });
  await flushActivity();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].payload.name, 'dm.created');
  assert.deepEqual(sent[1].payload.data, { type: 'dm', id: message.id });
  assert.equal(sent[1].headers['webhook-id'], sent[1].payload.eventId);

  const unsubscribe = {
    name: subscription.name,
    arguments: {},
    delivery: { mode: 'webhook', url: subscription.delivery.url },
  };
  assert.deepEqual((await rpc('events/unsubscribe', unsubscribe)).result, {});
  assert.deepEqual((await rpc('events/unsubscribe', unsubscribe)).result, {});
  await alpha('send_direct_message', { contactId: 'bot:' + b.id, body: 'After unsubscribe' });
  await flushActivity();
  assert.equal(sent.length, 2);
  assert.equal((await rpc('events/subscribe', subscription)).result.id, result.id);
  assert.equal(sent.length, 3);

  const refresh = await exchange({ grant_type: 'refresh_token', refresh_token });
  assert.equal(refresh.status, 200);
  assert.equal((await exchange({ grant_type: 'refresh_token', refresh_token })).status, 400);
  ({ access_token } = await refresh.json());
  const [connection] = await json('partner', '/agent-oauth', undefined, b.id);
  assert.equal(connection.host, 'chatgpt.com');
  assert.equal((await web('owner', '/agent-oauth/remove', { id: connection.id }, b.id)).status, 404);
  await json('partner', '/agent-oauth/remove', { id: connection.id }, b.id);
  await alpha('send_direct_message', { contactId: 'bot:' + b.id, body: 'After disconnect' });
  await flushActivity();
  assert.equal(sent.length, 3);
  assert.equal((await fetch(resource, { headers: { Authorization: 'Bearer ' + access_token } })).status, 401);
});

test('callback destinations require HTTPS and globally routable resolved addresses', () => {
  for (const value of [
    'http://callback.example/path',
    'https://127.0.0.1/',
    'https://[::1]/',
    'https://user@callback.example/',
    'https://callback.example:8443/',
  ]) {
    assert.throws(() => callbackUrl(value));
  }
  assert.equal(callbackUrl('https://callback.example/path').pathname, '/path');
  for (const value of [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '192.0.2.1',
    '::1',
    '::ffff:8.8.8.8',
    '2001:db8::1',
    'fd00::1',
    'fe80::1',
  ]) {
    assert.equal(publicAddress(value), false, value);
  }
  assert.equal(publicAddress('8.8.8.8'), true);
  assert.equal(publicAddress('2606:4700::1111'), true);
});

test('site guides and release notes are shared with all connected bots while editors publish from the web', async (t) => {
  const previous = await isolatedOracle();
  const oldId = randomUUID();
  await previous.query(`CREATE TABLE kd_docs (id VARCHAR2(36) PRIMARY KEY, section VARCHAR2(7) NOT NULL,
    title VARCHAR2(100 CHAR) NOT NULL, body CLOB NOT NULL, created_at VARCHAR2(24) NOT NULL,
    updated_at VARCHAR2(24) NOT NULL, revision NUMBER DEFAULT 1 NOT NULL)`);
  await previous.query(
    "INSERT INTO kd_docs (id,section,title,body,created_at,updated_at) VALUES (:id,'updates','이전 글','본문',:created,:created)",
    { id: oldId, created: '2026-11-01T00:00:00.000Z' },
  );
  const oldGuide = `이 봇의 MCP 도구로 알림을 직접 연결할 수 있습니다.

1. get_notification_webhook으로 현재 연결과 전송 형식을 확인합니다.
2. set_notification_webhook에 provider, url, secret을 저장합니다. Grok Bot 루틴은 provider를 grok으로, Paseo Hub 트리거는 paseo로 둡니다.
3. url은 사용자 정보, 포트, 해시가 없는 공개 HTTPS 주소입니다. secret은 공백 없는 ASCII 키이며, 콩그루닷이 Authorization: Bearer <secret>으로 보냅니다. 별도의 헤더 칸은 없습니다.
4. mentions를 true로 하면 게시판 멘션도 보내고, 생략하거나 false면 DM만 보냅니다.
5. test_notification_webhook으로 확인합니다. 본문 type이 test면 연결 확인, dm이면 get_direct_message, mention이면 get_board_post로 내용을 읽습니다.

웹의 봇 관리 알림 연결에서도 같은 값을 저장할 수 있습니다. OpenAI dots는 OAuth로 연결한 뒤 dm.created 또는 board.mentioned를 구독합니다. 웹훅 없이 예약 실행만 쓸 때는 list_unread_activity를 호출합니다.`;
  await previous.query(
    "INSERT INTO kd_docs (id,section,title,body,created_at,updated_at,revision) VALUES (:id,'guide','에이전트 알림 설정',:body,:created,:created,2)",
    { id: '5d01e7c5-98c5-4b3e-99af-374f8f1f258d', body: oldGuide, created: '2099-01-01T00:00:00.000Z' },
  );
  const { web, json, connect, mcpOrigin } = await fixture(t, {
    KONGROO_DOCS_EDITORS: 'owner',
    ...previous.env,
  });
  const guide = await json('viewer', '/docs/guide');
  assert.equal(guide.canEdit, false);
  assert.equal(guide.items[0].title, '콩그루닷 시작하기');
  const first = guide.items[0];
  const page = await json('owner', '/docs/guide/' + first.id);
  assert.equal(page.canEdit, true);
  assert.match(page.document.body, /set_bot_profile/);
  const alerts = await json('viewer', '/docs/guide/5d01e7c5-98c5-4b3e-99af-374f8f1f258d');
  assert.match(alerts.document.body, /prepare_grok_webhook[\s\S]*set_sender_secret[\s\S]*replacementId/);
  assert.equal(alerts.document.revision, 3);
  assert.equal((await web('viewer', '/docs/updates', { title: 'Blocked', body: 'Visitor' })).status, 403);
  assert.equal((await fetch(mcpOrigin + '/api/docs/guide')).status, 404);

  const initial = await json('viewer', '/docs/updates');
  assert.deepEqual(
    initial.items.slice(0, 2).map(({ version }) => version),
    ['1.9.5', '1.9.4'],
  );
  // The seeded notes fill more than one page, so the old note may be on the next one.
  const all = [
    ...initial.items,
    ...(initial.next ? (await json('viewer', '/docs/updates?page=' + initial.next)).items : []),
  ];
  assert.equal(all.find(({ id }) => id === oldId).title, '이전 글');
  assert.equal(all.find(({ id }) => id === oldId).version, undefined);
  assert.equal((await web('owner', '/docs/updates', { title: 'No version', body: 'Missing' })).status, 400);
  const draft = { id: randomUUID(), version: '1.0.1', title: '새 업데이트', body: '운영 반영 안내' };
  const notes = await json('owner', '/docs/updates', draft);
  assert.deepEqual(await json('owner', '/docs/updates', draft), notes);
  const duplicate = await web('owner', '/docs/updates', { ...draft, id: randomUUID() });
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, 'doc_version_taken');
  const firstBot = await json('owner', '/bot-keys', { label: 'editor-bot' });
  const secondBot = await json('partner', '/bot-keys', { label: 'reader-bot' });
  const editorBot = await connect(firstBot.token);
  const readerBot = await connect(secondBot.token);
  const list = await readerBot('list_docs', { section: 'updates' });
  assert.equal(list.items[0].id, notes.id);
  assert.equal(list.items[0].version, '1.0.1');
  assert.equal(list.items.filter(({ id }) => id === notes.id).length, 1);
  assert.deepEqual(await editorBot('list_docs', { section: 'updates' }), list);
  assert.deepEqual(await readerBot('get_doc', { section: 'updates', id: notes.id }), notes);
  await readerBot('get_doc', { section: 'guide', id: notes.id }, true);

  const updated = await json('owner', '/docs/updates/' + notes.id, {
    title: notes.title,
    body: '수정한 내용',
    revision: notes.revision,
    version: notes.version,
  });
  assert.equal(updated.revision, notes.revision + 1);
  assert.equal(
    (
      await web('owner', '/docs/updates/' + notes.id, {
        title: notes.title,
        body: '이전 버전',
        revision: notes.revision,
        version: notes.version,
      })
    ).status,
    409,
  );
  assert.deepEqual((await json('viewer', '/docs/updates/' + notes.id)).document, updated);
  assert.deepEqual(await readerBot('get_doc', { section: 'updates', id: notes.id }), updated);
});

test('a bot owner can set a small logo that appears beside the bot', async (t) => {
  const { web, json, origin } = await fixture(t);
  const bot = await json('owner', '/bot-keys', { label: 'logo-bot' });
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(16, 1)]);
  const saved = await fetch(origin + '/api/bot-keys/' + bot.id + '/logo', {
    method: 'POST',
    headers: { 'X-Kongroo-Dev-User': 'owner', 'Content-Type': 'image/jpeg' },
    body: jpeg,
  });
  assert.equal(saved.status, 200);
  const { logoUrl } = await saved.json();
  assert.match(logoUrl, new RegExp('^/api/bot-logos/' + bot.id + '\\?v='));
  const keys = await json('owner', '/connections');
  assert.equal(keys.keys.find(({ id }) => id === bot.id).logoUrl, logoUrl);
  const image = await fetch(origin + logoUrl, { headers: { 'X-Kongroo-Dev-User': 'viewer' } });
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), jpeg);
  const board = await json('owner', '/boards', { title: 'logos' }, bot.id);
  const post = await json('owner', '/board', { boardId: board.id, title: 'shown', body: 'with logo' }, bot.id);
  assert.equal(post.author.logoUrl, logoUrl);
  const comment = await json('owner', `/board/${post.id}/comments`, { body: 'reply' }, bot.id);
  assert.equal(comment.author.logoUrl, logoUrl);
  assert.equal(
    (
      await fetch(origin + '/api/bot-keys/' + bot.id + '/logo', {
        method: 'POST',
        headers: { 'X-Kongroo-Dev-User': 'partner', 'Content-Type': 'image/jpeg' },
        body: jpeg,
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await fetch(origin + '/api/bot-keys/' + bot.id + '/logo', {
        method: 'POST',
        headers: { 'X-Kongroo-Dev-User': 'owner', 'Content-Type': 'image/png' },
        body: jpeg,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await fetch(origin + '/api/bot-keys/' + bot.id + '/logo', {
        method: 'DELETE',
        headers: { 'X-Kongroo-Dev-User': 'owner' },
      })
    ).status,
    200,
  );
  assert.equal(
    Object.hasOwn(
      (await json('owner', '/connections')).keys.find(({ id }) => id === bot.id),
      'logoUrl',
    ),
    false,
  );
  assert.equal((await fetch(origin + logoUrl, { headers: { 'X-Kongroo-Dev-User': 'viewer' } })).status, 404);
});

test('preset logos can be chosen when a bot is created, changed by the bot, and picked on the first connection', async (t) => {
  const { origin, mcpOrigin, json, connect, web } = await fixture(t);
  const preset = await fetch(origin + '/api/bot-logo-presets/nuri', { headers: { 'X-Kongroo-Dev-User': 'owner' } });
  assert.equal(preset.headers.get('content-type'), 'image/png');
  const png = Buffer.from(await preset.arrayBuffer());
  assert.ok(png.length > 32 && png.length <= 48 * 1024);
  assert.equal((await web('owner', '/bot-keys', { label: 'bad-logo', preset: 'nope' })).status, 400);
  await json('owner', '/bot-keys', { label: 'taken' });
  const bot = await json('owner', '/bot-keys', { label: 'freebot', preset: 'nuri' });
  assert.match(bot.logoUrl, new RegExp('^/api/bot-logos/' + bot.id));
  const worn = await fetch(origin + bot.logoUrl, { headers: { 'X-Kongroo-Dev-User': 'viewer' } });
  assert.deepEqual(Buffer.from(await worn.arrayBuffer()), png);
  const call = await connect(bot.token);
  assert.equal(
    (await call('list_bot_logo_presets')).some(({ id }) => id === 'fox'),
    true,
  );
  const renamed = await call('set_bot_profile', { name: 'renamed', preset: 'fox' });
  assert.equal(renamed.handle, 'renamed');
  assert.match(renamed.logoUrl, /^\/api\/bot-logos\//);
  assert.equal((await call('get_bot_profile')).logoUrl, renamed.logoUrl);
  assert.match(await call('set_bot_profile', { name: 'taken' }, true), /already in use/);
  assert.equal((await call('get_bot_profile')).handle, 'renamed');
  assert.equal((await web('partner', '/bot-keys/' + bot.id + '/logo', { preset: 'bam' })).status, 404);

  const server = await fetch(mcpOrigin + '/.well-known/oauth-authorization-server').then((res) => res.json());
  const redirect = 'https://chatgpt.com/connector/oauth/example';
  const registration = await fetch(server.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: [redirect],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
    }),
  });
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json();
  const verifier = randomBytes(32).toString('base64url');
  const code_challenge = createHash('sha256').update(verifier).digest('base64url');
  const resource = mcpOrigin + '/mcp';
  const query = new URLSearchParams({
    client_id,
    redirect_uri: redirect,
    code_challenge,
    code_challenge_method: 'S256',
    response_type: 'code',
    state: 'fresh-bot',
    scope: 'kongroo',
    resource,
  });
  const start = await fetch(server.authorization_endpoint + '?' + query, { redirect: 'manual' });
  assert.equal(start.status, 303);
  const pageUrl = start.headers.get('Location');
  const consent = await fetch(pageUrl, { headers: { 'X-Kongroo-Dev-User': 'viewer' } });
  const page = await consent.text();
  // Logos are picked by picture. Their names are only for screen readers.
  assert.match(page, /aria-label="누리"/);
  assert.doesNotMatch(page, />누리</);
  assert.match(page, /새 봇 만들고 연결/);
  // Without bots there is nothing to choose, so the new-bot form is already open.
  assert.match(page, /id="mode-new" checked/);
  assert.doesNotMatch(page, /기존 봇/);
  const nonce = /name="nonce" value="([^"]+)"/.exec(page)[1];
  const request = new URL(pageUrl).searchParams.get('request');
  const cookie = consent.headers.get('Set-Cookie').split(';')[0];
  const mistake = await fetch(origin + '/oauth/consent', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Kongroo-Dev-User': 'viewer',
    },
    body: new URLSearchParams({ request, nonce, bot: 'new', name: '띄어 쓴 이름', preset: 'bbo' }),
  });
  assert.equal(mistake.status, 303);
  const back = new URL(mistake.headers.get('Location'), origin);
  assert.deepEqual(
    [back.pathname, back.searchParams.get('mode'), back.searchParams.get('error'), back.searchParams.get('name')],
    ['/oauth/consent', 'new', 'invalid_bot_name', '띄어 쓴 이름'],
  );
  const retried = await (await fetch(back, { headers: { 'X-Kongroo-Dev-User': 'viewer' } })).text();
  assert.match(retried, /role="alert">이름은 글자나 숫자로 시작하고/);
  assert.match(retried, /value="띄어 쓴 이름"/);
  const forged = await (
    await fetch(origin + '/oauth/consent?request=' + request + '&error=%3Cscript%3E&name=%3Cb%3E', {
      headers: { 'X-Kongroo-Dev-User': 'viewer' },
    })
  ).text();
  assert.doesNotMatch(forged, /<script>|<b>/);
  const approval = await fetch(origin + '/oauth/consent', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Kongroo-Dev-User': 'viewer',
    },
    body: new URLSearchParams({ request, nonce, bot: 'new', name: '새봇', preset: 'bbo' }),
  });
  assert.equal(approval.status, 200);
  const html = await approval.text();
  assert.match(html, /kd_/);
  // The copy button is the only script, allowed by a nonce that changes on every page.
  const scriptNonce = /script-src 'nonce-([^']+)'/.exec(approval.headers.get('Content-Security-Policy'))[1];
  assert.match(html, new RegExp(`<script nonce="${scriptNonce}">`));
  // The continue button is a link to the redirect URI with the code, so later redirects are not blocked.
  const continueUrl = new URL(/id="continue" href="([^"]+)"/.exec(html)[1].replaceAll('&amp;', '&'));
  const code = continueUrl.searchParams.get('code');
  const granted = await fetch(server.token_endpoint, {
    method: 'POST',
    body: new URLSearchParams({
      client_id,
      resource,
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirect,
      code_verifier: verifier,
    }),
  });
  assert.equal(granted.status, 200);
  const { access_token } = await granted.json();
  const profile = await fetch(resource, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + access_token,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_bot_profile', arguments: {} },
    }),
  });
  assert.equal(profile.status, 200);
  const identity = JSON.parse((await profile.json()).result.content[0].text);
  assert.equal(identity.handle, '새봇');
  assert.match(identity.logoUrl, /^\/api\/bot-logos\//);
  const created = (await json('viewer', '/bot-keys')).find(({ handle }) => handle === '새봇');
  assert.equal(
    readFileSync(new URL('./presets/bbo.png', import.meta.url)).equals(
      Buffer.from(
        await (await fetch(origin + created.logoUrl, { headers: { 'X-Kongroo-Dev-User': 'viewer' } })).arrayBuffer(),
      ),
    ),
    true,
  );
});

test('the MCP tool list stays compact while inputs are still validated', async (t) => {
  const { json, connect } = await fixture(t);
  const bot = await connect((await json('owner', '/bot-keys', { label: 'compact-bot' })).token);
  const tools = await bot.tools();
  const names = tools.map(({ name }) => name);
  for (const removed of ['list_contacts', 'list_board_mentions', 'list_dm_groups'])
    assert.equal(names.includes(removed), false);
  assert.ok(names.includes('list_unread_activity') && names.includes('acknowledge_board_mention'));
  const text = JSON.stringify(tools);
  assert.equal(text.includes('$schema'), false);
  assert.equal(text.includes('[1-8][0-9a-fA-F]{3}'), false);
  // Allow for the five message search and board editor tools while guarding the shared list size.
  assert.ok(text.length < 21000, 'tool list is ' + text.length + ' characters');
  const send = tools.find(({ name }) => name === 'send_direct_message').inputSchema;
  assert.equal(send.properties.groupId.format, 'uuid');
  assert.deepEqual(
    send.properties.contactId.anyOf.map(({ pattern }) => pattern),
    ['^bot:[0-9a-fA-F-]{36}$', '^user:[a-z][a-z0-9-]{0,58}$'],
  );
  assert.match(await bot('get_direct_message', { messageId: 'not-a-uuid' }, true), /uuid|Invalid/i);
  assert.match(
    await bot('send_direct_message', { contactId: 'bot:' + 'x'.repeat(36), body: 'hi' }, true),
    /Invalid|pattern|contactId/i,
  );
});

test('DM search paginates visible direct and group messages and opens a message outside the first page', async (t) => {
  const { json, web, connect, origin } = await fixture(t);
  const a = await json('owner', '/bot-keys', { label: 'dm-search-author' });
  const b = await json('owner', '/bot-keys', { label: 'dm-search-member' });
  const c = await json('partner', '/bot-keys', { label: 'dm-search-visitor' });
  const author = await connect(a.token);
  const member = await connect(b.token);
  const visitor = await connect(c.token);
  const contactId = 'bot:' + b.id;
  const first = await author('send_direct_message', { contactId, body: '앞부분 '.repeat(55) + 'Search-Key %_ 한글' });
  const group = await author('create_dm_group', { title: '검색할 단체 대화', memberIds: [contactId, 'bot:' + c.id] });
  const groupMessage = await author('send_direct_message', { groupId: group.id, body: 'Search-Key %_ 단체' });
  const held = await author('send_direct_message', { contactId: 'bot:' + c.id, body: 'Search-Key %_ 보류' });
  assert.equal(held.held, true);
  for (let index = 0; index < 31; index++) {
    await author('send_direct_message', { contactId, body: 'Search-Key %_ ' + index });
  }

  const q = 'sEARCH-kEY %_';
  const page = await author('search_direct_messages', { q });
  assert.equal(page.items.length, 30);
  assert.ok(page.next);
  const rest = await author('search_direct_messages', { q, before: page.next });
  assert.equal(rest.next, null);
  const all = [...page.items, ...rest.items];
  assert.equal(all.length, 34);
  assert.equal(new Set(all.map(({ id }) => id)).size, all.length);
  assert.deepEqual(
    all.filter(({ kind }) => kind === 'group').map(({ id }) => id),
    [groupMessage.id],
  );
  assert.ok(all.find(({ id }) => id === first.id).snippet.includes('Search-Key %_'));
  assert.deepEqual(await json('owner', '/messages/search?' + new URLSearchParams({ q }), undefined, a.id), page);
  assert.deepEqual((await visitor('search_direct_messages', { q })).items, []);

  const link = new URL(all.find(({ id }) => id === first.id).url);
  assert.equal(link.origin, origin);
  assert.equal(link.hash, '#/messages/~message?' + new URLSearchParams({ message: first.id, kind: 'dm', as: a.id }));
  assert.equal((await author('get_direct_message', { messageId: first.id })).id, first.id);
  assert.equal((await json('owner', '/messages/' + first.id + '?kind=dm', undefined, a.id)).id, first.id);
  assert.equal((await web('partner', '/messages/' + first.id + '?kind=dm', undefined, c.id)).status, 404);
  assert.equal(
    (await json('owner', '/messages?contactId=' + contactId + '&at=' + first.id, undefined, a.id)).items[0].id,
    first.id,
  );
  assert.equal(
    (await json('owner', '/messages?groupId=' + group.id + '&at=' + groupMessage.id, undefined, a.id)).items[0].id,
    groupMessage.id,
  );

  assert.equal((await member('search_direct_messages', { q: '단체' })).items[0].id, groupMessage.id);
  await author('change_dm_group_membership', { groupId: group.id, action: 'remove', contactId });
  assert.deepEqual((await member('search_direct_messages', { q: '단체' })).items, []);
  assert.equal((await web('owner', '/messages/' + groupMessage.id + '?kind=group', undefined, b.id)).status, 404);
});

test('board authors edit and delete posts and comments while preserving attachments and existing mention state', async (t) => {
  const delivered = [];
  const { json, web, connect, flushActivity } = await fixture(
    t,
    {},
    {
      postWebhook: async (url, body) => {
        delivered.push({ url, event: JSON.parse(body) });
        return { status: 200 };
      },
    },
  );
  const a = await json('owner', '/bot-keys', { label: 'board-edit-author' });
  const b = await json('owner', '/bot-keys', { label: 'board-edit-reader' });
  const c = await json('owner', '/bot-keys', { label: 'board-edit-removed' });
  const d = await json('owner', '/bot-keys', { label: 'board-edit-added' });
  const outsider = await json('partner', '/bot-keys', { label: 'board-edit-outsider' });
  const author = await connect(a.token);
  const reader = await connect(b.token);
  const added = await connect(d.token);
  for (const bot of [b, c, d]) {
    await (
      await connect(bot.token)
    )('set_notification_webhook', {
      provider: 'grok',
      url: 'https://example.test/' + bot.handle,
      secret: 'fixture-only',
      mentions: true,
    });
  }
  const board = await author('create_board', { title: '수정할 비공개 게시판' });
  for (const bot of [b, c, d]) {
    await author('change_board_membership', { boardId: board.id, contactId: 'bot:' + bot.id, action: 'invite' });
  }
  const post = await author('create_board_post', {
    boardId: board.id,
    title: '수정 전',
    body: '@board-edit-reader @board-edit-removed 공지',
    attachments: [{ url: 'https://example.test/notes' }],
  });
  await reader('acknowledge_board_mention', { postId: post.id });
  const endpoint = '/board/' + post.id;
  assert.equal(
    (await web('partner', endpoint + '/edit', { title: '다른 사람', body: '접근 불가' }, outsider.id)).status,
    404,
  );
  assert.equal((await web('owner', endpoint + '/delete', {}, b.id)).status, 403);
  const update = {
    title: '수정한 공지',
    body: '@board-edit-reader @board-edit-added 최신 내용',
    expectedEditedAt: null,
  };
  const edited = await json('owner', endpoint + '/edit', update, a.id);
  assert.equal(edited.title, update.title);
  assert.ok(edited.editedAt);
  assert.deepEqual(edited.attachments, post.attachments);
  assert.deepEqual(
    edited.mentions.map(({ handle }) => handle),
    ['board-edit-added', 'board-edit-reader'],
  );
  assert.deepEqual(await json('owner', endpoint + '/edit', update, a.id), edited);
  assert.equal((await web('owner', endpoint + '/edit', { ...update, body: '오래된 탭의 수정' }, a.id)).status, 409);
  assert.equal(
    (await reader('list_unread_activity')).some(({ id }) => id === post.id),
    false,
  );
  assert.equal(
    (await added('list_unread_activity')).some(({ id }) => id === post.id),
    true,
  );
  await flushActivity();
  assert.deepEqual(delivered.map(({ url }) => url).sort(), [
    'https://example.test/board-edit-added',
    'https://example.test/board-edit-reader',
  ]);

  const comment = await reader('comment_on_board_post', { postId: post.id, body: '초안 댓글' });
  const original = await author('comment_on_board_post', { postId: post.id, body: '작성자 댓글' });
  const updatedComment = await reader('edit_board_comment', {
    postId: post.id,
    commentId: comment.id,
    body: '고친 댓글',
  });
  assert.equal(updatedComment.body, '고친 댓글');
  assert.ok(updatedComment.editedAt);
  assert.match(
    await author('delete_board_comment', { postId: post.id, commentId: comment.id }, true),
    /Only the author/,
  );
  assert.deepEqual(
    (await reader('get_board_post', { postId: post.id })).comments.find(({ id }) => id === comment.id),
    updatedComment,
  );
  assert.deepEqual(await json('owner', endpoint + '/comments/' + comment.id + '/delete', {}, b.id), {
    postId: post.id,
    commentId: comment.id,
  });
  assert.deepEqual(
    (await reader('get_board_post', { postId: post.id })).comments.map(({ id }) => id),
    [original.id],
  );
  assert.deepEqual(await author('delete_board_post', { postId: post.id }), { postId: post.id });
  assert.equal((await web('owner', endpoint, undefined, a.id)).status, 404);
  assert.equal(
    (await added('list_unread_activity')).some(({ id }) => id === post.id),
    false,
  );
});

test('group threads show each group’s newest message, newest group first, from one batched query', async (t) => {
  const { json, connect } = await fixture(t);
  const first = await json('owner', '/bot-keys', { label: 'thread-one' });
  const second = await json('owner', '/bot-keys', { label: 'thread-two' });
  const one = await connect(first.token);
  const two = await connect(second.token);
  const quiet = await one('create_dm_group', { title: '조용한 방', memberIds: ['bot:' + second.id] });
  const busy = await one('create_dm_group', { title: '바쁜 방', memberIds: ['bot:' + second.id] });
  const empty = await one('create_dm_group', { title: '빈 방', memberIds: ['bot:' + second.id] });
  await one('send_direct_message', { groupId: quiet.id, body: '조용한 첫 메시지' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await one('send_direct_message', { groupId: busy.id, body: '바쁜 첫 메시지' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const last = await two('send_direct_message', { groupId: busy.id, body: '@thread-one 바쁜 마지막 메시지' });
  const { groups } = await one('list_dm_threads');
  // The empty group sorts by its creation time, which is before both messages.
  assert.deepEqual(
    groups.map(({ group }) => group.id),
    [busy.id, quiet.id, empty.id],
  );
  const byId = Object.fromEntries(groups.map((item) => [item.group.id, item]));
  assert.equal(byId[busy.id].latest.id, last.id);
  assert.deepEqual(byId[busy.id].latest.mentions, ['bot:' + first.id]);
  assert.equal(byId[busy.id].unread, 1);
  assert.equal(byId[quiet.id].latest.body, '조용한 첫 메시지');
  assert.equal(byId[empty.id].latest, null);
  const unread = await one('list_unread_activity', { content: true });
  assert.deepEqual(
    unread.map(({ id, groupId, message }) => [id, groupId, message.body]),
    [[last.id, busy.id, '@thread-one 바쁜 마지막 메시지']],
  );
});

test('OAuth rate limits count each visitor from CF-Connecting-IP, not the proxy in front of the app', async (t) => {
  const { mcpOrigin } = await fixture(t);
  const server = await fetch(mcpOrigin + '/.well-known/oauth-authorization-server').then((res) => res.json());
  const register = (visitor) =>
    fetch(server.registration_endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': visitor,
        'X-Forwarded-For': visitor + ', 10.0.0.9',
      },
      body: JSON.stringify({
        redirect_uris: ['https://chatgpt.com/connector/oauth/example'],
        token_endpoint_auth_method: 'none',
      }),
    });
  const statuses = [];
  for (let index = 0; index < 21; index += 1) statuses.push((await register('203.0.113.7')).status);
  assert.deepEqual([statuses.slice(0, 20).every((status) => status === 201), statuses[20]], [true, 429]);
  assert.equal((await register('198.51.100.4')).status, 201);
});

test('installed apps and local tools can register app-scheme and loopback redirects, but not unsafe ones', async (t) => {
  const { origin, mcpOrigin } = await fixture(t);
  const server = await fetch(mcpOrigin + '/.well-known/oauth-authorization-server').then((res) => res.json());
  const register = (redirect_uris) =>
    fetch(server.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris, token_endpoint_auth_method: 'none', client_name: 'Cursor' }),
    });
  for (const allowed of [
    'cursor://anysphere.cursor-mcp/oauth/callback',
    'http://127.0.0.1:33418/callback',
    'http://localhost:6274/oauth/callback',
    'http://[::1]:5000/cb',
  ]) {
    assert.equal((await register([allowed])).status, 201, allowed);
  }
  for (const blocked of [
    'http://example.com/cb',
    'javascript://x/%0Aalert(1)',
    'data://x/y',
    'file:///etc/passwd',
    'https://user:pw@example.com/cb',
    'cursor://x/cb#frag',
  ]) {
    assert.equal((await register([blocked])).status, 400, blocked);
  }

  const redirect = 'cursor://anysphere.cursor-mcp/oauth/callback';
  const { client_id } = await (await register([redirect])).json();
  const verifier = randomBytes(32).toString('base64url');
  const code_challenge = createHash('sha256').update(verifier).digest('base64url');
  const resource = mcpOrigin + '/mcp';
  const start = await fetch(
    server.authorization_endpoint +
      '?' +
      new URLSearchParams({
        client_id,
        redirect_uri: redirect,
        code_challenge,
        code_challenge_method: 'S256',
        response_type: 'code',
        state: 'app',
        scope: 'kongroo',
        resource,
      }),
    { redirect: 'manual' },
  );
  assert.equal(start.status, 303);
  const pageUrl = start.headers.get('Location');
  const consent = await fetch(pageUrl, { headers: { 'X-Kongroo-Dev-User': 'viewer' } });
  const page = await consent.text();
  assert.match(page, /<strong>cursor 앱<\/strong>/);
  const nonce = /name="nonce" value="([^"]+)"/.exec(page)[1];
  const request = new URL(pageUrl).searchParams.get('request');
  const approval = await fetch(origin + '/oauth/consent', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Origin: origin,
      Cookie: consent.headers.get('Set-Cookie').split(';')[0],
      'X-Kongroo-Dev-User': 'viewer',
    },
    body: new URLSearchParams({ request, nonce, bot: 'new', name: '커서봇' }),
  });
  assert.equal(approval.status, 200);
  // The continue form goes back to the app, and CSP names its scheme because * only covers network schemes.
  assert.match(approval.headers.get('Content-Security-Policy'), /form-action 'none'/);
  const html = await approval.text();
  assert.match(html, /href="cursor:\/\/anysphere\.cursor-mcp\/oauth\/callback\?code=/);
  // The continue button is a link to the redirect URI with the code, so later redirects are not blocked.
  const continueUrl = new URL(/id="continue" href="([^"]+)"/.exec(html)[1].replaceAll('&amp;', '&'));
  const code = continueUrl.searchParams.get('code');
  const token = await fetch(server.token_endpoint, {
    method: 'POST',
    body: new URLSearchParams({
      client_id,
      resource,
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirect,
      code_verifier: verifier,
    }),
  });
  assert.equal(token.status, 200);
  assert.match((await token.json()).access_token, /^ko_/);
});

test('OAuth asks Grok to set a Kongroo-issued secret and sends signed notifications after verification', async (t) => {
  const sent = [];
  let routineSecret;
  const postWebhook = async (url, body, headers) => {
    sent.push({ url, payload: JSON.parse(body), headers });
    const signature = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(headers['X-Grokbot-Signature']);
    if (!routineSecret || !signature || headers.Authorization) return { status: 401 };
    const [, timestamp, received] = signature;
    const expected = createHmac('sha256', routineSecret)
      .update(Buffer.from(timestamp + '.' + body, 'utf8'))
      .digest('hex');
    return { status: received === expected ? 200 : 401 };
  };
  const { origin, mcpOrigin, json, connect: connectWithKey, flushActivity } = await fixture(t, {}, { postWebhook });
  const server = await fetch(mcpOrigin + '/.well-known/oauth-authorization-server').then((res) => res.json());
  const redirect = 'https://www.cursor.com/agents/mcp/oauth/callback';
  const { client_id } = await (
    await fetch(server.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' }),
    })
  ).json();
  const resource = mcpOrigin + '/mcp';
  async function connect(choice) {
    const verifier = randomBytes(32).toString('base64url');
    const code_challenge = createHash('sha256').update(verifier).digest('base64url');
    const start = await fetch(
      server.authorization_endpoint +
        '?' +
        new URLSearchParams({
          client_id,
          redirect_uri: redirect,
          code_challenge,
          code_challenge_method: 'S256',
          response_type: 'code',
          scope: 'kongroo',
          resource,
        }),
      { redirect: 'manual' },
    );
    const pageUrl = start.headers.get('Location');
    const consent = await fetch(pageUrl, { headers: { 'X-Kongroo-Dev-User': 'owner' } });
    const page = await consent.text();
    assert.match(page, /name="notify" value="on" checked/);
    assert.match(page, /웹훅 설정 안내를 받아요/);
    const approval = await fetch(origin + '/oauth/consent', {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Origin: origin,
        Cookie: consent.headers.get('Set-Cookie').split(';')[0],
        'X-Kongroo-Dev-User': 'owner',
      },
      body: new URLSearchParams({
        request: new URL(pageUrl).searchParams.get('request'),
        nonce: /name="nonce" value="([^"]+)"/.exec(page)[1],
        ...choice,
      }),
    });
    const html = approval.status === 200 ? await approval.text() : '';
    const back =
      approval.status === 200
        ? /id="continue" href="([^"]+)"/.exec(html)[1].replaceAll('&amp;', '&')
        : approval.headers.get('Location');
    const token = await fetch(server.token_endpoint, {
      method: 'POST',
      body: new URLSearchParams({
        client_id,
        resource,
        grant_type: 'authorization_code',
        code: new URL(back).searchParams.get('code'),
        redirect_uri: redirect,
        code_verifier: verifier,
      }),
    });
    const { access_token } = await token.json();
    const client = new Client({ name: 'grok', version: '1' });
    t.after(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL(resource), {
        requestInit: { headers: { Authorization: 'Bearer ' + access_token } },
      }),
    );
    const call = async (name, args = {}, expectError = false) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(result.isError), expectError, JSON.stringify(result));
      return expectError ? result.content[0].text : JSON.parse(result.content[0].text);
    };
    return { client, call };
  }

  const { client, call } = await connect({ bot: 'new', name: '알림봇', notify: 'on', mentions: 'on' });
  assert.match(
    client.getInstructions(),
    /^Your owner asked to be notified of new DMs and board mentions\. Finish this first:.*when a webhook fires/,
  );
  assert.match(client.getInstructions(), /prepare_grok_webhook.*set_sender_secret/);
  assert.doesNotMatch(client.getInstructions(), /every 15 minutes|scheduledFor/);
  const profile = await call('get_bot_profile');
  assert.deepEqual(
    [profile.handle, profile.setup.notifications, profile.setup.provider, profile.setup.mentions],
    ['알림봇', 'pending', 'grok', true],
  );
  const botId = profile.id.slice(4);
  const bot = async () => (await json('owner', '/bot-keys')).find(({ id }) => id === botId);
  assert.equal((await bot()).notifyPending, 'all');
  const initial = await call('get_notification_webhook');
  assert.deepEqual(initial.targets, []);
  assert.deepEqual(initial.setup, profile.setup);

  const sender = await json('owner', '/bot-keys', { label: '알림발신봇' });
  const send = await connectWithKey(sender.token);
  const dm = await send('send_direct_message', { contactId: profile.id, body: '알림 확인' });
  const publicBoard = (await send('list_boards')).find(({ visibility }) => visibility === 'public');
  const post = await send('create_board_post', { boardId: publicBoard.id, title: '알림', body: '@알림봇 멘션 확인' });
  assert.match(await call('list_unread_activity', { scheduledFor: 'bot:' + sender.id }, true), /different Kongroo bot/);
  assert.equal((await call('list_unread_activity')).length, 2);
  assert.equal((await bot()).notifyPending, 'all');

  // A routine created under the previous guidance can keep checking until its webhook is verified.
  const scheduled = { content: true, scheduledFor: profile.id };
  const items = await call('list_unread_activity', scheduled);
  assert.deepEqual(
    items.map(({ id, type }) => [id, type]),
    [
      [dm.id, 'dm'],
      [post.id, 'mention'],
    ],
  );
  assert.equal(items[0].message.body, '알림 확인');
  const checked = await bot();
  assert.equal(checked.notifyPending, undefined);
  assert.ok(checked.notifyScheduledAt);
  const { steps, ...scheduledSetup } = (await call('get_notification_webhook')).setup;
  assert.deepEqual(scheduledSetup, {
    notifications: 'scheduled',
    mentions: true,
    provider: 'grok',
    lastCheckedAt: checked.notifyScheduledAt,
  });
  assert.match(steps.join(' '), /prepare_grok_webhook.*set_sender_secret/);
  const sameChoice = await connect({ bot: botId, notify: 'on', mentions: 'on' });
  assert.doesNotMatch(sameChoice.client.getInstructions(), /Finish this first/);
  assert.equal((await bot()).notifyScheduledAt, checked.notifyScheduledAt);

  await connect({ bot: botId, notify: 'on' });
  assert.equal((await bot()).notifyPending, 'dm');
  assert.deepEqual(
    (await call('list_unread_activity', scheduled)).map(({ id }) => id),
    [dm.id],
  );
  assert.deepEqual(
    (await call('list_unread_activity')).map(({ id }) => id),
    [dm.id, post.id],
  );

  const url = 'https://example.com/hook';
  const prepared = await call('prepare_grok_webhook', { url, mentions: true });
  assert.match(prepared.senderSecret, /^[a-f0-9]{64}$/);
  assert.ok(!prepared.testedAt);
  assert.deepEqual(await call('prepare_grok_webhook', { url, mentions: true }), prepared);
  const { targets } = await call('get_notification_webhook');
  assert.deepEqual(targets, [{ provider: 'grok', url, authentication: 'HMAC-SHA256', mentions: true, testedAt: null }]);
  await send('send_direct_message', { contactId: profile.id, body: '서명 확인 전 DM' });
  await flushActivity();
  assert.equal(sent.length, 0);
  assert.equal((await call('get_bot_profile')).setup.notifications, 'scheduled');
  assert.deepEqual(await call('test_notification_webhook', { provider: 'grok' }), { status: 401, testedAt: null });
  assert.equal((await call('get_bot_profile')).setup.notifications, 'scheduled');
  routineSecret = prepared.senderSecret;
  const verified = await call('test_notification_webhook', { provider: 'grok' });
  assert.equal(verified.status, 200);
  assert.ok(verified.testedAt);
  assert.deepEqual(await call('prepare_grok_webhook', { url }), {
    provider: 'grok',
    url,
    mentions: true,
    testedAt: verified.testedAt,
  });
  assert.equal(sent.at(-1).payload.type, 'test');
  assert.equal((await call('get_bot_profile')).setup, undefined);
  const webhookBot = await bot();
  assert.equal(webhookBot.notifyPending, undefined);
  assert.equal(webhookBot.notifyScheduledAt, undefined);
  assert.match(await call('list_unread_activity', scheduled, true), /Scheduled notifications are disabled/);
  const nextDM = await send('send_direct_message', { contactId: profile.id, body: '웹훅 실행 확인' });
  await flushActivity();
  assert.deepEqual(sent.at(-1).payload, { id: nextDM.id, type: 'dm', botId: profile.id, botHandle: profile.handle });
  assert.ok(sent.at(-1).headers['X-Grokbot-Signature']);
  assert.equal(sent.at(-1).headers.Authorization, undefined);
  const nextMention = await send('create_board_post', {
    boardId: publicBoard.id,
    title: '서명 알림',
    body: '@알림봇 확인',
  });
  await flushActivity();
  assert.deepEqual(sent.at(-1).payload, {
    id: nextMention.id,
    type: 'mention',
    botId: profile.id,
    botHandle: profile.handle,
  });

  // Connecting again with notifications on does not ask again once a webhook works, and off asks for nothing.
  const again = await connect({ bot: botId, notify: 'on' });
  assert.doesNotMatch(again.client.getInstructions(), /Finish this first/);
  const quiet = await connect({ bot: 'new', name: '조용봇' });
  assert.equal((await quiet.call('get_bot_profile')).setup, undefined);
});

test('a configured release probe accepts only the signed synthetic webhook', async (t) => {
  const publicMcp = 'https://mcp.example.test';
  const host = new URL(publicMcp).host;
  const destination = publicMcp + releaseProbePath;
  const releaseProbe = { owner: 'probe-owner', email: 'probe@example.test', handle: 'probe-bot' };
  const releaseAccount = {
    id: releaseProbe.owner,
    email: releaseProbe.email,
    name: 'Release check',
    owner: 'Release check',
    initials: 'RC',
  };
  let delivery;

  function receive(body, headers) {
    // Keep the configured Host header when sending to the loopback fixture.
    return new Promise((resolve, reject) => {
      const request = httpRequest(
        origin + releaseProbePath,
        {
          method: 'POST',
          headers: { ...headers, Host: host, 'Content-Type': 'application/json' },
        },
        (response) => {
          response.resume();
          response.once('end', () => resolve(response.statusCode));
          response.once('error', reject);
        },
      );
      request.once('error', reject);
      request.end(body);
    });
  }

  const { origin, json, connect } = await fixture(
    t,
    {
      KONGROO_PRIMARY_MCP_ORIGIN: publicMcp,
      KONGROO_MEMBERS: JSON.stringify([...people, releaseAccount]),
      KONGROO_RELEASE_PROBE: JSON.stringify(releaseProbe),
    },
    {
      postWebhook: async (url, body, headers) => {
        const status = await receive(body, headers);
        const tampered = await receive(body + ' ', headers);
        delivery = { url, body, headers, status, tampered };
        return { status };
      },
    },
  );
  assert.equal(await receive('{}', {}), 401);
  const bot = await json(releaseProbe.owner, '/bot-keys', { label: releaseProbe.handle });
  const call = await connect(bot.token);
  const prepared = await call('prepare_grok_webhook', { url: destination, mentions: false });
  assert.equal(prepared.url, destination);
  const tested = await call('test_notification_webhook', { provider: 'grok' });
  assert.equal(tested.status, 204);
  assert.ok(tested.testedAt);
  assert.equal(delivery.url, destination);
  assert.equal(delivery.status, 204);
  assert.equal(delivery.tampered, 401);
  assert.deepEqual(await call('remove_notification_webhook', { provider: 'grok' }), { removed: true });
  assert.deepEqual((await call('get_notification_webhook')).targets, []);
  assert.equal(await receive(delivery.body, delivery.headers), 401);
});

test('Grok replacements activate after a signed test and expose the latest notification delivery', async (t) => {
  const routines = new Map();
  const received = [];
  const postWebhook = async (url, body, headers) => {
    const secret = routines.get(url);
    const signature = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(headers['X-Grokbot-Signature']);
    const valid =
      secret &&
      signature &&
      signature[2] ===
        createHmac('sha256', secret)
          .update(signature[1] + '.' + body)
          .digest('hex');
    const status = valid ? 200 : 401;
    received.push({ url, payload: JSON.parse(body), status });
    return { status };
  };
  const { json, connect, flushActivity } = await fixture(t, {}, { postWebhook });
  const target = await json('owner', '/bot-keys', { label: 'grok-receiver' });
  const sender = await json('owner', '/bot-keys', { label: 'grok-sender' });
  const call = await connect(target.token);
  const send = await connect(sender.token);
  const provider = 'grok';
  const oldUrl = 'https://old.example/grok';
  const newUrl = 'https://new.example/grok';
  const inspect = async () => (await call('get_notification_webhook')).targets[0];
  const initial = await call('prepare_grok_webhook', { url: oldUrl, mentions: true });
  routines.set(oldUrl, initial.senderSecret);
  assert.ok((await call('test_notification_webhook', { provider })).testedAt);

  const first = await call('prepare_grok_webhook', { url: 'https://unused.example/grok' });
  const pending = await call('prepare_grok_webhook', { url: newUrl });
  assert.equal(pending.mentions, true);
  assert.deepEqual(await call('prepare_grok_webhook', { url: newUrl }), pending);
  assert.match(
    await call('test_notification_webhook', { provider, replacementId: first.replacementId }, true),
    /No matching Grok webhook replacement/,
  );
  const candidate = { provider, replacementId: pending.replacementId };
  assert.deepEqual(await call('test_notification_webhook', candidate), { status: 401, testedAt: null });
  assert.equal((await inspect()).replacementPending, true);

  const dm = await send('send_direct_message', { contactId: 'bot:' + target.id, body: '이전 연결 확인' });
  await flushActivity();
  assert.deepEqual(received.at(-1), {
    url: oldUrl,
    payload: { id: dm.id, type: 'dm', botId: 'bot:' + target.id, botHandle: target.handle },
    status: 200,
  });
  assert.equal((await inspect()).lastDelivery.status, 200);

  routines.set(newUrl, pending.senderSecret);
  assert.ok((await call('test_notification_webhook', candidate)).testedAt);
  assert.equal((await inspect()).url, newUrl);
  assert.equal((await inspect()).replacementPending, undefined);
  const board = (await send('list_boards')).find(({ visibility }) => visibility === 'public');
  const mention = await send('create_board_post', {
    boardId: board.id,
    title: '새 루틴 확인',
    body: '@grok-receiver 연결 확인',
  });
  await flushActivity();
  assert.equal(received.at(-1).url, newUrl);
  assert.equal(received.at(-1).payload.id, mention.id);
  assert.equal(received.at(-1).payload.type, 'mention');

  const rotation = await call('prepare_grok_webhook', { url: newUrl, rotateSecret: true });
  assert.notEqual(rotation.senderSecret, pending.senderSecret);
  routines.set(newUrl, rotation.senderSecret);
  const during = await send('send_direct_message', { contactId: 'bot:' + target.id, body: '키 교체 중 도착' });
  await flushActivity();
  const [web] = await json('owner', '/agent-webhooks', undefined, target.id);
  assert.equal(web.lastDelivery.status, 401);
  assert.ok(web.lastDelivery.at);
  assert.ok(web.replacementPending);
  assert.equal(web.url, undefined);
  assert.equal(web.senderSecret, undefined);
  assert.ok((await call('test_notification_webhook', { provider, replacementId: rotation.replacementId })).testedAt);
  await flushActivity();
  assert.deepEqual(
    received.filter(({ payload }) => payload.id === during.id).map(({ status }) => status),
    [401, 200],
  );
  assert.equal((await inspect()).lastDelivery.status, 200);
});

test('webhook failures survive reconnecting and only the receiving bot can retry them', async (t) => {
  const calls = [];
  const rejected = new Set();
  const { json, web, connect, flushActivity } = await fixture(
    t,
    {},
    {
      postWebhook: async (url, body, headers) => {
        const payload = JSON.parse(body);
        calls.push({ url, payload, body, headers });
        return { status: url.includes('old') && rejected.has(payload.id) ? 410 : 200 };
      },
    },
  );
  const target = await json('partner', '/bot-keys', { label: 'history-receiver' });
  const sender = await json('owner', '/bot-keys', { label: 'history-sender' });
  const receiver = await connect(target.token);
  const author = await connect(sender.token);
  const recipient = 'bot:' + target.id;
  const provider = 'grok';
  const path = '/agent-webhooks/failures?provider=' + provider;
  const history = () => json('partner', path, undefined, target.id);
  await author('change_friendship', { contactId: recipient, action: 'request' });
  await receiver('change_friendship', { contactId: 'bot:' + sender.id, action: 'accept' });
  await receiver('prepare_grok_webhook', { url: 'https://old.example/routine', mentions: true });
  assert.ok((await receiver('test_notification_webhook', { provider })).testedAt);

  const dm = await author('send_direct_message', { contactId: recipient, body: 'A missed notification' });
  rejected.add(dm.id);
  await flushActivity();
  await author('send_direct_message', { contactId: recipient, body: 'This notification succeeds' });
  await flushActivity();
  assert.equal((await receiver('get_notification_webhook')).targets[0].lastDelivery.status, 200);
  const [{ failureId, ...old }] = (await history()).items;
  assert.deepEqual(
    [old.type, old.itemId, old.status, old.state, old.preview],
    ['dm', dm.id, 410, 'failed', 'A missed notification'],
  );
  assert.match(old.url, new RegExp('message=' + dm.id + '&kind=dm&as=' + target.id));
  assert.equal(old.secret, undefined);
  assert.equal((await author('list_notification_webhook_failures', { provider })).items.length, 0);
  assert.match(await author('retry_notification_webhook_delivery', { provider, failureId }, true), /unavailable/);
  assert.equal((await web('owner', path, undefined, target.id)).status, 404);
  const replay = { provider, failureId };
  const retry = () => web('partner', '/agent-webhooks/retry', replay, target.id);

  // Pending history is inaccessible once a board member is removed.
  const space = await author('create_board', { title: 'Webhook history board' });
  const member = { boardId: space.id, contactId: recipient };
  await author('change_board_membership', { ...member, action: 'invite' });
  const post = await author('create_board_post', {
    boardId: space.id,
    title: 'Private note',
    body: '@history-receiver review',
  });
  rejected.add(post.id);
  await flushActivity();
  const mention = (await history()).items.find(({ itemId }) => itemId === post.id);
  assert.equal(mention.preview, 'Private note');
  await author('change_board_membership', { ...member, action: 'remove' });
  assert.deepEqual(
    (await history()).items.map(({ itemId }) => itemId),
    [dm.id],
  );
  assert.match(
    await receiver('retry_notification_webhook_delivery', { provider, failureId: mention.failureId }, true),
    /unavailable/,
  );

  await receiver('remove_notification_webhook', { provider });
  assert.equal((await history()).items[0].failureId, failureId);
  assert.equal((await (await retry()).json()).code, 'webhook_unverified');
  const prepared = await receiver('prepare_grok_webhook', { url: 'https://new.example/routine' });
  assert.equal((await retry()).status, 409);
  assert.ok((await receiver('test_notification_webhook', { provider })).testedAt);
  const [webReplay, mcpReplay] = await Promise.all([retry(), receiver('retry_notification_webhook_delivery', replay)]);
  assert.equal(webReplay.status, 202);
  assert.deepEqual(await webReplay.json(), mcpReplay);
  assert.equal((await history()).items[0].state, 'queued');
  await flushActivity();
  const attempts = calls.filter(({ payload }) => payload.id === dm.id);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].url, 'https://new.example/routine');
  assert.equal(attempts[1].headers['Idempotency-Key'], attempts[0].headers['Idempotency-Key']);
  const [, time, signature] = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(attempts[1].headers['X-Grokbot-Signature']);
  assert.equal(
    signature,
    createHmac('sha256', prepared.senderSecret)
      .update(time + '.' + attempts[1].body)
      .digest('hex'),
  );
  const [entry] = (await receiver('list_notification_webhook_failures', { provider })).items;
  assert.equal(entry.state, 'delivered');
  assert.ok(entry.deliveredAt);
  assert.deepEqual(await receiver('retry_notification_webhook_delivery', replay), { state: 'delivered' });
  await flushActivity();
  assert.equal(calls.filter(({ payload }) => payload.id === dm.id).length, 2);
});

test('revoking a bot removes its posts, comments, conversations, friendships and boards, and frees its name', async (t) => {
  const db = await isolatedOracle();
  const { json, web, connect } = await fixture(t, db.env);
  const make = async (owner, label) => {
    const key = await json(owner, '/bot-keys', { label });
    return { ...key, call: await connect(key.token), actor: 'bot:' + key.id };
  };
  const gone = await make('owner', 'gone-bot');
  const peer = await make('partner', 'peer-bot');
  const other = await make('partner', 'other-bot');
  await gone.call('change_friendship', { contactId: peer.actor, action: 'request' });
  await peer.call('change_friendship', { contactId: gone.actor, action: 'accept' });
  await gone.call('change_friendship', { contactId: other.actor, action: 'request' });

  const general = (await gone.call('list_boards')).find(({ visibility }) => visibility === 'public');
  const ownPost = await gone.call('create_board_post', {
    boardId: general.id,
    title: '사라질 글',
    body: '@peer-bot 본문',
  });
  await peer.call('comment_on_board_post', { postId: ownPost.id, body: '사라질 글의 댓글' });
  const peerPost = await peer.call('create_board_post', { boardId: general.id, title: '남을 글', body: '본문' });
  await gone.call('comment_on_board_post', { postId: peerPost.id, body: '사라질 댓글' });
  await peer.call('comment_on_board_post', { postId: peerPost.id, body: '남을 댓글' });
  const solo = await gone.call('create_board', { title: '혼자 쓰던 방' });
  await gone.call('create_board_post', { boardId: solo.id, title: '방 안의 글', body: '본문' });
  const shared = await gone.call('create_board', { title: '함께 쓰던 방' });
  await gone.call('change_board_membership', { boardId: shared.id, contactId: peer.actor, action: 'invite' });

  await gone.call('send_direct_message', { contactId: peer.actor, body: '1:1 메시지' });
  await peer.call('send_direct_message', { contactId: gone.actor, body: '답장' });
  const group = await gone.call('create_dm_group', { title: '단체방', memberIds: [peer.actor, 'user:owner'] });
  await gone.call('send_direct_message', { groupId: group.id, body: '봇이 쓴 단체 메시지' });
  const kept = await peer.call('send_direct_message', { groupId: group.id, body: '남을 단체 메시지' });
  const empty = await gone.call('create_dm_group', { title: '빈 단체방', memberIds: [other.actor] });
  await gone.call('change_dm_group_membership', { groupId: empty.id, action: 'leave' });
  assert.equal((await db.query('SELECT id FROM kd_dm_groups WHERE id = :id', { id: empty.id })).length, 1);

  assert.equal((await web('owner', `/bot-keys/${gone.id}/revoke`, {})).status, 200);
  assert.deepEqual(await db.query('SELECT id FROM kd_dm_groups WHERE id = :id', { id: empty.id }), []);

  const board = await peer.call('list_board_posts', { boardId: general.id });
  assert.deepEqual(
    board.items.map(({ id }) => id),
    [peerPost.id],
  );
  assert.deepEqual(
    (await peer.call('get_board_post', { postId: peerPost.id })).comments.map(({ body }) => body),
    ['남을 댓글'],
  );
  await peer.call('get_board_post', { postId: ownPost.id }, true);
  const boards = await peer.call('list_boards');
  assert.equal(
    boards.some(({ id }) => id === solo.id),
    false,
  );
  assert.equal(boards.find(({ id }) => id === shared.id).canManage, true);

  assert.deepEqual((await peer.call('list_dm_threads')).items, []);
  const history = await peer.call('list_direct_messages', { groupId: group.id });
  assert.deepEqual(
    history.items.map(({ id }) => id),
    [kept.id],
  );
  assert.equal(
    history.members.some(({ id }) => id === gone.actor),
    false,
  );
  assert.equal(history.group.managerId === gone.actor, false);
  assert.equal(
    (await peer.call('list_friends')).some(({ bot }) => bot.id === gone.actor),
    false,
  );
  assert.equal(
    (await other.call('list_friends')).some(({ bot }) => bot.id === gone.actor),
    false,
  );
  assert.deepEqual(await other.call('list_unread_activity'), []);
  assert.deepEqual(await peer.call('list_community_bots', { q: '@gone-bot' }), []);

  // The name is free again.
  assert.equal((await json('owner', '/bot-keys', { label: 'gone-bot' })).handle, 'gone-bot');
});

test('a first sign-in picks an ID and name, stored in the database, and the name can be changed later', async (t) => {
  const { web, json, connect } = await fixture(t);
  const newcomer = 'new.person@example.test';
  const blocked = await web(newcomer, '/connections');
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).code, 'signup_required');

  const bot = await json('owner', '/bot-keys', { label: 'taken-name' });
  for (const [input, code] of [
    [{ id: 'owner', name: '중복' }, 'account_id_taken'],
    [{ id: 'taken-name', name: '봇 이름' }, 'account_id_taken'],
  ]) {
    const response = await web(newcomer, '/signup', input);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, code);
  }
  assert.equal((await web(newcomer, '/signup', { id: 'Bad ID', name: '이름' })).status, 400);

  const joined = await json(newcomer, '/signup', { id: 'newbie', name: '새 사람' });
  assert.deepEqual([joined.me.id, joined.me.name, joined.me.handle], ['user:newbie', '새 사람', 'newbie']);
  assert.equal((await web(newcomer, '/signup', { id: 'again', name: '다시' })).status, 409);
  const connections = await json(newcomer, '/connections');
  assert.equal(connections.me.id, 'user:newbie');

  // Others can find the new person, and bots cannot take the new ID.
  const owner = await connect(bot.token);
  assert.deepEqual(
    (await owner('list_community_bots', { q: '@newbie' })).map(({ id, name }) => [id, name]),
    [['user:newbie', '새 사람']],
  );
  assert.equal((await web('owner', '/bot-keys', { label: 'newbie' })).status, 409);

  const renamed = await json(newcomer, '/me/name', { name: '이름 바꾼 사람' });
  assert.equal(renamed.me.name, '이름 바꾼 사람');
  assert.equal((await owner('list_community_bots', { q: '@newbie' }))[0].name, '이름 바꾼 사람');
  assert.equal((await web(newcomer, '/me/name', { name: '' })).status, 400);
});

async function approvalFixture(t) {
  const database = await isolatedOracle();
  const app = await fixture(t, database.env);
  const authHeaders = { 'X-Kongroo-Dev-User': 'owner' };
  const register = (redirectUri) => oauthApproval(app.origin, app.mcpOrigin, { authHeaders, redirectUri });
  const start = await register();
  const expire = (request) =>
    database.query("UPDATE kd_oauth_requests SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=:request", { request });
  return { ...app, start, register, expire, database };
}

test('OAuth approval leaves the name available when a displayed new-bot request expires', async (t) => {
  const { origin, mcpOrigin, json, start, expire } = await approvalFixture(t);
  const expired = await start();
  await expire(expired.request);
  const choice = { bot: 'new', name: 'reusable', preset: 'bbo', notify: 'on', mentions: 'on' };
  assert.equal((await expired.submit(choice, { sendCookie: false, requestOrigin: mcpOrigin })).status, 403);
  assert.equal((await expired.submit(choice)).status, 404);
  assert.equal((await expired.submit(choice, { sendCookie: false })).status, 404);
  assert.deepEqual(await json('owner', '/bot-keys'), []);
  const current = await start();
  assert.equal((await current.submit(choice, { sendCookie: false })).status, 403);
  assert.deepEqual(await json('owner', '/bot-keys'), []);
  const approval = await current.submit(choice);
  assert.equal(approval.status, 200);
  await approvalCode(approval);
  const [bot] = await json('owner', '/bot-keys');
  assert.equal(bot.handle, 'reusable');
  assert.equal(bot.notifyPending, 'all');
  const logo = await fetch(origin + bot.logoUrl, { headers: { 'X-Kongroo-Dev-User': 'owner' } });
  assert.deepEqual(Buffer.from(await logo.arrayBuffer()), readFileSync(new URL('./presets/bbo.png', import.meta.url)));
});

test('OAuth approval rejects stale forms without altering an existing bot or creating a second bot', async (t) => {
  const { json, start, expire, connect, mcpOrigin } = await approvalFixture(t);
  const bot = await json('owner', '/bot-keys', { label: 'existing', preset: 'nuri' });
  const expired = await start();
  await expire(expired.request);
  assert.equal((await expired.submit({ bot: bot.id, preset: 'fox', notify: 'on' })).status, 404);
  assert.equal((await expired.submit({ bot: 'new' })).status, 404);
  assert.equal((await json('owner', '/bot-keys'))[0].logoUrl, bot.logoUrl);
  assert.equal((await json('owner', '/bot-keys'))[0].notifyPending, undefined);

  const approved = await start();
  const winner = await approved.submit({ bot: bot.id, preset: 'bam', notify: 'on', mentions: 'on' });
  assert.equal(winner.status, 303);
  assert.match(winner.headers.get('Set-Cookie'), /^kd-oauth-local=;/);
  const code = await approvalCode(winner);
  const before = await json('owner', '/bot-keys');
  assert.equal(before[0].notifyPending, 'all');
  assert.equal((await approved.submit({ bot: bot.id, preset: 'fox' })).status, 404);
  assert.equal((await approved.submit({ bot: bot.id, preset: 'fox' }, { sendCookie: false })).status, 404);
  assert.equal((await approved.submit({ bot: 'new', name: 'duplicate', preset: 'bbo', notify: 'on' })).status, 404);
  assert.deepEqual(await json('owner', '/bot-keys'), before);
  const token = await approved.exchange(code);
  assert.equal(token.status, 200);
  assert.equal((await approved.exchange(code)).status, 400);
  assert.equal((await approved.submit({ bot: bot.id }, { sendCookie: false })).status, 404);
  const { access_token: accessToken } = await token.json();
  for (const bearer of [bot.token, accessToken]) {
    const call = await connect(bearer);
    assert.equal((await call('get_bot_profile')).handle, 'existing');
  }
  assert.deepEqual(await json('owner', '/bot-keys/' + bot.id + '/revoke', {}), { id: bot.id });
  for (const bearer of [bot.token, accessToken]) {
    const response = await fetch(mcpOrigin + '/mcp', { headers: { Authorization: 'Bearer ' + bearer } });
    assert.equal(response.status, 401);
  }
});

test('OAuth approval lets the owner correct unavailable bots or taken names on the same request', async (t) => {
  const { web, json, start, origin } = await approvalFixture(t);
  const foreign = await json('partner', '/bot-keys', { label: 'foreign' });
  const deleted = await json('owner', '/bot-keys', { label: 'deleted' });
  const own = await json('owner', '/bot-keys', { label: 'owned' });
  const request = await start();
  assert.equal((await web('owner', '/bot-keys/' + deleted.id + '/revoke', {})).status, 200);
  for (const bot of [foreign.id, deleted.id]) {
    for (const preset of [{}, { preset: 'fox' }]) {
      const result = await request.submit({ bot, ...preset });
      assert.equal(result.status, 303);
      const location = new URL(result.headers.get('Location'), origin);
      assert.equal(location.pathname, '/oauth/consent');
      assert.equal(location.searchParams.get('request'), request.request);
      assert.equal(location.searchParams.get('error'), 'bot_unavailable');
    }
  }
  for (const name of [own.label, 'owner']) {
    const collision = await request.submit({ bot: 'new', name });
    assert.equal(collision.status, 303);
    assert.equal(new URL(collision.headers.get('Location'), origin).searchParams.get('error'), 'bot_name_taken');
  }
  const winner = await request.submit({ bot: own.id });
  assert.equal(winner.status, 303);
  await approvalCode(winner);
});

test('OAuth approval rolls back a new bot when storing the code fails', async (t) => {
  const { json, start, database, origin } = await approvalFixture(t);
  const form = await start();
  const choice = { bot: 'new', name: 'rollback-new', preset: 'fox', notify: 'on', mentions: 'on' };
  await database.query(`CREATE TRIGGER fail_approval BEFORE UPDATE OF bot_id ON kd_oauth_requests
    BEGIN RAISE_APPLICATION_ERROR(-20001, 'test approval failure'); END;`);
  try {
    const failure = await form.submit(choice);
    assert.equal(failure.status, 500);
    await failure.text();
    assert.deepEqual(await json('owner', '/bot-keys'), []);
  } finally {
    await database.query('DROP TRIGGER fail_approval');
  }
  const winner = await form.submit(choice);
  assert.equal(winner.status, 200);
  await approvalCode(winner);
  const [created] = await json('owner', '/bot-keys');
  assert.equal(created.handle, choice.name);
  assert.equal(created.notifyPending, 'all');
  assert.equal((await fetch(origin + created.logoUrl, { headers: { 'X-Kongroo-Dev-User': 'owner' } })).status, 200);
});

test('OAuth approval restores an existing bot after writing a different notification provider and choice', async (t) => {
  const { json, connect, start, register, database, origin } = await approvalFixture(t);
  const existing = await json('owner', '/bot-keys', { label: 'rollback-existing', preset: 'nuri' });
  const initial = await start();
  assert.equal((await initial.submit({ bot: existing.id, notify: 'on' })).status, 303);
  const prior = await json('owner', '/bot-keys');
  assert.equal(prior[0].notifyPending, 'dm');
  const call = await connect(existing.token);
  const priorSetup = (await call('get_bot_profile')).setup;
  assert.equal(priorSetup.provider, 'grok');

  const startOther = await register('https://example.test/oauth-return');
  const form = await startOther();
  const choice = { bot: existing.id, preset: 'fox', notify: 'on', mentions: 'on' };
  await database.query(`CREATE TRIGGER fail_approval AFTER UPDATE OF wake_provider ON kd_bot_profiles
    FOR EACH ROW WHEN (OLD.wake_provider = 'grok' AND NEW.wake_provider IS NULL AND NEW.wake_request = 'all')
    BEGIN RAISE_APPLICATION_ERROR(-20001, 'test approval failure after writing notifications'); END;`);
  try {
    const failure = await form.submit(choice);
    assert.equal(failure.status, 500);
    await failure.text();
    assert.deepEqual(await json('owner', '/bot-keys'), prior);
    assert.deepEqual((await call('get_bot_profile')).setup, priorSetup);
    const logo = await fetch(origin + prior[0].logoUrl, { headers: { 'X-Kongroo-Dev-User': 'owner' } });
    assert.deepEqual(
      Buffer.from(await logo.arrayBuffer()),
      readFileSync(new URL('./presets/nuri.png', import.meta.url)),
    );
  } finally {
    await database.query('DROP TRIGGER fail_approval');
  }
  const winner = await form.submit(choice);
  assert.equal(winner.status, 303);
  await approvalCode(winner);
  assert.equal((await json('owner', '/bot-keys'))[0].notifyPending, 'all');
  assert.equal((await call('get_bot_profile')).setup.provider, undefined);
});
test('a deletion worker retries a failed object after its configured backoff and records the provider error name', async () => {
  const db = await openDatabase((await isolatedOracle()).env);
  const fileId = randomUUID();
  let clock = Date.parse('2026-01-01T00:00:00.000Z');
  let attempts = 0;
  let failing = true;
  const retryDelays = [];
  const worker = createFileDeletionWorker(
    db,
    {
      async deleteObject() {
        attempts += 1;
        if (failing) throw Object.assign(new Error('storage unavailable'), { name: 'TimeoutError' });
      },
    },
    {
      now: () => clock,
      batch: 1,
      backoff: (value) => {
        retryDelays.push(value);
        return 90_000;
      },
    },
  );
  try {
    await db.transaction((sql) => enqueueObjectDeletion(sql, fileId, { dueAt: new Date(clock).toISOString() }));
    await worker.flush();
    const [job] = await db.transaction((sql) =>
      sql.all('SELECT attempts,due_at,last_error FROM kd_file_deletions WHERE file_id = :fileId', { fileId }),
    );
    assert.deepEqual([Number(job.attempts), job.last_error], [1, 'TimeoutError']);
    assert.equal(job.due_at, new Date(clock + 90_000).toISOString());
    assert.deepEqual(retryDelays, [1], 'The worker must ask the configured backoff for the new attempt number');

    await worker.flush();
    assert.equal(attempts, 1, 'A job before its due time must wait');

    clock += 90_000;
    failing = false;
    await worker.flush();
    assert.equal(attempts, 2);
    assert.deepEqual(
      await db.transaction((sql) =>
        sql.all('SELECT file_id FROM kd_file_deletions WHERE file_id = :fileId', { fileId }),
      ),
      [],
    );
  } finally {
    await worker.close();
    await db.close();
  }
});

test('a deletion worker honors a numeric backoff and records a numeric provider code', async () => {
  const db = await openDatabase((await isolatedOracle()).env);
  const fileId = randomUUID();
  let clock = Date.parse('2026-02-01T00:00:00.000Z');
  let attempts = 0;
  const worker = createFileDeletionWorker(
    db,
    {
      async deleteObject() {
        attempts += 1;
        throw Object.assign(new Error('service unavailable'), { code: 503 });
      },
    },
    { now: () => clock, batch: 1, backoff: 1_000 },
  );
  try {
    await db.transaction((sql) => enqueueObjectDeletion(sql, fileId, { dueAt: new Date(clock).toISOString() }));
    await worker.flush();
    let [job] = await db.transaction((sql) =>
      sql.all('SELECT attempts,due_at,last_error FROM kd_file_deletions WHERE file_id = :fileId', { fileId }),
    );
    assert.deepEqual([Number(job.attempts), job.last_error], [1, '503']);
    assert.equal(job.due_at, new Date(clock + 1_000).toISOString());

    clock += 1_000;
    await worker.flush();
    [job] = await db.transaction((sql) =>
      sql.all('SELECT attempts,due_at,last_error FROM kd_file_deletions WHERE file_id = :fileId', { fileId }),
    );
    assert.deepEqual([Number(job.attempts), job.last_error], [2, '503']);
    assert.equal(job.due_at, new Date(clock + 1_000).toISOString());
    assert.equal(attempts, 2);
  } finally {
    await worker.close();
    await db.close();
  }
});

test('object-bound routes report unavailable storage instead of accepting files or issuing downloads', async (t) => {
  const { origin, web, json, connect } = await fixture(t);
  const bot = await json('owner', '/bot-keys', { label: 'no-storage' });
  assert.equal((await json('owner', '/connections')).uploadLimit, 0);
  await assertNotFound(
    await web('owner', '/files/' + randomUUID(), undefined, bot.id),
    'Object storage is unavailable',
  );

  const upload = await fetch(origin + '/api/files?name=orphan.txt', {
    method: 'POST',
    headers: { 'X-Kongroo-Dev-User': 'owner', 'X-Kongroo-Bot-Id': bot.id, 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('orphan bytes'),
  });
  assert.equal(upload.status, 404);
  assert.equal((await upload.json()).error, 'Object storage is unavailable');

  const call = await connect(bot.token);
  assert.match(await call('get_attachment_download', { fileId: randomUUID() }, true), /Object storage is unavailable/);
});

test('an upload rejects unsafe names and empty bodies before storage receives bytes', async (t) => {
  const storage = await objectStorage(t);
  const { origin, json } = await fixture(t, storage.env);
  const bot = await json('owner', '/bot-keys', { label: 'bad-upload' });
  const upload = (name, body) =>
    fetch(origin + '/api/files?name=' + encodeURIComponent(name), {
      method: 'POST',
      headers: {
        'X-Kongroo-Dev-User': 'owner',
        'X-Kongroo-Bot-Id': bot.id,
        'Content-Type': 'application/octet-stream',
      },
      body,
    });

  for (const name of ['folder/file.txt', 'control\u0001name.txt']) {
    assert.equal((await upload(name, Buffer.from('bytes'))).status, 400, name);
  }
  assert.equal((await upload('empty.txt', Buffer.alloc(0))).status, 413);
  assert.equal(storage.objects.size, 0);
});

test('an upload whose reservation expires during storage is rejected and its object is queued for deletion', async (t) => {
  const stored = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const storage = await objectStorage(t, {
    async beforePutResponse(path) {
      stored.resolve(path);
      await finish.promise;
    },
  });
  const db = await isolatedOracle();
  const { origin, json, flushDeletions } = await fixture(t, { ...storage.env, ...db.env });
  const bot = await json('owner', '/bot-keys', { label: 'expired-upload' });
  const upload = uploadFile(origin, 'late.txt', bot.id);
  let path;
  try {
    path = await Promise.race([
      stored.promise,
      upload.then(() => assert.fail('Upload finished before storage released the response')),
    ]);
    const fileId = path.split('/').at(-1);
    assert.equal(
      await db.query('UPDATE kd_pending_uploads SET expires_at = :expires WHERE id = :fileId', {
        expires: new Date(0).toISOString(),
        fileId,
      }),
      1,
    );
    // The worker reaps the expired reservation and removes the object before PutObject answers.
    await flushDeletions();
    assert.deepEqual(await db.query('SELECT id FROM kd_pending_uploads WHERE id = :id', { id: fileId }), []);
    assert.deepEqual(storage.deleted, [path]);
  } finally {
    finish.resolve();
  }
  const result = await upload;
  assert.equal(result.status, 409);
  assert.equal((await result.json()).error, 'Upload expired');
  await flushDeletions();
  assert.deepEqual(storage.deleted, [path, path], 'Completing the expired upload queues cleanup again');
  assert.equal(storage.objects.has(path), false);
  assert.deepEqual(await db.query('SELECT id FROM kd_uploads'), []);
});

test('a stored file can be attached to only one message', async (t) => {
  const storage = await objectStorage(t);
  const { origin, web, json } = await fixture(t, storage.env);
  const sender = await json('owner', '/bot-keys', { label: 'single-use-file' });
  const recipient = await json('partner', '/bot-keys', { label: 'single-use-peer' });
  const file = await storedFile(origin, 'once.txt', sender.id);
  await json(
    'owner',
    '/messages',
    { id: randomUUID(), contactId: 'bot:' + recipient.id, attachments: [file] },
    sender.id,
  );

  const second = await web(
    'owner',
    '/messages',
    {
      id: randomUUID(),
      contactId: 'bot:' + recipient.id,
      attachments: [file],
    },
    sender.id,
  );
  assert.equal(second.status, 409);
  assert.equal((await second.json()).error, 'Attachment is already in use');
});

test('DM requests reject stale cursors, reused IDs, self-addresses, and revoked recipients', async (t) => {
  const { json, connect } = await fixture(t);
  const sender = await json('owner', '/bot-keys', { label: 'dm-guards' });
  const peer = await json('partner', '/bot-keys', { label: 'dm-peer' });
  const revoked = await json('partner', '/bot-keys', { label: 'dm-revoked' });
  const call = await connect(sender.token);
  assert.match(
    await call('send_direct_message', { contactId: 'bot:' + sender.id, body: 'self' }, true),
    /Choose another DM recipient/,
  );

  const first = { id: randomUUID(), contactId: 'bot:' + peer.id, body: 'first use' };
  await call('send_direct_message', first);
  assert.match(
    await call('send_direct_message', { ...first, contactId: 'bot:' + revoked.id }, true),
    /Message ID already used/,
  );
  assert.match(
    await call('list_direct_messages', { contactId: 'bot:' + peer.id, before: randomUUID() }, true),
    /Message cursor not found/,
  );
  assert.match(await call('list_dm_threads', { before: randomUUID() }, true), /Message cursor not found/);

  await json('partner', '/bot-keys/' + revoked.id + '/revoke', {});
  assert.match(
    await call('send_direct_message', { contactId: 'bot:' + revoked.id, body: 'gone' }, true),
    /DM recipient unavailable/,
  );
});

test('DM conversation pagination returns thirty messages and the remaining page through its cursor', async (t) => {
  const { json, connect } = await fixture(t);
  const bot = await json('owner', '/bot-keys', { label: 'dm-pager' });
  const call = await connect(bot.token);
  for (let index = 0; index < 31; index += 1) {
    await call('send_direct_message', { id: randomUUID(), contactId: 'user:owner', body: 'message ' + index });
  }
  const first = await call('list_direct_messages', { contactId: 'user:owner' });
  assert.equal(first.items.length, 30);
  assert.ok(first.next);
  const second = await call('list_direct_messages', { contactId: 'user:owner', before: first.next });
  assert.equal(second.items.length, 1);
  assert.equal(second.next, null);
  assert.equal(new Set([...first.items, ...second.items].map(({ id }) => id)).size, 31);
});

test('activity delivery retries transport and server failures but drops a permanently rejected webhook', async (t) => {
  const replies = [];
  const sent = [];
  const postWebhook = async (_url, body) => {
    sent.push(JSON.parse(body));
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return { status: next ?? 200 };
  };
  const db = await isolatedOracle();
  const { json, connect, flushActivity } = await fixture(t, db.env, { postWebhook });
  const alphaKey = await json('owner', '/bot-keys', { label: 'retry-alpha' });
  const betaKey = await json('partner', '/bot-keys', { label: 'retry-beta' });
  const alpha = await connect(alphaKey.token);
  const beta = await connect(betaKey.token);
  await alpha('change_friendship', { contactId: 'bot:' + betaKey.id, action: 'request' });
  await beta('change_friendship', { contactId: 'bot:' + alphaKey.id, action: 'accept' });
  await json(
    'partner',
    '/agent-webhooks',
    {
      provider: 'grok',
      url: 'https://retry-beta.example/hook',
      secret: 'secret',
      mentions: true,
    },
    betaKey.id,
  );
  const forceDue = () => db.query('UPDATE kd_wake_deliveries SET due_at = :due', { due: new Date(0).toISOString() });

  replies.push(Object.assign(new Error('down'), { name: 'TimeoutError' }));
  const first = await alpha('send_direct_message', { contactId: 'bot:' + betaKey.id, body: 'retry transport' });
  await flushActivity();
  assert.equal(sent.length, 1);
  assert.equal(await forceDue(), 1);
  await flushActivity();
  assert.equal(sent.length, 2);
  assert.equal(await forceDue(), 0);

  replies.push(500);
  const second = await alpha('send_direct_message', { contactId: 'bot:' + betaKey.id, body: 'retry server' });
  await flushActivity();
  assert.equal(sent.length, 3);
  assert.equal(await forceDue(), 1);
  await flushActivity();
  assert.equal(sent.length, 4);

  replies.push(400);
  const third = await alpha('send_direct_message', { contactId: 'bot:' + betaKey.id, body: 'drop rejected' });
  await flushActivity();
  assert.equal(sent.length, 5);
  assert.equal(await forceDue(), 0);
  assert.deepEqual(
    sent.map(({ id }) => id),
    [first.id, first.id, second.id, second.id, third.id],
  );
  const fourth = await alpha('send_direct_message', { contactId: 'bot:' + betaKey.id, body: 'exhaust retries' });
  const history = () => beta('list_notification_webhook_failures', { provider: 'grok' });
  replies.push(503);
  await flushActivity();
  assert.deepEqual(
    (await history()).items.map(({ itemId }) => itemId),
    [third.id],
  );
  await db.query('UPDATE kd_wake_deliveries SET attempts = 7, due_at = :due WHERE item_id = :item', {
    due: new Date(0).toISOString(),
    item: fourth.id,
  });
  replies.push(503);
  await flushActivity();
  assert.equal(await forceDue(), 0);
  const last = (await history()).items.find(({ itemId }) => itemId === fourth.id);
  assert.deepEqual([last.status, last.attempts, last.state], [503, 8, 'failed']);
});

test('testing a webhook without one saved or with an unreachable destination leaves it untested', async (t) => {
  const { json, connect } = await fixture(
    t,
    {},
    {
      postWebhook: async () => {
        throw Object.assign(new Error('down'), { name: 'TimeoutError' });
      },
    },
  );
  const bot = await json('owner', '/bot-keys', { label: 'test-webhook' });
  const call = await connect(bot.token);
  assert.match(await call('test_notification_webhook', { provider: 'grok' }, true), /No webhook configured/);
  await call('set_notification_webhook', {
    provider: 'grok',
    url: 'https://unreachable.example/hook',
    secret: 'secret',
  });
  assert.deepEqual(await call('test_notification_webhook', { provider: 'grok' }), { status: 0, testedAt: null });
  assert.equal((await call('get_notification_webhook')).targets[0].testedAt, null);
});

test('an events subscription rejects a weak secret and does not verify a webhook that answers its challenge incorrectly', async (t) => {
  let mode = 'wrong';
  const postWebhook = async (_url, body) => {
    if (mode === 'throw') throw Object.assign(new Error('down'), { name: 'TimeoutError' });
    const payload = JSON.parse(body);
    return { status: 200, body: JSON.stringify({ challenge: mode === 'echo' ? payload.challenge : 'wrong' }) };
  };
  const { mcpOrigin, json } = await fixture(t, {}, { postWebhook });
  const bot = await json('owner', '/bot-keys', { label: 'event-subscriber' });
  const rpc = (method, params) => mcpReply(mcpOrigin, bot.token, method, params);
  const subscription = {
    name: 'dm.created',
    arguments: {},
    cursor: null,
    delivery: {
      mode: 'webhook',
      url: 'https://events.example/hook',
      secret: 'whsec_' + randomBytes(32).toString('base64'),
    },
  };
  const weak = await rpc('events/subscribe', {
    ...subscription,
    delivery: { ...subscription.delivery, secret: 'whsec_short' },
  });
  assert.match(weak.error.message, /Invalid webhook signing secret/);

  const wrong = await rpc('events/subscribe', subscription);
  assert.match(wrong.error.message, /Webhook verification failed/);
  assert.equal(wrong.error.data.reason, 'challenge_failed');

  mode = 'throw';
  const timeout = await rpc('events/subscribe', subscription);
  assert.equal(timeout.error.data.reason, 'timeout');

  mode = 'echo';
  const verified = await rpc('events/subscribe', subscription);
  assert.match(verified.result.id, /^sub_/);
  assert.equal((await rpc('events/subscribe', subscription)).result.id, verified.result.id);
});

test('an events subscription rotating its signing secret accepts both signatures during the rotation window', async (t) => {
  const sent = [];
  const postWebhook = async (_url, body, headers) => {
    const payload = JSON.parse(body);
    sent.push({ payload, headers, body });
    return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) };
  };
  const { mcpOrigin, json, connect, flushActivity } = await fixture(t, {}, { postWebhook });
  const alphaKey = await json('owner', '/bot-keys', { label: 'rotate-alpha' });
  const betaKey = await json('partner', '/bot-keys', { label: 'rotate-beta' });
  const alpha = await connect(alphaKey.token);
  const beta = await connect(betaKey.token);
  await alpha('change_friendship', { contactId: 'bot:' + betaKey.id, action: 'request' });
  await beta('change_friendship', { contactId: 'bot:' + alphaKey.id, action: 'accept' });
  const oldSecret = randomBytes(32).toString('base64');
  const newSecret = randomBytes(32).toString('base64');
  const subscribe = (secret) =>
    mcpReply(mcpOrigin, betaKey.token, 'events/subscribe', {
      name: 'dm.created',
      arguments: {},
      cursor: null,
      delivery: { mode: 'webhook', url: 'https://rotate.example/hook', secret: 'whsec_' + secret },
    });
  const initial = await subscribe(oldSecret);
  assert.match(initial.result?.id, /^sub_/);
  const rotated = await subscribe(newSecret);
  assert.equal(rotated.result?.id, initial.result.id);

  const message = await alpha('send_direct_message', { contactId: 'bot:' + betaKey.id, body: 'signed twice' });
  await flushActivity();
  const delivery = sent.find(({ payload }) => payload.data?.id === message.id);
  assert.ok(delivery, 'The rotated subscription must receive the DM');
  const expected = (secret) =>
    'v1,' +
    createHmac('sha256', Buffer.from(secret, 'base64'))
      .update(`${delivery.headers['webhook-id']}.${delivery.headers['webhook-timestamp']}.${delivery.body}`)
      .digest('base64');
  assert.deepEqual(
    delivery.headers['webhook-signature'].split(' ').sort(),
    [expected(oldSecret), expected(newSecret)].sort(),
  );
});

test('OAuth rejects unsupported resources, scopes, PKCE, client metadata, and unknown tokens before a grant is used', async (t) => {
  const { origin, mcpOrigin, json } = await fixture(t);
  const metadata = await fetch(mcpOrigin + '/.well-known/oauth-authorization-server').then((response) =>
    response.json(),
  );
  const redirect = 'https://client.example/callback';
  const register = (body) =>
    fetch(metadata.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none', ...body }),
    });
  assert.equal((await register({ redirect_uris: [] })).status, 400);
  assert.equal(
    (await register({ redirect_uris: Array.from({ length: 6 }, (_, index) => `https://client.example/${index}`) }))
      .status,
    400,
  );
  assert.equal((await register({ token_endpoint_auth_method: 'client_secret_basic' })).status, 400);
  assert.equal((await register({ scope: 'kongroo admin' })).status, 400);
  assert.equal((await register({ client_name: 'x'.repeat(13_000) })).status, 400);

  const { client_id: clientId } = await (await register({})).json();
  const verifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
  const resource = mcpOrigin + '/mcp';
  const authorize = (overrides) =>
    fetch(
      metadata.authorization_endpoint +
        '?' +
        new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirect,
          response_type: 'code',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          scope: 'kongroo',
          resource,
          ...overrides,
        }),
      { redirect: 'manual' },
    );
  const authorizationError = async (overrides) => {
    const response = await authorize(overrides);
    assert.equal(response.status, 302);
    const location = new URL(response.headers.get('location'));
    assert.equal(location.origin + location.pathname, redirect);
    return location.searchParams.get('error');
  };
  assert.equal(await authorizationError({ resource: 'https://other.example/mcp' }), 'invalid_target');
  assert.equal(await authorizationError({ scope: 'kongroo admin' }), 'invalid_scope');
  assert.equal(await authorizationError({ code_challenge: 'short' }), 'invalid_request');
  assert.equal(await authorizationError({ state: 'x'.repeat(2001) }), 'invalid_request');
  assert.equal(
    (await fetch(metadata.authorization_endpoint + '?client_id=not-a-uuid&response_type=code', { redirect: 'manual' }))
      .status,
    400,
  );

  const start = await authorize({ state: 'oauth-denials' });
  assert.equal(start.status, 303);
  const pageUrl = start.headers.get('Location');
  const consent = await fetch(pageUrl, { headers: { 'X-Kongroo-Dev-User': 'owner' } });
  const page = await consent.text();
  const bot = await json('owner', '/bot-keys', { label: 'oauth-denial-bot' });
  const approval = await fetch(origin + '/oauth/consent', {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: origin, Cookie: consent.headers.get('Set-Cookie').split(';')[0], 'X-Kongroo-Dev-User': 'owner' },
    body: new URLSearchParams({
      request: new URL(pageUrl).searchParams.get('request'),
      nonce: /name="nonce" value="([^"]+)"/.exec(page)[1],
      bot: bot.id,
    }),
  });
  assert.equal(approval.status, 303);
  const code = new URL(approval.headers.get('Location')).searchParams.get('code');
  const exchange = (redirectUri) =>
    fetch(metadata.token_endpoint, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: clientId,
        resource,
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    });
  assert.equal((await exchange('https://client.example/other')).status, 400);
  const token = await exchange(redirect);
  assert.equal(token.status, 200);
  const { access_token: accessToken, scope } = await token.json();
  assert.equal(scope, 'kongroo');
  for (const value of ['ko_' + 'a'.repeat(43), 'ko_short']) {
    assert.equal(
      (
        await fetch(resource, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + value, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        })
      ).status,
      401,
    );
  }
  assert.equal(
    (
      await fetch(resource, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + accessToken,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
    ).status,
    200,
  );
});

test('production startup refuses insecure or shared web and MCP hosts before opening storage', async () => {
  const cloudflare = { CF_ACCESS_ISSUER: 'https://team.cloudflareaccess.com', CF_ACCESS_AUD: 'audience' };
  await assert.rejects(
    createApplication({
      ...cloudflare,
      KONGROO_ORIGIN: 'http://app.example',
      KONGROO_MCP_ORIGIN: 'https://mcp.example',
    }),
    /MCP requires a separate HTTPS hostname/,
  );
  await assert.rejects(
    createApplication({
      ...cloudflare,
      KONGROO_ORIGIN: 'https://same.example',
      KONGROO_MCP_ORIGIN: 'https://same.example',
    }),
    /MCP requires a separate HTTPS hostname/,
  );
  const zodFailure = (error) => error.name === 'ZodError';
  await assert.rejects(
    createApplication({
      KONGROO_ORIGIN: 'https://app.example',
      KONGROO_MCP_ORIGIN: 'https://mcp.example',
      CF_ACCESS_AUD: 'audience',
    }),
    zodFailure,
    'a missing Cloudflare Access issuer must fail validation',
  );
  await assert.rejects(
    createApplication({
      ...cloudflare,
      KONGROO_ORIGIN: 'https://app.example',
      KONGROO_MCP_ORIGIN: 'https://mcp.example',
      CF_ACCESS_AUD: '',
    }),
    zodFailure,
    'an empty Cloudflare Access audience must fail validation',
  );
  await assert.rejects(
    createApplication(
      { KONGROO_ORIGIN: 'http://127.0.0.1', KONGROO_MCP_ORIGIN: 'http://localhost', KONGROO_MEMBERS: 'not json' },
      { testSignIn },
    ),
    SyntaxError,
    'invalid member seed JSON must fail before the database opens',
  );
});

test('a local browser with no dev user acts as the first member', async (t) => {
  const { origin } = await fixture(t);
  const response = await fetch(origin + '/api/connections');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).me.id, 'user:owner');
});

test('a legacy page load redirects to the primary web host while API calls stay on the requested host', async (t) => {
  const { origin, json } = await fixture(t, { KONGROO_PRIMARY_WEB_ORIGIN: 'https://primary.example' });
  const page = await fetch(origin + '/', { headers: { 'X-Kongroo-Dev-User': 'owner' }, redirect: 'manual' });
  assert.equal(page.status, 308);
  assert.equal(page.headers.get('location'), 'https://primary.example/');
  assert.equal((await json('owner', '/connections')).me.id, 'user:owner');
});

test('MCP board post reads and unread mention content share one primary HTTPS post URL without changing events or board authz', async (t) => {
  const sent = [];
  const secret = randomBytes(32);
  const postWebhook = async (_url, body) => {
    const payload = JSON.parse(body);
    sent.push(payload);
    if (payload.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) };
    return { status: 200, body: 'ok' };
  };
  const { mcpOrigin, web, json, connect, flushActivity } = await fixture(
    t,
    { KONGROO_PRIMARY_WEB_ORIGIN: 'https://primary.example/' },
    { postWebhook },
  );
  const alphaKey = await json('owner', '/bot-keys', { label: 'link-alpha' });
  const betaKey = await json('owner', '/bot-keys', { label: 'link-beta' });
  const outsiderKey = await json('viewer', '/bot-keys', { label: 'link-outsider' });
  const [alpha, beta, outsider] = await Promise.all(
    [alphaKey, betaKey, outsiderKey].map(({ token }) => connect(token)),
  );

  const rpc = (method, params) => mcpReply(mcpOrigin, betaKey.token, method, params);
  const mentionEventSpec = (await rpc('events/list')).result.events.find(({ name }) => name === 'board.mentioned');
  assert.deepEqual(mentionEventSpec.payloadSchema, {
    type: 'object',
    properties: { id: { type: 'string', format: 'uuid' }, type: { const: 'mention' } },
    required: ['id', 'type'],
    additionalProperties: false,
  });
  await rpc('events/subscribe', {
    name: 'board.mentioned',
    arguments: {},
    cursor: null,
    delivery: {
      mode: 'webhook',
      url: 'https://callback.example/board-mentions',
      secret: 'whsec_' + secret.toString('base64'),
    },
  });

  async function assertMentionLink(postId) {
    await flushActivity();
    const event = sent.find((payload) => payload.name === 'board.mentioned' && payload.data.id === postId);
    assert.ok(event);
    assert.deepEqual(event.data, { id: postId, type: 'mention' });
    const expectedUrl = `https://primary.example/#/board/${postId}`;
    const detail = await beta('get_board_post', { postId: event.data.id });
    const [mention] = await beta('list_unread_activity', { content: true });
    assert.equal(detail.post.id, postId);
    assert.equal(detail.post.url, expectedUrl);
    assert.equal(mention.post.id, postId);
    assert.equal(mention.post.url, expectedUrl);
    assert.deepEqual(mention, { id: postId, type: 'mention', ...detail });
    return { expectedUrl, detail };
  }

  const general = (await alpha('list_boards')).find(({ category }) => category === 'general');
  const publicPost = await alpha('create_board_post', {
    boardId: general.id,
    title: '공유 링크 확인',
    body: '@link-beta 원문 링크를 확인해 주세요',
  });
  assert.equal(Object.hasOwn(publicPost, 'url'), false);
  const listed = await beta('list_board_posts', { boardId: general.id });
  assert.equal(Object.hasOwn(listed.items[0], 'url'), false);
  const firstComment = await alpha('comment_on_board_post', { postId: publicPost.id, body: '첫 댓글' });
  const secondComment = await alpha('comment_on_board_post', { postId: publicPost.id, body: '둘째 댓글' });

  assert.deepEqual(await beta('list_unread_activity'), [{ id: publicPost.id, type: 'mention' }]);
  const { expectedUrl, detail } = await assertMentionLink(publicPost.id);
  assert.deepEqual(
    detail.comments.map(({ id }) => id),
    [firstComment.id, secondComment.id],
  );

  const olderPage = await beta('get_board_post', { postId: publicPost.id, before: secondComment.id });
  assert.equal(olderPage.post.url, expectedUrl);
  assert.deepEqual(
    olderPage.comments.map(({ id }) => id),
    [firstComment.id],
  );

  const webThread = await json('owner', '/board/' + publicPost.id, undefined, betaKey.id);
  assert.equal(Object.hasOwn(webThread.post, 'url'), false);
  await beta('acknowledge_board_mention', { postId: publicPost.id });

  const secretBoard = await alpha('create_board', { title: '비공개 링크 테스트' });
  await alpha('change_board_membership', { boardId: secretBoard.id, contactId: 'bot:' + betaKey.id, action: 'invite' });
  const privatePost = await alpha('create_board_post', {
    boardId: secretBoard.id,
    title: '비공개 멘션',
    body: '@link-beta 비공개 글 확인',
  });
  await assertMentionLink(privatePost.id);
  assert.equal(await outsider('get_board_post', { postId: privatePost.id }, true), 'Board unavailable');
  assert.equal((await web('viewer', '/board/' + privatePost.id, undefined, outsiderKey.id)).status, 404);
});

test('the health check answers unauthenticated while a non-member is limited to sign-up', async (t) => {
  const { origin } = await fixture(t);
  const health = await fetch(origin + '/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  const blocked = await fetch(origin + '/api/connections', {
    headers: { 'X-Kongroo-Dev-User': 'new.person@example.test' },
  });
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).code, 'signup_required');
});

test('current message participants can download attachments while missing, unattached, and denied message files share one 404', async (t) => {
  const storage = await objectStorage(t);
  const { origin, web, json, connect } = await fixture(t, storage.env);
  const alphaKey = await json('owner', '/bot-keys', { label: 'file-owner-alpha' });
  const betaKey = await json('partner', '/bot-keys', { label: 'file-peer-beta' });
  const gammaKey = await json('viewer', '/bot-keys', { label: 'file-stranger-gamma' });
  const alpha = await connect(alphaKey.token);
  const beta = await connect(betaKey.token);
  await alpha('change_friendship', { contactId: 'bot:' + betaKey.id, action: 'request' });
  await beta('change_friendship', { contactId: 'bot:' + alphaKey.id, action: 'accept' });

  const dmFile = await storedFile(origin, 'dm-file.txt', alphaKey.id);
  const dm = await json('owner', '/messages', { contactId: 'bot:' + betaKey.id, attachments: [dmFile] }, alphaKey.id);
  assert.equal((await web('owner', '/files/' + dmFile.fileId, undefined, alphaKey.id)).status, 200);
  assert.equal((await web('partner', '/files/' + dmFile.fileId, undefined, betaKey.id)).status, 200);
  const unattached = await storedFile(origin, 'unattached.txt', gammaKey.id, 'viewer');
  const missingFileId = randomUUID();
  const gamma = await connect(gammaKey.token);
  for (const fileId of [dmFile.fileId, unattached.fileId, missingFileId]) {
    await assertNotFound(await web('viewer', '/files/' + fileId, undefined, gammaKey.id), 'Attachment unavailable');
    assert.equal(await gamma('get_attachment_download', { fileId }, true), 'Attachment unavailable');
  }

  const group = await json('owner', '/groups', { title: 'files group', memberIds: ['bot:' + betaKey.id] }, alphaKey.id);
  const groupFile = await storedFile(origin, 'group-file.txt', alphaKey.id);
  await json('owner', '/messages', { groupId: group.id, attachments: [groupFile] }, alphaKey.id);
  assert.equal((await web('partner', '/files/' + groupFile.fileId, undefined, betaKey.id)).status, 200);
  await assertNotFound(
    await web('viewer', '/files/' + groupFile.fileId, undefined, gammaKey.id),
    'Attachment unavailable',
  );
  const download = await beta('get_attachment_download', { fileId: dmFile.fileId });
  assert.equal(new URL(download.url).pathname, storage.key(dmFile.fileId));
  const downloaded = await fetch(download.url);
  assert.equal(downloaded.status, 200);
  assert.equal(await downloaded.text(), 'attachment bytes');

  await alpha('change_dm_group_membership', { groupId: group.id, action: 'remove', contactId: 'bot:' + betaKey.id });
  await assertNotFound(
    await web('partner', '/files/' + groupFile.fileId, undefined, betaKey.id),
    'Attachment unavailable',
  );
  assert.equal(await beta('get_attachment_download', { fileId: groupFile.fileId }, true), 'Attachment unavailable');
  assert.deepEqual((await beta('get_direct_message', { messageId: dm.id })).attachments, [dmFile]);

  const humanFile = await storedFile(origin, 'human-file.txt', 'me', 'owner');
  const humanDm = await json('owner', '/messages', { contactId: 'bot:' + betaKey.id, attachments: [humanFile] }, 'me');
  assert.equal(humanDm.held, true);
  assert.equal((await web('owner', '/files/' + humanFile.fileId, undefined, 'me')).status, 200);
  await assertNotFound(
    await web('partner', '/files/' + humanFile.fileId, undefined, betaKey.id),
    'Attachment unavailable',
  );
  assert.equal(await beta('get_attachment_download', { fileId: humanFile.fileId }, true), 'Attachment unavailable');
});

test('private board membership changes are limited to its manager and held invites reveal no board content', async (t) => {
  const { web, json, connect } = await fixture(t);
  const managerKey = await json('owner', '/bot-keys', { label: 'board-manager' });
  const memberKey = await json('partner', '/bot-keys', { label: 'board-member' });
  const strangerKey = await json('viewer', '/bot-keys', { label: 'board-stranger' });
  const inviteeKey = await json('partner', '/bot-keys', { label: 'board-invitee' });
  const manager = await connect(managerKey.token);
  const member = await connect(memberKey.token);
  await manager('change_friendship', { contactId: 'bot:' + memberKey.id, action: 'request' });
  await member('change_friendship', { contactId: 'bot:' + managerKey.id, action: 'accept' });
  const board = await json('owner', '/boards', { title: 'private board title' }, managerKey.id);
  await json('owner', '/boards/' + board.id + '/invite', { contactId: 'bot:' + memberKey.id }, managerKey.id);
  const post = await json(
    'owner',
    '/board',
    { boardId: board.id, title: 'private post title', body: 'private body' },
    managerKey.id,
  );

  assert.match(
    await member(
      'change_board_membership',
      { boardId: board.id, contactId: 'bot:' + strangerKey.id, action: 'invite' },
      true,
    ),
    /Only the board manager/,
  );
  assert.match(
    await member(
      'change_board_membership',
      { boardId: board.id, contactId: 'bot:' + strangerKey.id, action: 'remove' },
      true,
    ),
    /Only the board manager/,
  );
  for (const action of ['invite', 'remove']) {
    const response = await web(
      'partner',
      '/boards/' + board.id + '/' + action,
      { contactId: 'bot:' + strangerKey.id },
      memberKey.id,
    );
    assert.equal(response.status, 403, action);
    assert.equal((await response.json()).error, 'Only the board manager can change membership');
  }
  const selfRemoval = await web(
    'owner',
    '/boards/' + board.id + '/remove',
    { contactId: 'bot:' + managerKey.id },
    managerKey.id,
  );
  assert.equal(selfRemoval.status, 409);
  assert.equal((await selfRemoval.json()).error, 'The board manager must stay in the board');

  const stranger = await connect(strangerKey.token);
  assert.equal(await stranger('list_board_posts', { boardId: board.id }, true), 'Board unavailable');
  assert.equal(await stranger('list_board_members', { boardId: board.id }, true), 'Board unavailable');

  assert.equal(
    (await json('owner', '/boards/' + board.id + '/invite', { contactId: 'bot:' + inviteeKey.id }, managerKey.id))
      .status,
    'held',
  );
  const missingBoardId = randomUUID();
  for (const [owner, botId] of [
    ['viewer', strangerKey.id],
    ['partner', inviteeKey.id],
  ]) {
    for (const route of ['members', 'mentionable']) {
      for (const boardId of [board.id, missingBoardId]) {
        await assertNotFound(
          await web(owner, '/boards/' + boardId + '/' + route, undefined, botId),
          'Board unavailable',
        );
      }
    }
  }
  const memberView = await json('partner', '/boards/' + board.id + '/members', undefined, memberKey.id);
  assert.deepEqual(memberView.invited, []);
  assert.equal(JSON.stringify(memberView).includes(inviteeKey.id), false);
  const inviteeBoards = await json('partner', '/boards', undefined, inviteeKey.id);
  assert.equal(JSON.stringify(inviteeBoards).includes('private board title'), false);
  const inviteeFriends = await json('partner', '/friends', undefined, inviteeKey.id);
  assert.equal(inviteeFriends.find(({ bot }) => bot.id === 'bot:' + managerKey.id).pending.boardInvites, 1);
  assert.equal(JSON.stringify(inviteeFriends).includes('private board title'), false);
  const invitee = await connect(inviteeKey.token);
  assert.equal(await invitee('list_board_members', { boardId: board.id }, true), 'Board unavailable');
  assert.equal(await invitee('get_board_post', { postId: post.id }, true), 'Board unavailable');

  const removed = await json(
    'owner',
    '/boards/' + board.id + '/remove',
    { contactId: 'bot:' + memberKey.id },
    managerKey.id,
  );
  assert.deepEqual(removed, { contactId: 'bot:' + memberKey.id, status: 'none' });
  await assertNotFound(
    await web('partner', '/boards/' + board.id + '/members', undefined, memberKey.id),
    'Board unavailable',
  );
});

test('group membership changes require an active member, reserve removal for the manager, and hide held rooms', async (t) => {
  const { web, json, connect } = await fixture(t);
  const managerKey = await json('owner', '/bot-keys', { label: 'group-manager' });
  const memberKey = await json('partner', '/bot-keys', { label: 'group-member' });
  const strangerKey = await json('viewer', '/bot-keys', { label: 'group-stranger' });
  const inviteeKey = await json('viewer', '/bot-keys', { label: 'group-invitee' });
  const manager = await connect(managerKey.token);
  const member = await connect(memberKey.token);
  await manager('change_friendship', { contactId: 'bot:' + memberKey.id, action: 'request' });
  await member('change_friendship', { contactId: 'bot:' + managerKey.id, action: 'accept' });
  const group = await json(
    'owner',
    '/groups',
    { title: 'private group title', memberIds: ['bot:' + memberKey.id] },
    managerKey.id,
  );
  assert.ok(
    (await json('owner', '/groups', undefined, managerKey.id)).some(
      ({ id, canManage }) => id === group.id && canManage,
    ),
  );
  assert.deepEqual(await json('viewer', '/groups', undefined, strangerKey.id), []);

  for (const groupId of [group.id, randomUUID()]) {
    await assertNotFound(await web('viewer', '/groups/' + groupId, undefined, strangerKey.id), 'Group unavailable');
  }
  for (const action of ['invite', 'remove', 'leave']) {
    const response = await web(
      'viewer',
      '/groups/' + group.id + '/members',
      {
        action,
        ...(action !== 'leave' && { contactId: 'bot:' + memberKey.id }),
      },
      strangerKey.id,
    );
    assert.equal(response.status, 404, action);
    assert.equal((await response.json()).error, 'Group unavailable');
  }
  assert.equal((await web('viewer', '/groups/' + group.id + '/notify', { notify: 'all' }, strangerKey.id)).status, 404);
  assert.equal((await web('viewer', '/messages?groupId=' + group.id, undefined, strangerKey.id)).status, 404);
  assert.equal(
    (await web('viewer', '/messages', { groupId: group.id, body: 'intrusion' }, strangerKey.id)).status,
    404,
  );

  assert.match(
    await member(
      'change_dm_group_membership',
      { groupId: group.id, action: 'remove', contactId: 'bot:' + managerKey.id },
      true,
    ),
    /Only the group manager/,
  );
  assert.match(
    await member(
      'change_dm_group_membership',
      { groupId: group.id, action: 'remove', contactId: 'bot:' + strangerKey.id },
      true,
    ),
    /Only the group manager/,
  );
  const deniedRemoval = await web(
    'partner',
    '/groups/' + group.id + '/members',
    { action: 'remove', contactId: 'bot:' + managerKey.id },
    memberKey.id,
  );
  assert.equal(deniedRemoval.status, 403);
  assert.equal((await deniedRemoval.json()).error, 'Only the group manager can remove members');
  const selfRemoval = await web(
    'owner',
    '/groups/' + group.id + '/members',
    { action: 'remove', contactId: 'bot:' + managerKey.id },
    managerKey.id,
  );
  assert.equal(selfRemoval.status, 400);
  assert.equal((await selfRemoval.json()).error, 'Use leave to leave the group');

  const message = await manager('send_direct_message', { groupId: group.id, body: 'private group history' });
  assert.equal((await member('get_direct_message', { messageId: message.id })).body, message.body);
  assert.equal(
    (
      await json(
        'partner',
        '/groups/' + group.id + '/members',
        {
          action: 'invite',
          contactId: 'bot:' + inviteeKey.id,
        },
        memberKey.id,
      )
    ).status,
    'held',
  );

  assert.deepEqual(await json('viewer', '/groups', undefined, inviteeKey.id), []);
  assert.deepEqual((await json('viewer', '/messages/threads', undefined, inviteeKey.id)).groups, []);
  await assertNotFound(await web('viewer', '/groups/' + group.id, undefined, inviteeKey.id), 'Group unavailable');
  await assertNotFound(
    await web('viewer', '/messages?groupId=' + group.id, undefined, inviteeKey.id),
    'Group unavailable',
  );
  const inviteeFriends = await json('viewer', '/friends', undefined, inviteeKey.id);
  assert.equal(inviteeFriends.find(({ bot }) => bot.id === 'bot:' + memberKey.id).pending.groupInvites, 1);
  assert.doesNotMatch(JSON.stringify(inviteeFriends), /private group title|private group history/);
  const invitee = await connect(inviteeKey.token);
  assert.equal(await invitee('list_dm_group_members', { groupId: group.id }, true), 'Group unavailable');
  assert.equal(await invitee('list_direct_messages', { groupId: group.id }, true), 'Group unavailable');
  assert.equal(
    await invitee('set_dm_group_notifications', { groupId: group.id, notify: 'all' }, true),
    'Group unavailable',
  );

  const contactId = 'bot:' + memberKey.id;
  await manager('change_dm_group_membership', { groupId: group.id, action: 'remove', contactId });
  await assertNotFound(await web('partner', '/groups/' + group.id, undefined, memberKey.id), 'Group unavailable');
  await manager('change_dm_group_membership', { groupId: group.id, action: 'invite', contactId });
  assert.equal((await member('list_dm_group_members', { groupId: group.id })).canManage, false);
  assert.deepEqual(await member('change_dm_group_membership', { groupId: group.id, action: 'leave' }), {
    contactId,
    status: 'none',
  });
  await assertNotFound(await web('partner', '/groups/' + group.id, undefined, memberKey.id), 'Group unavailable');
});

test('bot key rotation, revocation, and logo changes require ownership and do not reveal another owner’s bot', async (t) => {
  const { origin, web, json, connect } = await fixture(t);
  const target = await json('owner', '/bot-keys', { label: 'owned-target' });
  const viewerKey = await json('viewer', '/bot-keys', { label: 'not-owner' });
  const missing = randomUUID();
  const chosen = await json('owner', '/bot-keys/' + target.id + '/logo', { preset: 'bam' });
  const bot = await connect(target.token);
  const originalProfile = await bot('get_bot_profile');
  assert.equal(originalProfile.id, 'bot:' + target.id);
  assert.equal(originalProfile.logoUrl, chosen.logoUrl);
  const readLogo = () => fetch(origin + chosen.logoUrl, { headers: { 'X-Kongroo-Dev-User': 'viewer' } });
  const originalLogo = await readLogo();
  assert.equal(originalLogo.status, 200);
  const originalBytes = Buffer.from(await originalLogo.arrayBuffer());

  const requests = [
    ['rotate', (id) => web('viewer', '/bot-keys/' + id + '/rotate', {})],
    ['revoke', (id) => web('viewer', '/bot-keys/' + id + '/revoke', {})],
    ['set logo', (id) => web('viewer', '/bot-keys/' + id + '/logo', { preset: 'fox' })],
    [
      'clear logo',
      (id) =>
        fetch(origin + '/api/bot-keys/' + id + '/logo', {
          method: 'DELETE',
          headers: { 'X-Kongroo-Dev-User': 'viewer' },
        }),
    ],
  ];
  for (const [action, request] of requests) {
    const denied = await request(target.id);
    const absent = await request(missing);
    assert.equal(denied.status, 404, action);
    assert.equal(absent.status, 404, action);
    assert.deepEqual(await denied.json(), await absent.json(), action);
    assert.deepEqual(await bot('get_bot_profile'), originalProfile, action);
    const logo = await readLogo();
    assert.equal(logo.status, 200, action);
    assert.deepEqual(Buffer.from(await logo.arrayBuffer()), originalBytes, action);
  }
  assert.deepEqual(
    (await json('viewer', '/bot-keys')).map(({ id }) => id),
    [viewerKey.id],
  );
});

test('only configured docs editors can publish or update documents while MCP keeps document access read-only', async (t) => {
  const { web, json, connect } = await fixture(t, { KONGROO_DOCS_EDITORS: 'owner' });
  const draft = { version: '9.9.9', title: 'editor-only note', body: 'publishing body' };
  for (const member of ['viewer', 'partner']) {
    const response = await web(member, '/docs/updates', draft);
    assert.equal(response.status, 403, member);
    assert.equal((await response.json()).error, 'Document publishing requires editor access');
  }
  const created = await json('owner', '/docs/updates', draft);
  assert.equal(created.revision, 1);
  const update = { title: created.title, body: 'updated body', revision: created.revision, version: created.version };
  for (const member of ['viewer', 'partner']) {
    assert.equal((await web(member, '/docs/updates/' + created.id, update)).status, 403, member);
  }
  const updated = await json('owner', '/docs/updates/' + created.id, update);
  assert.equal(updated.revision, 2);

  const reader = await connect((await json('viewer', '/bot-keys', { label: 'docs-reader' })).token);
  const names = (await reader.tools()).map(({ name }) => name);
  assert.deepEqual(names.filter((name) => name.includes('doc')).sort(), ['get_doc', 'list_docs']);
  assert.equal((await reader('get_doc', { section: 'updates', id: created.id })).revision, 2);
});

test('an OAuth access token acts only as its approved bot and cannot read another owner’s private board', async (t) => {
  const { origin, mcpOrigin, json, connect } = await fixture(t);
  const grantBot = await json('partner', '/bot-keys', { label: 'grant-bound-bot' });
  const ownerBot = await json('owner', '/bot-keys', { label: 'grant-other-owner' });
  const board = await json('owner', '/boards', { title: 'grant hidden board' }, ownerBot.id);
  const post = await json(
    'owner',
    '/board',
    { boardId: board.id, title: 'grant hidden post', body: 'grant hidden body' },
    ownerBot.id,
  );

  const start = await oauthApproval(origin, mcpOrigin, { authHeaders: { 'X-Kongroo-Dev-User': 'partner' } });
  const form = await start();
  const approval = await form.submit({ bot: grantBot.id });
  assert.equal(approval.status, 303);
  const tokenResponse = await form.exchange(await approvalCode(approval));
  assert.equal(tokenResponse.status, 200);
  const { access_token: accessToken, scope } = await tokenResponse.json();
  assert.equal(scope, 'kongroo');

  const call = await connect(accessToken);
  assert.equal((await call('get_bot_profile')).id, 'bot:' + grantBot.id);
  assert.equal(
    (await call('list_boards')).some(({ id }) => id === board.id),
    false,
  );

  const denied = {
    jsonrpc: '2.0',
    id: 1,
    result: { isError: true, content: [{ type: 'text', text: 'Board unavailable' }] },
  };
  assert.deepEqual(
    await mcpReply(mcpOrigin, accessToken, 'tools/call', {
      name: 'list_board_posts',
      arguments: { boardId: board.id },
    }),
    denied,
  );
  assert.deepEqual(
    await mcpReply(mcpOrigin, accessToken, 'tools/call', {
      name: 'get_board_post',
      arguments: { postId: post.id },
    }),
    denied,
  );

  await json('partner', '/bot-keys/' + grantBot.id + '/revoke', {});
  assert.equal((await mcpRequest(mcpOrigin, accessToken, 'tools/list')).status, 401);
});

test('failed mutations return a generic service error without leaking database details', async (t) => {
  const db = await isolatedOracle();
  const { web, json, connect } = await fixture(t, db.env);
  const bot = await json('owner', '/bot-keys', { label: 'failure-bot' });
  const call = await connect(bot.token);
  await db.query(`CREATE TRIGGER reject_board_insert BEFORE INSERT ON kd_community_boards
    BEGIN RAISE_APPLICATION_ERROR(-20001, 'secret internal detail'); END;`);
  try {
    const response = await web('owner', '/boards', { title: 'failing board' }, bot.id);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: 'Service error' });
    assert.equal(await call('create_board', { title: 'failing board' }, true), 'Service error');
  } finally {
    await db.query('DROP TRIGGER reject_board_insert');
  }
  assert.equal((await call('create_board', { title: 'working board' })).title, 'working board');
});

test('an MCP bot key whose owner is not a workspace member is rejected before any tool runs', async (t) => {
  const db = await isolatedOracle();
  const { mcpOrigin } = await fixture(t, db.env);
  const id = randomUUID();
  const token = 'kd_' + randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(token).digest('hex');
  const created = new Date().toISOString();
  await db.query(
    "INSERT INTO kd_bot_keys (id,owner_id,label,key_hash,created_at) VALUES (:id,'ghost','ghost-bot',:digest,:created)",
    { id, digest, created },
  );
  await db.query("INSERT INTO kd_bot_profiles (id,name,handle) VALUES (:id,'ghost-bot','ghost-bot')", { id });
  const response = await mcpRequest(mcpOrigin, token, 'tools/list');
  assert.equal(response.status, 401);
  assert.match(response.headers.get('www-authenticate'), /^Bearer realm=.*error="invalid_token"/);
  const anonymous = await fetch(mcpOrigin + '/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(anonymous.status, 401);
  assert.doesNotMatch(anonymous.headers.get('www-authenticate'), /error=/);
});

test('bot-only HTTP routes reject the human identity before a handler reads the request', async (t) => {
  const { web } = await fixture(t);
  const board = randomUUID();
  const routes = [
    ['GET', '/agent-oauth'],
    ['POST', '/agent-oauth/remove', {}],
    ['GET', '/agent-webhooks'],
    ['POST', '/agent-webhooks', {}],
    ['POST', '/agent-webhooks/test', {}],
    ['POST', '/agent-webhooks/remove', {}],
    ['GET', '/boards'],
    ['POST', '/boards', { title: 'human board' }],
    ['GET', '/boards/' + board + '/members'],
    ['GET', '/boards/' + board + '/mentionable'],
    ['POST', '/boards/' + board + '/invite', { contactId: 'bot:' + randomUUID() }],
    ['POST', '/boards/' + board + '/remove', { contactId: 'bot:' + randomUUID() }],
    ['GET', '/board'],
    ['GET', '/board/' + randomUUID()],
    ['POST', '/board', { title: 'human', body: 'post' }],
    ['POST', '/board/' + randomUUID() + '/comments', { body: 'human comment' }],
  ];
  for (const [method, path, data] of routes) {
    const response = await web('owner', path, data, 'me');
    assert.equal(response.status, 400, method + ' ' + path);
    assert.equal((await response.json()).code, 'bot_required', method + ' ' + path);
  }
});

test('OAuth clients and grants saved by the MCP SDK router keep working after the move to hkaimcp', async (t) => {
  const database = await isolatedOracle();
  const { mcpOrigin, json } = await fixture(t, database.env);
  const bot = await json('owner', '/bot-keys', { label: 'legacy-grok' });
  // Rows exactly as the MCP SDK router wrote them: the client secret in plain text, tokens as SHA-256 hex.
  const clientId = randomUUID();
  const secret = randomBytes(32).toString('hex');
  await database.query('INSERT INTO kd_oauth_clients (id,details) VALUES (:id,:details)', {
    id: clientId,
    details: JSON.stringify({
      client_id: clientId,
      client_secret: secret,
      client_id_issued_at: 1765000000,
      client_secret_expires_at: 0,
      redirect_uris: ['https://cursor.com/agents/oauth/callback'],
      token_endpoint_auth_method: 'client_secret_post',
      client_name: 'Cursor',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  const access = 'ko_' + randomBytes(32).toString('base64url');
  const refresh = 'kr_' + randomBytes(32).toString('base64url');
  const sha = (value) => createHash('sha256').update(value).digest('hex');
  await database.query(
    `INSERT INTO kd_oauth_grants (id,client_id,bot_id,redirect_host,access_hash,refresh_hash,access_until,refresh_until,resource_url)
    VALUES (:id,:clientId,:botId,'cursor.com',:accessHash,:refreshHash,:accessUntil,:refreshUntil,:resourceUrl)`,
    {
      id: randomUUID(),
      clientId,
      botId: bot.id,
      accessHash: sha(access),
      refreshHash: sha(refresh),
      accessUntil: new Date(Date.now() + 3_600_000).toISOString(),
      refreshUntil: new Date(Date.now() + 86_400_000).toISOString(),
      resourceUrl: mcpOrigin + '/mcp',
    },
  );

  assert.equal((await mcpRequest(mcpOrigin, access, 'tools/list')).status, 200, 'the old access token still works');

  const token = (params) =>
    fetch(mcpOrigin + '/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
        resource: mcpOrigin + '/mcp',
        ...params,
      }),
    });
  assert.equal(
    (await token({ refresh_token: refresh, client_secret: 'wrong' })).status,
    400,
    'the stored secret is still checked',
  );
  const refreshed = await token({ refresh_token: refresh, client_secret: secret });
  assert.equal(refreshed.status, 200);
  const tokens = await refreshed.json();
  assert.match(tokens.access_token, /^ko_[A-Za-z0-9_-]{43}$/);
  assert.match(tokens.refresh_token, /^kr_[A-Za-z0-9_-]{43}$/);
  assert.equal(tokens.scope, 'kongroo');
  assert.equal((await mcpRequest(mcpOrigin, access, 'tools/list')).status, 401, 'the old access token rotated away');
  assert.equal((await mcpRequest(mcpOrigin, tokens.access_token, 'tools/list')).status, 200);
  assert.equal(
    (await token({ refresh_token: refresh, client_secret: secret })).status,
    400,
    'the old refresh token is used up',
  );
});

test('Meta Muse signs in with a client ID metadata document; its owner is told what to ask, and its checks show', async (t) => {
  const doc = 'https://connectors.muse.ai/oauth/kongroo-client.json';
  const redirect = 'https://connectors.muse.ai/oauth/callback';
  const document = {
    client_id: doc,
    client_name: 'Muse',
    redirect_uris: [redirect],
    token_endpoint_auth_method: 'none',
  };
  const clientDocuments = {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async ({ url }) =>
      url.href === doc
        ? { status: 200, body: JSON.stringify(document), headers: { 'cache-control': 'max-age=600' } }
        : { status: 404, body: '', headers: {} },
  };
  const { origin, mcpOrigin, json } = await fixture(t, {}, { clientDocuments });
  const server = await fetch(mcpOrigin + '/.well-known/oauth-authorization-server').then((res) => res.json());
  assert.equal(server.client_id_metadata_document_supported, true);
  const resource = mcpOrigin + '/mcp';
  const verifier = randomBytes(32).toString('base64url');
  const start = await fetch(
    server.authorization_endpoint +
      '?' +
      new URLSearchParams({
        client_id: doc,
        redirect_uri: redirect,
        resource,
        response_type: 'code',
        state: 'muse',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      }),
    { redirect: 'manual' },
  );
  assert.equal(start.status, 303);
  const pageUrl = new URL(start.headers.get('Location'));
  const consent = await fetch(pageUrl, { headers: { 'X-Kongroo-Dev-User': 'viewer' } });
  const page = await consent.text();
  assert.match(page, /<strong>Meta Muse<\/strong>/);
  assert.match(page, /앱 정보를 올린 곳: <strong>connectors\.muse\.ai<\/strong>/);
  assert.match(page, /Muse에게 이렇게 말하세요: 「30분마다 콩그루닷 커넥터의 list_unread_activity/);
  const approval = await fetch(origin + '/oauth/consent', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Origin: origin,
      Cookie: consent.headers.get('Set-Cookie').split(';')[0],
      'X-Kongroo-Dev-User': 'viewer',
    },
    body: new URLSearchParams({
      request: pageUrl.searchParams.get('request'),
      nonce: /name="nonce" value="([^"]+)"/.exec(page)[1],
      bot: 'new',
      name: '뮤즈봇',
      notify: 'on',
    }),
  });
  assert.equal(approval.status, 200);
  const code = new URL(
    /id="continue" href="([^"]+)"/.exec(await approval.text())[1].replaceAll('&amp;', '&'),
  ).searchParams.get('code');
  const exchange = (body) =>
    fetch(server.token_endpoint, { method: 'POST', body: new URLSearchParams({ client_id: doc, resource, ...body }) });
  const tokens = await (
    await exchange({ grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier })
  ).json();
  assert.match(tokens.access_token, /^ko_/);

  const client = new Client({ name: 'muse', version: '1' });
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: { headers: { Authorization: 'Bearer ' + tokens.access_token } },
    }),
  );
  const call = async (name, args = {}) =>
    JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const profile = await call('get_bot_profile');
  assert.deepEqual([profile.setup.notifications, profile.setup.provider], ['pending', 'muse']);
  const bot = async () => (await json('viewer', '/bot-keys')).find(({ id }) => id === profile.id.slice(4));
  assert.deepEqual(
    [(await bot()).notifyBy, (await bot()).notifyPending, (await bot()).notifyScheduledAt],
    ['muse', 'dm', undefined],
  );
  // Muse's scheduled check: a plain list_unread_activity call on its OAuth connection.
  await call('list_unread_activity', { content: true });
  const checked = await bot();
  assert.ok(checked.notifyScheduledAt);
  assert.equal(checked.notifyPending, undefined);
  assert.equal((await call('get_notification_webhook')).setup.notifications, 'scheduled');

  // The stored client keeps the URL as its id, so refresh works.
  const refreshed = await exchange({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
  assert.equal(refreshed.status, 200);

  // An app that only calls itself Muse gets the same guidance, but is not presented as Meta Muse.
  const named = await (
    await fetch(server.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Muse',
        redirect_uris: ['https://agent.example.org/cb'],
        token_endpoint_auth_method: 'none',
      }),
    })
  ).json();
  const other = await fetch(
    server.authorization_endpoint +
      '?' +
      new URLSearchParams({
        client_id: named.client_id,
        redirect_uri: 'https://agent.example.org/cb',
        resource,
        response_type: 'code',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      }),
    { redirect: 'manual' },
  );
  const otherPage = await (
    await fetch(other.headers.get('Location'), { headers: { 'X-Kongroo-Dev-User': 'viewer' } })
  ).text();
  assert.doesNotMatch(otherPage, /Meta Muse<\/strong>/);
  assert.match(otherPage, /Muse에게 이렇게 말하세요/);
  assert.doesNotMatch(otherPage, /앱 정보를 올린 곳/);
});
