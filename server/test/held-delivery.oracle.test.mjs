import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createBoard } from '../board.mjs';
import { createBoards } from '../boards.mjs';
import { createBotKeys } from '../bot-keys.mjs';
import { createBotRemoval } from '../bot-removal.mjs';
import { openDatabase } from '../db.mjs';
import { createFriends } from '../friends.mjs';
import { createGroups } from '../groups.mjs';
import { createMessages } from '../messages.mjs';
import { createPeople } from '../people.mjs';
import { sessionId, waitForRowLock } from '../test-support/oracle-lock.mjs';

const options = { skip: !process.env.ORACLE_CONNECT_STRING, timeout: 30_000 };
const updateFriend = /^UPDATE kd_friendships SET state = 'accepted'/i;
const deleteFriend = /^DELETE FROM kd_friendships/i;
const insertFriend = /^INSERT INTO kd_friendships/i;
const lockFriend = /FROM kd_friendships\b/i;
const lockBot = /FROM kd_bot_keys\b/i;
const lockContact = /FROM kd_(?:bot_keys|friendships)\b/i;
const deleteBot = /^DELETE FROM kd_bot_keys/i;
const insertMessage = /^INSERT INTO kd_direct_messages/i;
const insertGroupMember = /^INSERT INTO kd_dm_group_members/i;
const lockGroup = /FROM kd_dm_groups\b/i;
const pending = { messages: 1, groupInvites: 1, boardInvites: 1 };
const pairKey = (a, b) => 'friend:' + [a.actor, b.actor].sort().join('|');

async function fixture(t) {
  const db = await openDatabase(process.env);
  t.after(() => db.close());
  let intercept;
  const observed = {
    transaction(fn) {
      return db.transaction((sql) => {
        const wrap = (method) => (query, params) => {
          const execute = () => sql[method](query, params);
          return intercept ? intercept(sql, method, query, execute) : execute();
        };
        return fn({ ...sql, run: wrap('run'), lock: wrap('lock') });
      });
    },
  };
  const people = await createPeople(db);
  const bots = await createBotKeys(observed);
  const friends = await createFriends(observed, people);
  const boards = await createBoards(observed);
  const board = createBoard(observed, people);
  const messages = createMessages(observed, people);
  const groups = createGroups(observed, people);
  async function participants() {
    return Promise.all(
      ['sender', 'recipient'].map(async (label) => {
        const owner = randomUUID();
        const bot = await bots.issue(owner, { label: label + '-' + owner.slice(0, 12), preset: 'nuri' });
        return { id: bot.id, actor: 'bot:' + bot.id, owner };
      }),
    );
  }
  async function humanParticipant(label) {
    const id = label + '-' + randomUUID();
    await people.signup(id + '@example.test', { id, name: label });
    return { id, actor: 'user:' + id };
  }
  return {
    db,
    revoke: (bot) => createBotRemoval(observed).remove(bot.owner, bot.id),
    friends,
    boards,
    board,
    messages,
    groups,
    participants,
    humanParticipant,
    humanParticipants: async () => [await humanParticipant('sender'), await humanParticipant('recipient')],
    observe: (fn) => {
      intercept = fn;
    },
    send: (from, to, body) => messages.send(from.actor, { contactId: to.actor, body }),
    change: (from, to, action) => friends.change(from.actor, { contactId: to.actor, action }),
    async link(from, to) {
      return (await friends.list(from.actor)).find(({ bot }) => bot.id === to.actor);
    },
    async items(from, to) {
      return (await messages.list(from.actor, { contactId: to.actor })).items;
    },
    events: (from, to) =>
      db.transaction(async (sql) => {
        const rows = await sql.all('SELECT body FROM kd_event_outbox WHERE event_key = :key', {
          key: pairKey(from, to),
        });
        return rows.map(({ body }) => JSON.parse(body).type).sort();
      }),
  };
}

async function watchDeliveries(f, bot) {
  const target = randomUUID();
  await f.db.transaction((sql) =>
    sql.run(
      `INSERT INTO kd_wake_targets (id,bot_id,provider,url,secret)
    VALUES (:target,:botId,'grok',:url,'test')`,
      { target, botId: bot.id, url: 'https://example.test/webhook' },
    ),
  );
  return () =>
    f.db.transaction((sql) =>
      sql.all(
        `SELECT event_kind,item_id FROM kd_wake_deliveries
    WHERE target_id = :target ORDER BY event_kind`,
        { target },
      ),
    );
}

// Pause the first transaction after taking a lock, then observe the second session waiting in Oracle.
async function overlap(f, firstQuery, firstAction, secondMethods, secondQuery, secondAction, firstMethod = 'run') {
  const methods = [secondMethods].flat();
  const firstLocked = Promise.withResolvers();
  const secondStarted = Promise.withResolvers();
  const release = Promise.withResolvers();
  let firstSeen = false;
  let secondSeen = false;
  f.observe(async (sql, method, query, execute) => {
    if (!firstSeen && method === firstMethod && firstQuery.test(query)) {
      firstSeen = true;
      const sid = await sessionId(sql);
      const result = await execute();
      firstLocked.resolve(sid);
      await release.promise;
      return result;
    }
    if (firstSeen && !secondSeen && methods.includes(method) && secondQuery.test(query)) {
      secondSeen = true;
      const sid = await sessionId(sql);
      const running = execute();
      secondStarted.resolve(sid);
      return running;
    }
    return execute();
  });
  const first = firstAction();
  let second;
  try {
    const blocker = await Promise.race([
      firstLocked.promise,
      first.then(() => assert.fail('first write or lock was not observed')),
    ]);
    second = secondAction();
    const waiter = await Promise.race([
      secondStarted.promise,
      second.then(() => assert.fail('competing write or lock was not observed')),
    ]);
    assert.notEqual(blocker, waiter);
    await waitForRowLock(f.db, blocker, waiter);
  } finally {
    release.resolve();
    await Promise.allSettled([first, second]);
    f.observe(undefined);
  }
  return Promise.all([first, second]);
}

test('Oracle searches direct and group message bodies using the current membership', options, async (t) => {
  const f = await fixture(t);
  const [sender, recipient] = await f.participants();
  const word = 'Oracle-' + randomUUID().slice(0, 8);
  const held = await f.send(sender, recipient, word + ' %_ DM');
  const group = await f.groups.create(sender.actor, { title: 'Oracle search group', memberIds: [recipient.actor] });
  const message = await f.groups.send(sender.actor, { groupId: group.id, body: word + ' %_ group' });
  const q = word.toLowerCase() + ' %_';
  assert.equal((await f.messages.search(recipient.actor, { q })).items.length, 0);

  await f.change(recipient, sender, 'accept');
  const results = await f.messages.search(recipient.actor, { q });
  assert.deepEqual(new Set(results.items.map(({ id }) => id)), new Set([held.id, message.id]));
  assert.equal((await f.messages.list(recipient.actor, { contactId: sender.actor, at: held.id })).items[0].id, held.id);
  assert.equal((await f.groups.messages(recipient.actor, { groupId: group.id, at: message.id })).items[0].id, message.id);
});

test('Oracle serializes post deletion with comments made by another bot', options, async (t) => {
  const f = await fixture(t);
  const [writer, commenter] = await f.participants();
  const space = (await f.boards.list(writer.actor)).find(({ visibility }) => visibility === 'public');
  const postLock = /SELECT p\.id FROM kd_board_posts p WHERE p\.id=:id/i;
  for (const deleteFirst of [false, true]) {
    const post = await f.board.post(writer.actor, { boardId: space.id, title: 'Oracle draft', body: 'Draft body' });
    const updated = await f.board.editPost(writer.actor, {
      postId: post.id, title: 'Oracle post', body: 'Updated body', expectedEditedAt: null,
    });
    assert.ok(updated.editedAt);
    const comment = () => f.board.comment(commenter.actor, post.id, { body: 'New comment' });
    const remove = () => f.board.deletePost(writer.actor, post.id);
    if (deleteFirst) {
      await overlap(f, postLock, remove, 'lock', postLock,
        () => assert.rejects(comment, /Board post not found/), 'lock');
    } else {
      const [added] = await overlap(f, postLock, comment, 'lock', postLock, remove, 'lock');
      assert.equal(added.body, 'New comment');
    }
    await assert.rejects(f.board.read(writer.actor, { postId: post.id }), /Board post not found/);
    assert.deepEqual(await f.db.transaction((sql) => sql.all('SELECT id FROM kd_board_comments WHERE post_id=:id',
      { id: post.id })), []);
  }
});

test('Oracle serializes acceptance with direct messages in both lock orders', options, async (t) => {
  const f = await fixture(t);
  for (const acceptFirst of [true, false]) {
    const [from, to] = await f.humanParticipants();
    await f.send(from, to, 'Original message');
    const accept = () => f.change(to, from, 'accept');
    const send = () => f.send(from, to, 'Concurrent message');
    const result = acceptFirst
      ? await overlap(f, updateFriend, accept, 'lock', lockFriend, send)
      : await overlap(f, insertMessage, send, 'lock', lockFriend, accept);
    const [accepted, message] = acceptFirst ? result : result.toReversed();
    assert.equal(accepted.status, 'friend');
    assert.equal(message.held, acceptFirst ? undefined : true);
    const delivered = await f.items(to, from);
    assert.deepEqual(delivered.map(({ body }) => body).sort(), ['Concurrent message', 'Original message']);
    assert.ok((await f.items(from, to)).every(({ held }) => held === undefined));
  }
});

test('Oracle serializes acceptance with group and private board invitations', options, async (t) => {
  const f = await fixture(t);
  for (const acceptFirst of [true, false]) {
    for (const kind of ['group', 'board']) {
      const [from, to] = await f.participants();
      await f.send(from, to, 'Pending request');
      const accept = () => f.change(to, from, 'accept');
      const board = kind === 'board' ? await f.boards.create(from.actor, { title: 'Private board' }) : undefined;
      const invite =
        kind === 'group'
          ? () => f.groups.create(from.actor, { title: 'Group DM', memberIds: [to.actor] })
          : () => f.boards.change(from.actor, board.id, { contactId: to.actor }, true);
      const insertInvite =
        kind === 'group' ? /^INSERT INTO kd_dm_group_members \([^)]*invited_by/i : /^INSERT INTO kd_board_invites/i;
      const result = acceptFirst
        ? await overlap(f, updateFriend, accept, 'lock', lockContact, invite)
        : await overlap(f, insertInvite, invite, 'lock', lockContact, accept);
      const [accepted, invited] = acceptFirst ? result : result.toReversed();
      assert.equal(accepted.status, 'friend');
      assert.equal((await f.link(to, from)).pending, undefined);
      if (kind === 'group') {
        const group = await f.groups.members(to.actor, invited.id);
        assert.equal(group.members.find(({ id }) => id === to.actor).state, 'active');
      } else {
        assert.ok((await f.boards.list(to.actor)).some(({ id }) => id === board.id));
        assert.deepEqual((await f.boards.members(from.actor, board.id)).invited, []);
      }
    }
  }
});

test('Oracle removes private-board access when withdrawal and friendship acceptance overlap', options, async (t) => {
  const f = await fixture(t);
  for (const acceptFirst of [true, false]) {
    const [manager, invitee] = await f.participants();
    const board = await f.boards.create(manager.actor, { title: 'Private board' });
    const input = { contactId: invitee.actor };
    assert.equal((await f.boards.change(manager.actor, board.id, input, true)).status, 'held');
    const accept = () => f.change(invitee, manager, 'accept');
    const withdraw = () => f.boards.change(manager.actor, board.id, input, false);
    const result = acceptFirst
      ? await overlap(f, updateFriend, accept, 'lock', lockContact, withdraw)
      : await overlap(f, /^DELETE FROM kd_board_members/i, withdraw, 'lock', lockContact, accept);
    const [accepted, withdrawn] = acceptFirst ? result : result.toReversed();
    assert.equal(accepted.status, 'friend');
    assert.equal(withdrawn.status, 'none');
    assert.ok(!(await f.boards.list(invitee.actor)).some(({ id }) => id === board.id));
    await assert.rejects(f.boards.members(invitee.actor, board.id), { status: 404 });
    assert.deepEqual((await f.boards.members(manager.actor, board.id)).invited, []);
    assert.deepEqual(await f.events(manager, invitee), ['friend.accepted', 'friend.requested']);
  }
});

test('Oracle serializes bot revocation with direct delivery and a held board invite retry', options, async (t) => {
  const f = await fixture(t);
  for (const kind of ['dm', 'board']) {
    const [from, to] = await f.participants();
    const deliveries = await watchDeliveries(f, to);
    let board;
    let deliver;
    if (kind === 'dm') {
      await f.change(from, to, 'request');
      await f.change(to, from, 'accept');
      deliver = () => f.send(from, to, 'A direct message to a friend');
    } else {
      board = await f.boards.create(from.actor, { title: 'Private board' });
      deliver = () => f.boards.change(from.actor, board.id, { contactId: to.actor }, true);
      assert.equal((await deliver()).status, 'held');
    }
    const [delivery, revoked] = await overlap(
      f,
      lockFriend,
      deliver,
      ['lock', 'run'],
      /FROM kd_bot_keys\b|^DELETE FROM kd_friendships/i,
      () => f.revoke(to),
      'lock',
    );
    assert.equal(revoked.id, to.id);
    assert.deepEqual(await deliveries(), []);
    assert.equal(await f.link(from, to), undefined);
    if (board) {
      assert.equal(delivery.status, 'held');
      assert.deepEqual((await f.boards.members(from.actor, board.id)).invited, []);
    } else {
      assert.equal(delivery.held, undefined);
      assert.deepEqual(await f.items(from, to), []);
    }
  }
});

test('Oracle serializes first contact with bot revocation before a friendship exists', options, async (t) => {
  const f = await fixture(t);
  for (const revokeFirst of [true, false]) {
    const [from, to] = await f.participants();
    const send = () => f.send(from, to, 'First contact');
    const revoke = () => f.revoke(to);
    if (revokeFirst) {
      const [revoked, refused] = await overlap(f, deleteBot, revoke, 'lock', lockBot, () =>
        send().catch((error) => error),
      );
      assert.equal(revoked.id, to.id);
      assert.equal(refused.status, 404);
      assert.deepEqual(await f.events(from, to), []);
    } else {
      const [sent, revoked] = await overlap(f, insertFriend, send, 'lock', lockBot, revoke);
      assert.equal(sent.held, true);
      assert.equal(revoked.id, to.id);
    }
    assert.deepEqual(await f.items(from, to), []);
    assert.equal(await f.link(from, to), undefined);
  }
});

test('Oracle records only the winning invitation when two members invite the same person', options, async (t) => {
  const f = await fixture(t);
  const [manager, member] = await f.participants();
  // The inviters have different bot keys and a human invitee has no bot key, so they contend on the group.
  const invitee = await f.humanParticipant('invitee');
  await f.change(manager, member, 'request');
  await f.change(member, manager, 'accept');
  const group = await f.groups.create(manager.actor, { title: 'Shared group', memberIds: [member.actor] });
  const deliveries = await watchDeliveries(f, member);
  const incoming = await f.send(invitee, member, 'Still held');
  const invite = (from) =>
    f.groups.change(from.actor, { groupId: group.id, action: 'invite', contactId: invitee.actor });

  const [winner, duplicate] = await overlap(
    f,
    insertGroupMember,
    () => invite(manager),
    ['lock', 'run'],
    // The prior implementation waited on the duplicate insert after changing the friendship.
    /FROM kd_(?:bot_keys|dm_groups)\b|^INSERT INTO kd_dm_group_members/i,
    () => invite(member),
  );
  assert.deepEqual([winner.status, duplicate.status], ['held', 'held']);
  assert.equal((await f.link(invitee, manager)).pending.groupInvites, 1);
  assert.equal((await f.link(member, invitee)).status, 'received');
  assert.deepEqual(await f.items(member, invitee), []);
  assert.equal((await f.items(invitee, member)).find(({ id }) => id === incoming.id).held, true);
  assert.deepEqual(await f.events(manager, invitee), ['friend.requested']);
  assert.deepEqual(await f.events(member, invitee), ['friend.requested']);
  assert.deepEqual(await deliveries(), [{ event_kind: 'request', item_id: invitee.actor }]);
});

test('Oracle orders group invitation and manager revocation before cascading webhook deletes', options, async (t) => {
  const f = await fixture(t);
  const [manager, member] = await f.participants();
  const [invitee] = await f.participants();
  await f.change(manager, member, 'request');
  await f.change(member, manager, 'accept');
  const group = await f.groups.create(manager.actor, { title: 'Shared group', memberIds: [member.actor] });
  const deliveries = await watchDeliveries(f, manager);
  await f.send(invitee, manager, 'Held for the manager');
  assert.deepEqual(await deliveries(), [{ event_kind: 'request', item_id: invitee.actor }]);

  const [invite, revoked] = await overlap(
    f,
    lockGroup,
    () => f.groups.change(manager.actor, { groupId: group.id, action: 'invite', contactId: invitee.actor }),
    'lock',
    lockBot,
    () => f.revoke(manager),
    'lock',
  );
  assert.equal(invite.status, 'active');
  assert.equal(revoked.id, manager.id);
  const roster = await f.groups.members(invitee.actor, group.id);
  assert.equal(roster.managerId, member.actor);
  assert.deepEqual(new Set(roster.members.map(({ id }) => id)), new Set([member.actor, invitee.actor]));
  assert.deepEqual(await deliveries(), []);
});

test('Oracle resolves acceptance versus decline or cancel with one transition and one event', options, async (t) => {
  const f = await fixture(t);
  for (const action of ['decline', 'cancel']) {
    for (const acceptFirst of [true, false]) {
      const [from, to] = await f.humanParticipants();
      await f.send(from, to, 'Original message');
      const accept = () =>
        f.change(to, from, 'accept').catch((error) => {
          assert.equal(error.status, 404);
          return { status: 'missing' };
        });
      const discard = () => (action === 'decline' ? f.change(to, from, action) : f.change(from, to, action));
      const [winner, loser] = acceptFirst
        ? await overlap(f, updateFriend, accept, 'lock', lockFriend, discard)
        : await overlap(f, deleteFriend, discard, 'lock', lockFriend, accept);
      assert.deepEqual([winner.status, loser.status], acceptFirst ? ['friend', 'friend'] : ['none', 'missing']);
      assert.deepEqual(
        (await f.items(from, to)).map(({ body }) => body),
        acceptFirst ? ['Original message'] : [],
      );
      assert.deepEqual(
        await f.events(from, to),
        acceptFirst ? ['friend.accepted', 'friend.requested'] : ['friend.removed', 'friend.requested'],
      );
    }
  }
});

test(
  'Oracle keeps the new request and DM when a competing decline or cancel removes the old request',
  options,
  async (t) => {
    const f = await fixture(t);
    for (const action of ['decline', 'cancel']) {
      const [from, to] = await f.humanParticipants();
      await f.send(from, to, 'Previous request');
      const discard = () => (action === 'decline' ? f.change(to, from, action) : f.change(from, to, action));
      const [discarded, fresh] = await overlap(f, deleteFriend, discard, 'lock', lockFriend, () =>
        f.send(from, to, 'New request'),
      );
      assert.equal(discarded.status, 'none');
      assert.equal(fresh.held, true);
      assert.deepEqual(
        (await f.items(from, to)).map(({ body }) => body),
        ['New request'],
      );
      assert.equal((await f.link(to, from)).pending.messages, 1);
      assert.deepEqual(await f.events(from, to), ['friend.removed', 'friend.requested', 'friend.requested']);

      const [beforeDiscard, thenDiscarded] = await overlap(
        f,
        insertMessage,
        () => f.send(from, to, 'Also in the new request'),
        'lock',
        lockFriend,
        discard,
      );
      assert.equal(beforeDiscard.held, true);
      assert.equal(thenDiscarded.status, 'none');
      assert.deepEqual(await f.items(from, to), []);
      assert.equal(await f.link(to, from), undefined);
    }
  },
);

test('Oracle recovers the first request insert race and caps concurrent held DMs at three', options, async (t) => {
  const f = await fixture(t);
  const [from, to] = await f.humanParticipants();
  const originals = await overlap(
    f,
    insertFriend,
    () => f.send(from, to, 'First'),
    'run',
    insertFriend,
    () => f.send(from, to, 'Second'),
  );
  assert.ok(originals.every(({ held }) => held === true));
  assert.deepEqual(await f.events(from, to), ['friend.requested']);

  const [third, fourth] = await overlap(
    f,
    insertMessage,
    () => f.send(from, to, 'Third'),
    'lock',
    lockFriend,
    () => f.send(from, to, 'Fourth').catch((error) => error),
  );
  assert.equal(third.held, true);
  assert.equal(fourth.status, 429);
  assert.equal(fourth.code, 'friend_request_pending');
  assert.equal((await f.link(to, from)).pending.messages, 3);
  assert.deepEqual((await f.items(from, to)).map(({ body }) => body).sort(), ['First', 'Second', 'Third']);
});

test('Oracle retries of the same held DM remain idempotent when the third slot fills', options, async (t) => {
  const f = await fixture(t);
  const [from, to] = await f.participants();
  await f.send(from, to, 'First');
  await f.send(from, to, 'Second');
  const id = randomUUID();
  const send = () => f.messages.send(from.actor, { id, contactId: to.actor, body: 'Third' });
  const [original, replay] = await overlap(f, insertMessage, send, 'lock', lockContact, send);
  assert.equal(original.held, true);
  assert.deepEqual(replay, original);
  assert.equal((await f.link(to, from)).pending.messages, 3);
});

test('Oracle automatically accepts the first request insert race in the reverse direction', options, async (t) => {
  const f = await fixture(t);
  const [from, to] = await f.humanParticipants();
  const [first, reply] = await overlap(
    f,
    insertFriend,
    () => f.send(from, to, 'First'),
    'run',
    insertFriend,
    () => f.send(to, from, 'Reply'),
  );
  assert.equal(first.held, true);
  assert.equal(reply.held, undefined);
  assert.equal((await f.link(to, from)).status, 'friend');
  assert.deepEqual((await f.items(to, from)).map(({ body }) => body).sort(), ['First', 'Reply']);
  assert.deepEqual(await f.events(from, to), ['friend.accepted', 'friend.requested']);
});

test('Oracle rolls back the friendship, all held items, webhook queue and outbox together', options, async (t) => {
  const f = await fixture(t);
  const [from, to] = await f.participants();
  const deliveries = await watchDeliveries(f, to);
  const group = await f.groups.create(from.actor, { title: 'Group', memberIds: [to.actor] });
  const board = await f.boards.create(from.actor, { title: 'Private board' });
  await f.boards.change(from.actor, board.id, { contactId: to.actor }, true);
  const message = await f.send(from, to, 'Pending message');
  assert.deepEqual((await f.link(to, from)).pending, pending);

  f.observe(async (_sql, method, query, execute) => {
    const result = await execute();
    if (method === 'run' && /^INSERT INTO kd_event_outbox/i.test(query)) {
      throw new Error('test failure after recording acceptance');
    }
    return result;
  });
  try {
    await assert.rejects(f.change(to, from, 'accept'), /test failure after recording acceptance/);
  } finally {
    f.observe(undefined);
  }
  assert.deepEqual((await f.link(to, from)).pending, pending);
  assert.deepEqual(await f.items(to, from), []);
  assert.equal((await f.groups.members(from.actor, group.id)).members.find(({ id }) => id === to.actor).state, 'held');
  assert.deepEqual(
    (await f.boards.members(from.actor, board.id)).invited.map(({ id }) => id),
    [to.actor],
  );
  assert.deepEqual(await f.events(from, to), ['friend.requested']);
  assert.deepEqual(await deliveries(), [{ event_kind: 'request', item_id: from.actor }]);

  assert.equal((await f.change(to, from, 'accept')).status, 'friend');
  assert.equal((await f.items(to, from))[0].id, message.id);
  assert.ok((await f.boards.list(to.actor)).some(({ id }) => id === board.id));
  assert.equal((await f.groups.members(to.actor, group.id)).members.find(({ id }) => id === to.actor).state, 'active');
  assert.deepEqual(await f.events(from, to), ['friend.accepted', 'friend.requested']);
  assert.deepEqual(await deliveries(), [
    { event_kind: 'dm', item_id: message.id },
    { event_kind: 'request', item_id: from.actor },
  ]);
});
