import { createHash, randomBytes } from 'node:crypto';

/** Prefix for bot keys. */
export const botKeyPrefix = 'kd_';
/** Prefix for OAuth access tokens. */
export const accessTokenPrefix = 'ko_';
/**
 * One opaque token body: 32 random bytes as unpadded base64url (43 URL-safe characters).
 *
 * @type {RegExp}
 */
export const tokenBodyPattern = /^[A-Za-z0-9_-]{43}$/;

/**
 * Generates 32 random bytes encoded as unpadded base64url.
 *
 * @returns {string}
 */
export function randomBytesBase64Url() {
  return randomBytes(32).toString('base64url');
}

/**
 * Generates an opaque credential with its protocol prefix.
 *
 * @param {string} prefix
 * @returns {string}
 */
export function generateToken(prefix) {
  return prefix + randomBytesBase64Url();
}

/**
 * Whether a value is an opaque credential with the expected prefix and token body. The prefix is case-sensitive
 * unless ignorePrefixCase is set.
 *
 * @param {string} value
 * @param {string} prefix
 * @param {boolean} [ignorePrefixCase]
 * @returns {boolean}
 */
export function isToken(value, prefix, ignorePrefixCase = false) {
  const head = value.slice(0, prefix.length);
  const prefixMatches = ignorePrefixCase ? head.toLowerCase() === prefix.toLowerCase() : head === prefix;
  return prefixMatches && tokenBodyPattern.test(value.slice(prefix.length));
}

/**
 * Reads an opaque credential from a Bearer Authorization header. The scheme and prefix are case-insensitive, and the
 * token is returned exactly as sent so hashing never normalizes it.
 *
 * @param {string | undefined} authorization
 * @param {string} prefix
 * @returns {string | undefined}
 */
export function bearerToken(authorization, prefix) {
  const header = authorization ?? '';
  const scheme = /^Bearer /i.exec(header);
  if (!scheme) return;
  const token = header.slice(scheme[0].length);
  return isToken(token, prefix, true) ? token : undefined;
}

/**
 * Hashes an opaque credential for storage and lookup.
 *
 * @param {string} value
 * @returns {string}
 */
export function hashToken(value) {
  return createHash('sha256').update(value).digest('hex');
}
