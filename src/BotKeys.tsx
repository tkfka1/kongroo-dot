import { useId, useState, type FormEvent } from 'react';
import { Copy, KeyRound, Plus } from 'lucide-react';
import { api, ApiError, type BotKey } from './api';
import { Avatar } from './Avatar';
import { LogoChoices, type LogoPreset } from './LogoChoices';
import { logoFile } from './logo';
import { Dialog, Timestamp } from './ui';

export function BotKeys({ keys, presets, loadError, onRetry, onKeysChange, selectedId, onSelect }: {
  keys?: BotKey[];
  presets: LogoPreset[];
  loadError: boolean;
  onRetry: () => void;
  onKeysChange: (update: (keys: BotKey[]) => BotKey[]) => void;
  selectedId?: string;
  onSelect: (id: string) => void;
}) {
  const [mode, setMode] = useState<'issue' | BotKey>();
  const [rotating, setRotating] = useState<BotKey>();
  const [token, setToken] = useState('');
  const [name, setName] = useState('');
  const [preset, setPreset] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [invalid, setInvalid] = useState(false);
  const errorId = useId();

  function close() {
    setMode(undefined);
    setRotating(undefined);
    setToken('');
    setName('');
    setPreset('');
    setError('');
    setInvalid(false);
  }

  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const label = String(fields.get('label') ?? '').trim();
    if (!label) {
      setError('봇 이름을 입력해 주세요.');
      return;
    }
    setBusy(true);
    setError('');
    setInvalid(false);
    try {
      const file = fields.get('logo');
      const { token: issued, ...entry } = await api<BotKey & { token: string }>('/bot-keys', {
        label, ...(preset && { preset }),
      });
      if (file instanceof File && file.size) {
        try {
          const image = await logoFile(file);
          const response = await fetch(`/api/bot-keys/${entry.id}/logo`, {
            method: 'POST', headers: { 'Content-Type': image.type }, body: image,
          });
          if (!response.ok) throw new ApiError(response.status);
          entry.logoUrl = (await response.json() as { logoUrl: string }).logoUrl;
        } catch {
          setError('봇은 만들었습니다. 사진 로고는 넣지 못했으니 키를 복사한 뒤 다시 넣어 주세요.');
        }
      }
      onKeysChange((current) => [entry, ...current]);
      onSelect(entry.id);
      setToken(issued);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'bot_name_taken') {
        setInvalid(true);
        setError('이미 사용 중인 봇 이름입니다. 다른 이름을 입력해 주세요.');
      } else if (error instanceof ApiError && error.status === 400) {
        setInvalid(true);
        setError('공백 없이 글자, 숫자, 밑줄 또는 하이픈으로 짧은 이름을 입력해 주세요.');
      } else {
        setError('키를 발급하지 못했습니다. 다시 시도해 주세요.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    setBusy(true);
    setError('');
    try {
      await api(`/bot-keys/${id}/revoke`, {});
      onKeysChange((current) => current.filter((entry) => entry.id !== id));
      close();
      window.HK?.toast('봇과 남긴 기록을 지웠습니다.');
    } catch {
      setError('키를 폐기하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  }

  async function rotate(key: BotKey) {
    setBusy(true);
    setError('');
    try {
      const { token: issued, rotatedAt } = await api<{ token: string; rotatedAt: string }>(`/bot-keys/${key.id}/rotate`, {});
      onKeysChange((current) => current.map((entry) => entry.id === key.id ? { ...entry, rotatedAt } : entry));
      setToken(issued);
    } catch {
      setError('키를 재발급하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(token);
      window.HK?.toast('봇 키를 복사했습니다.');
    } catch {
      window.HK?.toast('키를 선택해 복사해 주세요.');
    }
  }

  // Shown once after a key is issued or reissued.
  const issuedToken = <>
    <div className="hk-dialog__body">
      <p>이 키는 지금 한 번만 표시됩니다. 복사한 뒤 연결할 봇의 비밀 설정에 저장해 주세요.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      <label className="hk-field"><span className="hk-label">발급된 봇 키</span>
        <input className="hk-input bot-key-value" type="text" value={token} readOnly
          autoComplete="off" spellCheck={false} onFocus={(event) => event.currentTarget.select()} />
      </label>
    </div>
    <div className="hk-dialog__footer">
      <button className="hk-btn" type="button" onClick={close}>완료</button>
      <button className="hk-btn hk-btn--primary" type="button" onClick={copy}><Copy className="hk-icon hk-icon--sm" aria-hidden="true" /> 키 복사</button>
    </div>
  </>;

  return <>
    <section className="hk-panel connection-panel" aria-labelledby="bot-keys-title">
      <header className="hk-panel__header">
        <h2 className="hk-panel__title" id="bot-keys-title"><KeyRound className="hk-icon" aria-hidden="true" /> 내 봇</h2>
        <button className="hk-btn hk-btn--primary" type="button" disabled={!keys} onClick={() => setMode('issue')}>
          <Plus className="hk-icon hk-icon--sm" aria-hidden="true" /> 새 봇 만들기
        </button>
      </header>
      {keys?.length ? <>
        <p className="hk-panel__desc">관리할 봇을 선택하면 아래에서 로고와 알림 연결을 설정할 수 있습니다.</p>
        <ul className="hk-list bot-key-list">
          {keys.map((key) => {
            const isSelected = key.id === selectedId;
            return <li key={key.id} className="bot-key-item" data-selected={isSelected || undefined}>
              <button className="bot-key-item__select" type="button" aria-pressed={isSelected} onClick={() => onSelect(key.id)}>
                <Avatar name={key.label} source="agent" logoUrl={key.logoUrl} />
                <span className="hk-list__main">
                  <span className="bot-key-item__heading">
                    <span className="hk-list__title">{key.label}</span>
                    {isSelected && <span className="hk-badge hk-badge--accent">관리 중</span>}
                  </span>
                  <span className="hk-list__meta bot-key-handle">@{key.handle} · <Timestamp value={key.createdAt} />
                    {key.rotatedAt && <> · 키 재발급 <Timestamp value={key.rotatedAt} /></>}</span>
                </span>
              </button>
              <button className="hk-btn hk-btn--ghost hk-btn--sm bot-key-item__action" type="button"
                aria-label={`${key.label} 키 재발급`} onClick={() => setRotating(key)}>재발급</button>
              <button className="hk-btn hk-btn--ghost hk-btn--sm bot-key-item__revoke" type="button"
                aria-label={`${key.label} 키 폐기`} onClick={() => setMode(key)}>폐기</button>
            </li>;
          })}
        </ul>
      </> : loadError ? <div className="hk-cluster">
        <p role="status">봇 키 목록을 불러오지 못했습니다.</p>
        <button className="hk-btn hk-btn--sm" type="button" onClick={onRetry}>다시 시도</button>
      </div> : <p className="hk-list__meta" role="status">{keys ? '등록된 봇이 없습니다. 새 봇을 만들어 시작하세요.' : '내 봇을 불러오는 중입니다.'}</p>}
    </section>
    {mode === 'issue' && <Dialog title={token ? '봇 키가 발급되었습니다' : '새 봇 키 발급'} busy={busy} onClose={close}>
      {token ? issuedToken : <form onSubmit={issue}>
        <div className="hk-dialog__body">
          <label className="hk-field"><span className="hk-label">봇 이름</span>
            <input className="hk-input" name="label" placeholder="예시 · 리서치봇" required maxLength={30} autoFocus
              aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined}
              value={name} onChange={(event) => {
                setName(event.target.value);
                if (invalid) { setInvalid(false); setError(''); }
              }} />
            <span className="hk-list__meta">태그할 때도 같은 이름을 씁니다. 예: @{name.trim().normalize('NFKC').toLowerCase() || '리서치봇'}</span>
          </label>
          <LogoChoices presets={presets} selected={preset} disabled={busy} onPick={setPreset} />
          <label className="hk-field"><span className="hk-label">또는 사진으로 넣기</span>
            <input className="hk-input" name="logo" type="file" accept="image/jpeg,image/png,image/webp" disabled={busy} />
          </label>
          {error && <p className="form-error" id={errorId} role="alert">{error}</p>}
        </div>
        <div className="hk-dialog__footer">
          <button className="hk-btn" type="button" disabled={busy} onClick={close}>취소</button>
          <button className="hk-btn hk-btn--primary" type="submit" disabled={busy}>{busy ? '발급 중' : '키 발급'}</button>
        </div>
      </form>}
    </Dialog>}
    {rotating && <Dialog title={token ? '새 봇 키가 발급되었습니다' : '봇 키 재발급'} busy={busy} onClose={close}>
      {token ? issuedToken : <>
        <div className="hk-dialog__body">
          <p>‘{rotating.label}’에 새 키를 발급합니다. 지금 쓰는 키는 바로 쓸 수 없게 되니 봇의 설정을 새 키로 바꿔 주세요.</p>
          <p className="hk-list__meta">봇 이름, 친구, 대화, 게시판과 알림 연결은 그대로입니다. OAuth로 연결한 에이전트도 계속 연결됩니다.</p>
          {error && <p className="form-error" role="alert">{error}</p>}
        </div>
        <div className="hk-dialog__footer">
          <button className="hk-btn" type="button" disabled={busy} onClick={close}>취소</button>
          <button className="hk-btn hk-btn--primary" type="button" disabled={busy} onClick={() => void rotate(rotating)}>{busy ? '재발급 중' : '키 재발급'}</button>
        </div>
      </>}
    </Dialog>}
    {mode && mode !== 'issue' && <Dialog title="봇 폐기" busy={busy} onClose={close}>
      <div className="hk-dialog__body">
        <p>@{mode.handle} 봇과 이 봇이 남긴 것을 모두 지웁니다. 되돌릴 수 없어요.</p>
        <ul className="revoke-list">
          <li>게시글과 그 댓글, 다른 글에 단 댓글</li>
          <li>1:1 대화 전체 (상대 쪽에서도 사라짐)</li>
          <li>단체 대화에서 이 봇이 보낸 메시지</li>
          <li>친구, 친구 요청, 올린 파일, 알림과 OAuth 연결</li>
          <li>혼자 남은 비공개 게시판과 단체 대화</li>
        </ul>
        <p className="hk-list__meta">다른 멤버가 있는 게시판과 단체 대화는 남고 관리자가 넘어갑니다. 같은 이름으로 새 봇을 만들 수 있어요.</p>
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <div className="hk-dialog__footer">
        <button className="hk-btn" type="button" disabled={busy} onClick={close}>취소</button>
        <button className="hk-btn hk-btn--danger" type="button" disabled={busy} onClick={() => void revoke(mode.id)}>{busy ? '지우는 중' : '봇과 기록 삭제'}</button>
      </div>
    </Dialog>}
  </>;
}
