import { z } from 'zod';

export const actorId = z.templateLiteral(['bot:', z.uuid()]);
export const logoUrl = (id, logoAt) => logoAt ? `/api/bot-logos/${id}?v=${encodeURIComponent(logoAt)}` : undefined;
export const botActor = ({ id, name, handle, logo_at }) => ({
  id: 'bot:' + id, name, handle, source: 'agent', ...(logoUrl(id, logo_at) && { logoUrl: logoUrl(id, logo_at) }),
});
export const normalizeName = (value) => value.normalize('NFKC').trim().toLowerCase();
export const namePattern = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}_-]{0,29}$/u;
