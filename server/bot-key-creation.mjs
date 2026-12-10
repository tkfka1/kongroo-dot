import { createHash, randomUUID } from 'node:crypto';
import { isDuplicate } from './db.mjs';
import { ApiError } from './api-error.mjs';
import { logoUrl, namePattern } from './bot-identity.mjs';
import { presetLogo } from './presets.mjs';
import { botKeyPrefix, generateToken, hashToken } from './token-crypto.mjs';

/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {object} CreatedBot
 * @property {string} id
 * @property {string} label
 * @property {string} handle
 * @property {string} token
 * @property {string} createdAt
 * @property {string} [logoUrl]
 */

/**
 * @param {string} label
 * @returns {string}
 */
export function nameHash(label) {
  return createHash('sha256').update(label.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()).digest('hex');
}

/**
 * @param {string} label
 * @param {ReadonlySet<string>} reserved
 * @returns {string}
 */
export function checkedName(label, reserved) {
  if (!namePattern.test(label) || Buffer.byteLength(label) > 64) throw new ApiError(400, 'Invalid bot name', 'invalid_bot_name');
  if (reserved.has(label)) throw new ApiError(409, 'Bot name already in use', 'bot_name_taken');
  return label;
}

/**
 * Creates a bot inside the caller's transaction. The caller must pass a validated, normalized label.
 *
 * @param {Sql} sql
 * @param {{ owner: string; label: string; preset?: string | undefined; reserved: ReadonlySet<string> }} input
 * @returns {Promise<CreatedBot>}
 */
export async function insertBot(sql, { owner, label, preset, reserved }) {
  checkedName(label, reserved);
  const token = generateToken(botKeyPrefix);
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  try {
    await sql.run('INSERT INTO kd_bot_keys (id,owner_id,label,key_hash,created_at) VALUES (:id,:owner,:label,:digest,:created)',
      { id, owner, label, digest: hashToken(token), created: createdAt });
    await sql.run('INSERT INTO kd_bot_names (name_hash,key_id) VALUES (:nameHash,:id)', { nameHash: nameHash(label), id });
    await sql.run('INSERT INTO kd_bot_profiles (id,name,handle) VALUES (:id,:name,:handle)',
      { id, name: label, handle: label });
    if (preset) await setPresetLogo(sql, id, preset, createdAt);
  } catch (error) {
    if (isDuplicate(error)) throw new ApiError(409, 'Bot name already in use', 'bot_name_taken');
    throw error;
  }
  return { id, label, createdAt, handle: label, token, ...(preset ? { logoUrl: logoUrl(id, createdAt) } : {}) };
}

/**
 * @param {Sql} sql
 * @param {string} id
 * @param {string} preset
 * @param {string} at
 * @returns {number | Promise<number>}
 */
export function setPresetLogo(sql, id, preset, at) {
  const logo = presetLogo(preset);
  return sql.run('UPDATE kd_bot_profiles SET logo=:logo, logo_type=:type, logo_at=:at WHERE id=:id',
    { id, logo: logo.bytes.toString('base64'), type: logo.type, at });
}
