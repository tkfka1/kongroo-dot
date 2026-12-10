import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { hostname } from 'node:os';

// Activity events tell browsers, webhook dispatch, and other services that something changed.
// They carry IDs and audiences only, never message text, so held content stays private.
// An event is written to kd_event_outbox in the same transaction as the change it describes,
// then relayed to the bus. Relaying is at least once, so consumers dedupe by event id.
const nudge = new EventEmitter().setMaxListeners(0);

export function recordEvent(sql, { type, key, audience, data = {} }) {
  const created = new Date().toISOString();
  const event = { id: randomUUID(), type, at: created, audience: [...new Set(audience)], data };
  // Relay as soon as the change is committed instead of waiting for the next timer tick.
  sql.afterCommit?.(() => nudge.emit('committed'));
  return sql.run('INSERT INTO kd_event_outbox (id,event_key,body,created_at) VALUES (:id,:key,:body,:created)',
    { id: event.id, key, body: JSON.stringify(event), created });
}

export const pairKey = (prefix, first, second) => `${prefix}:${[first, second].sort().join('|')}`;

// In-process bus for local runs and tests. Every subscriber gets every event.
function localBus() {
  const emitter = new EventEmitter();
  return {
    kind: 'local',
    async publish(messages) {
      for (const { value } of messages) emitter.emit('event', JSON.parse(value));
    },
    subscribe(handler) { emitter.on('event', handler); },
    work(handler) { emitter.on('event', handler); },
    async close() { emitter.removeAllListeners(); },
  };
}

// Kafka bus. Each pod reads every event for its own browsers (group kongroo-dot.live.<pod>, from now on),
// and the pods share group kongroo-dot.webhooks so one of them dispatches webhooks for each event.
async function kafkaBus(env, log) {
  const { Consumer, Producer, stringDeserializers, stringSerializers } = await import('@platformatic/kafka');
  const topic = env.KONGROO_KAFKA_TOPIC || 'kongroo-dot.events';
  const common = {
    clientId: 'kongroo-dot', bootstrapBrokers: env.KONGROO_KAFKA_BROKERS.split(',').map((broker) => broker.trim()),
    sasl: { mechanism: 'SCRAM-SHA-512', username: env.KONGROO_KAFKA_USERNAME, password: env.KONGROO_KAFKA_PASSWORD },
  };
  const producer = new Producer({ ...common, serializers: stringSerializers });
  const consumers = [];
  let closed = false;

  function consume(groupId, options, handler) {
    let consumer;
    async function start() {
      if (closed) return;
      try {
        consumer = new Consumer({ ...common, groupId, deserializers: stringDeserializers });
        consumers.push(consumer);
        const stream = await consumer.consume({ topics: [topic], ...options });
        stream.on('data', (message) => {
          try { handler(JSON.parse(message.value)); } catch { /* Ignore events this version cannot read. */ }
        });
        stream.on('error', (error) => restart(error));
      } catch (error) {
        restart(error);
      }
    }
    function restart(error) {
      if (closed) return;
      log('Kafka consumer stopped', groupId, error?.code || error?.name);
      const current = consumer;
      consumer = undefined;
      void current?.close(true).catch(() => {});
      setTimeout(() => void start(), 5000).unref();
    }
    void start();
  }

  return {
    kind: 'kafka',
    async publish(messages) {
      await producer.send({ messages: messages.map(({ key, value }) => ({ topic, key, value })) });
    },
    subscribe(handler) {
      consume(`kongroo-dot.live.${hostname()}`, { mode: 'latest', autocommit: false }, handler);
    },
    work(handler) {
      consume('kongroo-dot.webhooks', { mode: 'committed', fallbackMode: 'latest', autocommit: true }, handler);
    },
    async close() {
      closed = true;
      await Promise.allSettled([producer.close(), ...consumers.map((consumer) => consumer.close(true))]);
    },
  };
}

export async function createEvents(db, env, log = (...args) => console.error(...args)) {
  const bus = env.KONGROO_KAFKA_BROKERS ? await kafkaBus(env, log) : localBus();
  let inFlight;
  let again = false;
  let lastRun = 0;

  async function relayOnce() {
    const rows = await db.transaction((sql) => sql.all(`SELECT id,event_key,body FROM kd_event_outbox ORDER BY created_at,id${sql.limit(100)}`));
    if (!rows.length) return 0;
    await bus.publish(rows.map((row) => ({ key: row.event_key, value: row.body })));
    await db.transaction((sql) => sql.run(`DELETE FROM kd_event_outbox WHERE id IN (${rows.map((_, index) => ':e' + index).join(',')})`,
      Object.fromEntries(rows.map(({ id }, index) => ['e' + index, id]))));
    return rows.length;
  }

  // Publishes everything waiting in the outbox. Concurrent calls share one pass and schedule another.
  function relay() {
    if (inFlight) {
      again = true;
      return inFlight;
    }
    lastRun = Date.now();
    inFlight = (async () => {
      while (await relayOnce() === 100);
    })().catch((error) => log('Event relay failed', error.code || error.name)).finally(() => {
      inFlight = undefined;
      if (again) {
        again = false;
        void relay();
      }
    });
    return inFlight;
  }

  // Committed events are relayed right away. The timer picks up anything written by another process.
  const onCommitted = () => void relay();
  nudge.on('committed', onCommitted);
  const timer = setInterval(() => {
    if (Date.now() - lastRun > 3000) void relay();
  }, 1000);
  timer.unref();

  return {
    kind: bus.kind,
    relay,
    subscribe: (handler) => bus.subscribe(handler),
    work: (handler) => bus.work(handler),
    async close() {
      clearInterval(timer);
      nudge.off('committed', onCommitted);
      await inFlight;
      await bus.close();
    },
  };
}

// Browsers subscribe with Server-Sent Events and refresh whatever an event touches.
// load(event) may add details for the event's audience, such as the new message, so an open
// conversation can show it without another request. It only runs when someone here is listening.
export function createLiveStreams(load = async () => undefined) {
  const streams = new Map();
  return {
    open(actor, res) {
      res.status(200).set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
      res.flushHeaders();
      res.write('retry: 5000\n\n');
      if (!streams.has(actor)) streams.set(actor, new Set());
      streams.get(actor).add(res);
      const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000);
      heartbeat.unref();
      res.on('close', () => {
        clearInterval(heartbeat);
        streams.get(actor)?.delete(res);
        if (!streams.get(actor)?.size) streams.delete(actor);
      });
    },
    async deliver(event) {
      const listeners = (event.audience ?? []).flatMap((actor) => [...streams.get(actor) ?? []]);
      if (!listeners.length) return;
      const details = await load(event).catch(() => undefined);
      const payload = `event: activity\ndata: ${JSON.stringify({ id: event.id, type: event.type, data: event.data, ...details })}\n\n`;
      for (const res of listeners) if (!res.writableEnded) res.write(payload);
    },
    end() {
      for (const set of streams.values()) for (const res of set) res.end();
      streams.clear();
    },
  };
}
