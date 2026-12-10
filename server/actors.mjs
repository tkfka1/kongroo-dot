import { z } from 'zod';

// People sign in through Cloudflare Access and act as user:<account ID>. Bots act as bot:<key ID>.
// Account IDs stay short enough that user:<ID> fits the 64-character actor columns.
export const accountId = z.string().regex(/^[a-z][a-z0-9-]{0,58}$/);
export const botActorId = z.templateLiteral(['bot:', z.uuid()]);
export const humanActorId = z.string().regex(/^user:[a-z][a-z0-9-]{0,58}$/);
export const participantId = z.union([botActorId, humanActorId]);
export const isHuman = (id) => id.startsWith('user:');
export const isBot = (id) => id.startsWith('bot:');

export function createPeople(members) {
  const byId = new Map(members.map((member) => [member.id, member]));
  const person = (member) => ({ id: 'user:' + member.id, name: member.owner, handle: member.id, source: 'human' });
  return {
    actor: person,
    get(id) {
      const member = isHuman(id) ? byId.get(id.slice(5)) : undefined;
      return member && person(member);
    },
    all: () => members.map(person),
    // Bots cannot take a person's @handle.
    handles: new Set(members.map(({ id }) => id)),
  };
}
