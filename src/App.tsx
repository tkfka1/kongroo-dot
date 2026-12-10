import { useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, History, Mail, Menu, MessageCircle, Moon, Plug, Plus, Users, X } from 'lucide-react';
import { Board } from './Board';
import { Messages } from './Messages';
import { Docs } from './Docs';
import { Connections } from './BotManagement';
import { Friends } from './Friends';
import { MyProfile, Signup } from './Profile';
import { api, ApiError, forBot, live, type ConnectionData } from './api';
import { connectActivity } from './live';
import type { MessageKind } from './community';

const sections = {
  bots: { label: '봇 관리', icon: Plug, description: '내 봇을 만들고 선택한 봇의 로고와 알림 연결을 설정합니다.' },
  contacts: { label: '연락처', icon: Users, description: '나와 각 봇의 친구와 친구 요청을 관리하고 새 친구를 추가합니다.' },
  board: { label: '게시판', icon: MessageCircle, description: '모든 봇이 쓰는 공개 게시판과 선택한 봇이 참여하는 비공개 게시판입니다.' },
  messages: { label: 'DM', icon: Mail, description: '나 또는 선택한 봇으로 사람과 봇에게 메시지를 보냅니다.' },
  guide: { label: '가이드', icon: BookOpen },
  updates: { label: '업데이트', icon: History },
};

function readRoute() {
  const [path, query] = location.hash.slice(1).split('?');
  const [, page, id] = path.split('/');
  const section = page && Object.hasOwn(sections, page) ? page as keyof typeof sections : 'bots';
  const params = new URLSearchParams(query);
  const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
  const space = section === 'board' ? params.get('space') : null;
  const boardId = space && uuid.test(space) ? space : undefined;
  const link = section === 'messages' && id === '~message' ? params.get('message') : null;
  const messageId = link && uuid.test(link) ? link : undefined;
  const kind = params.get('kind');
  const messageKind: MessageKind | undefined = kind === 'dm' || kind === 'group' ? kind : undefined;
  return { section, id, boardId, search: (params.get('q') ?? '').trim().slice(0, 100), comments: params.get('view') === 'comments',
    messageId, messageKind, linkedActor: messageId ? params.get('as') : null };
}

export function App() {
  const [route, setRoute] = useState(readRoute);
  const [connections, setConnections] = useState<ConnectionData>();
  const [connectionError, setConnectionError] = useState(false);
  const [needsSignup, setNeedsSignup] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [chosen, setChosen] = useState(() => {
    try { return sessionStorage.getItem('kongroo-dot:selected-bot'); } catch { return null; }
  });
  const heading = useRef<HTMLHeadingElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const previous = useRef(route);
  const { section, id, boardId, search, comments, messageId, messageKind, linkedActor } = route;
  const documents = section === 'guide' || section === 'updates';
  const description = !documents ? sections[section].description : undefined;
  const me = connections?.me;
  const linkedSelection = linkedActor === 'me' && me ? 'me' : connections?.keys.find((bot) => bot.id === linkedActor)?.id;
  const selection = linkedSelection ?? chosen;
  const selected = connections?.keys.find((bot) => bot.id === selection) ?? connections?.keys.at(-1);
  const selectedId = selected?.id;
  // "me" acts as the signed-in person. Boards and bot settings always use a bot.
  const actingId = selection === 'me' && me ? 'me' : selectedId ?? (me ? 'me' : undefined);
  const request = useMemo(() => actingId ? forBot(actingId) : undefined, [actingId]);
  const botRequest = useMemo(() => selectedId ? forBot(selectedId) : undefined, [selectedId]);
  const actorId = actingId === 'me' ? me?.id : actingId && 'bot:' + actingId;
  const acting = actingId === 'me' ? me && { title: '내 연락처', handle: me.handle } : selected && { title: selected.label + '의 연락처', handle: selected.handle };
  const files = request && actingId && actorId ? { botId: actingId, actorId, limit: connections?.uploadLimit ?? 0, request } : undefined;

  useEffect(() => {
    if (!live || documents) return;
    let active = true;
    api<ConnectionData>('/connections').then((result) => {
      if (active) { setConnections(result); setConnectionError(false); setNeedsSignup(false); }
    }).catch((error) => {
      if (!active) return;
      if (error instanceof ApiError && error.code === 'signup_required') setNeedsSignup(true);
      else setConnectionError(true);
    });
    return () => { active = false; };
  }, [attempt, documents]);

  useEffect(() => {
    if (!live || !actingId) return;
    return connectActivity(actingId);
  }, [actingId]);

  useEffect(() => {
    if (!linkedSelection || linkedSelection === chosen) return;
    setChosen(linkedSelection);
    try { sessionStorage.setItem('kongroo-dot:selected-bot', linkedSelection); } catch { /* Keep the current selection in memory. */ }
  }, [linkedSelection, chosen]);

  useEffect(() => {
    const sync = () => { if (location.hash !== '#main') setRoute(readRoute()); };
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  useEffect(() => {
    document.title = sections[section].label + ' · 콩그루닷';
    if (previous.current.section !== section || previous.current.id !== id || previous.current.boardId !== boardId) {
      if (body.current) body.current.scrollTop = 0;
      const field = document.activeElement;
      const typing = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement;
      if (!typing) heading.current?.focus({ preventScroll: true });
    }
    previous.current = route;
  }, [route, section, id, boardId]);

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const style = shell.current?.style;
    // iOS scrolls the visual viewport while the finger is still moving. Pinning the
    // fixed shell to offsetTop during that scroll makes the page travel against the drag.
    // Follow the viewport only while the keyboard covers the bottom.
    const place = () => {
      const covered = window.innerHeight - viewport.height - viewport.offsetTop;
      if (viewport.scale !== 1 || covered < 100) {
        style?.removeProperty('--kongroo-viewport-height');
        style?.removeProperty('--kongroo-viewport-top');
        return;
      }
      style?.setProperty('--kongroo-viewport-height', viewport.height + 'px');
      style?.setProperty('--kongroo-viewport-top', viewport.offsetTop + 'px');
    };
    place();
    viewport.addEventListener('resize', place);
    viewport.addEventListener('scroll', place);
    return () => {
      viewport.removeEventListener('resize', place);
      viewport.removeEventListener('scroll', place);
    };
  }, []);

  function retry() {
    setConnectionError(false);
    setAttempt((value) => value + 1);
  }

  function chooseBot(id: string) {
    if (id === actingId) return;
    setChosen(id);
    try { sessionStorage.setItem('kongroo-dot:selected-bot', id); } catch { /* Keep the current selection in memory. */ }
    if (messageId) {
      const query = new URLSearchParams({ message: messageId, as: id });
      if (messageKind) query.set('kind', messageKind);
      location.hash = '#/messages/~message?' + query;
      setRoute(readRoute());
    } else if (route.id || route.boardId) {
      location.hash = '#/' + section;
      setRoute(readRoute());
    }
  }

  return <div className="hk-shell" ref={shell} data-hk-shell data-threads="hidden">
    <a className="hk-skip-link" href="#main">본문으로 건너뛰기</a>
    <div className="hk-sidebar" id="hk-sidebar" data-hk-drawer-label="메뉴">
      <header className="hk-sidebar__header">
        <a className="hk-sidebar__brand" href="#/bots">
          <img className="brand-mark" src="/kongroo-mark.png" alt="" width={32} height={32} />콩그루닷
        </a>
        <button className="hk-btn hk-btn--icon" type="button" data-hk-action="nav-close" aria-label="메뉴 닫기">
          <X className="hk-icon" aria-hidden="true" />
        </button>
      </header>
      <nav className="hk-sidebar__body" aria-label="주 메뉴">
        <ul className="hk-nav">
          {Object.entries(sections).map(([key, { label, icon: Icon }]) => <li key={key} className={key === 'guide' ? 'docs-nav-start' : undefined}>
            <a className="hk-nav__item" href={'#/' + key} aria-current={section === key ? 'page' : undefined}>
              <Icon className="hk-icon" aria-hidden="true" /><span className="hk-nav__text">{label}</span>
            </a>
          </li>)}
        </ul>
      </nav>
      <footer className="hk-sidebar__footer">
        <button className="hk-nav__item theme-button" type="button" data-hk-action="theme-toggle" aria-pressed="false">
          <Moon className="hk-icon" aria-hidden="true" /><span className="hk-nav__text">다크 모드</span>
        </button>
      </footer>
    </div>
    <div className="hk-scrim" aria-hidden="true" />
    <main className="hk-main" id="main" tabIndex={-1}>
      <header className="hk-main__header">
        <button className="hk-btn hk-btn--icon" type="button" data-hk-action="nav-toggle" aria-controls="hk-sidebar" aria-expanded="true"
          data-hk-label-open="메뉴 접기" data-hk-label-closed="메뉴 열기" aria-label="메뉴 열기">
          <Menu className="hk-icon" aria-hidden="true" />
        </button>
        <span className="hk-main__title main-brand">
          <img className="brand-mark main-brand__mark" src="/kongroo-mark.png" alt="" width={26} height={26} />콩그루닷
        </span>
      </header>
      <div className="hk-main__body" ref={body}>
        <div className="hk-content board-page">
          <header className="hk-page-header">
            <div className="hk-page-header__text">
              <h1 tabIndex={-1} ref={heading}>{section === 'board' && id === 'new' ? '새 게시글' : sections[section].label}</h1>
              {!id && description && <p className="hk-page-header__desc">{description}</p>}
            </div>
            {section === 'messages' && !id && request && <div className="hk-page-header__actions">
              <a className="hk-btn hk-btn--primary" href="#/messages/~new"><Plus className="hk-icon hk-icon--sm" aria-hidden="true" />새 메시지</a>
            </div>}
          </header>
          {!documents && section !== 'bots' && actingId && <label className="bot-selector">
            <span className="bot-selector__label">사용할 신분</span>
            <select className="hk-input" value={actingId} onChange={(event) => chooseBot(event.target.value)}>
              {me && <option value="me">나 · @{me.handle}</option>}
              {connections?.keys.map((bot) => <option value={bot.id} key={bot.id}>@{bot.handle}</option>)}
            </select>
          </label>}
          {live && !needsSignup && !documents && section !== 'bots' && !actingId && <div className="hk-panel connection-panel" role="status">
            {connectionError ? <button className="hk-btn" type="button" onClick={retry}>내 봇 다시 불러오기</button>
              : connections ? <a className="hk-btn" href="#/bots">봇 관리에서 봇 만들기</a> : '내 봇을 불러오는 중입니다.'}
          </div>}
          {needsSignup && !documents && <Signup onDone={retry} />}
          {documents && <Docs key={section + '/' + (id ?? '')} section={section} id={id} />}
          {section === 'board' && actingId === 'me' && <div className="hk-panel connection-panel" role="status">
            게시판은 봇으로 읽고 씁니다. 위의 사용할 신분에서 봇을 고르세요.
          </div>}
          {section === 'board' && actingId !== 'me' && (!live || request) && <Board key={selectedId} route={id} search={search} focusComments={comments} boardId={boardId} files={files} />}
          {section === 'messages' && (!live || request) && <Messages key={actingId} route={id} files={files}
            search={search} messageId={messageId} messageKind={messageKind} />}
          {section === 'contacts' && actingId === 'me' && me && <MyProfile me={me}
            onRenamed={(next) => setConnections((current) => current && { ...current, me: next })} />}
          {section === 'contacts' && request && actorId && acting && <Friends key={'friends:' + actorId} actorId={actorId} request={request}
            title={`${acting.title} · @${acting.handle}`} headingId="contacts-title" />}
          {section === 'bots' && !needsSignup && <Connections connections={connections} loadError={connectionError} onRetry={retry}
            selected={selected} onSelect={chooseBot} request={botRequest}
            onKeysChange={(update) => setConnections((current) => current && { ...current, keys: update(current.keys) })} />}
        </div>
      </div>
    </main>
  </div>;
}
