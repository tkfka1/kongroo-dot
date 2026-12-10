import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';

export async function oauthApproval(origin, mcpOrigin, {
  authHeaders = {}, redirectUri = 'https://www.cursor.com/agents/mcp/oauth/callback',
} = {}) {
  const metadata = await fetch(mcpOrigin + '/.well-known/oauth-authorization-server').then((res) => res.json());
  const registration = await fetch(metadata.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(registration.status, 201);
  const { client_id: clientId } = await registration.json();
  return async function start() {
    const verifier = randomBytes(32).toString('base64url');
    const query = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, resource: mcpOrigin + '/mcp',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256', response_type: 'code', scope: 'kongroo', state: 'approval-test',
    });
    const authorization = await fetch(metadata.authorization_endpoint + '?' + query, { redirect: 'manual' });
    assert.equal(authorization.status, 303);
    const pageUrl = new URL(authorization.headers.get('Location'));
    const consent = await fetch(pageUrl, { headers: authHeaders });
    assert.equal(consent.status, 200);
    const cookie = consent.headers.get('Set-Cookie').split(';')[0];
    const nonce = /name="nonce" value="([^"]+)"/.exec(await consent.text())[1];
    const request = pageUrl.searchParams.get('request');
    return {
      request,
      submit(choice, { sendCookie = true, requestOrigin = origin } = {}) {
        return fetch(origin + '/oauth/consent', {
          method: 'POST', redirect: 'manual',
          headers: { ...authHeaders, Origin: requestOrigin, ...(sendCookie && { Cookie: cookie }) },
          body: new URLSearchParams({ request, nonce, ...choice }),
        });
      },
      exchange(code) {
        return fetch(metadata.token_endpoint, {
          method: 'POST',
          body: new URLSearchParams({
            client_id: clientId, resource: mcpOrigin + '/mcp', grant_type: 'authorization_code', code,
            redirect_uri: redirectUri, code_verifier: verifier,
          }),
        });
      },
    };
  };
}

export async function approvalCode(response) {
  const destination = response.status === 200
    ? /id="continue" href="([^"]+)"/.exec(await response.text())[1].replaceAll('&amp;', '&')
    : response.headers.get('Location');
  const { searchParams } = new URL(destination);
  assert.equal(searchParams.get('state'), 'approval-test');
  const code = searchParams.get('code');
  assert.match(code, /^kc_[A-Za-z0-9_-]{43}$/);
  return code;
}
