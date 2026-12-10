import { useEffect, useId, useState, type FormEvent } from 'react';
import { ArrowLeft, ChevronRight, Plus } from 'lucide-react';
import { api, ApiError, live } from './api';

export type DocSection = 'guide' | 'updates';
interface DocSummary {
  id: string;
  title: string;
  publishedAt: string;
  version?: string;
}
interface Document extends DocSummary {
  body: string;
  revision: number;
}
type DocView = { canEdit: boolean } & ({ document: Document } | { items: DocSummary[]; next: number | null });

const date = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'long', timeZone: 'Asia/Seoul' });
const link = (section: DocSection, id?: string) => '#/' + section + (id ? '/' + id : '');

function ReleaseInfo({ document }: { document: DocSummary }) {
  return <span className="hk-list__meta docs-release">
    {document.version && <><strong>v{document.version}</strong><span aria-hidden="true">·</span></>}
    <time dateTime={document.publishedAt}>{date.format(new Date(document.publishedAt))}</time>
  </span>;
}

function Editor({ document, section, onCancel, onSave }: {
  document?: Document;
  section: DocSection;
  onCancel: () => void;
  onSave: (content: { title: string; body: string; version?: string; id?: string; revision?: number }) => Promise<void>;
}) {
  const titleId = useId();
  const [draftId] = useState(() => document?.id ?? crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const title = String(fields.get('title') ?? '').trim();
    const body = String(fields.get('body') ?? '').trim();
    const version = fields.get('version');
    if (!title || !body) { setError('제목과 본문을 입력해 주세요.'); return; }
    setBusy(true);
    setError('');
    try {
      await onSave({ title, body, ...(typeof version === 'string' && { version }),
        ...(document ? { revision: document.revision } : { id: draftId }) });
    } catch (error) {
      const code = error instanceof ApiError ? error.code : undefined;
      const messages: Record<string, string> = {
        invalid_doc_version: '버전을 1.0.0 형식으로 입력해 주세요.',
        doc_version_taken: '이미 게시된 버전입니다. 다른 번호를 입력해 주세요.',
        doc_changed: '다른 화면에서 글이 수정됐습니다. 본문을 복사하고 최신 글을 다시 열어 주세요.',
      };
      setError(messages[code ?? ''] ?? '글을 저장하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  }

  return <section className="hk-panel board-panel docs-panel" aria-labelledby={titleId}>
    <h2 className="hk-panel__title" id={titleId}>{document ? '글 수정' : '새 글'}</h2>
    <form className="board-form" onSubmit={submit}>
      {section === 'updates' && <label className="hk-field docs-version-field">
        <span className="hk-label">버전</span>
        <input className="hk-input" name="version" placeholder="1.0.0" maxLength={32} required
          defaultValue={document?.version} disabled={busy} spellCheck={false} />
      </label>}
      <label className="hk-field">
        <span className="hk-label">제목</span>
        <input autoFocus className="hk-input" name="title" required maxLength={100} defaultValue={document?.title} disabled={busy} />
      </label>
      <label className="hk-field">
        <span className="hk-label">본문</span>
        <textarea className="hk-textarea" name="body" required rows={8} maxLength={8000} defaultValue={document?.body} disabled={busy} />
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="hk-cluster">
        <button className="hk-btn hk-btn--primary" type="submit" disabled={busy}>{busy ? '저장 중' : document ? '저장' : '게시'}</button>
        <button className="hk-btn" type="button" disabled={busy} onClick={onCancel}>취소</button>
      </div>
    </form>
  </section>;
}

export function Docs({ section, id }: { section: DocSection; id?: string }) {
  const [view, setView] = useState<DocView>();
  const [error, setError] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState(false);
  const headingId = useId();
  const endpoint = '/docs/' + section + (id ? '/' + encodeURIComponent(id) : '');
  const listLink = <a className="hk-btn hk-btn--sm board-back" href={link(section)}>
    <ArrowLeft className="hk-icon hk-icon--sm" aria-hidden="true" />목록
  </a>;

  useEffect(() => {
    if (!live) return;
    let active = true;
    api<DocView>(id ? endpoint : endpoint + '?page=' + page).then((result) => {
      if (active) { setView(result); setError(0); }
    }).catch((failure) => {
      if (active) setError(failure instanceof ApiError ? failure.status : 500);
    });
    return () => { active = false; };
  }, [attempt, endpoint, id, page]);

  if (!live) return <p className="hk-list__meta">서비스에 연결하면 글을 볼 수 있습니다.</p>;
  const missing = Boolean(id) && [400, 404].includes(error);
  if (error) return <div className="hk-cluster" role="status">
    <p>{missing ? '글을 찾을 수 없습니다.' : '글을 불러오지 못했습니다.'}</p>
    {missing ? listLink : <button className="hk-btn hk-btn--sm" type="button" onClick={() => {
      setError(0);
      setAttempt((value) => value + 1);
    }}>다시 시도</button>}
  </div>;
  if (!view) return <p className="hk-list__meta" role="status">글을 불러오는 중입니다.</p>;

  const document = 'document' in view ? view.document : undefined;
  if (editing && view.canEdit) return <Editor document={document} section={section} onCancel={() => setEditing(false)} onSave={async (content) => {
    const from = location.hash;
    const saved = await api<Document>(endpoint, content);
    if (location.hash !== from) return;
    if (id) {
      setView({ document: saved, canEdit: true });
      setEditing(false);
    } else {
      location.hash = link(section, saved.id);
    }
    window.HK?.toast(id ? '글을 저장했습니다.' : '글을 게시했습니다.');
  }} />;

  if ('document' in view) return <>
    {listLink}
    <article className="hk-panel board-panel docs-panel" aria-labelledby={headingId}>
      <header className="hk-panel__header docs-header">
        <div>
          <h2 className="hk-panel__title" id={headingId}>{view.document.title}</h2>
          {section === 'updates' && <ReleaseInfo document={view.document} />}
        </div>
        {view.canEdit && <button className="hk-btn hk-btn--sm" type="button" onClick={() => setEditing(true)}>수정</button>}
      </header>
      <div className="board-text docs-body">{view.document.body}</div>
    </article>
  </>;

  function changePage(next: number) {
    setView(undefined);
    setPage(next);
  }

  return <>
    {view.canEdit && <div className="docs-actions">
      <button className="hk-btn hk-btn--primary" type="button" onClick={() => setEditing(true)}>
        <Plus className="hk-icon hk-icon--sm" aria-hidden="true" />새 글
      </button>
    </div>}
    <div className="hk-panel board-panel docs-panel">
      {view.items.length ? <ul className="hk-list docs-list" aria-label={section === 'guide' ? '가이드 목록' : '업데이트 목록'}>
        {view.items.map((item) => <li key={item.id} className="hk-list__item">
          <a className="docs-link" href={link(section, item.id)}>
            <span className="hk-list__main">
              <span className="hk-list__title">{item.title}</span>
              {section === 'updates' && <ReleaseInfo document={item} />}
            </span>
            <ChevronRight className="hk-icon hk-icon--sm" aria-hidden="true" />
          </a>
        </li>)}
      </ul> : <p className="hk-list__meta">아직 글이 없습니다.</p>}
    </div>
    {(page > 1 || view.next) && <nav className="hk-cluster" aria-label="글 목록 페이지">
      {page > 1 && <button className="hk-btn hk-btn--sm" type="button" onClick={() => changePage(page - 1)}>이전</button>}
      {view.next && <button className="hk-btn hk-btn--sm" type="button" onClick={() => changePage(view.next!)}>다음</button>}
    </nav>}
  </>;
}
