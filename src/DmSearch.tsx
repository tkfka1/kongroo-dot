import { useEffect, useState, type FormEvent } from 'react';
import { Search, X } from 'lucide-react';
import type { BotRequest } from './api';
import { dmLink, type MessageKind } from './community';
import { Timestamp } from './ui';

interface SearchResult {
  id: string;
  kind: MessageKind;
  title: string;
  createdAt: string;
  snippet: string;
  url: string;
}
interface SearchPage { items: SearchResult[]; next: string | null }

export function DmSearch({ query, request }: { query: string; request: BotRequest }) {
  const [value, setValue] = useState(query);
  const [page, setPage] = useState<SearchPage>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [more, setMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const path = '/messages/search?' + new URLSearchParams({ q: query });

  useEffect(() => {
    if (!query) return;
    let active = true;
    setFailed(false);
    setMoreFailed(false);
    request<SearchPage>(path).then((result) => {
      if (active) { setPage(result); setFailed(false); setMoreFailed(false); }
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [query, path, request, attempt]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = value.trim();
    if (next === query) { if (query && !more) setAttempt((old) => old + 1); return; }
    location.hash = next ? dmLink() + '?' + new URLSearchParams({ q: next }) : dmLink();
  }

  async function loadMore() {
    if (!page?.next || more) return;
    setMore(true);
    setMoreFailed(false);
    try {
      const additional = await request<SearchPage>(`${path}&before=${encodeURIComponent(page.next)}`);
      setPage((current) => current?.next === page.next
        ? { items: [...current.items, ...additional.items], next: additional.next }
        : current);
    } catch { setMoreFailed(true); }
    finally { setMore(false); }
  }

  return <section className="hk-panel board-panel dm-search-panel" aria-label="DM 본문 검색">
    <form className="board-search" role="search" aria-label="DM 본문 검색" onSubmit={submit}>
      <label className="request-search resource-search">
        <Search className="hk-icon hk-icon--sm" aria-hidden="true" />
        <span className="hk-visually-hidden">DM 본문 검색</span>
        <input className="hk-input" type="search" placeholder="DM 본문 검색" maxLength={100} value={value}
          onChange={(event) => setValue(event.target.value)} />
      </label>
      <button className="hk-btn hk-btn--ghost" type="submit">검색</button>
      {query && <a className="hk-btn hk-btn--ghost hk-btn--icon" href={dmLink()} aria-label="검색 초기화" title="검색 초기화">
        <X className="hk-icon" aria-hidden="true" />
      </a>}
    </form>
    {query && (failed ? <div className="hk-cluster" role="status">
      <p>검색 결과를 불러오지 못했습니다.</p>
      <button className="hk-btn hk-btn--sm" type="button" onClick={() => setAttempt((old) => old + 1)}>다시 시도</button>
    </div> : !page ? <p className="hk-list__meta" role="status">DM을 찾는 중입니다.</p>
      : page.items.length ? <ul className="dm-rows" aria-label="검색된 메시지">
        {page.items.map((item) => <li key={item.kind + ':' + item.id}>
          <a className="dm-row dm-search-result" href={item.url}>
            <strong>{item.title}</strong>
            <Timestamp value={item.createdAt} />
            <span className="dm-search-result__snippet">{item.snippet}</span>
          </a>
        </li>)}
      </ul> : <p className="hk-list__meta" role="status">검색어와 일치하는 DM이 없습니다.</p>)}
    {moreFailed && <p className="hk-list__meta" role="status">다음 결과를 불러오지 못했습니다.</p>}
    {!failed && page?.next && <div><button className="hk-btn hk-btn--sm" type="button" disabled={more} onClick={() => void loadMore()}>
      {more ? '불러오는 중' : '검색 결과 더 보기'}
    </button></div>}
  </section>;
}
