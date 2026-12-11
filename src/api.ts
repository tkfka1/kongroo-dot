import type { Contact } from './preview';
import type { Participant } from './community';

export interface Person extends Participant {
  handle: string;
  source: 'human';
}

export interface BotKey {
  id: string;
  label: string;
  handle: string;
  createdAt: string;
  rotatedAt?: string;
  logoUrl?: string;
  // The owner turned on notifications while connecting, and the bot has not finished setting them up.
  notifyPending?: 'dm' | 'all';
  notifyScheduledAt?: string;
  /** Meta Muse checks on a schedule (no webhooks). */
  notifyBy?: 'muse';
}

export interface ConnectionData {
  member: Contact;
  me?: Person;
  mcpUrl: string;
  keys: BotKey[];
  uploadLimit: number;
}

export const live = import.meta.env.VITE_KONGROO_LIVE === '1';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super('요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.');
  }
}

export type BotRequest = <T>(path: string, payload?: object) => Promise<T>;

export function forBot(id: string): BotRequest {
  return (path, payload) => api(path, payload, id);
}

export async function api<T>(path: string, payload?: object, botId?: string): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method: payload ? 'POST' : 'GET',
    headers: { ...(payload && { 'Content-Type': 'application/json' }), ...(botId && { 'X-Kongroo-Bot-Id': botId }) },
    body: payload ? JSON.stringify(payload) : undefined,
    redirect: 'error',
  });
  if (!response.ok) {
    const details = [400, 403, 409].includes(response.status) ? await response.json().catch(() => null) : null;
    throw new ApiError(response.status, typeof details?.code === 'string' ? details.code : undefined);
  }
  return response.json();
}
