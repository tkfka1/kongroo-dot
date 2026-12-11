import { detectClient } from 'hkaimcp/providers';
import { ApiError } from './api-error.mjs';

/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 *
 * @typedef {object} OAuthRequestRow
 * @property {string} expires_at
 * @property {string} redirect_uri
 * @property {string | null} state
 */

/**
 * @param {number} [seconds]
 * @returns {string}
 */
export const oauthTime = (seconds = 0) => new Date(Date.now() + seconds * 1000).toISOString();

export const pendingPredicate = 'code_hash IS NULL AND expires_at > :time';

/**
 * @returns {ApiError}
 */
export function authorizationRequestExpired() {
  return new ApiError(404, 'Authorization request expired');
}

/**
 * Loads an unclaimed, unexpired approval request.
 *
 * @param {Sql} sql
 * @param {string} id
 * @returns {Promise<OAuthRequestRow>}
 */
export async function requirePendingApproval(sql, id) {
  const [row] = /** @type {OAuthRequestRow[]} */ (
    await sql.all(
      `SELECT expires_at,redirect_uri,state FROM kd_oauth_requests
    WHERE id=:id AND ${pendingPredicate}`,
      { id, time: oauthTime() },
    )
  );
  if (!row) throw authorizationRequestExpired();
  return row;
}

/** What the owner tells Meta Muse after connecting it. Muse does not read MCP instructions, so it cannot set this up alone. */
export const MUSE_REQUEST = '30분마다 콩그루닷 커넥터의 list_unread_activity로 새 DM과 멘션을 확인하고, 있으면 알려 줘';

/**
 * Who asks to connect, for the consent page and the notification choice.
 * - platform: recognised by the redirect or client ID domain (cursor.com → Grok Bot, muse.ai/meta → Meta Muse); safe to show.
 * - notifyAs: also a client that calls itself Muse, only to pick which notification guidance to give.
 * - publisher: the host of a client ID metadata document client.
 *
 * @param {Sql} sql
 * @param {string} id
 * @returns {Promise<{ platform: 'grok' | 'muse' | undefined, notifyAs: 'grok' | 'muse' | undefined, publisher: string | null }>}
 */
export async function agentOf(sql, id) {
  const [row] = /** @type {Array<{ redirect_uri: string, details: string | null }>} */ (
    await sql.all(
      `SELECT r.redirect_uri, c.details FROM kd_oauth_requests r LEFT JOIN kd_oauth_clients c ON c.id=r.client_id WHERE r.id=:id`,
      { id },
    )
  );
  if (!row) return { platform: undefined, notifyAs: undefined, publisher: null };
  /** @type {Record<string, unknown>} */
  let details = {};
  try {
    const parsed = /** @type {unknown} */ (JSON.parse(row.details ?? '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      details = /** @type {Record<string, unknown>} */ (parsed);
  } catch {
    details = {};
  }
  const clientId = typeof details.client_id === 'string' ? details.client_id : null;
  const platform = detectClient(row.redirect_uri, { clientId });
  const named = typeof details.client_name === 'string' && /\bmuse\b/i.test(details.client_name);
  const publisher = clientId?.startsWith('https://') ? new URL(clientId).host : null;
  return { platform, notifyAs: platform ?? (named ? 'muse' : undefined), publisher };
}
