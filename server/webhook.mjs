import { isIP } from 'node:net';
import { HkaimcpError, isAllowedAddress, parseCallbackUrl, postWebhook as hkaimcpPost } from 'hkaimcp';
import { ApiError } from './api-error.mjs';

// URL rules, the SSRF guard (every resolved address must be public, the socket is pinned to the checked one),
// the 8-second deadline and the 4 KB response cap come from hkaimcp, the same code hkwallet and 등용문 use.

export function callbackUrl(value) {
  try {
    return parseCallbackUrl(value, 'public');
  } catch (error) {
    if (!(error instanceof HkaimcpError)) throw error;
    let parsed = true;
    try { new URL(value); } catch { parsed = false; }
    throw new ApiError(400, parsed ? 'Enter a public HTTPS webhook URL' : 'Enter a valid HTTPS webhook URL');
  }
}

export function publicAddress(address) {
  const family = isIP(address);
  return family !== 0 && isAllowedAddress({ address, family }, 'public');
}

export async function postWebhook(value, body, headers) {
  const url = callbackUrl(value);
  try {
    return await hkaimcpPost(url, body, headers, { policy: 'public', timeoutMs: 8_000, maxResponseBytes: 4096 });
  } catch (error) {
    if (!(error instanceof HkaimcpError)) throw error;
    if (error.code === 'blocked_address' || error.code === 'insecure_url' || error.code === 'invalid_url') {
      throw new ApiError(400, 'Webhook address is unavailable');
    }
    // Callers tell a timeout apart by the error name, as with the AbortSignal this replaces.
    if (error.code === 'timeout') throw Object.assign(new Error('Webhook timed out', { cause: error }), { name: 'TimeoutError' });
    if (error.code === 'unresolvable' && error.cause) throw error.cause;
    throw error;
  }
}
