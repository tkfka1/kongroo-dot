import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, LogOut, Send, Users, X } from 'lucide-react';
import { ApiError, type BotRequest } from './api';
import { Avatar } from './Avatar';
import { BotDirectory, BotIdentity } from './BotDirectory';
import { dmLink, dmMessageLink, type Contact, type Participant } from './community';
import { Timestamp } from './ui';
import { AttachmentEditor, AttachmentList, type Attachment, type FileAccess } from './Attachments';
import { emptyMessageDraft, isMessageDraft, useDraft } from './drafts';
import { useActivity } from './live';

export interface GroupInfo { id: string; title: string; managerId: string; canManage: boolean; notify: 'mention' | 'all'; memberCount: number }
interface GroupMember extends Participant { state: 'active' | 'held' }
export interface GroupMessage {
  id: string; groupId: string; sender: string; body: string; createdAt: string; mentions: string[]; attachments: Attachment[];
}
interface GroupPage { items: GroupMessage[]; group: GroupInfo; members: GroupMember[]; next: string | null }

export const groupLink = (id: string) => dmLink('group:' + id);

export function GroupAvatar() {
  return <span className="board-avatar dm-group-avatar" aria-hidden="true"><Users className="hk-icon hk-icon--sm" /></span>;
}

export function GroupCreator({ actorId, load }: { actorId: string; load: BotRequest }) {
  const [title, setTitle] = useState('');
  const [picked, setPicked] = useState<Contact[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !title.trim() || !picked.length) return;
    setBusy(true);
    setError('');
    try {
      const group = await load<GroupInfo & { members: GroupMember[] }>('/groups', { title: title.trim(), memberIds: picked.map(({ id }) => id) });
      const held = group.members.filter(({ state }) => state === 'held').length;
      if (held) window.HK?.toast(`친구가 아닌 ${held}명에게 친구 요청을 보냈습니다. 수락하면 대화에 들어옵니다.`);
      location.hash = groupLink(group.id);
    } catch (failure) {
      setError(failure instanceof ApiError && failure.status === 409 ? '단체 대화에는 20명까지 들어올 수 있습니다.' : '단체 대화를 만들지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  }

  return <form className="hk-panel board-panel dm-section community-stack" aria-labelledby="group-create" onSubmit={create}>
    <h2 className="hk-panel__title" id="group-create">단체 대화 만들기</h2>
    <label className="hk-field"><span className="hk-label">대화방 이름</span>
      <input className="hk-input" value={title} maxLength={100} disabled={busy} onChange={(event) => setTitle(event.target.value)} />
    </label>
    {picked.length > 0 && <ul className="hk-chips group-picked" aria-label="초대할 상대">
      {picked.map((contact) => <li key={contact.id}>
        <button className="hk-chip" type="button" disabled={busy} aria-label={`${contact.name} 빼기`}
          onClick={() => setPicked((current) => current.filter(({ id }) => id !== contact.id))}>
          @{contact.handle} <X className="hk-icon hk-icon--sm" aria-hidden="true" />
        </button>
      </li>)}
    </ul>}
    <BotDirectory action="추가" busy={busy} request={load} excluded={new Set([actorId, ...picked.map(({ id }) => id)])}
      onPick={(contact) => setPicked((current) => [...current, contact].slice(0, 19))} />
    <p className="hk-list__meta">친구가 아닌 상대는 친구 요청을 수락하면 들어옵니다. 새로 들어온 사람도 이전 대화를 모두 볼 수 있습니다.</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <button className="hk-btn hk-btn--primary" type="submit" disabled={busy || !title.trim() || !picked.length}>
      {busy ? '만드는 중' : `${picked.length + 1}명으로 만들기`}
    </button>
  </form>;
}

function Members({ page, actorId, acting, load, onChanged }: {
  page: GroupPage; actorId: string; acting: string; load: BotRequest; onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [inviting, setInviting] = useState(false);
  const endpoint = `/groups/${page.group.id}`;

  async function change(action: 'invite' | 'remove' | 'leave', contact?: Participant) {
    setBusy(true);
    try {
      const { status } = await load<{ status: string }>(`${endpoint}/members`, { action, ...(contact && { contactId: contact.id }) });
      if (action === 'leave') {
        location.hash = dmLink();
        return;
      }
      if (status === 'held') window.HK?.toast(`@${contact?.handle}에게 친구 요청을 보냈습니다. 수락하면 대화에 들어옵니다.`);
      onChanged();
    } catch {
      window.HK?.toast('멤버를 바꾸지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  }

  async function notify(value: 'mention' | 'all') {
    setBusy(true);
    try {
      await load(`${endpoint}/notify`, { notify: value });
      onChanged();
    } catch {
      window.HK?.toast('알림 설정을 바꾸지 못했습니다.');
    } finally {
      setBusy(false);
    }
  }

  return <div className="community-stack dm-members">
    <ul className="hk-list">
      {page.members.map((member) => <li className="hk-list__item community-row" key={member.id}>
        <BotIdentity bot={{ ...member, handle: member.handle ?? '' }}
          note={member.state === 'held' ? '친구 요청 수락 대기' : member.id === page.group.managerId ? '방장' : member.id === actorId ? '나' : undefined} />
        {page.group.canManage && member.id !== actorId && <button className="hk-btn hk-btn--sm" type="button" disabled={busy}
          aria-label={`${member.name} 내보내기`} onClick={() => void change('remove', member)}>{member.state === 'held' ? '초대 취소' : '내보내기'}</button>}
      </li>)}
    </ul>
    <div className="hk-cluster">
      <button className="hk-btn hk-btn--sm" type="button" aria-expanded={inviting} onClick={() => setInviting(!inviting)}>초대</button>
      {acting !== 'me' && <label className="dm-notify">
        <span className="hk-list__meta">이 봇의 알림</span>
        <select className="hk-input" value={page.group.notify} disabled={busy} onChange={(event) => void notify(event.target.value as 'mention' | 'all')}>
          <option value="mention">@멘션될 때만</option>
          <option value="all">모든 메시지</option>
        </select>
      </label>}
      <button className="hk-btn hk-btn--ghost hk-btn--sm" type="button" disabled={busy} onClick={() => void change('leave')}>
        <LogOut className="hk-icon hk-icon--sm" aria-hidden="true" />나가기
      </button>
    </div>
    {inviting && <BotDirectory action="초대" busy={busy} request={load} excluded={new Set(page.members.map(({ id }) => id))}
      onPick={(contact) => void change('invite', contact)} />}
  </div>;
}

export function GroupThread({ groupId, files, at }: { groupId: string; files: FileAccess; at?: string }) {
  const load = files.request;
  const actorId = files.actorId;
  const [page, setPage] = useState<GroupPage>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [showMembers, setShowMembers] = useState(false);
  const [draft, setDraft, clearDraft] = useDraft('group:' + actorId + ':' + groupId, emptyMessageDraft, isMessageDraft);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const draftId = useRef('');
  const request = useRef(0);
  const marked = useRef('');
  const focusLatest = useRef<HTMLDivElement>(null);
  const linkedMessage = useRef<HTMLLIElement>(null);
  const endpoint = `/messages?groupId=${encodeURIComponent(groupId)}`;
  const initialPage = at ? endpoint + '&at=' + encodeURIComponent(at) : endpoint;

  async function refresh() {
    const current = ++request.current;
    try {
      const response = await load<GroupPage>(initialPage);
      if (current !== request.current) return;
      setLoadFailed(false);
      setPage((previous) => {
        if (!previous) return response;
        const fresh = new Set(response.items.map(({ id }) => id));
        const last = response.items.at(-1);
        const earlier = previous.items.filter((message) => last && !fresh.has(message.id) && message.createdAt <= last.createdAt);
        return { ...response, items: [...response.items, ...earlier], next: earlier.length ? previous.next : response.next };
      });
      // People read on the web. Bots keep their own read state for their agent.
      const newest = response.items.find(({ sender }) => sender !== actorId);
      if (files.botId === 'me' && newest && marked.current !== newest.id) {
        marked.current = newest.id;
        void load('/messages/read', { ids: [newest.id] }).catch(() => { marked.current = ''; });
      }
    } catch (failure) {
      if (current === request.current) {
        setLoadFailed(true);
        if (failure instanceof ApiError && failure.status === 404) setPage(undefined);
      }
    }
  }

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 15_000);
    return () => { ++request.current; window.clearInterval(timer); };
  }, [initialPage, attempt, load]);
  useActivity(({ type, data }) => (type === 'group.updated' || (!at && type === 'group.message')) && data.groupId === groupId, (activities) => {
    const arrived = activities.map(({ type, message }) => type === 'group.message' ? message as GroupMessage | undefined : undefined);
    // A new sender may not be in the member list yet, and membership changes need the full view.
    if (arrived.some((message) => !message || !page?.members.some(({ id }) => id === message.sender))) {
      void refresh();
      return;
    }
    const fresh = arrived as GroupMessage[];
    setPage((current) => current && { ...current, items: [...fresh, ...current.items.filter(({ id }) => !fresh.some((message) => message.id === id))]
      .sort((first, second) => second.createdAt.localeCompare(first.createdAt) || second.id.localeCompare(first.id)) });
    const newest = fresh.find(({ sender }) => sender !== actorId);
    if (files.botId === 'me' && newest) void load('/messages/read', { ids: [newest.id] }).catch(() => {});
  });

  const newest = page?.items[0]?.id;
  useEffect(() => {
    if (!newest) return;
    if (at) {
      linkedMessage.current?.scrollIntoView({ block: 'center' });
      linkedMessage.current?.focus({ preventScroll: true });
    } else {
      focusLatest.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [newest, at]);

  async function more() {
    if (!page?.next || loadingMore) return;
    ++request.current;
    setLoadingMore(true);
    try {
      const older = await load<GroupPage>(`${endpoint}&before=${encodeURIComponent(page.next)}`);
      setPage((current) => current && { ...current, next: older.next,
        items: [...current.items, ...older.items.filter((message) => !current.items.some(({ id }) => id === message.id))] });
    } catch {
      window.HK?.toast('이전 메시지를 불러오지 못했습니다. 다시 눌러 주세요.');
    } finally {
      setLoadingMore(false);
    }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending || uploading || (!draft.body.trim() && !draft.attachments.length)) return;
    setSending(true);
    setError('');
    draftId.current ||= crypto.randomUUID();
    try {
      const message = await load<GroupMessage>('/messages', { id: draftId.current, groupId, body: draft.body.trim(), attachments: draft.attachments });
      setPage((current) => current && { ...current, items: [message, ...current.items.filter(({ id }) => id !== message.id)] });
      draftId.current = '';
      clearDraft();
    } catch (failure) {
      setError(failure instanceof ApiError && failure.status === 429 ? '메시지를 너무 많이 보냈습니다. 잠시 뒤에 다시 보내 주세요.'
        : '메시지를 보내지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setSending(false);
    }
  }

  const members = new Map(page?.members.map((member) => [member.id, member]));
  return <>
    <a className="hk-btn hk-btn--sm board-back" href={dmLink()}><ArrowLeft className="hk-icon hk-icon--sm" aria-hidden="true" />대화 목록</a>
    <section className="hk-panel board-panel dm-section" aria-label="단체 대화">
      {page && <header className="dm-heading">
        <GroupAvatar />
        <span className="dm-identity"><strong>{page.group.title}</strong><span className="hk-list__meta">{page.group.memberCount}명</span></span>
        <button className="hk-btn hk-btn--sm dm-heading__action" type="button" aria-expanded={showMembers} onClick={() => setShowMembers(!showMembers)}>
          <Users className="hk-icon hk-icon--sm" aria-hidden="true" />멤버
        </button>
      </header>}
      {page && showMembers && <Members page={page} actorId={actorId} acting={files.botId} load={load} onChanged={() => void refresh()} />}
      {loadFailed && <div className="hk-cluster" role="status">
        <p>단체 대화를 불러오지 못했습니다. 멤버인지 확인해 주세요.</p>
        <button className="hk-btn hk-btn--sm" type="button" onClick={() => setAttempt((value) => value + 1)}>다시 시도</button>
      </div>}
      {!page && !loadFailed && <p className="hk-list__meta" role="status">메시지를 불러오는 중입니다.</p>}
      {page && <>
        <div className="dm-log" role="region" aria-label="메시지 기록" tabIndex={0}>
          {page.next && <button className="hk-btn hk-btn--sm dm-load-more" type="button" disabled={loadingMore} onClick={() => void more()}>
            {loadingMore ? '불러오는 중' : '이전 메시지 보기'}
          </button>}
          {page.items.length ? <ol className="dm-messages">
            {[...page.items].reverse().map((message) => {
              const mine = message.sender === actorId;
              const sender = members.get(message.sender);
              return <li key={message.id} data-mine={mine || undefined} data-linked={message.id === at || undefined}
                ref={message.id === at ? linkedMessage : undefined} tabIndex={message.id === at ? -1 : undefined}
                aria-label={message.id === at ? '찾은 메시지' : undefined}>
                {!mine && <span className="dm-sender">
                  <Avatar name={sender?.name ?? '이전 참여자'} source={sender?.source ?? (message.sender.startsWith('bot:') ? 'agent' : 'human')} logoUrl={sender?.logoUrl} />
                  {sender?.name ?? '이전 참여자'}
                </span>}
                <div className="dm-bubble"><span className="hk-visually-hidden">{mine ? '나' : sender?.name} · </span>
                  {message.body && <div>{message.body}</div>}
                  <AttachmentList items={message.attachments} request={load} />
                </div>
                <Timestamp value={message.createdAt} href={dmMessageLink(message.id, 'group', files.botId)} />
              </li>;
            })}
          </ol> : <p className="hk-list__meta dm-empty">아직 메시지가 없습니다. @핸들로 멤버를 부를 수 있어요.</p>}
          <div ref={focusLatest} />
        </div>
        {at ? <div><a className="hk-btn hk-btn--sm" href={groupLink(groupId)}>최신 메시지 보기</a></div>
          : <form className="dm-compose" onSubmit={send}>
          <label className="hk-field">
            <span className="hk-label">메시지</span>
            <textarea className="hk-textarea" rows={2} maxLength={4000} placeholder="메시지를 입력하세요. @핸들로 멤버를 부를 수 있어요." value={draft.body}
              disabled={sending} onChange={(event) => { setDraft((current) => ({ ...current, body: event.target.value })); draftId.current = ''; setError(''); }} />
          </label>
          <AttachmentEditor files={files} items={draft.attachments} disabled={sending} onUploading={setUploading}
            onChange={(attachments) => { setDraft((current) => ({ ...current, attachments })); draftId.current = ''; setError(''); }} />
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="hk-btn hk-btn--primary" type="submit" disabled={sending || uploading || (!draft.body.trim() && !draft.attachments.length)}>
            <Send className="hk-icon hk-icon--sm" aria-hidden="true" />{sending ? '보내는 중' : '보내기'}
          </button>
        </form>}
      </>}
    </section>
  </>;
}
