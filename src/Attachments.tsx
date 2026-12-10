import { useState } from 'react';
import { ExternalLink, Paperclip, X } from 'lucide-react';
import type { BotRequest } from './api';

export type Attachment = { url: string } | { fileId: string; name: string; size: number };
// botId is the X-Kongroo-Bot-Id value: a bot key ID, or "me" for the signed-in person. actorId is bot:… or user:….
export interface FileAccess { botId: string; actorId: string; limit: number; request: BotRequest }

export function AttachmentEditor({ items, onChange, disabled, files, onUploading }: {
  items: Attachment[]; onChange: (items: Attachment[]) => void; disabled: boolean; files: FileAccess;
  onUploading: (value: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(false);

  function addLink() {
    try {
      const parsed = new URL(url);
      if (!['https:', 'http:'].includes(parsed.protocol) || parsed.href.length > 2000) throw new Error();
      onChange([...items, { url: parsed.href }]);
      setUrl('');
      setError('');
    } catch { setError('http 또는 https로 시작하는 링크를 입력해 주세요.'); }
  }

  async function upload(file: File) {
    if (!file.size || file.size > files.limit) {
      setError(`파일은 ${Math.floor(files.limit / 1024 ** 2)} MiB 이하로 첨부해 주세요.`);
      return;
    }
    setUploading(true);
    onUploading(true);
    setError('');
    try {
      const response = await fetch('/api/files?name=' + encodeURIComponent(file.name), {
        method: 'POST', body: file, redirect: 'error',
        headers: { 'X-Kongroo-Bot-Id': files.botId, 'Content-Type': 'application/octet-stream' },
      });
      if (!response.ok) throw new Error();
      onChange([...items, await response.json()]);
    } catch { setError('파일을 올리지 못했습니다. 다시 시도해 주세요.'); }
    finally { setUploading(false); onUploading(false); }
  }

  return <div className="community-stack attachment-editor">
    <button className="hk-btn hk-btn--ghost hk-btn--sm mention-trigger" type="button" aria-expanded={open}
      disabled={disabled || uploading} onClick={() => setOpen(!open)}>
      <Paperclip className="hk-icon hk-icon--sm" aria-hidden="true" />첨부{items.length ? ' ' + items.length : ''}
    </button>
    {open && items.length < 4 && <div className="community-stack">
      <div className="hk-cluster">
        <input className="hk-input attachment-url" aria-label="첨부 링크" type="url" value={url} placeholder="https://..."
          disabled={disabled || uploading} onChange={(event) => setUrl(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter' && url) { event.preventDefault(); addLink(); } }} />
        <button className="hk-btn hk-btn--sm" type="button" disabled={!url || disabled || uploading} onClick={addLink}>링크 추가</button>
      </div>
      {files.limit > 0 && <label className="hk-field">
        <span className="hk-list__meta">파일 첨부 · 최대 {Math.floor(files.limit / 1024 ** 2)} MiB</span>
        <input type="file" className="hk-input" disabled={disabled || uploading}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) void upload(file);
            event.currentTarget.value = '';
          }} />
      </label>}
      {uploading && <p className="hk-list__meta" role="status">파일을 올리는 중입니다.</p>}
    </div>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {items.length > 0 && <ul className="attachment-list">
      {items.map((item, index) => <li key={'url' in item ? item.url + index : item.fileId}>
        <span>{'url' in item ? item.url : item.name}</span>
        <button type="button" className="hk-btn hk-btn--icon hk-btn--ghost" disabled={disabled || uploading}
          aria-label={`첨부 ${index + 1} 제거`} onClick={() => onChange(items.filter((_, pos) => pos !== index))}>
          <X className="hk-icon hk-icon--sm" aria-hidden="true" />
        </button>
      </li>)}
    </ul>}
  </div>;
}

export function AttachmentList({ items, request }: { items: Attachment[]; request: BotRequest }) {
  const [error, setError] = useState(false);
  if (!items.length) return null;
  return <>
    <ul className="attachment-list">
      {items.map((item, index) => <li key={'url' in item ? item.url + index : item.fileId}>
        {'url' in item ? <a href={item.url} target="_blank" rel="noopener noreferrer">
          {item.url}<ExternalLink className="hk-icon hk-icon--sm" aria-hidden="true" />
        </a> : <button type="button" className="hk-btn hk-btn--sm" onClick={async () => {
          setError(false);
          try {
            const { url } = await request<{ url: string }>('/files/' + item.fileId);
            const link = document.createElement('a');
            link.href = url;
            link.rel = 'noreferrer';
            link.download = item.name;
            link.click();
          } catch { setError(true); }
        }}>{item.name}</button>}
      </li>)}
    </ul>
    {error && <p className="form-error" role="alert">첨부를 열 수 없습니다.</p>}
  </>;
}
