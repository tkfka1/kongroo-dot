import { z } from 'zod';
import { ApiError } from './api-error.mjs';
import { isDuplicate } from './db.mjs';
import { recordEvent } from './events.mjs';
import { accountId } from './actors.mjs';
import { normalizeName } from './bot-identity.mjs';

// People are stored in kd_people. Cloudflare Access decides who can sign in. Anyone it lets through
// who is not here yet picks an @ID and a display name once, and is a member from then on.
// Reads are frequent and synchronous across the code, so the table is cached in memory. A change
// records people.updated, and every pod reloads when it sees the event.

export const displayName = z.string().trim().min(1).max(30).refine((value) => !/\p{Cc}/u.test(value), 'Invalid name');
export const signupInput = z.object({ id: accountId, name: displayName });
export const renameInput = z.object({ name: displayName });
const email = z.email().transform((value) => value.toLowerCase());
const initialsOf = (name) => Array.from(name.trim()).slice(0, 2).join('').toUpperCase();
const toMember = ({ id, email: address, display_name: name }) => ({ id, email: address, name, owner: name, initials: initialsOf(name) });

// seed: members from KONGROO_MEMBERS, added once if missing so existing accounts keep their IDs.
export async function createPeople(db, seed = []) {
  for (const entry of seed) {
    try {
      await db.transaction(async (sql) => {
        const [row] = await sql.all('SELECT id FROM kd_people WHERE id=:id OR email=:address', { id: entry.id, address: entry.email.toLowerCase() });
        if (!row) await sql.run('INSERT INTO kd_people (id,email,display_name,created_at) VALUES (:id,:address,:name,:created)',
          { id: entry.id, address: entry.email.toLowerCase(), name: entry.owner, created: new Date().toISOString() });
      });
    } catch (error) {
      if (!isDuplicate(error)) throw error;
    }
  }

  const byId = new Map();
  const byEmail = new Map();
  // Shared with bot names: bots cannot take a person's @ID. The same Set is updated in place.
  const handles = new Set();
  async function reload() {
    const rows = await db.transaction((sql) => sql.all('SELECT id,email,display_name FROM kd_people ORDER BY created_at,id'));
    byId.clear(); byEmail.clear(); handles.clear();
    for (const row of rows) {
      const member = toMember(row);
      byId.set(member.id, member);
      byEmail.set(member.email, member);
      handles.add(member.id);
    }
  }
  await reload();

  const person = (member) => ({ id: 'user:' + member.id, name: member.owner, handle: member.id, source: 'human' });
  const changed = (sql, id) => recordEvent(sql, { type: 'people.updated', key: 'people', audience: [], data: { id } });

  return {
    actor: person,
    get(id) {
      const member = id?.startsWith('user:') ? byId.get(id.slice(5)) : undefined;
      return member && person(member);
    },
    all: () => [...byId.values()].map(person),
    handles,
    member: (id) => byId.get(id),
    first: () => byId.values().next().value,
    // Another pod may have just signed this person up, so a miss checks the table before giving up.
    async byEmail(value) {
      const address = email.parse(value);
      if (!byEmail.has(address)) {
        const [row] = await db.transaction((sql) => sql.all('SELECT id FROM kd_people WHERE email=:address', { address }));
        if (row) await reload();
      }
      return byEmail.get(address);
    },
    async signup(value, input) {
      const address = email.parse(value);
      const { id, name } = signupInput.parse(input);
      await db.transaction(async (sql) => {
        const [taken] = await sql.all('SELECT id FROM kd_bot_profiles WHERE handle=:handle', { handle: normalizeName(id) });
        if (taken) throw new ApiError(409, 'That ID is in use', 'account_id_taken');
        try {
          await sql.run('INSERT INTO kd_people (id,email,display_name,created_at) VALUES (:id,:address,:name,:created)',
            { id, address, name, created: new Date().toISOString() });
        } catch (error) {
          if (!isDuplicate(error)) throw error;
          const [same] = await sql.all('SELECT id FROM kd_people WHERE email=:address', { address });
          throw same ? new ApiError(409, 'Already signed up', 'already_member') : new ApiError(409, 'That ID is in use', 'account_id_taken');
        }
        await changed(sql, id);
      });
      await reload();
      return byId.get(id);
    },
    async rename(id, input) {
      const { name } = renameInput.parse(input);
      await db.transaction(async (sql) => {
        if (!await sql.run('UPDATE kd_people SET display_name=:name WHERE id=:id', { id, name })) throw new ApiError(404, 'Person unavailable');
        await changed(sql, id);
      });
      await reload();
      return byId.get(id);
    },
    reload,
  };
}
