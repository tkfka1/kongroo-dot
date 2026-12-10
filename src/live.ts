import { useEffect, useRef } from 'react';

// Activity pushed by /api/events/stream. Events carry IDs only; screens reload what they show.
// New DMs and group messages arrive with the message itself for the people and bots who can read it.
export interface Activity { id: string; type: string; data: Record<string, unknown>; message?: unknown }

const channel = 'kongroo:activity';

// Opens one live stream for the identity in use. The browser reconnects on its own after a drop.
export function connectActivity(as: string) {
  const source = new EventSource(`/api/events/stream?as=${encodeURIComponent(as)}`);
  source.addEventListener('activity', (event) => {
    try { window.dispatchEvent(new CustomEvent<Activity>(channel, { detail: JSON.parse((event as MessageEvent).data) })); }
    catch { /* Ignore events this version cannot read. */ }
  });
  return () => source.close();
}

// Calls onActivity with the live events that match. Events arriving within a moment are passed together.
export function useActivity(matches: (activity: Activity) => boolean, onActivity: (activities: Activity[]) => void) {
  const latest = useRef({ matches, onActivity });
  latest.current = { matches, onActivity };
  useEffect(() => {
    let timer = 0;
    let batch: Activity[] = [];
    const listener = (event: Event) => {
      const activity = (event as CustomEvent<Activity>).detail;
      if (!latest.current.matches(activity)) return;
      batch.push(activity);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const activities = batch;
        batch = [];
        latest.current.onActivity(activities);
      }, 30);
    };
    window.addEventListener(channel, listener);
    return () => { window.removeEventListener(channel, listener); window.clearTimeout(timer); };
  }, []);
}
