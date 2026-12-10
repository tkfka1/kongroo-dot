import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { accountId } from './actors.mjs';

export const releaseProbePath = '/mcp?release-check=webhook';

const probeIdentity = z.object({
  owner: accountId,
  email: z.email().transform((email) => email.toLowerCase()),
  handle: z.string().min(1),
});

export function releaseProbeFrom(value) {
  if (!value) return undefined;
  try {
    return probeIdentity.parse(JSON.parse(value));
  } catch {
    throw new Error('Invalid KONGROO_RELEASE_PROBE configuration');
  }
}

export function grokWebhookDigest(secret, timestamp, body) {
  return createHmac('sha256', secret).update(timestamp + '.').update(body).digest();
}

export async function acceptsReleaseWebhook(db, releaseProbe, destination, body, signature, messageId) {
  const signed = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(signature ?? '');
  if (!signed || !Buffer.isBuffer(body) || Math.abs(Date.now() / 1000 - Number(signed[1])) > 60) return false;
  let event;
  try { event = JSON.parse(body.toString('utf8')); } catch { return false; }
  const bot = typeof event?.botId === 'string' && /^bot:([0-9a-f-]{36})$/.exec(event.botId)?.[1];
  if (!bot || event.type !== 'test' || event.botHandle !== releaseProbe.handle ||
    typeof event.id !== 'string' || event.id !== messageId) return false;

  const [target] = await db.transaction((sql) => sql.all(`
    SELECT t.url,t.secret,r.url AS replacement_url,r.secret AS replacement_secret
    FROM kd_wake_targets t JOIN kd_bot_keys k ON k.id=t.bot_id
    JOIN kd_people u ON u.id=k.owner_id JOIN kd_bot_profiles p ON p.id=t.bot_id
    LEFT JOIN kd_grok_webhook_replacements r ON r.target_id=t.id
    WHERE t.id=:target AND t.signing_mode='grok-hmac'
      AND k.owner_id=:owner AND u.email=:email AND p.handle=:handle`,
  { target: 'grok:' + bot, owner: releaseProbe.owner, email: releaseProbe.email, handle: releaseProbe.handle }));
  if (!target) return false;
  const supplied = Buffer.from(signed[2], 'hex');
  return [[target.url, target.secret], [target.replacement_url, target.replacement_secret]]
    .some(([url, secret]) => url === destination && secret &&
      timingSafeEqual(supplied, grokWebhookDigest(secret, signed[1], body)));
}
