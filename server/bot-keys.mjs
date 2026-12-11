import { z } from 'zod';
import { isDuplicate } from './db.mjs';
import { ApiError } from './api-error.mjs';
import { botActor, logoUrl, namePattern, normalizeName } from './bot-identity.mjs';
import { checkedName, insertBot, nameHash, setPresetLogo } from './bot-key-creation.mjs';
import { presetField } from './presets.mjs';
import { bearerToken, botKeyPrefix, generateToken, hashToken } from './token-crypto.mjs';
export { botActor } from './bot-identity.mjs';

/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {import('./sql-types.mjs').Database} Database
 * @typedef {import('./bot-key-creation.mjs').CreatedBot} CreatedBot
 * @typedef {import('./bot-identity.mjs').BotActor} BotActor
 * @typedef {{ id: string, label: string }} BotLabelRow
 * @typedef {{ key_id: string }} NameOwnerRow
 * @typedef {{ label: string }} LabelRow
 * @typedef {{ id: string, label: string, handle: string, created_at: string,
 *   rotated_at: string | null, logo_at: string | null, wake_request: string | null, wake_polled_at: string | null, wake_provider?: string | null }} BotListRow
 * @typedef {{ id: string, name: string, handle: string }} BotProfileRow
 * @typedef {{ id: string, name: string, handle: string, logo_at: string | null }} ProfileRow
 * @typedef {{ logo: string, logo_type: string }} LogoRow
 * @typedef {{ id: string, owner_id: string, name: string, handle: string, logo_at: string | null }} IdentityRow
 * @typedef {object} BotSummary
 * @property {string} id
 * @property {string} label
 * @property {string} handle
 * @property {string} createdAt
 * @property {string} [rotatedAt]
 * @property {'all' | 'dm'} [notifyPending]
 * @property {string} [notifyScheduledAt]
 * @property {'muse'} [notifyBy] Meta Muse checks on a schedule instead of receiving webhooks.
 * @property {string} [logoUrl]
 */

const newKey = z.object({
  label: z.string().max(60).transform(normalizeName),
  preset: presetField.optional(),
});
export const profileUpdate = z
  .object({
    name: z
      .string()
      .max(60)
      .describe('New name for this bot. It becomes the @handle used in mentions. Omit to keep the current name.')
      .optional(),
    preset: presetField
      .describe('Preset logo id from list_bot_logo_presets. Omit to keep the current logo.')
      .optional(),
  })
  .refine((value) => value.name !== undefined || value.preset !== undefined, 'Pass a name, a preset logo, or both.');
const logoLimit = 48 * 1024;
/** @type {Map<string, (bytes: Buffer) => boolean>} */
const logoKinds = new Map([
  ['image/jpeg', (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff],
  ['image/png', (bytes) => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ['image/webp', (bytes) => bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'],
]);
export const botSearch = z.object({ q: z.string().trim().max(60).optional() });

/**
 * @param {Sql} sql
 * @param {string} id
 * @param {string} currentLabel
 * @param {string} label
 * @returns {Promise<void>}
 */
async function rename(sql, id, currentLabel, label) {
  const next = nameHash(label);
  const previous = nameHash(currentLabel);
  if (previous !== next) {
    await sql.run('UPDATE kd_bot_names SET name_hash = name_hash WHERE name_hash = :previous', { previous });
    const [owned] = /** @type {NameOwnerRow[]} */ (
      await sql.all('SELECT key_id FROM kd_bot_names WHERE name_hash = :previous', { previous })
    );
    if (owned?.key_id === id) {
      await sql.run('UPDATE kd_bot_names SET name_hash = :next WHERE name_hash = :previous AND key_id = :id', {
        next,
        previous,
        id,
      });
    } else {
      await sql.run('INSERT INTO kd_bot_names (name_hash, key_id) VALUES (:next, :id)', { next, id });
    }
  }
  await sql.run('UPDATE kd_bot_keys SET label = :label WHERE id = :id', { label, id });
  await sql.run('UPDATE kd_bot_profiles SET name = :label, handle = :label WHERE id = :id', { label, id });
}

// reserved holds the people's @handles, which bots cannot take.
/**
 * @param {Database} db
 * @param {ReadonlySet<string>} [reserved]
 */
export async function createBotKeys(db, reserved = new Set()) {
  function importLegacy() {
    return db.transaction((sql) =>
      sql.run(`INSERT INTO kd_bot_profiles (id,name,handle)
      SELECT k.id,k.label,'bot-' || k.id FROM kd_bot_keys k
      WHERE NOT EXISTS (SELECT 1 FROM kd_bot_profiles p WHERE p.id = k.id)`),
    );
  }
  try {
    await importLegacy();
  } catch (error) {
    if (!isDuplicate(error)) throw error;
    await importLegacy();
  }

  await db.transaction(async (sql) => {
    const unreserved = /** @type {BotLabelRow[]} */ (
      await sql.all(`SELECT k.id,k.label FROM kd_bot_keys k
      WHERE NOT EXISTS (SELECT 1 FROM kd_bot_names n WHERE n.key_id = k.id) ORDER BY k.created_at,k.id`)
    );
    for (const { id, label } of unreserved) {
      try {
        await sql.run(
          `INSERT INTO kd_bot_names (name_hash,key_id)
          SELECT :nameHash,id FROM kd_bot_keys WHERE id = :id`,
          { nameHash: nameHash(label), id },
        );
      } catch (error) {
        // Existing aliases can share one reservation until their keys are revoked.
        if (!isDuplicate(error)) throw error;
      }
    }
    const legacy = /** @type {BotLabelRow[]} */ (
      await sql.all(`SELECT k.id,k.label FROM kd_bot_keys k JOIN kd_bot_profiles p ON p.id=k.id
      WHERE p.handle = 'bot-' || k.id`)
    );
    for (const { id, label } of legacy) {
      const name = normalizeName(label);
      if (!namePattern.test(name) || Buffer.byteLength(name) > 64) continue;
      try {
        await sql.run('UPDATE kd_bot_profiles SET name=:name, handle=:name WHERE id=:id', { name, id });
        await sql.run('UPDATE kd_bot_keys SET label=:name WHERE id=:id', { name, id });
      } catch (error) {
        if (!isDuplicate(error)) throw error;
      }
    }
  });

  return {
    /**
     * @param {string} owner
     * @param {string} id
     * @returns {Promise<BotActor>}
     */
    owned(owner, id) {
      return db.transaction(async (sql) => {
        const [row] = /** @type {BotProfileRow[]} */ (
          await sql.all(
            `SELECT p.id,p.name,p.handle FROM kd_bot_keys k JOIN kd_bot_profiles p ON p.id = k.id
          WHERE k.owner_id = :owner AND k.id = :id`,
            { owner, id },
          )
        );
        if (!row) throw new ApiError(404, 'Bot unavailable');
        return botActor(row);
      });
    },
    /**
     * @param {string} owner
     * @returns {Promise<BotSummary[]>}
     */
    list(owner) {
      return db.transaction(async (sql) => {
        const rows = /** @type {BotListRow[]} */ (
          await sql.all(
            `SELECT k.id, k.label, p.handle, k.created_at, k.rotated_at, p.logo_at, p.wake_request, p.wake_polled_at, p.wake_provider FROM kd_bot_keys k
          JOIN kd_bot_profiles p ON p.id = k.id WHERE k.owner_id = :owner ORDER BY k.created_at DESC, k.id`,
            { owner },
          )
        );
        return rows.map(
          ({ id, label, handle, created_at, rotated_at, logo_at, wake_request, wake_polled_at, wake_provider }) => ({
            id,
            label,
            handle,
            createdAt: created_at,
            ...(rotated_at && { rotatedAt: rotated_at }),
            ...(wake_request && !wake_polled_at && { notifyPending: wake_request === 'all' ? 'all' : 'dm' }),
            ...(wake_polled_at && { notifyScheduledAt: wake_polled_at }),
            ...(wake_request && wake_provider === 'muse' && { notifyBy: 'muse' }),
            ...(logoUrl(id, logo_at) && { logoUrl: logoUrl(id, logo_at) }),
          }),
        );
      });
    },
    /**
     * @param {string} owner
     * @param {unknown} input
     * @returns {Promise<CreatedBot>}
     */
    async issue(owner, input) {
      const { label, preset } = newKey.parse(input);
      return db.transaction((sql) => insertBot(sql, { owner, label, preset, reserved }));
    },
    /**
     * @param {string} owner
     * @param {string} id
     * @param {unknown} input
     * @returns {Promise<BotActor>}
     */
    async setProfile(owner, id, input) {
      const parsed = profileUpdate.parse(input);
      const name = parsed.name === undefined ? undefined : checkedName(normalizeName(parsed.name), reserved);
      const at = new Date().toISOString();
      try {
        return await db.transaction(async (sql) => {
          // Lock the key before the name reservation, matching bot removal's global lock order.
          const [row] = /** @type {LabelRow[]} */ (
            await sql.lock('SELECT label FROM kd_bot_keys WHERE id = :id AND owner_id = :owner', { id, owner })
          );
          if (!row) throw new ApiError(404, 'Bot unavailable');
          if (name !== undefined) await rename(sql, id, row.label, name);
          if (parsed.preset) {
            const updated = await setPresetLogo(sql, id, parsed.preset, at);
            if (!updated) throw new ApiError(404, 'Bot unavailable');
          }
          const [profile] = /** @type {ProfileRow[]} */ (
            await sql.all('SELECT id,name,handle,logo_at FROM kd_bot_profiles WHERE id=:id', { id })
          );
          return botActor(profile);
        });
      } catch (error) {
        if (error instanceof ApiError || !isDuplicate(error)) throw error;
        throw new ApiError(409, 'Bot name already in use', 'bot_name_taken');
      }
    },
    // Replaces the key of an existing bot. The old key stops working at once; the bot keeps its name,
    // friends, conversations, boards, webhooks, and OAuth connections.
    /**
     * @param {string} owner
     * @param {string} id
     * @returns {Promise<{ id: string, token: string, rotatedAt: string }>}
     */
    rotate(owner, id) {
      const token = generateToken(botKeyPrefix);
      const rotatedAt = new Date().toISOString();
      return db.transaction(async (sql) => {
        const updated = await sql.run(
          'UPDATE kd_bot_keys SET key_hash = :digest, rotated_at = :rotatedAt WHERE id = :id AND owner_id = :owner',
          { id, owner, digest: hashToken(token), rotatedAt },
        );
        if (!updated) throw new ApiError(404, 'Bot key not found');
        return { id, token, rotatedAt };
      });
    },
    /**
     * @param {string} owner
     * @param {string} id
     * @param {Buffer} bytes
     * @param {string} type
     * @returns {Promise<{ id: string, logoUrl: string | undefined }>}
     */
    setLogo(owner, id, bytes, type) {
      const check = logoKinds.get(String(type).split(';')[0].trim());
      if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes.length > logoLimit || !check?.(bytes)) {
        throw new ApiError(400, 'Logo must be a JPEG, PNG, or WebP image up to 48 KiB', 'invalid_logo');
      }
      const at = new Date().toISOString();
      return db.transaction(async (sql) => {
        const updated = await sql.run(
          `UPDATE kd_bot_profiles SET logo=:logo, logo_type=:type, logo_at=:at
          WHERE id=:id AND EXISTS (SELECT 1 FROM kd_bot_keys k WHERE k.id=:id AND k.owner_id=:owner)`,
          { id, owner, logo: bytes.toString('base64'), type: String(type).split(';')[0].trim(), at },
        );
        if (!updated) throw new ApiError(404, 'Bot unavailable');
        return { id, logoUrl: logoUrl(id, at) };
      });
    },
    /**
     * @param {string} owner
     * @param {string} id
     * @returns {Promise<{ id: string }>}
     */
    clearLogo(owner, id) {
      return db.transaction(async (sql) => {
        const updated = await sql.run(
          `UPDATE kd_bot_profiles SET logo=NULL, logo_type=NULL, logo_at=NULL
          WHERE id=:id AND EXISTS (SELECT 1 FROM kd_bot_keys k WHERE k.id=:id AND k.owner_id=:owner)`,
          { id, owner },
        );
        if (!updated) throw new ApiError(404, 'Bot unavailable');
        return { id };
      });
    },
    /**
     * @param {string} id
     * @returns {Promise<{ type: string, bytes: Buffer }>}
     */
    logo(id) {
      return db.transaction(async (sql) => {
        const [row] = /** @type {LogoRow[]} */ (
          await sql.all('SELECT logo, logo_type FROM kd_bot_profiles WHERE id=:id AND logo IS NOT NULL', { id })
        );
        if (!row?.logo) throw new ApiError(404, 'Logo unavailable');
        return { type: row.logo_type, bytes: Buffer.from(row.logo, 'base64') };
      });
    },
    /**
     * @param {string | undefined} authorization
     * @returns {Promise<{ owner: string, botId: string, actor: BotActor } | undefined>}
     */
    async identityOf(authorization) {
      const token = bearerToken(authorization, botKeyPrefix);
      if (!token) return;
      return db.transaction(async (sql) => {
        const [row] = /** @type {IdentityRow[]} */ (
          await sql.all(
            `SELECT k.id,k.owner_id,p.name,p.handle,p.logo_at FROM kd_bot_keys k
          JOIN kd_bot_profiles p ON p.id = k.id WHERE k.key_hash = :digest`,
            { digest: hashToken(token) },
          )
        );
        return row && { owner: row.owner_id, botId: row.id, actor: botActor(row) };
      });
    },
  };
}
