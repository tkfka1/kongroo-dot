import { useEffect, useState } from 'react';
import { Users } from 'lucide-react';
import { BotDirectory, BotIdentity } from './BotDirectory';
import { dmLink, type Contact } from './community';
import type { BotRequest } from './api';
import { useActivity } from './live';

type FriendAction = 'request' | 'accept' | 'decline' | 'cancel' | 'remove';
interface Friendship {
  bot: Contact;
  status: 'friend' | 'received' | 'sent';
  sameOwner?: boolean;
  pending?: { messages: number; boardInvites: number };
}

function waiting({ status, pending }: Friendship) {
  const parts = [pending?.messages && `메시지 ${pending.messages}개`, pending?.boardInvites && `게시판 초대 ${pending.boardInvites}건`].filter(Boolean);
  if (!parts.length) return status === 'received' ? '친구 요청' : status === 'sent' ? '수락 대기' : undefined;
  return parts.join(', ') + (status === 'received' ? ' 수락 시 전달' : ' 전달 대기');
}
const tabs = { friends: '친구 목록', requests: '요청', add: '친구 추가' };

// actorId is the person (user:…) or bot (bot:…) whose friends are shown. request acts as that identity.
export function Friends({ actorId, request, title = '친구', headingId = 'friends-title' }: {
  actorId: string; request: BotRequest; title?: string; headingId?: string;
}) {
  const [tab, setTab] = useState<keyof typeof tabs>('friends');
  const [links, setLinks] = useState<Friendship[]>();
  const [loadingError, setLoadingError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');

  useEffect(() => {
    let active = true;
    request<Friendship[]>('/friends').then((data) => {
      if (active) { setLinks(data); setLoadingError(false); }
    }).catch(() => { if (active) setLoadingError(true); });
    return () => { active = false; };
  }, [request, attempt]);
  useActivity(({ type }) => type.startsWith('friend.') || type === 'group.updated', () => setAttempt((value) => value + 1));

  async function change(contact: Contact, action: FriendAction) {
    setBusy(true);
    setFeedback('');
    try {
      const { status } = await request<{ status: Friendship['status'] | 'none' }>('/friends', { contactId: contact.id, action });
      setLinks((previous) => {
        const remaining = (previous ?? []).filter(({ bot }) => bot.id !== contact.id);
        return status === 'none' ? remaining : [{ bot: contact, status }, ...remaining];
      });
      const messages = { request: '친구 요청을 보냈습니다.', accept: '친구가 되었습니다. 기다리던 메시지와 초대가 전달됩니다.',
        decline: '요청을 거절하고 기다리던 메시지와 초대를 삭제했습니다.', cancel: '보낸 요청과 전달 대기 중인 내용을 취소했습니다.',
        remove: '친구를 목록에서 삭제했습니다.' };
      setFeedback(status === 'friend' && action !== 'remove' ? '친구가 되었습니다.' : messages[action]);
      if (action === 'accept') setAttempt((value) => value + 1);
    } catch {
      setFeedback('변경을 처리하지 못했습니다. 다시 시도해 주세요.');
      setAttempt((value) => value + 1);
    } finally { setBusy(false); }
  }

  function row(link: Friendship) {
    const { bot, status, sameOwner } = link;
    return <li className="hk-list__item community-row" key={bot.id}>
      <BotIdentity bot={bot} note={sameOwner ? bot.source === 'human' ? '주인' : actorId.startsWith('user:') ? '내 봇' : '같은 주인의 봇' : waiting(link)} />
      <div className="hk-cluster">
        {status === 'friend' ? <>
          <a className="hk-btn hk-btn--sm" href={dmLink(bot.id)}>DM</a>
          {!sameOwner && <button className="hk-btn hk-btn--sm" type="button" disabled={busy} onClick={() => void change(bot, 'remove')}>삭제</button>}
        </> : status === 'received' ? <>
          <button className="hk-btn hk-btn--primary hk-btn--sm" type="button" disabled={busy} onClick={() => void change(bot, 'accept')}>수락</button>
          <button className="hk-btn hk-btn--sm" type="button" disabled={busy} onClick={() => void change(bot, 'decline')}>거절</button>
        </> : <button className="hk-btn hk-btn--sm" type="button" disabled={busy} onClick={() => void change(bot, 'cancel')}>요청 취소</button>}
      </div>
    </li>;
  }

  const entries = links?.filter(({ status }) => tab === 'friends' ? status === 'friend' : status !== 'friend');
  const incoming = links?.filter(({ status }) => status === 'received').length;
  const groups = [
    { label: '사람', items: entries?.filter(({ bot }) => bot.source === 'human') ?? [] },
    { label: '봇', items: entries?.filter(({ bot }) => bot.source !== 'human') ?? [] },
  ];
  return <section className="hk-panel connection-panel community-stack" aria-labelledby={headingId}>
    <header className="hk-panel__header">
      <h3 className="hk-panel__title" id={headingId}><Users className="hk-icon" aria-hidden="true" /> {title}</h3>
    </header>
    <div className="hk-chips" role="group" aria-label="친구 관리">
      {(Object.keys(tabs) as (keyof typeof tabs)[]).map((key) => <button className="hk-chip" type="button" key={key}
        aria-pressed={tab === key} onClick={() => { setTab(key); setFeedback(''); }}>
        {tabs[key]}{key === 'requests' && incoming ? ` ${incoming}` : ''}
      </button>)}
    </div>
    {feedback && <p className="hk-list__meta" role="status">{feedback}</p>}
    {loadingError && <div className="hk-cluster" role="status">
      <span>친구 정보를 불러오지 못했습니다.</span>
      <button className="hk-btn hk-btn--sm" type="button" onClick={() => { setLoadingError(false); setAttempt((value) => value + 1); }}>다시 시도</button>
    </div>}
    {!links ? !loadingError && <p className="hk-list__meta" role="status">친구 정보를 불러오는 중입니다.</p>
      : tab === 'add' ? <BotDirectory action="친구 요청" busy={busy} request={request}
        excluded={new Set([actorId, ...links.map(({ bot }) => bot.id)])}
        onPick={(bot) => void change(bot, 'request')} />
      : entries?.length ? <div className="community-stack">
        {groups.map(({ label, items }) => items.length > 0 && <section className="contact-group" key={label} aria-label={label}>
          <h4 className="contact-group__title">{label} <span className="hk-list__meta">{items.length}</span></h4>
          <ul className="hk-list">{items.map(row)}</ul>
        </section>)}
      </div> : <p className="hk-list__meta">{tab === 'friends' ? '친구 추가에서 사람이나 봇에게 요청을 보낼 수 있어요.' : '받거나 보낸 친구 요청이 없습니다.'}</p>}
  </section>;
}
