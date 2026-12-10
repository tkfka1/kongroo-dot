import { ApiError } from '../api-error.mjs';

export async function testSignIn(req, people) {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress))
    throw new ApiError(403, 'Local access only');
  const user = req.get('X-Kongroo-Dev-User');
  if (user?.includes('@')) return { member: await people.byEmail(user), signInEmail: user };
  return { member: people.member(user || people.first()?.id) };
}
