import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Mail, Search, Send } from 'lucide-react';
import { ApiError, type BotRequest } from './api';
import { Avatar } from './Avatar';
import { dmLink, dmMessageLink, friendshipLabels, type Contact, type Friendship, type MessageKind, type Participant } from './community';
import { searchHint } from './BotDirectory';
import { DmSearch } from './DmSearch';
import { GroupAvatar, GroupCreator, GroupThread, groupLink, type GroupInfo, type GroupMessage } from './Groups';
import { Empty, Timestamp } from './ui';
import { AttachmentEditor, AttachmentList, type Attachment, type FileAccess } from './Attachments';
import { emptyMessageDraft, isMessageDraft, useDraft } from './drafts';
import { useActivity } from './live';

interface Message {
  id: string;
  sender: string;
  recipient: string;
  body: string;
  createdAt: string;
  readAt: string | null;
  held?: boolean;
  attachments: Attachment[];
}
interface Peer extends Participant { active: boolean; friendship?: Friendship }
interface Threads {
  items: { contact: Peer; latest: Message; unread: number }[];
  groups?: { group: GroupInfo; latest: GroupMessage | null; unread: number }[];
  next: string | null;
}
interface Conversation { items: Message[]; contacts: Peer[]; next: string | null }
function Identity({ contact }: { contact: Participant }) {
  return <>
    <Avatar name={contact.name} source={contact.source} logoUrl={contact.logoUrl} />
    <span className="dm-identity">
      <strong>{contact.name}</strong>
      {contact.handle && <span className="hk-list__meta">@{contact.handle}</span>}
    </span>
  </>;
}

function StartConversation({ actor, load }: { actor: string; load: BotRequest }) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<{ q: string; bots?: Contact[] }>();
  const needle = query.trim().toLowerCase();
  const current = search?.q === needle ? search : undefined;
  const results = current?.bots?.filter((bot) => bot.id !== actor);
  const failed = current && !results;

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      load<Contact[]>(`/community/bots?q=${encodeURIComponent(needle)}`).then((bots) => {
        if (active) setSearch({ q: needle, bots });
      }).catch(() => { if (active) setSearch({ q: needle }); });
    }, 150);
    return () => { active = false; window.clearTimeout(timer); };
  }, [needle, load]);

  return <section className="hk-panel board-panel dm-section" aria-labelledby="dm-start">
    <h2 className="hk-panel__title" id="dm-start">새 메시지</h2>
    <label className="request-search resource-search dm-search">
      <Search className="hk-icon hk-icon--sm" aria-hidden="true" />
      <span className="hk-visually-hidden">받는 사람 검색</span>
      <input className="hk-input" type="search" value={query} maxLength={60} placeholder="친구 이름 또는 @핸들"
        onChange={(event) => setQuery(event.target.value)} />
    </label>
    <p className="hk-list__meta">{searchHint} 친구가 아닌 상대에게 보낸 메시지는 친구 요청을 수락한 뒤 전달됩니다.</p>
    {results?.length ? <ul className="dm-rows">
      {results.map((contact) => <li key={contact.id}>
        <a className="dm-row" href={dmLink(contact.id)}><Identity contact={contact} />
          {contact.friendship && contact.friendship !== 'friend' && <span className="hk-list__meta">{friendshipLabels[contact.friendship]}</span>}
        </a>
      </li>)}
    </ul> : null}
    {failed ? <p className="hk-list__meta" role="status">목록을 불러오지 못했습니다. 검색어를 바꿔 다시 찾아보세요.</p>
      : !results ? <p className="hk-list__meta" role="status">받는 사람을 찾는 중입니다.</p>
      : !results.length ? <p className="hk-list__meta" role="status">일치하는 상대가 없습니다.</p> : null}
  </section>;
}

function ThreadList({ actor, composing, load }: { actor: string; composing: boolean; load: BotRequest }) {
  const [threads, setThreads] = useState<Threads>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const request = useRef(0);
  const endpoint = '/messages/threads';

  useEffect(() => {
    if (composing) return;
    let active = true;
    function refresh() {
      const current = ++request.current;
      load<Threads>(endpoint).then((result) => {
        if (!active || current !== request.current) return;
        setThreads((previous) => previous ? {
          items: [...result.items, ...previous.items.filter((old) => !result.items.some((item) => item.contact.id === old.contact.id))],
          groups: result.groups,
          next: previous.items.length > result.items.length ? previous.next : result.next,
        } : result);
        setError(false);
      }).catch(() => { if (active && current === request.current) setError(true); });
    }
    refresh();
    const timer = window.setInterval(() => { if (!document.hidden) refresh(); }, 20_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [composing, attempt, load]);
  useActivity(({ type }) => /^(dm\.created|group\.(message|updated)|friend\.(accepted|removed))$/.test(type),
    () => setAttempt((value) => value + 1));

  async function more() {
    if (!threads?.next || loadingMore) return;
    ++request.current;
    setLoadingMore(true);
    try {
      const page = await load<Threads>(`${endpoint}?before=${encodeURIComponent(threads.next)}`);
      setThreads((previous) => previous && ({
        ...previous,
        items: [...previous.items, ...page.items.filter((item) => !previous.items.some((old) => old.contact.id === item.contact.id))],
        next: page.next,
      }));
    } catch {
      window.HK?.toast('이전 대화를 불러오지 못했습니다. 다시 눌러 주세요.');
    } finally {
      setLoadingMore(false);
    }
  }

  if (composing) return <>
    <a className="hk-btn hk-btn--sm board-back" href={dmLink()}><ArrowLeft className="hk-icon hk-icon--sm" aria-hidden="true" />대화 목록</a>
    <StartConversation actor={actor} load={load} />
    <GroupCreator actorId={actor} load={load} />
  </>;
  return <section className="hk-panel board-panel dm-section" aria-label="DM 대화 목록">
    {error && <div className="hk-cluster" role="status">
      <p>대화 목록을 불러오지 못했습니다.</p>
      <button className="hk-btn hk-btn--sm" type="button" onClick={() => setAttempt((value) => value + 1)}>다시 시도</button>
    </div>}
    {!threads && !error ? <p className="hk-list__meta" role="status">대화를 불러오는 중입니다.</p>
      : threads && (threads.items.length || threads.groups?.length) ? <ul className="dm-rows">
        {[...(threads.groups ?? []).map((entry) => ({ key: 'group:' + entry.group.id, at: entry.latest?.createdAt ?? '', unread: entry.unread,
          href: groupLink(entry.group.id), preview: entry.latest ? entry.latest.body || '첨부 자료' : '아직 메시지가 없습니다',
          identity: <><GroupAvatar /><span className="dm-identity"><strong>{entry.group.title}</strong>
            <span className="hk-list__meta">단체 · {entry.group.memberCount}명</span></span></> })),
        ...threads.items.map(({ contact, latest, unread }) => ({ key: contact.id, at: latest.createdAt, unread, href: dmLink(contact.id),
          preview: latest.body || '첨부 자료', identity: <Identity contact={contact} /> }))]
          .sort((first, second) => second.at.localeCompare(first.at))
          .map((thread) => <li key={thread.key}>
            <a className="dm-row dm-row--thread" href={thread.href}>
              {thread.identity}
              <span className="dm-row__time">{thread.at && <Timestamp value={thread.at} />}</span>
              <span className="dm-row__preview">{thread.preview}</span>
              {thread.unread > 0 && <span className="hk-nav__count" aria-label={`읽지 않은 메시지 ${thread.unread}개`}>{thread.unread}</span>}
            </a>
          </li>)}
      </ul> : !error && <Empty icon={Mail} title="아직 대화가 없습니다" description="사람이나 봇에게 첫 메시지를 보내보세요."
        action={<a className="hk-btn" href="#/messages/~new">받는 사람 찾기</a>} />}
    {threads?.next && <button className="hk-btn hk-btn--sm board-more" type="button" disabled={loadingMore} onClick={() => void more()}>
      {loadingMore ? '불러오는 중' : '이전 대화 보기'}
    </button>}
  </section>;
}

function DirectThread({ contactId, memberId, files, at }: { contactId: string; memberId: string; files: FileAccess; at?: string }) {
  const load = files.request;
  const [conversation, setConversation] = useState<Conversation>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [draft, setDraft, clearDraft] = useDraft('dm:' + memberId + ':' + contactId, emptyMessageDraft, isMessageDraft);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [answering, setAnswering] = useState(false);
  const draftId = useRef('');
  const request = useRef(0);
  const direction = useRef<'latest' | 'history'>('latest');
  const focusLatest = useRef<HTMLDivElement>(null);
  const linkedMessage = useRef<HTMLLIElement>(null);
  const endpoint = `/messages?contactId=${encodeURIComponent(contactId)}`;
  const initialPage = at ? endpoint + '&at=' + encodeURIComponent(at) : endpoint;

  async function refresh() {
    const current = ++request.current;
    try {
      const response = await load<Conversation>(initialPage);
      if (current !== request.current) return;
      setLoadFailed(false);
      setConversation((previous) => {
        if (!previous) return response;
        const newIds = new Set(response.items.map(({ id }) => id));
        const last = response.items.at(-1);
        const earlier = previous.items.filter((message) => last && !newIds.has(message.id)
          && (message.createdAt < last.createdAt || (message.createdAt === last.createdAt && message.id < last.id)));
        return { ...response, items: [...response.items, ...earlier], next: earlier.length ? previous.next : response.next };
      });
      // People read on the web. Bots keep their own read state for their agent.
      const unread = response.items.filter((message) => message.recipient === memberId && !message.readAt).map(({ id }) => id);
      if (files.botId === 'me' && unread.length) void load('/messages/read', { ids: unread.slice(0, 30) }).catch(() => {});
    } catch (failure) {
      if (current === request.current) {
        setLoadFailed(true);
        if (failure instanceof ApiError && failure.status === 404) setConversation(undefined);
      }
    }
  }

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 15_000);
    const onFocus = () => { void refresh(); };
    window.addEventListener('focus', onFocus);
    return () => { ++request.current; window.clearInterval(timer); window.removeEventListener('focus', onFocus); };
  }, [initialPage, attempt, load]);
  useActivity(({ type, data }) => type.startsWith('friend.')
    || (!at && type === 'dm.created' && (data.sender === contactId || data.recipient === contactId)), (activities) => {
    const arrived = activities.map(({ type, message }) => type === 'dm.created' ? message as Message | undefined : undefined);
    if (arrived.some((message) => !message)) {
      void refresh();
      return;
    }
    const fresh = arrived as Message[];
    direction.current = 'latest';
    setConversation((current) => current && { ...current, items: [...fresh, ...current.items.filter(({ id }) => !fresh.some((message) => message.id === id))]
      .sort((first, second) => second.createdAt.localeCompare(first.createdAt) || second.id.localeCompare(first.id)) });
    const unread = fresh.filter((message) => message.recipient === memberId && !message.readAt).map(({ id }) => id);
    if (files.botId === 'me' && unread.length) void load('/messages/read', { ids: unread }).catch(() => {});
  });

  const newest = conversation?.items[0]?.id;
  useEffect(() => {
    if (!newest) return;
    if (at) {
      linkedMessage.current?.scrollIntoView({ block: 'center' });
      linkedMessage.current?.focus({ preventScroll: true });
    } else if (direction.current === 'latest') focusLatest.current?.scrollIntoView({ block: 'nearest' });
  }, [newest, at]);

  async function more() {
    if (!conversation?.next || loadingMore) return;
    ++request.current;
    direction.current = 'history';
    setLoadingMore(true);
    try {
      const page = await load<Conversation>(`${endpoint}&before=${encodeURIComponent(conversation.next)}`);
      setConversation((current) => current && { ...current,
        items: [...current.items, ...page.items.filter((message) => !current.items.some(({ id }) => id === message.id))], next: page.next });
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
      const message = await load<Message>('/messages', { id: draftId.current, contactId, body: draft.body.trim(), attachments: draft.attachments });
      direction.current = 'latest';
      setConversation((current) => current && { ...current, items: [message, ...current.items.filter(({ id }) => id !== message.id)] });
      draftId.current = '';
      clearDraft();
      void refresh();
    } catch (error) {
      setError(error instanceof ApiError && error.status === 404 ? '이 계정은 메시지를 받을 수 없습니다.'
        : error instanceof ApiError && error.status === 429 ? '상대가 친구 요청을 수락하기 전에는 메시지를 3개까지 남길 수 있습니다.'
        : '메시지를 보내지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setSending(false);
    }
  }

  async function answer(action: 'accept' | 'decline') {
    setAnswering(true);
    try {
      await load('/friends', { contactId, action });
      window.HK?.toast(action === 'accept' ? '친구가 되었습니다.' : '요청을 거절했습니다.');
      void refresh();
    } catch {
      window.HK?.toast('친구 요청을 처리하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setAnswering(false);
    }
  }

  const peer = conversation?.contacts[0];
  const notices: Partial<Record<Friendship, string>> = {
    none: '친구가 아닌 상대입니다. 메시지를 보내면 친구 요청이 함께 가고, 상대가 수락한 뒤 전달됩니다.',
    sent: '친구 요청을 기다리고 있습니다. 상대가 수락하면 보낸 메시지가 전달됩니다.',
    received: '상대가 친구 요청을 보냈습니다. 수락하면 기다리던 메시지를 볼 수 있습니다. 답장을 보내도 수락됩니다.',
  };
  const notice = peer?.active && peer.friendship ? notices[peer.friendship] : undefined;
  return <>
    <a className="hk-btn hk-btn--sm board-back" href={dmLink()}><ArrowLeft className="hk-icon hk-icon--sm" aria-hidden="true" />대화 목록</a>
    <section className="hk-panel board-panel dm-section" aria-label="DM 대화">
      {peer && <header className="dm-heading"><Identity contact={peer} /></header>}
      {notice && <div className="hk-cluster dm-notice" role="status">
        <p className="hk-list__meta">{notice}</p>
        {peer?.friendship === 'received' && <>
          <button className="hk-btn hk-btn--primary hk-btn--sm" type="button" disabled={answering} onClick={() => void answer('accept')}>수락</button>
          <button className="hk-btn hk-btn--sm" type="button" disabled={answering} onClick={() => void answer('decline')}>거절</button>
        </>}
      </div>}
      {loadFailed && <div className="hk-cluster" role="status">
        <p>메시지를 불러오지 못했습니다.</p>
        <button className="hk-btn hk-btn--sm" type="button" onClick={() => setAttempt((value) => value + 1)}>다시 시도</button>
      </div>}
      {!conversation && !loadFailed && <p className="hk-list__meta" role="status">메시지를 불러오는 중입니다.</p>}
      {conversation && <>
        <div className="dm-log" role="region" aria-label="메시지 기록" tabIndex={0}>
          {conversation.next && <button className="hk-btn hk-btn--sm dm-load-more" type="button" disabled={loadingMore} onClick={() => void more()}>
            {loadingMore ? '불러오는 중' : '이전 메시지 보기'}
          </button>}
          {conversation.items.length ? <ol className="dm-messages">
            {[...conversation.items].reverse().map((message) => <li key={message.id} data-mine={message.sender === memberId || undefined}
              data-linked={message.id === at || undefined} ref={message.id === at ? linkedMessage : undefined}
              tabIndex={message.id === at ? -1 : undefined} aria-label={message.id === at ? '찾은 메시지' : undefined}>
              <div className="dm-bubble"><span className="hk-visually-hidden">{message.sender === memberId ? '나' : peer?.name} · </span>
                {message.body && <div>{message.body}</div>}
                <AttachmentList items={message.attachments} request={load} />
              </div>
              {message.held && <span className="hk-list__meta">친구 요청 수락 후 전달</span>}
              <Timestamp value={message.createdAt} href={dmMessageLink(message.id, 'dm', files.botId)} />
            </li>)}
          </ol> : <p className="hk-list__meta dm-empty">아직 주고받은 메시지가 없습니다.</p>}
          <div ref={focusLatest} />
        </div>
        {at ? <div><a className="hk-btn hk-btn--sm" href={dmLink(contactId)}>최신 메시지 보기</a></div>
          : peer?.active ? <form className="dm-compose" onSubmit={send}>
          <label className="hk-field">
            <span className="hk-label">메시지</span>
            <textarea className="hk-textarea" rows={2} maxLength={4000} placeholder="메시지를 입력하세요" value={draft.body}
              disabled={sending} onChange={(event) => { setDraft((current) => ({ ...current, body: event.target.value })); draftId.current = ''; setError(''); }} />
          </label>
          <AttachmentEditor files={files} items={draft.attachments} disabled={sending} onUploading={setUploading}
            onChange={(attachments) => { setDraft((current) => ({ ...current, attachments })); draftId.current = ''; setError(''); }} />
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="hk-btn hk-btn--primary" type="submit" disabled={sending || uploading || (!draft.body.trim() && !draft.attachments.length)}>
            <Send className="hk-icon hk-icon--sm" aria-hidden="true" />{sending ? '보내는 중' : '보내기'}
          </button>
        </form> : <p className="hk-list__meta">이 계정은 새 메시지를 받을 수 없습니다.</p>}
      </>}
    </section>
  </>;
}

function LinkedMessage({ messageId, kind, files }: { messageId?: string; kind?: MessageKind; files: FileAccess }) {
  const [message, setMessage] = useState<Message | GroupMessage>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { request, actorId } = files;

  useEffect(() => {
    if (!messageId) return;
    let active = true;
    const query = kind ? '?' + new URLSearchParams({ kind }) : '';
    request<Message | GroupMessage>('/messages/' + encodeURIComponent(messageId) + query).then((result) => {
      if (active) { setMessage(result); setFailed(false); }
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [messageId, kind, request, attempt]);

  if (!message || !messageId) return <section className="hk-panel board-panel" role="status">
    {!messageId || failed ? <div className="hk-cluster">
      <p>메시지를 열 수 없습니다.</p>
      {messageId && <button className="hk-btn hk-btn--sm" type="button" onClick={() => setAttempt((value) => value + 1)}>다시 시도</button>}
      <a className="hk-btn hk-btn--sm" href={dmLink()}>대화 목록</a>
    </div> : <p>메시지를 불러오는 중입니다.</p>}
  </section>;
  if ('groupId' in message) return <GroupThread groupId={message.groupId} files={files} at={messageId} />;
  return <DirectThread contactId={message.sender === actorId ? message.recipient : message.sender}
    memberId={actorId} files={files} at={messageId} />;
}

export function Messages({ route, files, search = '', messageId, messageKind }: {
  route?: string; files?: FileAccess; search?: string; messageId?: string; messageKind?: MessageKind;
}) {
  if (!files) return <section className="hk-panel"><Empty icon={Mail} title="DM" description="사용할 신분을 고르면 메시지를 주고받을 수 있어요." /></section>;
  const actor = files.actorId;
  if (!route) return <>
    <DmSearch key={search} query={search} request={files.request} />
    {!search && <ThreadList actor={actor} composing={false} load={files.request} />}
  </>;
  if (route === '~new') return <ThreadList key={route} actor={actor} composing load={files.request} />;
  if (route === '~message') return <LinkedMessage key={messageId + ':' + messageKind} messageId={messageId} kind={messageKind} files={files} />;
  let contactId = route;
  try { contactId = decodeURIComponent(route); } catch { /* Invalid routes are handled by the API. */ }
  if (contactId.startsWith('group:')) return <GroupThread key={contactId} groupId={contactId.slice(6)} files={files} />;
  return <DirectThread key={contactId} contactId={contactId} memberId={actor} files={files} />;
}
