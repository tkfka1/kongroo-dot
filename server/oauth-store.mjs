import { hashToken } from './token-crypto.mjs';

/**
 * hkaimcp's OAuthStore on the existing kd_oauth_* tables, so grants and clients made by the previous
 * (MCP SDK) OAuth code keep working without a data migration.
 *
 * @typedef {import('./sql-types.mjs').Database} Database
 * @typedef {import('./sql-types.mjs').SqlParams} SqlParams
 * @typedef {import('hkaimcp/oauth').OAuthStore} OAuthStore
 * @typedef {import('hkaimcp/oauth').OAuthClient} OAuthClient
 * @typedef {import('hkaimcp/oauth').PendingAuthorization} PendingAuthorization
 * @typedef {import('hkaimcp/oauth').Grant} Grant
 *
 * @typedef {object} ClientRow
 * @property {string} details
 *
 * @typedef {object} RequestRow
 * @property {string} id
 * @property {string} client_id
 * @property {string} redirect_uri
 * @property {string | null} state
 * @property {string} challenge
 * @property {string | null} bot_id
 * @property {string | null} code_hash
 * @property {string | null} resource_url
 * @property {string} expires_at
 *
 * @typedef {object} GrantRow
 * @property {string} id
 * @property {string} client_id
 * @property {string} bot_id
 * @property {string} redirect_host
 * @property {string | null} resource_url
 * @property {string} access_hash
 * @property {string} refresh_hash
 * @property {string} access_until
 * @property {string} refresh_until
 * @property {string} details
 */

const SCOPE = 'kongroo';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** @param {number} unix */
const iso = (unix) => new Date(unix * 1000).toISOString();
/** @param {string} value */
const unixOf = (value) => Math.floor(Date.parse(value) / 1000);

/**
 * @param {string} text
 * @returns {Record<string, unknown> | undefined}
 */
function parseDetails(text) {
  try {
    const value = /** @type {unknown} */ (JSON.parse(text));
    return value && typeof value === 'object' && !Array.isArray(value) ? /** @type {Record<string, unknown>} */ (value) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * hkaimcp labels a redirect in English; kongroo shows it in Korean.
 *
 * @param {string} label
 * @returns {string}
 */
function koreanLabel(label) {
  if (label === 'local app') return '이 컴퓨터의 앱';
  const app = /^(.+) app$/.exec(label);
  return app ? `${app[1]} 앱` : label;
}

/**
 * @param {ClientRow | undefined} row
 * @returns {OAuthClient | undefined}
 */
function toClient(row) {
  const details = row && parseDetails(row.details);
  if (!details || typeof details.client_id !== 'string' || !Array.isArray(details.redirect_uris)) return undefined;
  const plain = typeof details.client_secret === 'string' ? hashToken(details.client_secret) : null;
  const method = details.token_endpoint_auth_method;
  return {
    id: details.client_id,
    secretHash: typeof details.client_secret_hash === 'string' ? details.client_secret_hash : plain,
    name: typeof details.client_name === 'string' ? details.client_name : null,
    redirectUris: details.redirect_uris.filter((uri) => typeof uri === 'string'),
    // The MCP SDK registered clients as client_secret_post when they did not say.
    authMethod: method === 'none' || method === 'client_secret_basic' ? method : 'client_secret_post',
    scope: typeof details.scope === 'string' ? details.scope : null,
    issuedAt: Number(details.client_id_issued_at ?? 0),
    metadata: details,
  };
}

/**
 * @param {Database} db
 * @param {{ audience: string, acceptLegacy: boolean }} options
 *   `acceptLegacy`: rows saved before resource URLs were recorded (resource_url NULL) belong to this audience.
 * @returns {OAuthStore}
 */
export function createOracleOAuthStore(db, { audience, acceptLegacy }) {
  /** @param {string} column */
  const sameAudience = (column) => (acceptLegacy ? `(${column}=:audience OR ${column} IS NULL)` : `${column}=:audience`);

  /**
   * @param {RequestRow} row
   * @returns {PendingAuthorization}
   */
  const toPending = (row) => ({
    id: row.id,
    clientId: row.client_id,
    redirectUri: row.redirect_uri,
    state: row.state ?? null,
    codeChallenge: row.challenge,
    scopes: [SCOPE],
    resource: row.resource_url ?? audience,
    expiresAt: unixOf(row.expires_at),
    codeHash: row.code_hash ?? null,
    subject: row.bot_id ?? null,
    grantedScopes: row.code_hash ? [SCOPE] : null,
    extra: null,
  });

  /**
   * @param {GrantRow} row
   * @returns {Grant}
   */
  const toGrant = (row) => {
    const name = parseDetails(row.details)?.client_name;
    return {
      id: row.id,
      clientId: row.client_id,
      clientName: typeof name === 'string' ? name : null,
      redirectLabel: row.redirect_host,
      subject: row.bot_id,
      scopes: [SCOPE],
      resource: row.resource_url ?? audience,
      accessHash: row.access_hash,
      accessExpiresAt: unixOf(row.access_until),
      refreshHash: row.refresh_hash,
      refreshExpiresAt: unixOf(row.refresh_until),
      createdAt: 0,
      extra: null,
    };
  };

  /**
   * @param {string} where
   * @param {SqlParams} params
   * @returns {Promise<GrantRow[]>}
   */
  const grants = (where, params) =>
    db.transaction(async (sql) => /** @type {GrantRow[]} */ (/** @type {unknown} */ (await sql.all(
      `SELECT g.*, c.details FROM kd_oauth_grants g JOIN kd_oauth_clients c ON c.id=g.client_id
       WHERE ${where} AND ${sameAudience('g.resource_url')}`, { ...params, audience }))));

  return {
    async getClient(id) {
      if (!uuid.test(id)) return undefined;
      const [row] = /** @type {ClientRow[]} */ (/** @type {unknown} */ (await db.transaction((sql) =>
        sql.all('SELECT details FROM kd_oauth_clients WHERE id=:id', { id }))));
      return toClient(row);
    },
    async saveClient(client) {
      // The shape the MCP SDK stored, with the secret's hash instead of the secret.
      const body = JSON.stringify({
        ...client.metadata,
        client_id: client.id,
        client_id_issued_at: client.issuedAt,
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: client.authMethod,
        ...(client.name && { client_name: client.name }),
        ...(client.scope && { scope: client.scope }),
        ...(client.secretHash && { client_secret_hash: client.secretHash, client_secret_expires_at: 0 }),
      });
      await db.transaction((sql) => sql.run('INSERT INTO kd_oauth_clients (id,details) VALUES (:id,:body)', { id: client.id, body }));
    },

    async savePending(request) {
      await db.transaction((sql) => sql.run(`INSERT INTO kd_oauth_requests (id,client_id,redirect_uri,state,challenge,expires_at,resource_url)
        VALUES (:id,:clientId,:redirectUri,:state,:challenge,:expires,:audience)`, {
        id: request.id, clientId: request.clientId, redirectUri: request.redirectUri, state: request.state,
        challenge: request.codeChallenge, expires: iso(request.expiresAt), audience,
      }));
    },
    async getPending(id) {
      if (!uuid.test(id)) return undefined;
      const [row] = /** @type {RequestRow[]} */ (/** @type {unknown} */ (await db.transaction((sql) =>
        sql.all(`SELECT * FROM kd_oauth_requests WHERE id=:id AND ${sameAudience('resource_url')}`, { id, audience }))));
      return row && toPending(row);
    },
    async approvePending(id, approval) {
      return db.transaction(async (sql) => Boolean(await sql.run(`UPDATE kd_oauth_requests SET code_hash=:codeHash,
        bot_id=:subject,expires_at=:expires WHERE id=:id AND code_hash IS NULL AND ${sameAudience('resource_url')}`, {
        id, codeHash: approval.codeHash, subject: approval.subject, expires: iso(approval.expiresAt), audience,
      })));
    },
    async findCode(codeHash) {
      const [row] = /** @type {RequestRow[]} */ (/** @type {unknown} */ (await db.transaction((sql) => sql.all(
        `SELECT * FROM kd_oauth_requests WHERE code_hash=:codeHash AND ${sameAudience('resource_url')}`, { codeHash, audience }))));
      return row && toPending(row);
    },
    // Lock the row, then delete it: of two concurrent exchanges only one gets the request back.
    async consumeCode(codeHash) {
      return db.transaction(async (sql) => {
        const [row] = /** @type {RequestRow[]} */ (/** @type {unknown} */ (await sql.lock(
          `SELECT * FROM kd_oauth_requests WHERE code_hash=:codeHash AND ${sameAudience('resource_url')}`, { codeHash, audience })));
        if (!row) return undefined;
        const removed = await sql.run('DELETE FROM kd_oauth_requests WHERE id=:id AND code_hash=:codeHash', { id: row.id, codeHash });
        return removed ? toPending(row) : undefined;
      });
    },
    async deletePending(id) {
      await db.transaction((sql) => sql.run('DELETE FROM kd_oauth_requests WHERE id=:id', { id }));
    },

    async saveGrant(grant) {
      await db.transaction((sql) => sql.run(`INSERT INTO kd_oauth_grants
        (id,client_id,bot_id,redirect_host,access_hash,refresh_hash,access_until,refresh_until,resource_url)
        VALUES (:id,:clientId,:botId,:host,:accessHash,:refreshHash,:accessUntil,:refreshUntil,:audience)`, {
        id: grant.id, clientId: grant.clientId, botId: grant.subject, host: koreanLabel(grant.redirectLabel),
        accessHash: grant.accessHash, refreshHash: grant.refreshHash,
        accessUntil: iso(grant.accessExpiresAt), refreshUntil: iso(grant.refreshExpiresAt), audience,
      }));
    },
    async findGrantByAccess(accessHash) {
      const [row] = await grants('g.access_hash=:accessHash', { accessHash });
      return row && toGrant(row);
    },
    async findGrantByRefresh(refreshHash) {
      const [row] = await grants('g.refresh_hash=:refreshHash', { refreshHash });
      return row && toGrant(row);
    },
    async rotateRefresh(grantId, previous, next) {
      return db.transaction(async (sql) => Boolean(await sql.run(`UPDATE kd_oauth_grants SET access_hash=:accessHash,
        access_until=:accessUntil,refresh_hash=:refreshHash,refresh_until=:refreshUntil
        WHERE id=:id AND refresh_hash=:previous AND ${sameAudience('resource_url')}`, {
        id: grantId, previous, accessHash: next.accessHash, refreshHash: next.refreshHash,
        accessUntil: iso(next.accessExpiresAt), refreshUntil: iso(next.refreshExpiresAt), audience,
      })));
    },
    async listGrants(subject) {
      return (await grants('g.bot_id=:subject', { subject })).map(toGrant);
    },
    async deleteGrant(id) {
      await db.transaction((sql) => sql.run('DELETE FROM kd_oauth_grants WHERE id=:id', { id }));
    },
    // activity.mjs already removes expired requests and grants on its schedule.
    purge() {},
  };
}
