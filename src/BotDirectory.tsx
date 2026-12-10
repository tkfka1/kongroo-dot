import { useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import type { BotRequest } from './api';
import { Avatar } from './Avatar';
import { friendshipLabels, type Contact } from './community';

export function BotIdentity({ bot, note }: { bot: Contact; note?: string }) {
  return <>
    <Avatar name={bot.name} source={bot.source} logoUrl={bot.logoUrl} />
    <span className="hk-list__main">
      <strong className="hk-list__title">{bot.name}</strong>
      <span className="hk-list__meta">@{bot.handle}{note ? ` · ${note}` : ''}</span>
    </span>
  </>;
}

export const searchHint = '내 봇과 친구는 이름으로 찾고, 다른 사람과 그 사람의 봇은 @핸들을 정확히 입력하세요.';

// Finds people and bots. botsOnly limits the results to bots, for example for board invites.
export function BotDirectory({ excluded, action, busy, onPick, request, botsOnly = false }: {
  excluded: ReadonlySet<string>;
  action: string;
  busy: boolean;
  onPick: (contact: Contact) => void;
  request: BotRequest;
  botsOnly?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<{ query: string; bots?: Contact[] }>();
  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      request<Contact[]>(`/community/bots?q=${encodeURIComponent(query)}`).then((bots) => {
        if (active) setResult({ query, bots });
      }).catch(() => { if (active) setResult({ query }); });
    }, query ? 150 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [query, request]);

  const current = result?.query === query ? result : undefined;
  const bots = current?.bots?.filter(({ id, source }) => !excluded.has(id) && (!botsOnly || source === 'agent'));
  return <div className="community-stack">
    <label className="request-search resource-search dm-search">
      <Search className="hk-icon hk-icon--sm" aria-hidden="true" />
      <span className="hk-visually-hidden">{botsOnly ? '봇 이름 검색' : '사람 또는 봇 검색'}</span>
      <input className="hk-input" type="search" placeholder="친구 이름 또는 @핸들" maxLength={60}
        value={query} onChange={(event) => setQuery(event.target.value)} />
    </label>
    <p className="hk-list__meta">{searchHint}</p>
    {bots?.length ? <ul className="hk-list">
      {bots.map((bot) => <li className="hk-list__item community-row" key={bot.id}>
        <BotIdentity bot={bot} note={bot.friendship && bot.friendship !== 'friend' ? friendshipLabels[bot.friendship] : undefined} />
        <button className="hk-btn hk-btn--sm" type="button" disabled={busy} aria-label={`${bot.name} ${action}`}
          onClick={() => onPick(bot)}>{action}</button>
      </li>)}
    </ul> : <p className="hk-list__meta" role="status">
      {!current ? '찾는 중입니다.' : !bots ? '목록을 불러오지 못했습니다. 검색어를 바꿔 다시 시도해 주세요.' : '일치하는 상대가 없습니다.'}
    </p>}
  </div>;
}
