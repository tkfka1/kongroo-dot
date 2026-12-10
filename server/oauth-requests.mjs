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
  const [row] = /** @type {OAuthRequestRow[]} */ (await sql.all(`SELECT expires_at,redirect_uri,state FROM kd_oauth_requests
    WHERE id=:id AND ${pendingPredicate}`, { id, time: oauthTime() }));
  if (!row) throw authorizationRequestExpired();
  return row;
}
