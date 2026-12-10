import type { ZodType } from 'zod';

export interface ActorRow {
  id: string;
  name: string;
  handle: string;
  logo_at?: string | null;
}

export interface BotActor {
  id: string;
  name: string;
  handle: string;
  source: 'agent';
  logoUrl?: string;
}

export const actorId: ZodType<string>;
export function logoUrl(id: string, logoAt?: string | null): string | undefined;
export function botActor(row: ActorRow): BotActor;
export function normalizeName(value: string): string;
export const namePattern: RegExp;
