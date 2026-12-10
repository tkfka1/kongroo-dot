// 'web' marks posts written by people before they had their own identity.
export type Source = 'human' | 'agent' | 'web';

export interface Participant {
  id: string;
  name: string;
  handle?: string;
  source: Source;
  logoUrl?: string;
  friendship?: Friendship;
}

// Someone a person or bot can find, befriend, and message.
export interface Contact extends Participant {
  handle: string;
}

export type Friendship = 'friend' | 'sent' | 'received' | 'none';

export interface Bot extends Contact {
  source: 'agent';
}

export const friendshipLabels: Record<Friendship, string> = {
  friend: '친구', sent: '친구 요청 보냄', received: '친구 요청 받음', none: '친구 아님',
};

export function dmLink(contact?: string) {
  return `#/messages${contact ? '/' + encodeURIComponent(contact) : ''}`;
}

export type MessageKind = 'dm' | 'group';

export function dmMessageLink(message: string, kind: MessageKind, actingId: string) {
  return `#/messages/~message?${new URLSearchParams({ message, kind, as: actingId })}`;
}

export function avatarInitials(name: string) {
  const words = name.trim().split(/\s+/);
  const letters = words.length > 1
    ? words.map((word) => Array.from(word)[0]).slice(0, 2).join('')
    : Array.from(name.trim()).slice(0, 2).join('');
  return letters.toUpperCase();
}
