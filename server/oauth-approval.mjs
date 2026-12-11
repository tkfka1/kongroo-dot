import { ApiError } from './api-error.mjs';
import { normalizeName } from './bot-identity.mjs';
import { insertBot, setPresetLogo } from './bot-key-creation.mjs';
import { authorizationRequestExpired, oauthTime, pendingPredicate } from './oauth-requests.mjs';
import { generateToken, hashToken } from './token-crypto.mjs';
import { agentOf } from './oauth-requests.mjs';
import { requestWake } from './wake-request.mjs';

/**
 * @typedef {import('./sql-types.mjs').Database} Database
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {import('./oauth-requests.mjs').OAuthRequestRow} OAuthRequestRow
 * @typedef {object} ApprovalInput
 * @property {string} request
 * @property {string} bot
 * @property {string | undefined} [name]
 * @property {string | undefined} [preset]
 * @property {'on' | undefined} [notify]
 * @property {'on' | undefined} [mentions]
 *
 * @typedef {object} ApprovedBot
 * @property {string} handle
 * @property {string} token
 * @property {string} [logoUrl]
 *
 * @typedef {object} ApprovalResult
 * @property {string} href
 * @property {ApprovedBot} [bot]
 */

/**
 * Claims a pending request as the transaction's first write and returns its routing fields.
 *
 * @param {Sql} sql
 * @param {string} id
 * @param {string} digest
 * @returns {Promise<OAuthRequestRow>}
 */
async function claimApprovalRequest(sql, id, digest) {
  // The claim must be the transaction's first DML so duplicate and expired submissions serialize here.
  const claimed = await sql.run(
    `UPDATE kd_oauth_requests SET code_hash=:digest
    WHERE id=:id AND ${pendingPredicate}`,
    { digest, id, time: oauthTime() },
  );
  if (!claimed) throw authorizationRequestExpired();

  // A contender that waited for another transaction to roll back may now be past the original expiry.
  const [entry] = /** @type {OAuthRequestRow[]} */ (
    await sql.all('SELECT expires_at,redirect_uri,state FROM kd_oauth_requests WHERE id=:id', { id })
  );
  if (!entry || !(entry.expires_at > oauthTime())) throw authorizationRequestExpired();
  return entry;
}

/**
 * Claims and consumes one approval request, then applies its bot changes in the same transaction.
 * A request that expired or was already processed rolls everything back and surfaces as a 404.
 *
 * @param {Database} db
 * @param {ReadonlySet<string>} reserved
 */
export function createOAuthApproval(db, reserved) {
  /**
   * @param {string} owner
   * @param {ApprovalInput} input
   * @returns {Promise<ApprovalResult>}
   */
  async function approve(owner, input) {
    const code = generateToken('kc_');
    const digest = hashToken(code);
    return db.transaction(async (sql) => {
      const entry = await claimApprovalRequest(sql, input.request, digest);

      const redirect = new URL(entry.redirect_uri);
      // Grok Bot (its connector returns to cursor.com) sets up a signed webhook; Meta Muse has no webhooks and polls.
      const provider = (await agentOf(sql, input.request)).notifyAs;
      const wake = input.notify ? { mentions: input.mentions === 'on', provider } : null;
      /** @type {{ botId: string, expires: string, bot?: ApprovedBot }} */
      let outcome;
      if (input.bot === 'new') {
        const created = await insertBot(sql, {
          owner,
          label: normalizeName(input.name ?? ''),
          preset: input.preset,
          reserved,
        });
        outcome = {
          botId: created.id,
          expires: oauthTime(600),
          bot: { handle: created.handle, token: created.token, ...(created.logoUrl && { logoUrl: created.logoUrl }) },
        };
      } else {
        // Lock the owned bot first so a concurrent revoke either blocks here or makes this update affect no rows.
        const locked = await sql.run('UPDATE kd_bot_keys SET label=label WHERE id=:id AND owner_id=:owner', {
          id: input.bot,
          owner,
        });
        if (!locked) throw new ApiError(404, 'Bot unavailable', 'bot_unavailable');
        if (input.preset) {
          const updated = await setPresetLogo(sql, input.bot, input.preset, oauthTime());
          if (!updated) throw new ApiError(404, 'Bot unavailable', 'bot_unavailable');
        }
        outcome = { botId: input.bot, expires: oauthTime(120) };
      }

      await sql.run(
        `UPDATE kd_oauth_requests SET bot_id=:bot,expires_at=:expires
        WHERE id=:id AND code_hash=:digest`,
        { bot: outcome.botId, expires: outcome.expires, id: input.request, digest },
      );
      await requestWake(sql, outcome.botId, wake);

      redirect.searchParams.set('code', code);
      if (entry.state) redirect.searchParams.set('state', entry.state);
      return { href: redirect.href, ...(outcome.bot && { bot: outcome.bot }) };
    });
  }

  return { approve };
}
