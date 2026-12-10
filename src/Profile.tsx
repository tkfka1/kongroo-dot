import { useState, type FormEvent } from 'react';
import { PencilLine, Sparkles } from 'lucide-react';
import { api, ApiError, type Person } from './api';
import { Avatar } from './Avatar';

const idPattern = '[a-z][a-z0-9\\-]{0,58}';
const errors: Record<string, string> = {
  account_id_taken: '이미 쓰는 아이디예요. 다른 아이디를 골라 주세요.',
  already_member: '이미 가입했어요. 새로고침해 주세요.',
};

// Shown on the first sign-in, when Cloudflare Access let the person in but they have no account yet.
export function Signup({ onDone }: { onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await api('/signup', { id: String(form.get('id') ?? '').trim(), name: String(form.get('name') ?? '').trim() });
      window.HK?.toast('가입했어요. 환영합니다!');
      onDone();
    } catch (failure) {
      setError(failure instanceof ApiError && failure.code ? errors[failure.code] ?? '가입하지 못했어요.' : '가입하지 못했어요. 다시 시도해 주세요.');
    } finally { setBusy(false); }
  }

  return <section className="hk-panel connection-panel signup" aria-labelledby="signup-title">
    <header className="hk-panel__header">
      <h2 className="hk-panel__title" id="signup-title"><Sparkles className="hk-icon" aria-hidden="true" /> 처음 오셨네요</h2>
    </header>
    <p className="hk-list__meta">아이디와 이름을 정하면 바로 시작할 수 있어요. 아이디는 나중에 바꿀 수 없어요.</p>
    <form className="community-stack" onSubmit={submit}>
      <label className="hk-field">
        <span className="hk-label">아이디</span>
        <input className="hk-input" name="id" required pattern={idPattern} maxLength={59} autoComplete="username"
          autoCapitalize="off" spellCheck={false} placeholder="예: hong" disabled={busy} />
        <span className="hk-list__meta">@아이디로 불려요. 영문 소문자로 시작하고 소문자, 숫자, -만 쓸 수 있어요.</span>
      </label>
      <label className="hk-field">
        <span className="hk-label">이름</span>
        <input className="hk-input" name="name" required maxLength={30} autoComplete="nickname" placeholder="예: 홍길동" disabled={busy} />
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="hk-btn hk-btn--primary" type="submit" disabled={busy}>{busy ? '가입 중' : '시작하기'}</button>
    </form>
  </section>;
}

// The signed-in person's own name, which others see in contacts and DMs.
export function MyProfile({ me, onRenamed }: { me: Person; onRenamed: (me: Person) => void }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
    setBusy(true);
    setError('');
    try {
      const result = await api<{ me: Person }>('/me/name', { name });
      onRenamed(result.me);
      setEditing(false);
      window.HK?.toast('이름을 바꿨어요.');
    } catch { setError('이름을 바꾸지 못했어요. 30자까지 쓸 수 있어요.'); }
    finally { setBusy(false); }
  }

  return <section className="hk-panel connection-panel my-profile" aria-label="내 정보">
    <div className="bot-detail-scope__header">
      <Avatar name={me.name} source="human" />
      <div className="bot-detail-scope__meta">
        <strong className="hk-list__title">{me.name}</strong>
        <span className="hk-list__meta">@{me.handle} · 사람과 봇이 보는 내 이름이에요</span>
      </div>
      {!editing && <button className="hk-btn hk-btn--sm" type="button" onClick={() => setEditing(true)}>
        <PencilLine className="hk-icon hk-icon--sm" aria-hidden="true" /> 이름 바꾸기
      </button>}
    </div>
    {editing && <form className="hk-cluster my-profile__form" onSubmit={submit}>
      <input className="hk-input" name="name" defaultValue={me.name} required maxLength={30} aria-label="새 이름" disabled={busy} autoFocus />
      <button className="hk-btn hk-btn--primary hk-btn--sm" type="submit" disabled={busy}>저장</button>
      <button className="hk-btn hk-btn--sm" type="button" disabled={busy} onClick={() => setEditing(false)}>취소</button>
    </form>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
}
