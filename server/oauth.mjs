import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import { createOAuthServer } from 'hkaimcp/oauth';
import { z } from 'zod';
import { ApiError } from './api-error.mjs';
import { botActor, logoUrl } from './bot-identity.mjs';
import { consentPage, keyPage } from './consent-page.mjs';
import { createOAuthApproval } from './oauth-approval.mjs';
import { createOracleOAuthStore } from './oauth-store.mjs';
import { agentOf, oauthTime, requirePendingApproval } from './oauth-requests.mjs';
import { botLogoPresets, presetField } from './presets.mjs';
import { accessTokenPrefix, randomBytesBase64Url, tokenBodyPattern } from './token-crypto.mjs';

/**
 * @typedef {import('./sql-types.mjs').Database} Database
 * @typedef {import('@modelcontextprotocol/sdk/server/auth/provider.js').OAuthServerProvider} OAuthServerProvider
 * @typedef {import('@modelcontextprotocol/sdk/shared/auth.js').OAuthClientInformationFull} OAuthClientInformationFull
 * @typedef {import('@modelcontextprotocol/sdk/shared/auth.js').OAuthTokens} OAuthTokens
 * @typedef {import('@modelcontextprotocol/sdk/server/auth/types.js').AuthInfo} AuthInfo
 *
 * @typedef {object} AccessRow
 * @property {string} id
 * @property {string} name
 * @property {string} handle
 * @property {string | null} logo_at
 * @property {string} owner_id
 * @property {string} client_id
 * @property {string} access_until
 * @property {string} grant_id
 *
 * @typedef {object} BotRow
 * @property {string} id
 * @property {string} handle
 * @property {string | null} logo_at
 *
 * @typedef {object} ClientRow
 * @property {string} details
 *
 * @typedef {object} RequestRow
 * @property {string} challenge
 * @property {string} bot_id
 * @property {string} redirect_uri
 *
 * @typedef {object} GrantRow
 * @property {string} id
 * @property {string} redirect_host
 *
 * @typedef {object} TokenData
 * @property {string} accessHash
 * @property {string} refreshHash
 * @property {string} accessUntil
 * @property {string} refreshUntil
 */

const scope = 'kongroo';
const accessSeconds = 3600;
const refreshSeconds = 30 * 24 * 3600;
const uuid = z.uuid();
/**
 * @param {string} first
 * @param {string} second
 * @returns {boolean}
 */
const constantEqual = (first, second) =>
  first.length === second.length && timingSafeEqual(Buffer.from(first), Buffer.from(second));

// Redirect URIs follow RFC 8252: HTTPS for web clients, loopback HTTP for local tools such as CLIs, and a
// private-use scheme such as cursor:// for installed apps. PKCE is required for every client.
const loopbackHosts = new Set(['127.0.0.1', '[::1]', 'localhost']);
const blockedSchemes = new Set([
  'http:',
  'javascript:',
  'data:',
  'file:',
  'blob:',
  'about:',
  'vbscript:',
  'filesystem:',
  'view-source:',
  'ws:',
  'wss:',
  'ftp:',
  'intent:',
  'chrome:',
  'mailto:',
  'tel:',
  'sms:',
]);
/**
 * @param {URL} url
 * @returns {'web' | 'loopback' | 'app' | undefined}
 */
export function redirectKind(url) {
  if (url.protocol === 'https:') return 'web';
  if (url.protocol === 'http:' && loopbackHosts.has(url.hostname)) return 'loopback';
  if (/^[a-z][a-z0-9+.-]{1,40}:$/.test(url.protocol) && !blockedSchemes.has(url.protocol)) return 'app';
}
// What the person sees as the destination, and what is stored with the grant.
/**
 * @param {URL} url
 * @returns {string}
 */
export function redirectLabel(url) {
  const kind = redirectKind(url);
  if (kind === 'loopback') return '이 컴퓨터의 앱';
  if (kind === 'app') return url.protocol.slice(0, -1) + ' 앱';
  return url.hostname;
}

export const oauthPaths = new Set([
  '/authorize',
  '/token',
  '/register',
  '/revoke',
  '/.well-known/oauth-protected-resource',
  '/.well-known/openid-configuration',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
]);

/**
 * @param {Database} db
 * @param {string} webOrigin
 * @param {string} mcpUrl
 * @param {string} [legacyMcpUrl]
 * @param {ReadonlySet<string>} [reserved]
 * @param {{ clientDocuments?: Exclude<import('hkaimcp/oauth').OAuthServerOptions['clientIdMetadataDocuments'], boolean | undefined> }} [options]
 *   `clientDocuments`: for tests, how client ID metadata documents are fetched.
 */
export function createOAuth(
  db,
  webOrigin,
  mcpUrl,
  legacyMcpUrl = mcpUrl,
  reserved = /** @type {ReadonlySet<string>} */ (new Set()),
  {
    clientDocuments,
  } = /** @type {{ clientDocuments?: Exclude<import('hkaimcp/oauth').OAuthServerOptions['clientIdMetadataDocuments'], boolean | undefined> }} */ ({}),
) {
  const resourceUrl = new URL(mcpUrl);
  const secure = webOrigin.startsWith('https:');
  const cookieName = secure ? '__Host-kd-oauth' : 'kd-oauth-local';
  /** @type {import('express').CookieOptions} */
  const cookieOptions = { path: '/', httpOnly: true, sameSite: 'strict', secure };
  const approval = createOAuthApproval(db, reserved);

  // The authorization server (metadata, registration, authorize, token, revoke, rate limits) is hkaimcp's, on the
  // existing kd_oauth_* tables and with the existing token format, so connected bots keep their tokens.
  const server = createOAuthServer({
    issuer: resourceUrl.origin,
    resource: mcpUrl,
    consentUrl: webOrigin + '/oauth/consent',
    scopes: { [scope]: '콩그루닷' },
    resourceName: '콩그루닷',
    store: createOracleOAuthStore(db, { audience: mcpUrl, acceptLegacy: mcpUrl === legacyMcpUrl }),
    tokenFormats: { access: accessTokenPrefix, refresh: 'kr_', code: 'kc_', clientSecret: 'ks_' },
    blockedRedirectOrigins: [webOrigin],
    // The MCP SDK router accepted only these, and registered clients as client_secret_post by default.
    authMethods: ['none', 'client_secret_post'],
    accessTokenTtlSec: accessSeconds,
    refreshTokenTtlSec: refreshSeconds,
    // Clients named by an HTTPS URL (OAuth Client ID Metadata Documents, MCP 2025-11-25) sign in without registering.
    clientIdMetadataDocuments: clientDocuments ?? true,
  });

  /**
   * Express adapter: hand the request to hkaimcp as a Web Request. req.ip is the visitor (see index.mjs).
   *
   * @type {import('express').RequestHandler}
   */
  const router = async (req, res, next) => {
    // Only OAuth endpoints are ours; leave every other request (and its body) to the next handler.
    if (!server.paths.includes(req.path)) return next();
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (
          value === undefined ||
          ['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive'].includes(name)
        )
          continue;
        headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      }
      /** @type {Buffer | undefined} */
      let body;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        /** @type {Buffer[]} */
        const chunks = [];
        let size = 0;
        for await (const chunk of /** @type {AsyncIterable<Buffer>} */ (req)) {
          size += chunk.length;
          if (size > 64 * 1024)
            return void res
              .status(413)
              .json({ error: 'invalid_request', error_description: 'Request body is too large' });
          chunks.push(chunk);
        }
        body = Buffer.concat(chunks);
      }
      const request = new Request(new URL(req.originalUrl, resourceUrl.origin), {
        method: req.method,
        headers,
        ...(body && { body: new Uint8Array(body) }),
      });
      const response = await server.handle(request, req.ip ? { clientAddress: req.ip } : {});
      if (!response) return next();
      res.status(response.status);
      response.headers.forEach((value, name) => res.setHeader(name, value));
      res.send(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      next(error);
    }
  };

  const consent = express.Router();
  const consentState = z.object({
    mode: z.enum(['existing', 'new']).optional(),
    error: z
      .string()
      .regex(/^[a-z_]{1,40}$/)
      .optional(),
    name: z.string().max(30).optional(),
  });
  consent.get('/', async (req, res) => {
    const id = uuid.parse(req.query.request);
    const { entry, bots, agent } = await db.transaction(async (sql) => {
      const entry = await requirePendingApproval(sql, id);
      const agent = await agentOf(sql, id);
      const bots = /** @type {BotRow[]} */ (
        await sql.all(
          `SELECT k.id,p.handle,p.logo_at FROM kd_bot_keys k JOIN kd_bot_profiles p ON p.id=k.id
        WHERE k.owner_id=:owner ORDER BY p.handle`,
          { owner: memberOf(req).id },
        )
      );
      return { entry, bots, agent };
    });
    const nonce = randomBytesBase64Url();
    res.cookie(cookieName, nonce, { ...cookieOptions, maxAge: 600_000 });
    res.set(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'",
    );
    // With no-referrer, browsers send Origin: null on form posts, and the approval below requires this page's origin.
    res.set('Referrer-Policy', 'same-origin');
    // A failed approval comes back here with what to show.
    const state = consentState.safeParse(req.query).data ?? {};
    res.type('html').send(
      consentPage({
        client: agent.platform === 'muse' ? 'Meta Muse' : redirectLabel(new URL(entry.redirect_uri)),
        presets: botLogoPresets,
        request: id,
        nonce,
        state,
        muse: agent.notifyAs === 'muse',
        publisher: agent.publisher,
        bots: bots.map((bot) => ({ id: bot.id, handle: bot.handle, logoUrl: logoUrl(bot.id, bot.logo_at) })),
      }),
    );
  });
  consent.post('/', express.urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
    const parsed = z
      .object({
        request: uuid,
        nonce: z.string().regex(tokenBodyPattern),
        bot: z.union([uuid, z.literal('new')]),
        name: z.string().max(60).optional(),
        preset: z.string().max(32).optional(),
        notify: z.literal('on').optional(),
        mentions: z.literal('on').optional(),
      })
      .parse(/** @type {unknown} */ (req.body));
    const preset = parsed.preset ? presetField.parse(parsed.preset) : undefined;
    // Check Origin before any request-state lookup, so cross-origin posts never reach the database.
    if (req.get('Origin') !== webOrigin) throw new ApiError(403, 'Invalid authorization approval');
    const cookie = (req.get('Cookie') || '')
      .split(/;\s*/)
      .find((item) => item.startsWith(cookieName + '='))
      ?.slice(cookieName.length + 1);
    const cookieValid = Boolean(cookie && tokenBodyPattern.test(cookie) && constantEqual(cookie, parsed.nonce));
    if (!cookieValid) {
      // A browser drops the approval cookie after expiry or clearing, so distinguish that from a live form.
      await db.transaction((sql) => requirePendingApproval(sql, parsed.request));
      throw new ApiError(403, 'Invalid authorization approval');
    }
    // Send the person back to the form with a message, instead of an error document, for mistakes they can fix.
    /** @param {string} code */
    const retry = (code) => {
      const query = new URLSearchParams({
        request: parsed.request,
        mode: parsed.bot === 'new' ? 'new' : 'existing',
        error: code,
      });
      if (parsed.bot === 'new' && parsed.name) query.set('name', parsed.name.slice(0, 30));
      return res.redirect(303, '/oauth/consent?' + query.toString());
    };
    let approved;
    try {
      approved = await approval.approve(memberOf(req).id, {
        request: parsed.request,
        bot: parsed.bot,
        name: parsed.name,
        preset,
        notify: parsed.notify,
        mentions: parsed.mentions,
      });
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) {
        if (error.code === 'invalid_bot_name' || error.code === 'bot_name_taken' || error.code === 'bot_unavailable') {
          return retry(error.code);
        }
        if (error.status === 404) throw error;
        return retry('failed');
      }
      throw error;
    }
    res.clearCookie(cookieName, cookieOptions);
    if (!approved.bot) return res.redirect(303, approved.href);
    const scriptNonce = randomBytesBase64Url();
    // The continue button is a plain link to the client's redirect URI with the code. A form would fall under
    // form-action, which browsers also apply to every redirect after it, so a client that redirects again would hang.
    res.set(
      'Content-Security-Policy',
      `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; script-src 'nonce-${scriptNonce}'; form-action 'none'; frame-ancestors 'none'`,
    );
    res.type('html').send(keyPage({ bot: approved.bot, token: approved.bot.token, href: approved.href, scriptNonce }));
  });

  return {
    router,
    consent,
    metadata: server.resourceMetadataUrl,
    /**
     * @param {string | undefined} authorization
     * @returns {Promise<Record<string, unknown> | undefined>}
     */
    async identityOf(authorization) {
      const access = await server.authenticate(authorization);
      if (!access) return;
      const [row] = /** @type {AccessRow[]} */ (
        await db.transaction((sql) =>
          sql.all(
            `SELECT p.id,p.name,p.handle,p.logo_at,k.owner_id FROM kd_bot_keys k JOIN kd_bot_profiles p ON p.id=k.id WHERE k.id=:botId`,
            { botId: access.subject },
          ),
        )
      );
      if (!row) return;
      return { owner: row.owner_id, botId: row.id, actor: botActor(row), grantId: access.grantId };
    },
    /**
     * @param {string} botId
     * @returns {Promise<Array<{ id: string, host: string }>>}
     */
    list(botId) {
      return db.transaction(async (sql) => {
        const rows = /** @type {GrantRow[]} */ (
          await sql.all(
            `SELECT id,redirect_host FROM kd_oauth_grants
          WHERE bot_id=:botId AND refresh_until > :time ORDER BY redirect_host,id`,
            { botId, time: oauthTime() },
          )
        );
        return rows.map(({ id, redirect_host }) => ({ id, host: redirect_host }));
      });
    },
    /**
     * @param {string} botId
     * @param {unknown} input
     * @returns {Promise<{ removed: boolean }>}
     */
    async disconnect(botId, input) {
      const { id } = z.object({ id: uuid }).parse(input);
      return db.transaction(async (sql) => ({
        removed: Boolean(await sql.run('DELETE FROM kd_oauth_grants WHERE id=:id AND bot_id=:botId', { id, botId })),
      }));
    },
  };
}

/**
 * Express requests carry the signed-in member set by the web middleware.
 *
 * @param {import('express').Request} request
 * @returns {{ id: string }}
 */
function memberOf(request) {
  return /** @type {{ member: { id: string } }} */ (/** @type {unknown} */ (request)).member;
}
