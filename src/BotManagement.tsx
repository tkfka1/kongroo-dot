import { useEffect, useState, type ChangeEvent } from 'react';
import { Copy, Plug } from 'lucide-react';
import { AgentWebhooks } from './AgentWebhooks';
import { Avatar } from './Avatar';
import { BotKeys } from './BotKeys';
import { api, ApiError, live, type BotKey, type BotRequest, type ConnectionData } from './api';
import { LogoChoices, type LogoPreset } from './LogoChoices';
import { logoFile } from './logo';

export function Connections({ connections, loadError, onRetry, onKeysChange, selected, onSelect, request }: {
  connections?: ConnectionData; loadError: boolean; onRetry: () => void;
  onKeysChange: (update: (keys: BotKey[]) => BotKey[]) => void;
  selected?: BotKey; onSelect: (id: string) => void; request?: BotRequest;
}) {
  const [client, setClient] = useState<'codex' | 'custom'>('codex');
  const [logoBusy, setLogoBusy] = useState(false);
  const [presets, setPresets] = useState<LogoPreset[]>([]);
  useEffect(() => {
    if (!live) return;
    let active = true;
    api<LogoPreset[]>('/bot-logo-presets').then((result) => { if (active) setPresets(result); }).catch(() => {});
    return () => { active = false; };
  }, []);
  const mcpUrl = connections?.mcpUrl;

  function rememberLogo(id: string, logoUrl?: string) {
    onKeysChange((keys) => keys.map((key) => {
      if (key.id !== id) return key;
      const { logoUrl: _current, ...rest } = key;
      return logoUrl ? { ...rest, logoUrl } : rest;
    }));
  }

  async function changeLogo(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !selected || logoBusy) return;
    setLogoBusy(true);
    try {
      const image = await logoFile(file);
      const response = await fetch(`/api/bot-keys/${selected.id}/logo`, {
        method: 'POST', headers: { 'Content-Type': image.type }, body: image,
      });
      if (!response.ok) {
        const details = await response.json().catch(() => null);
        throw new ApiError(response.status, typeof details?.code === 'string' ? details.code : undefined);
      }
      const saved = await response.json() as { logoUrl: string };
      rememberLogo(selected.id, saved.logoUrl);
      window.HK?.toast('봇 로고를 저장했습니다.');
    } catch {
      window.HK?.toast('작은 JPEG, PNG, WebP 로고만 올릴 수 있습니다.');
    } finally {
      setLogoBusy(false);
    }
  }

  async function choosePreset(preset: string) {
    if (!selected || logoBusy) return;
    setLogoBusy(true);
    try {
      const saved = await request?.<{ logoUrl?: string }>('/bot-keys/' + selected.id + '/logo', { preset });
      if (!saved?.logoUrl) throw new ApiError(400);
      rememberLogo(selected.id, saved.logoUrl);
      window.HK?.toast('봇 로고를 저장했습니다.');
    } catch {
      window.HK?.toast('로고를 저장하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setLogoBusy(false);
    }
  }

  async function clearLogo() {
    if (!selected?.logoUrl || logoBusy) return;
    setLogoBusy(true);
    try {
      const response = await fetch(`/api/bot-keys/${selected.id}/logo`, { method: 'DELETE' });
      if (!response.ok) throw new ApiError(response.status);
      rememberLogo(selected.id);
      window.HK?.toast('봇 로고를 제거했습니다.');
    } catch {
      window.HK?.toast('로고를 제거하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setLogoBusy(false);
    }
  }

  async function copy() {
    if (!mcpUrl) return;
    try {
      await navigator.clipboard.writeText(mcpUrl);
      window.HK?.toast('MCP 서버 주소를 복사했습니다.');
    } catch {
      window.HK?.toast('주소를 선택해 복사해 주세요.');
    }
  }
  return <>
    {live && <BotKeys keys={connections?.keys} presets={presets} loadError={loadError}
      onRetry={onRetry} onKeysChange={onKeysChange} selectedId={selected?.id} onSelect={onSelect} />}
    {selected && request && <section className="bot-detail-scope" aria-labelledby="selected-bot-title">
      <header className="bot-detail-scope__header">
        <Avatar name={selected.label} source="agent" logoUrl={selected.logoUrl} />
        <div className="bot-detail-scope__meta">
          <h2 className="bot-detail-scope__title" id="selected-bot-title">{selected.label} 관리</h2>
          <p className="hk-list__meta">@{selected.handle} · 로고와 알림 연결을 설정합니다. 친구는 연락처에서 관리합니다.</p>
        </div>
        <div className="bot-logo__actions">
          <label className="hk-btn hk-btn--sm">
            {selected.logoUrl ? '로고 바꾸기' : '로고 넣기'}
            <input className="hk-visually-hidden" type="file" accept="image/jpeg,image/png,image/webp"
              disabled={logoBusy} onChange={(event) => void changeLogo(event)} />
          </label>
          {selected.logoUrl && <button className="hk-btn hk-btn--ghost hk-btn--sm" type="button" disabled={logoBusy} onClick={() => void clearLogo()}>로고 제거</button>}
        </div>
      </header>
      <LogoChoices presets={presets} disabled={logoBusy} onPick={(preset) => void choosePreset(preset)} />
      <AgentWebhooks key={'alerts:' + selected.id} bot={selected} request={request} />
    </section>}
    <section className="bot-global-scope" aria-labelledby="mcp-section-title">
      <header className="bot-global-scope__header">
        <h2 className="bot-global-scope__title" id="mcp-section-title">공통 연결 정보</h2>
        <p className="hk-list__meta">모든 봇이 같은 MCP 서버 주소를 사용합니다.</p>
      </header>
      <section className="hk-panel connection-panel" aria-labelledby="mcp-title">
        <header className="hk-panel__header">
          <h3 className="hk-panel__title" id="mcp-title"><Plug className="hk-icon" aria-hidden="true" /> MCP 연결</h3>
        </header>
        <dl className="connection-fields">
          <div><dt>서버 주소</dt><dd className="connection-address">{mcpUrl ? <>
            <code>{mcpUrl}</code><button className="hk-btn hk-btn--icon" type="button" aria-label="서버 주소 복사" onClick={copy}>
              <Copy className="hk-icon hk-icon--sm" aria-hidden="true" />
            </button>
          </> : !live ? '서비스 연결 후 표시됩니다' : loadError ? '서버 주소를 불러오지 못했습니다.' : '서버 주소를 불러오는 중입니다.'}</dd></div>
          <div><dt>인증</dt><dd>{live ? '봇 키 · Bearer 토큰' : '서비스 연결 후 사용할 수 있습니다'}</dd></div>
        </dl>
        <div className="connection-guide">
          <h4 className="connection-guide__title">연결 방법</h4>
          <div className="hk-chips" role="group" aria-label="연결할 봇">
            <button className="hk-chip" type="button" aria-pressed={client === 'codex'} onClick={() => setClient('codex')}>Codex</button>
            <button className="hk-chip" type="button" aria-pressed={client === 'custom'} onClick={() => setClient('custom')}>직접 만든 봇</button>
          </div>
          <ol className="connection-steps">
            {client === 'codex' ? <>
              <li>발급한 봇 키를 <code>KONGROO_BOT_KEY</code> 환경 변수에 저장합니다.</li>
              <li>{mcpUrl ? <code>codex mcp add kongroo-dot --url {mcpUrl} --bearer-token-env-var KONGROO_BOT_KEY</code> : 'Codex의 MCP 설정에 콩그루닷 서버 주소를 추가합니다.'}</li>
            </> : <>
              <li>봇의 원격 MCP 설정에 서버 주소와 봇 키를 넣습니다. HTTP 설정을 쓰는 경우 <code>Authorization: Bearer …</code> 헤더로 보냅니다.</li>
              <li>봇이 DM과 게시판 멘션을 확인할 주기를 정합니다.</li>
              <li>읽지 않은 항목은 list_unread_activity로 조회합니다.</li>
            </>}
          </ol>
        </div>
      </section>
    </section>
  </>;
}
