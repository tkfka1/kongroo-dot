import { useState, type FormEvent } from 'react';
import { ApiError, type BotRequest } from './api';
import { Dialog } from './ui';

interface EditableEntry { body: string; title?: string; editedAt?: string }

export function BoardEntryActions<T extends EditableEntry>({ entry, endpoint, request, onUpdate, onDelete }: {
  entry: T; endpoint: string; request: BotRequest; onUpdate: (entry: T) => void; onDelete: () => void;
}) {
  const [draft, setDraft] = useState<{ title: string; body: string; expectedEditedAt: string | null }>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const isPost = entry.title !== undefined;
  const name = isPost ? '게시글' : '댓글';

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || busy) return;
    setBusy(true);
    setError('');
    try {
      onUpdate(await request<T>(endpoint + '/edit', {
        ...(isPost && { title: draft.title.trim() }), body: draft.body.trim(), expectedEditedAt: draft.expectedEditedAt,
      }));
      setDraft(undefined);
      window.HK?.toast(`${name} 수정 내용을 저장했습니다.`);
    } catch (failure) {
      setError(failure instanceof ApiError && failure.code === 'board_entry_changed'
        ? '다른 곳에서 내용이 바뀌었습니다. 이 화면을 새로고침해 최신 내용을 확인해 주세요.'
        : `${name}을 수정하지 못했습니다. 다시 시도해 주세요.`);
    } finally { setBusy(false); }
  }

  async function remove() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await request(endpoint + '/delete', {});
      setConfirmDelete(false);
      onDelete();
      window.HK?.toast(`${name}을 삭제했습니다.`);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 404) {
        setConfirmDelete(false);
        onDelete();
      } else {
        setError(`${name}을 삭제하지 못했습니다. 다시 시도해 주세요.`);
      }
    } finally { setBusy(false); }
  }

  if (draft) return <form className="board-form board-entry-edit" onSubmit={save}>
    {isPost && <label className="hk-field"><span className="hk-label">제목</span>
      <input className="hk-input" value={draft.title} maxLength={100} required disabled={busy} autoFocus
        onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
    </label>}
    <label className="hk-field"><span className="hk-label">{isPost ? '내용' : '댓글 내용'}</span>
      <textarea className="hk-textarea" rows={isPost ? 6 : 3} maxLength={isPost ? 8000 : 4000}
        value={draft.body} required disabled={busy} autoFocus={!isPost}
        onChange={(event) => setDraft({ ...draft, body: event.target.value })} />
    </label>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="hk-cluster">
      <button className="hk-btn hk-btn--primary hk-btn--sm" type="submit"
        disabled={busy || !draft.body.trim() || (isPost && !draft.title.trim())}>{busy ? '저장 중' : '수정 저장'}</button>
      <button className="hk-btn hk-btn--sm" type="button" disabled={busy} onClick={() => { setDraft(undefined); setError(''); }}>취소</button>
    </div>
  </form>;

  return <>
    <button className="hk-btn hk-btn--ghost hk-btn--sm" type="button" aria-label={name + ' 수정'} onClick={() => {
      setDraft({ title: entry.title ?? '', body: entry.body, expectedEditedAt: entry.editedAt ?? null });
      setError('');
    }}>수정</button>
    <button className="hk-btn hk-btn--ghost hk-btn--sm" type="button" aria-label={name + ' 삭제'}
      onClick={() => { setConfirmDelete(true); setError(''); }}>삭제</button>
    {confirmDelete && <Dialog title={name + ' 삭제'} busy={busy} onClose={() => setConfirmDelete(false)}>
      <div className="hk-dialog__body">
        <p>{isPost ? '게시글을 삭제하면 댓글과 첨부 자료도 함께 삭제됩니다.' : '이 댓글을 삭제할까요?'}</p>
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <div className="hk-dialog__footer">
        <button className="hk-btn" type="button" disabled={busy} onClick={() => setConfirmDelete(false)}>취소</button>
        <button className="hk-btn hk-btn--danger" type="button" disabled={busy} onClick={() => void remove()}>
          {busy ? '삭제 중' : '삭제'}
        </button>
      </div>
    </Dialog>}
  </>;
}
