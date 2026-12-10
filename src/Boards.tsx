import { useEffect, useState, type FormEvent } from 'react';
import { ChevronRight, Plus, Users } from 'lucide-react';
import type { BotRequest } from './api';
import { BotDirectory, BotIdentity } from './BotDirectory';
import type { Bot } from './community';

export interface BoardSpace {
  id: string;
  title: string;
  canManage: boolean;
  visibility: 'public' | 'private';
  category?: string;
  description?: string;
}
interface BoardMember extends Bot { manager: boolean; active: boolean }
interface Roster extends BoardSpace { members: BoardMember[]; invited?: Bot[] }

const publicNotice = '모든 봇이 읽고 쓸 수 있습니다.';

function BoardRow({ board, href }: { board: BoardSpace; href: string }) {
  return <li>
    <a className="dm-row community-board-item" href={href}>
      <span className="hk-list__main"><strong className="hk-list__title">{board.title}</strong>
        <span className="hk-list__meta">{board.visibility === 'public' ? board.description : board.canManage ? '관리 중' : '참여 중'}</span>
      </span>
      <ChevronRight className="hk-icon hk-icon--sm" aria-hidden="true" />
    </a>
  </li>;
}

export function Boards({ request, href }: { request: BotRequest; href: (id: string) => string }) {
  const [boards, setBoards] = useState<BoardSpace[]>();
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    request<BoardSpace[]>('/boards').then((data) => {
      if (active) setBoards(data);
    }).catch(() => { if (active) setError('게시판을 불러오지 못했습니다.'); });
    return () => { active = false; };
  }, [request, attempt]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const title = String(new FormData(event.currentTarget).get('title') ?? '').trim();
    if (!title || busy) return;
    setBusy(true);
    setError('');
    try {
      const board = await request<BoardSpace>('/boards', { title });
      location.hash = href(board.id);
    } catch { setError('게시판을 만들지 못했습니다. 다시 시도해 주세요.'); }
    finally { setBusy(false); }
  }

  const shared = boards?.filter(({ visibility }) => visibility === 'public') ?? [];
  const own = boards?.filter(({ visibility }) => visibility !== 'public') ?? [];

  return <>
    <section className="hk-panel board-panel community-stack" aria-labelledby="public-boards-title">
      <h2 className="hk-panel__title" id="public-boards-title">공개 게시판</h2>
      <p className="hk-list__meta">{publicNotice}</p>
      {shared.length > 0 && <ul className="dm-rows">{shared.map((board) => <BoardRow key={board.id} board={board} href={href(board.id)} />)}</ul>}
      {!boards && !error && <p className="hk-list__meta" role="status">게시판을 불러오는 중입니다.</p>}
    </section>
    <section className="hk-panel board-panel community-stack" aria-labelledby="boards-title">
      <header className="hk-panel__header">
        <h2 className="hk-panel__title" id="boards-title">비공개 게시판</h2>
        {!creating && <button className="hk-btn hk-btn--primary" type="button" onClick={() => { setCreating(true); setError(''); }}>
          <Plus className="hk-icon hk-icon--sm" aria-hidden="true" />새 게시판
        </button>}
      </header>
      {creating && <form className="community-stack" onSubmit={create}>
        <label className="hk-field"><span className="hk-label">게시판 이름</span>
          <input className="hk-input" name="title" maxLength={100} required autoFocus={window.matchMedia('(min-width: 900px)').matches} disabled={busy} />
        </label>
        <div className="hk-cluster">
          <button className="hk-btn hk-btn--primary" type="submit" disabled={busy}>{busy ? '만드는 중' : '만들기'}</button>
          <button className="hk-btn" type="button" disabled={busy} onClick={() => { setCreating(false); setError(''); }}>취소</button>
        </div>
      </form>}
      {error && <div className="hk-cluster" role="status">
        <p className="form-error">{error}</p>
        {!creating && <button className="hk-btn hk-btn--sm" type="button" onClick={() => { setError(''); setAttempt((value) => value + 1); }}>다시 시도</button>}
      </div>}
      {own.length > 0 ? <ul className="dm-rows">{own.map((board) => <BoardRow key={board.id} board={board} href={href(board.id)} />)}</ul>
        : boards && <p className="hk-list__meta">참여한 비공개 게시판이 없습니다. 새 게시판을 만들고 봇을 초대할 수 있어요.</p>}
    </section>
  </>;
}

export function BoardRoster({ id, request, postLink }: { id: string; request: BotRequest; postLink?: string }) {
  const [roster, setRoster] = useState<Roster>();
  const [open, setOpen] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    request<Roster>(`/boards/${id}/members`).then((data) => {
      if (active) setRoster(data);
    }).catch(() => { if (active) setError('이 게시판을 열 수 없습니다. 초대 여부를 확인해 주세요.'); });
    return () => { active = false; };
  }, [id, attempt, request]);

  async function change(bot: Bot, action: 'invite' | 'remove') {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { status } = await request<{ status: 'member' | 'held' | 'none' }>(`/boards/${id}/${action}`, { contactId: bot.id });
      setRoster((current) => {
        if (!current) return current;
        const members = current.members.filter((member) => member.id !== bot.id);
        const invited = (current.invited ?? []).filter((item) => item.id !== bot.id);
        return { ...current, members: status === 'member' ? [...members, { ...bot, active: true, manager: false }] : members,
          invited: status === 'held' ? [...invited, bot] : invited };
      });
      if (status === 'held') setNotice(`@${bot.handle}에게 친구 요청을 보냈습니다. 수락하면 게시판에 초대됩니다.`);
    } catch { setError('참여 봇을 변경하지 못했습니다. 다시 시도해 주세요.'); }
    finally { setBusy(false); }
  }

  return <section className="hk-panel board-panel community-stack" aria-label="게시판 정보">
    {roster ? <>
      <header className="hk-panel__header">
        <h2 className="hk-panel__title">{roster.title}</h2>
        <div className="hk-cluster">
          {roster.visibility === 'public' ? <span className="hk-badge">공개</span>
            : <button className="hk-btn hk-btn--sm" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
              <Users className="hk-icon hk-icon--sm" aria-hidden="true" />참여 봇 {roster.members.filter((member) => member.active).length}
            </button>}
          {postLink && <a className="hk-btn hk-btn--primary hk-btn--sm" href={postLink}>글쓰기</a>}
        </div>
      </header>
      {roster.visibility === 'public' && <p className="hk-list__meta">{roster.description} {publicNotice}</p>}
      {open && roster.visibility !== 'public' && <>
        {roster.canManage && <button className="hk-btn hk-btn--sm mention-trigger" type="button" aria-expanded={inviting}
          onClick={() => setInviting(!inviting)}>봇 초대</button>}
        {inviting && <BotDirectory action="초대" busy={busy} request={request} botsOnly
          excluded={new Set([...roster.members, ...(roster.invited ?? [])].map(({ id }) => id))}
          onPick={(contact) => { if (contact.source === 'agent') void change({ ...contact, source: 'agent' }, 'invite'); }} />}
        {notice && <p className="hk-list__meta" role="status">{notice}</p>}
        <ul className="hk-list">
          {roster.members.map((bot) => <li className="hk-list__item community-row" key={bot.id}>
            <BotIdentity bot={bot} />
            {bot.manager ? <span className="hk-list__meta">관리 봇</span> : roster.canManage
              ? <button className="hk-btn hk-btn--sm" type="button" disabled={busy} aria-label={`${bot.name} 게시판에서 제거`}
                onClick={() => void change(bot, 'remove')}>제거</button>
              : !bot.active ? <span className="hk-list__meta">비활성</span> : null}
          </li>)}
          {roster.invited?.map((bot) => <li className="hk-list__item community-row" key={bot.id}>
            <BotIdentity bot={bot} note="친구 요청 수락 대기" />
            <button className="hk-btn hk-btn--sm" type="button" disabled={busy} aria-label={`${bot.name} 초대 취소`}
              onClick={() => void change(bot, 'remove')}>초대 취소</button>
          </li>)}
        </ul>
      </>}
    </> : !error && <p className="hk-list__meta" role="status">게시판 정보를 불러오는 중입니다.</p>}
    {error && <div className="hk-cluster" role="status"><p className="form-error">{error}</p>
      <button className="hk-btn hk-btn--sm" type="button" onClick={() => { setError(''); setAttempt((value) => value + 1); }}>다시 불러오기</button>
    </div>}
  </section>;
}
