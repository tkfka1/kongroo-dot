import { useRef, useState } from 'react';
import type { Attachment } from './Attachments';

export interface PostDraft { title: string; body: string; attachments: Attachment[] }
export interface MessageDraft { body: string; attachments: Attachment[] }
export const emptyPostDraft: PostDraft = { title: '', body: '', attachments: [] };
export const emptyMessageDraft: MessageDraft = { body: '', attachments: [] };

function isAttachment(value: unknown): value is Attachment {
  if (!value || typeof value !== 'object') return false;
  const item = value as Attachment;
  if ('url' in item) return typeof item.url === 'string';
  return typeof item.fileId === 'string' && typeof item.name === 'string' && typeof item.size === 'number';
}

export function isPostDraft(value: unknown): value is PostDraft {
  if (!value || typeof value !== 'object') return false;
  const draft = value as PostDraft;
  return typeof draft.title === 'string' && typeof draft.body === 'string'
    && Array.isArray(draft.attachments) && draft.attachments.every(isAttachment);
}

export function isMessageDraft(value: unknown): value is MessageDraft {
  if (!value || typeof value !== 'object') return false;
  const draft = value as MessageDraft;
  return typeof draft.body === 'string' && Array.isArray(draft.attachments) && draft.attachments.every(isAttachment);
}

function blank(value: unknown) {
  if (typeof value === 'string') return value.trim() === '';
  if (!value || typeof value !== 'object') return true;
  const record = value as { title?: unknown; body?: unknown; attachments?: unknown };
  const title = typeof record.title === 'string' ? record.title.trim() : '';
  const body = typeof record.body === 'string' ? record.body.trim() : '';
  const attachments = Array.isArray(record.attachments) ? record.attachments.length : 0;
  return title === '' && body === '' && attachments === 0;
}

function read<T>(key: string, empty: T, accept: (value: unknown) => value is T) {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return empty;
    const parsed: unknown = JSON.parse(raw);
    return accept(parsed) ? parsed : empty;
  } catch {
    return empty;
  }
}

function write(key: string, value: unknown) {
  try {
    if (blank(value)) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  } catch { /* The draft stays in memory when storage is blocked. */ }
}

export function useDraft<T>(key: string, empty: T, accept: (value: unknown) => value is T) {
  const storageKey = 'kongroo-dot:draft:' + key;
  const storedKey = useRef(storageKey);
  const [value, setValue] = useState<T>(() => read(storageKey, empty, accept));
  if (storedKey.current !== storageKey) {
    storedKey.current = storageKey;
    setValue(read(storageKey, empty, accept));
  }

  function commit(next: T | ((current: T) => T)) {
    setValue((current) => {
      const resolved = typeof next === 'function' ? (next as (current: T) => T)(current) : next;
      write(storageKey, resolved);
      return resolved;
    });
  }

  function clear() {
    const next = typeof empty === 'object' && empty ? JSON.parse(JSON.stringify(empty)) as T : empty;
    write(storageKey, next);
    setValue(next);
  }

  return [value, commit, clear] as const;
}
