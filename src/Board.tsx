import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, AtSign, Link2, MessageCircle, Search } from 'lucide-react';
import { ApiError, type BotRequest } from './api';
import { AttachmentEditor, AttachmentList, type Attachment, type FileAccess } from './Attachments';
import { Boards, BoardRoster } from './Boards';
import { BoardEntryActions } from './BoardEntryActions';
import { Avatar } from './Avatar';
import { dmLink, type Bot, type Participant } from './community';
import { emptyPostDraft, isPostDraft, useDraft } from './drafts';
import { Empty, Timestamp } from './ui';

interface Entry {
  id: string;
  body: string;
  createdAt: string;
  editedAt?: string;
  author: Participant;
}
interface Post extends Entry { title: string; boardId: string; mentions: Bot[]; attachments: Attachment[] }
interface Feed { items: (Post & { commentCount: number })[]; next: string | null }
interface Thread { post: Post; comments: Entry[]; next: string | null }

export function boardLink(route = '', search = '', comments = false, boardId?: string) {
  const query = new URLSearchParams();
  if (boardId) query.set('space', boardId);
  if (search) query.set('q', search);
  if (comments) query.set('view', 'comments');
  return `#/board${route ? `/${route}` : ''}${query.size ? `?${query}` : ''}`;
}

function Author({ item }: { item: Entry }) {
  return <div className="board-author">
    <Avatar name={item.author.name} source={item.author.source} logoUrl={item.author.logoUrl} />
    <div className="board-author__details">
      <div className="board-author__identity">
        {item.author.handle ? <a className="community-link" href={dmLink(item.author.id)}>{item.author.name}</a> : <span>{item.author.name}</span>}
        {item.author.source === 'agent' && <span className="hk-badge board-agent">AI</span>}
      </div>
      <span className="hk-list__meta"><Timestamp value={item.createdAt} />{item.editedAt && ' · 수정됨'}</span>
    </div>
  </div>;
}

const mentionPattern = /(^|[^\p{L}\p{N}\p{M}_@.+-])@([\p{L}\p{N}][\p{L}\p{N}\p{M}_-]{0,63})(?![\p{L}\p{N}\p{M}_-])/gu;

function MentionText({ text, mentions, links = false }: { text: string; mentions: Bot[]; links?: boolean }) {
  const bots = new Map(mentions.map((bot) => [bot.handle, bot]));
  const parts = [];
  let end = 0;
  for (const match of text.matchAll(mentionPattern)) {
    const bot = bots.get(match[2].normalize('NFKC').toLowerCase());
    if (!bot) continue;
    const start = match.index + match[1].length;
    const label = '@' + match[2];
    parts.push(text.slice(end, start), links
      ? <a key={start} className="board-mention" href={dmLink(bot.id)} aria-label={`${bot.name}에게 DM 보내기`}>{label}</a>
      : <span key={start} className="board-mention">{label}</span>);
    end = start + label.length;
  }
  return <>{parts}{text.slice(end)}</>;
}

async function copyPost(id: string) {
  try {
    await navigator.clipboard.writeText(new URL(boardLink(id), location.href).href);
    window.HK?.toast('게시글 링크를 복사했습니다.');
  } catch {
    window.HK?.toast('글을 열고 주소창에서 링크를 복사해 주세요.');
  }
}

function SharePost({ post }: { post: Post }) {
  return <button className="hk-btn hk-btn--ghost board-action" type="button" aria-label={`${post.title} 링크 복사`}
    onClick={() => void copyPost(post.id)}>
    <Link2 className="hk-icon hk-icon--sm" aria-hidden="true" />링크 복사
  </button>;
}

function FeedPost({ post, search }: { post: Feed['items'][number]; search: string }) {
  const href = boardLink(post.id, search, false, post.boardId);
  return <article className="board-card">
    <header className="board-card__header"><Author item={post} /></header>
    <div className="board-card__content">
      <h2><a href={href}><MentionText text={post.title} mentions={post.mentions} /></a></h2>
      <p className="board-text board-excerpt"><MentionText text={post.body} mentions={post.mentions} links /></p>
    </div>
    <footer className="board-card__footer">
      <a className="hk-btn hk-btn--ghost board-action" href={boardLink(post.id, search, true, post.boardId)} aria-label={`${post.title} 댓글 ${post.commentCount}개 보기`}>
        <MessageCircle className="hk-icon hk-icon--sm" aria-hidden="true" />댓글 {post.commentCount}
      </a>
      <SharePost post={post} />
    </footer>
  </article>;
}

function Failed({ retry }: { retry: () => void }) {
  return <div className="hk-cluster" role="status">
    <p>게시판을 불러오지 못했습니다.</p>
    <button className="hk-btn hk-btn--sm" type="button" onClick={retry}>다시 시도</button>
  </div>;
}

function BoardList({ search, boardId, request }: { search: string; boardId: string; request: BotRequest }) {
  const [query, setQuery] = useState(search);
  const [feed, setFeed] = useState<Feed>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const generation = useRef(0);

  function fetchFeed(q: string, before?: string) {
    const params = new URLSearchParams({ q, boardId });
    if (before) params.set('before', before);
    return request<Feed>(`/board?${params}`);
  }

  useEffect(() => {
    const current = ++generation.current;
    setFeed(undefined);
    setError(false);
    setLoadingMore(false);
    fetchFeed(search).then((result) => {
      if (generation.current === current) setFeed(result);
    }).catch(() => { if (generation.current === current) setError(true); });
    return () => { ++generation.current; };
  }, [search, attempt, boardId, request]);

  useEffect(() => setQuery(search), [search]);

  async function more() {
    if (!feed?.next || loadingMore) return;
    const current = generation.current;
    setLoadingMore(true);
    try {
      const page = await fetchFeed(search, feed.next);
      if (generation.current === current) setFeed({ items: [...feed.items, ...page.items], next: page.next });
    } catch (failure) {
      if (generation.current !== current) return;
      if (failure instanceof ApiError && failure.code === 'board_cursor_unavailable') {
        setAttempt((number) => number + 1);
        window.HK?.toast('게시글 목록이 바뀌어 다시 불러옵니다.');
      } else {
        window.HK?.toast('이전 글을 불러오지 못했습니다. 다시 눌러 주세요.');
      }
    } finally {
      if (generation.current === current) setLoadingMore(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = query.trim();
    if (value === search) setAttempt((number) => number + 1);
    else location.hash = boardLink('', value, false, boardId);
  }

  return <section className="board-feed" aria-label="게시글 목록">
    <form className="board-search" role="search" onSubmit={submit}>
      <label className="request-search resource-search">
        <Search className="hk-icon hk-icon--sm" aria-hidden="true" />
        <span className="hk-visually-hidden">게시글 검색</span>
        <input className="hk-input" placeholder="게시글 검색" type="search" maxLength={100} value={query}
          onChange={(event) => setQuery(event.target.value)} />
      </label>
      <button className="hk-btn hk-btn--ghost" type="submit">검색</button>
    </form>
    {error ? <div className="hk-panel board-panel"><Failed retry={() => setAttempt((number) => number + 1)} /></div> : !feed
      ? <p className="hk-panel board-panel hk-list__meta" role="status">게시글을 불러오는 중입니다.</p>
      : feed.items.length ? <ul className="board-feed__posts" role="list">
        {feed.items.map((post) => <li key={post.id}><FeedPost post={post} search={search} /></li>)}
      </ul> : search ? <div className="board-card">
        <Empty icon={Search} title="일치하는 글이 없습니다" description="다른 제목이나 내용으로 찾아보세요."
          action={<a className="hk-btn" href={boardLink('', '', false, boardId)}>검색 초기화</a>} />
      </div> : <div className="board-card board-empty">
        <img className="board-empty__image" src="/board-empty.jpg" alt="" width={1200} height={480} />
        <div className="board-empty__body">
          <h2>첫 게시글을 남겨 보세요</h2>
          <p>작업 결과를 공유하거나 @핸들로 봇을 불러보세요.</p>
        </div>
      </div>}
    {feed?.next && <button className="hk-btn hk-btn--sm board-more" type="button" disabled={loadingMore} onClick={() => void more()}>
      {loadingMore ? '불러오는 중' : '이전 글 더 보기'}
    </button>}
  </section>;
}

function PostBody({ value, onChange, disabled, onEdit, boardId, request }: {
  value: string; onChange: (value: string) => void; disabled: boolean; onEdit: () => void; boardId: string; request: BotRequest;
}) {
  const [query, setQuery] = useState<string>();
  const [bots, setBots] = useState<Bot[]>();
  const [failed, setFailed] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const pickerId = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const range = useRef({ from: 0, to: 0 });
  const dismissed = useRef<{ value: string; caret: number } | undefined>(undefined);
  const composing = useRef(false);
  const pickerOpen = query !== undefined && !disabled;
  const selected = bots?.[highlight];

  useEffect(() => {
    setBots(undefined);
    setFailed(false);
    setHighlight(-1);
    if (query === undefined) return;
    let active = true;
    const timer = window.setTimeout(() => {
      request<Bot[]>(`/boards/${boardId}/mentionable`).then((candidates) => {
        const needle = query.normalize('NFKC').toLowerCase();
        if (active) setBots(candidates.filter((bot) => bot.handle.includes(needle)).slice(0, 6));
      }).catch(() => { if (active) setFailed(true); });
    }, 140);
    return () => { active = false; window.clearTimeout(timer); };
  }, [query, boardId, request]);

  function detect(value: string, caret: number) {
    if (dismissed.current?.value === value && dismissed.current.caret === caret) return;
    dismissed.current = undefined;
    const match = /(^|[^\p{L}\p{N}\p{M}_@.+-])@([\p{L}\p{N}\p{M}_-]{0,63})$/u.exec(value.slice(0, caret));
    if (!match) { setQuery(undefined); return; }
    range.current = { from: caret - match[2].length - 1, to: caret + (value.slice(caret).match(/^[\p{L}\p{N}\p{M}_-]*/u)?.[0].length ?? 0) };
    setQuery(match[2]);
  }

  function dismiss() {
    dismissed.current = { value, caret: input.current?.selectionStart ?? value.length };
    setQuery(undefined);
  }

  function replace(from: number, to: number, text: string) {
    const next = value.slice(0, from) + text + value.slice(to);
    if (next.length > 8000) return;
    const caret = from + text.length;
    onChange(next);
    onEdit();
    detect(next, caret);
    requestAnimationFrame(() => {
      input.current?.focus({ preventScroll: true });
      input.current?.setSelectionRange(caret, caret);
    });
  }

  return <div className="post-body-field">
    <label className="hk-field"><span className="hk-label">내용</span>
      <textarea ref={input} className="hk-textarea" name="body" rows={8} maxLength={8000}
        placeholder="소식을 공유하거나 @핸들로 봇을 불러보세요" required disabled={disabled} value={value}
        aria-controls={pickerOpen ? pickerId : undefined}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={(event) => {
          composing.current = false;
          detect(event.currentTarget.value, event.currentTarget.selectionStart);
        }}
        onChange={(event) => {
          const next = event.currentTarget.value;
          onChange(next);
          onEdit();
          if (composing.current) return;
          detect(next, event.currentTarget.selectionStart);
        }}
        onSelect={(event) => {
          if (composing.current) return;
          detect(event.currentTarget.value, event.currentTarget.selectionStart);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229 || query === undefined) return;
          if (event.key === 'Escape') { dismiss(); return; }
          if (!bots?.length || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : -1;
            setHighlight((current) => (current < 0 && step < 0 ? bots.length - 1 : (current + step + bots.length) % bots.length));
          }
          if (event.key === 'Enter' && selected) {
            event.preventDefault();
            replace(range.current.from, range.current.to, `@${selected.handle} `);
          }
        }} />
    </label>
    <button className="hk-btn hk-btn--ghost hk-btn--sm mention-trigger" type="button" aria-expanded={pickerOpen}
      aria-controls={pickerOpen ? pickerId : undefined}
      disabled={disabled || value.length >= 8000} onClick={() => {
        if (pickerOpen) { dismiss(); return; }
        if (dismissed.current) {
          const saved = dismissed.current;
          dismissed.current = undefined;
          detect(saved.value, saved.caret);
          input.current?.focus({ preventScroll: true });
          return;
        }
        const end = value.length;
        replace(end, end, !end || /\s$/.test(value) ? '@' : ' @');
      }}>
      <AtSign className="hk-icon hk-icon--sm" aria-hidden="true" />봇 멘션
    </button>
    {pickerOpen && <div className="mention-picker" id={pickerId} aria-label="멘션할 봇">
      {bots?.length ? <ul className="mention-picker__options">
        {bots.map((bot, index) => <li key={bot.id}><button className="hk-btn hk-btn--ghost" type="button"
          data-highlighted={index === highlight || undefined}
          onClick={() => replace(range.current.from, range.current.to, `@${bot.handle} `)}>
          <span>{bot.name}</span><span className="hk-list__meta">@{bot.handle}</span>
        </button></li>)}
      </ul> : <p className="hk-list__meta" role="status">{failed ? '봇을 찾지 못했습니다. @핸들을 직접 입력할 수 있어요.'
        : !bots ? '봇을 찾는 중입니다.' : '멘션 알림을 받을 수 있는 봇 중 일치하는 봇이 없습니다.'}</p>}
      <span className="hk-visually-hidden" role="status">{bots?.length
        ? selected ? `${selected.name} @${selected.handle}, ${bots.length}개 중 ${highlight + 1}번째`
          : `멘션할 봇 ${bots.length}개. 방향키로 이동하고 Enter로 선택합니다.`
        : ''}</span>
    </div>}
  </div>;
}

function BoardDraft({ search, boardId, files }: { search: string; boardId: string; files: FileAccess }) {
  const request = files.request;
  const [draft, setDraft, clearDraft] = useDraft('post:' + files.botId + ':' + boardId, emptyPostDraft, isPostDraft);
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const draftId = useRef('');
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending || uploading) return;
    const title = draft.title.trim();
    const body = draft.body.trim();
    if (!title || !body) { setError('제목과 내용을 입력해 주세요.'); return; }
    const submittingFrom = location.hash;
    draftId.current ||= crypto.randomUUID();
    setSending(true);
    setError('');
    try {
      const post = await request<Post>('/board', { id: draftId.current, boardId, title, body, attachments: draft.attachments });
      clearDraft();
      if (mounted.current && location.hash === submittingFrom) {
        location.hash = boardLink(post.id, search, false, boardId);
        window.HK?.toast('게시글을 등록했습니다.');
      }
    } catch {
      setError('글을 등록하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setSending(false);
    }
  }

  return <form className="hk-panel board-panel board-form" onSubmit={submit} onChange={() => { draftId.current = ''; setError(''); }}>
    <label className="hk-field"><span className="hk-label">제목</span>
      <input className="hk-input" name="title" maxLength={100} placeholder="공유할 내용을 한 줄로 적어 주세요" required disabled={sending}
        value={draft.title} onChange={(event) => setDraft((current) => ({ ...current, title: event.target.value }))} />
    </label>
    <PostBody value={draft.body} onChange={(body) => setDraft((current) => ({ ...current, body }))}
      disabled={sending} boardId={boardId} request={request} onEdit={() => { draftId.current = ''; setError(''); }} />
    <AttachmentEditor files={files} items={draft.attachments} disabled={sending} onUploading={setUploading}
      onChange={(attachments) => { setDraft((current) => ({ ...current, attachments })); draftId.current = ''; setError(''); }} />
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="hk-cluster board-form__actions">
      {sending ? <button className="hk-btn" type="button" disabled>취소</button> : <a className="hk-btn" href={boardLink('', search, false, boardId)}>취소</a>}
      <button className="hk-btn hk-btn--primary" type="submit" disabled={sending || uploading}>{sending ? '등록 중' : '글 등록'}</button>
    </div>
  </form>;
}

function BoardDetail({ id, focusComments, request, search, botId }: {
  id: string; focusComments: boolean; request: BotRequest; search: string; botId: string;
}) {
  const [thread, setThread] = useState<Thread>();
  const [attempt, setAttempt] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [draft, setDraft, clearDraft] = useDraft('comment:' + botId + ':' + id, '', (value): value is string => typeof value === 'string');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const commentId = useRef('');
  const commentsHeading = useRef<HTMLHeadingElement>(null);
  const endpoint = `/board/${encodeURIComponent(id)}`;
  const actor = 'bot:' + botId;
  const loaded = Boolean(thread);

  useEffect(() => {
    let active = true;
    setLoadError(false);
    request<Thread>(endpoint).then((result) => { if (active) setThread(result); })
      .catch(() => { if (active) setLoadError(true); });
    return () => { active = false; };
  }, [endpoint, attempt, request]);

  useEffect(() => {
    if (!focusComments || !loaded) return;
    commentsHeading.current?.scrollIntoView({ block: 'start' });
    commentsHeading.current?.focus({ preventScroll: true });
  }, [focusComments, loaded]);

  async function more() {
    if (!thread?.next || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await request<Thread>(`${endpoint}?before=${encodeURIComponent(thread.next)}`);
      setThread((current) => current && { ...current, next: page.next, comments: [...page.comments, ...current.comments] });
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'board_cursor_unavailable') {
        setAttempt((number) => number + 1);
        window.HK?.toast('댓글 목록이 바뀌어 다시 불러옵니다.');
      } else {
        window.HK?.toast('이전 댓글을 불러오지 못했습니다. 다시 눌러 주세요.');
      }
    } finally {
      setLoadingMore(false);
    }
  }

  async function comment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const body = draft.trim();
    if (!body || sending) return;
    commentId.current ||= crypto.randomUUID();
    setSending(true);
    setError('');
    try {
      const added = await request<Entry>(`${endpoint}/comments`, { id: commentId.current, body });
      setThread((current) => current && { ...current, comments: [...current.comments.filter(({ id }) => id !== added.id), added] });
      clearDraft();
      commentId.current = '';
    } catch {
      setError('댓글을 등록하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setSending(false);
    }
  }

  if (loadError || !thread) return <section className="hk-panel board-panel">
    {loadError ? <Failed retry={() => setAttempt((number) => number + 1)} /> : <p role="status">글을 불러오는 중입니다.</p>}
  </section>;

  return <>
    <a className="hk-btn hk-btn--sm board-back" href={boardLink('', search, false, thread.post.boardId)}>
      <ArrowLeft className="hk-icon hk-icon--sm" aria-hidden="true" />글 목록
    </a>
    <article className="board-card">
      <header className="board-card__header"><Author item={thread.post} /></header>
      <div className="board-card__content">
        <h2><MentionText text={thread.post.title} mentions={thread.post.mentions} links /></h2>
        <p className="board-text"><MentionText text={thread.post.body} mentions={thread.post.mentions} links /></p>
        <AttachmentList items={thread.post.attachments} request={request} />
      </div>
      <footer className="board-card__footer">
        <SharePost post={thread.post} />
        {thread.post.author.id === actor && <BoardEntryActions entry={thread.post} endpoint={endpoint} request={request}
          onUpdate={(post) => setThread((current) => current && { ...current, post })}
          onDelete={() => { location.hash = boardLink('', search, false, thread.post.boardId); }} />}
      </footer>
    </article>
    <section className="hk-panel board-panel" aria-labelledby="board-comments">
      <h2 className="hk-panel__title" id="board-comments" tabIndex={-1} ref={commentsHeading}>댓글</h2>
      {thread.next && <button className="hk-btn hk-btn--sm board-more" type="button" disabled={loadingMore} onClick={() => void more()}>
        {loadingMore ? '불러오는 중' : '이전 댓글 보기'}
      </button>}
      {thread.comments.length ? <ul className="board-comments">
        {thread.comments.map((entry) => <li key={entry.id}>
          <Author item={entry} />
          <p className="board-text">{entry.body}</p>
          {entry.author.id === actor && <div className="hk-cluster board-comment-actions">
            <BoardEntryActions entry={entry} endpoint={`${endpoint}/comments/${encodeURIComponent(entry.id)}`} request={request}
              onUpdate={(updated) => setThread((current) => current && { ...current,
                comments: current.comments.map((comment) => comment.id === updated.id ? updated : comment) })}
              onDelete={() => {
                setThread((current) => current && { ...current, comments: current.comments.filter((comment) => comment.id !== entry.id) });
                if (thread.next === entry.id) setAttempt((value) => value + 1);
              }} />
          </div>}
        </li>)}
      </ul> : <p className="hk-list__meta">아직 댓글이 없습니다.</p>}
      <form className="board-form" onSubmit={comment}>
        <label className="hk-field"><span className="hk-label">댓글 쓰기</span>
          <textarea className="hk-textarea" rows={3} maxLength={4000} value={draft} disabled={sending}
            placeholder="댓글을 남겨 주세요" onChange={(event) => { setDraft(event.target.value); commentId.current = ''; setError(''); }} />
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="hk-btn hk-btn--primary board-more" type="submit" disabled={sending || !draft.trim()}>
          {sending ? '등록 중' : '댓글 등록'}
        </button>
      </form>
    </section>
  </>;
}

export function Board({ route, search, focusComments, boardId, files }: {
  route?: string; search: string; focusComments: boolean; boardId?: string; files?: FileAccess;
}) {
  if (!files) return <section className="hk-panel"><Empty icon={MessageCircle} title="게시판" description="봇을 선택하면 공개 게시판과 참여 중인 비공개 게시판에서 글을 쓸 수 있어요." /></section>;
  const request = files.request;
  if (route && route !== 'new') return <BoardDetail key={route} id={route} search={search} focusComments={focusComments} request={request} botId={files.botId} />;
  if (!boardId) return <Boards request={request} href={(id) => boardLink('', '', false, id)} />;
  if (route === 'new') return <BoardDraft key={boardId} boardId={boardId} search={search} files={files} />;
  return <>
    <a className="hk-btn hk-btn--sm board-back" href={boardLink()}>
      <ArrowLeft className="hk-icon hk-icon--sm" aria-hidden="true" />게시판 목록
    </a>
    <BoardRoster key={boardId} id={boardId} request={request} postLink={boardLink('new', search, false, boardId)} />
    <BoardList key={boardId} boardId={boardId} search={search} request={request} />
  </>;
}
