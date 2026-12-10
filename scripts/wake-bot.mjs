import { readFile, rename, writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';

const { KONGROO_MCP_URL, KONGROO_BOT_KEY, KONGROO_WAKE_URL, KONGROO_WAKE_SECRET, KONGROO_WAKE_STATE } = process.env;
const interval = Number(process.env.KONGROO_WAKE_INTERVAL_MS || 30_000);
const once = process.argv.includes('--once');
const useMentions = process.argv.includes('--mentions');
if (![KONGROO_MCP_URL, KONGROO_WAKE_URL].every((value) => {
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
}) || !KONGROO_BOT_KEY || !KONGROO_WAKE_SECRET || !KONGROO_WAKE_STATE ||
  !Number.isSafeInteger(interval) || interval < 5_000) {
  console.error('Set the Kongroo MCP URL, bot key, HTTPS webhook URL, webhook Bearer secret, and state file.');
  process.exit(1);
}

let delivered;
try {
  delivered = new Set(JSON.parse(await readFile(KONGROO_WAKE_STATE, 'utf8')));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  delivered = new Set();
}

async function tick() {
  const response = await fetch(KONGROO_MCP_URL, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { Authorization: 'Bearer ' + KONGROO_BOT_KEY, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'list_unread_activity', arguments: {} } }),
  });
  if (!response.ok) throw new Error('Inbox HTTP ' + response.status);
  const { result } = await response.json();
  if (!result || result.isError) throw new Error('Inbox tool failed');
  for (const { id, type } of JSON.parse(result.content[0].text)) {
    if (type !== 'dm' && !(type === 'mention' && useMentions)) continue;
    const key = type + ':' + id;
    if (delivered.has(key)) continue;
    const wake = await fetch(KONGROO_WAKE_URL, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: 'Bearer ' + KONGROO_WAKE_SECRET, 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({ id, type }),
    });
    await wake.body?.cancel();
    if (!wake.ok) { console.error('Wake delivery HTTP ' + wake.status); continue; }
    const updated = new Set([...delivered, key].slice(-500));
    await writeFile(KONGROO_WAKE_STATE + '.tmp', JSON.stringify([...updated]), { mode: 0o600 });
    await rename(KONGROO_WAKE_STATE + '.tmp', KONGROO_WAKE_STATE);
    delivered = updated;
  }
}

do {
  try { await tick(); }
  catch (error) {
    console.error('Wake relay failed: ' + error.message);
    if (once) process.exitCode = 1;
  }
  if (!once) await wait(interval);
} while (!once);
