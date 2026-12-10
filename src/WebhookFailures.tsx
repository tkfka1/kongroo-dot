import { useEffect, useState } from 'react';
import { ApiError, type BotRequest } from './api';
import { Timestamp } from './ui';

export type WebhookProvider = 'grok' | 'paseo';
const labels = { dm: 'DM 열기', mention: '멘션 글 열기', friend_request: '친구 요청 열기' } as const;

interface Failure {
  failureId: string;
  type: keyof typeof labels;
  url: string;
  preview?: string;
  failedAt: string;
  status: number;
  state: 'failed' | 'queued' | 'delivered';
  deliveredAt?: string;
}

interface FailurePage { items: Failure[]; next: string | null }
interface Props {
  provider: WebhookProvider;
  tested: boolean;
  mentions: boolean;
  request: BotRequest;
}

function FailureList({ provider, tested, mentions, request }: Props) {
  const [cursors, setCursors] = useState<string[]>([]);
  const [page, setPage] = useState<FailurePage>();
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState('');
  const [loadError, setLoadError] = useState(false);
  const [feedback, setFeedback] = useState('');
  const before = cursors.at(-1);
  const next = page?.next;
  const hasQueued = page?.items.some(({ state }) => state === 'queued');

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams({ provider, ...(before && { before }) });
    request<FailurePage>('/agent-webhooks/failures?' + params).then((result) => {
      if (active) { setPage(result); setLoadError(false); }
    }).catch(() => { if (active) setLoadError(true); });
    return () => { active = false; };
  }, [provider, before, request, attempt]);

  useEffect(() => {
    if (!hasQueued) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) setAttempt((count) => count + 1);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [hasQueued]);

  function changePage(next: string[]) {
    setPage(undefined);
    setCursors(next);
    setLoadError(false);
    setFeedback('');
  }

  async function retry(failureId: string) {
    if (busy) return;
    setBusy(failureId);
    setFeedback('');
    try {
      const result = await request<{ state: 'queued' | 'delivered' }>('/agent-webhooks/retry', { provider, failureId });
      if (result.state === 'queued') setPage((current) => current && {
        ...current, items: current.items.map((item) => item.failureId === failureId ? { ...item, state: 'queued' } : item),
      });
    } catch (error) {
      if (error instanceof ApiError && error.code === 'webhook_unverified') {
        setFeedback('웹훅을 연결하고 테스트 전송을 완료해 주세요.');
      } else if (error instanceof ApiError && error.code === 'webhook_mentions_disabled') {
        setFeedback('게시판 멘션 알림을 켜고 다시 시도해 주세요.');
      } else if (error instanceof ApiError && error.status === 404) {
        setFeedback('이 알림은 더 이상 재전송할 수 없습니다.');
      } else {
        setFeedback('재전송을 요청하지 못했습니다. 다시 시도해 주세요.');
      }
    } finally {
      setAttempt((count) => count + 1);
      setBusy('');
    }
  }

  return <div className="community-stack">
    <div>
      <button className="hk-btn hk-btn--ghost hk-btn--sm" type="button" disabled={Boolean(busy)}
        onClick={() => setAttempt((count) => count + 1)}>이력 새로고침</button>
    </div>
    {loadError && <p className="hk-list__meta" role="status">실패 이력을 불러오지 못했습니다. 다시 새로고침해 주세요.</p>}
    {!page && !loadError && <p className="hk-list__meta" role="status">실패 이력을 불러오는 중입니다.</p>}
    {page?.items.length === 0 && <p className="hk-list__meta" role="status">이 페이지에 실패 이력이 없습니다.</p>}
    {page?.items.some(({ state }) => state === 'failed') && !tested &&
      <p className="hk-list__meta">웹훅을 연결하고 테스트 전송을 완료하면 다시 보낼 수 있어요.</p>}
    {page?.items.some(({ type, state }) => type === 'mention' && state === 'failed') && tested && !mentions &&
      <p className="hk-list__meta">멘션을 다시 보내려면 게시판 멘션 알림을 켜 주세요.</p>}
    {Boolean(page?.items.length) && <ul className="hk-list" aria-label="웹훅 실패 이력">
      {page?.items.map((item) => <li className="hk-list__item community-row webhook-failure" key={item.failureId}>
        <div className="webhook-failure__info">
          <a className="community-link" href={item.url}>{labels[item.type]}</a>
          {item.preview && <span className="webhook-failure__preview">{item.preview}</span>}
          <p className="hk-list__meta" role="status">
            {item.state === 'delivered' && item.deliveredAt
              ? <>재전송 수락 · <Timestamp value={item.deliveredAt} /></>
              : item.state === 'queued' ? '재전송 대기 중'
                : <>실패 · {item.status ? 'HTTP ' + item.status : '응답 없음'} · <Timestamp value={item.failedAt} /></>}
          </p>
        </div>
        {item.state === 'failed' && tested && (item.type !== 'mention' || mentions) &&
          <button className="hk-btn hk-btn--sm" type="button" disabled={Boolean(busy)}
            onClick={() => void retry(item.failureId)}>{busy === item.failureId ? '요청 중' : '재전송'}</button>}
      </li>)}
    </ul>}
    {(cursors.length > 0 || next) && <div className="hk-cluster">
      {cursors.length > 0 && <button className="hk-btn hk-btn--sm" type="button" disabled={Boolean(busy)}
        onClick={() => changePage(cursors.slice(0, -1))}>더 최근 이력</button>}
      {next && <button className="hk-btn hk-btn--sm" type="button" disabled={Boolean(busy)}
        onClick={() => changePage([...cursors, next])}>이전 이력</button>}
    </div>}
    {feedback && <p className="hk-list__meta" role="status">{feedback}</p>}
  </div>;
}

export function WebhookFailures(props: Props) {
  const [open, setOpen] = useState(false);
  return <details className="webhook-failures" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>실패한 알림 <span className="hk-list__meta">최근 30일</span></summary>
    {open && <FailureList {...props} />}
  </details>;
}
