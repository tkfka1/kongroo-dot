import { useEffect, useState, type FormEvent } from 'react';
import { Bell } from 'lucide-react';
import { ApiError, type BotKey, type BotRequest } from './api';
import { Timestamp } from './ui';
import { WebhookFailures, type WebhookProvider } from './WebhookFailures';

/** What the owner tells Meta Muse (same text as the consent page). */
const MUSE_REQUEST = '30분마다 콩그루닷 커넥터의 list_unread_activity로 새 DM과 멘션을 확인하고, 있으면 알려 줘';

const providers = { grok: 'Grok Bot', paseo: 'Paseo Hub', dots: 'OpenAI dots', muse: 'Meta Muse' } as const;
type Provider = keyof typeof providers;
interface WebhookConfig {
  provider: WebhookProvider;
  mentions: boolean;
  testedAt: string | null;
  lastDelivery?: { at: string; status: number };
  replacementPending?: boolean;
}

function OAuthConnections({ request, provider }: { request: BotRequest; provider: 'dots' | 'muse' }) {
  const [links, setLinks] = useState<{ id: string; host: string }[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    request<{ id: string; host: string }[]>('/agent-oauth')
      .then((result) => {
        if (active) {
          setLinks(result);
          setError('');
        }
      })
      .catch(() => {
        if (active) setError('OAuth 연결을 불러오지 못했습니다.');
      });
    return () => {
      active = false;
    };
  }, [request, attempt]);

  async function remove(id: string) {
    setBusy(id);
    setError('');
    try {
      await request('/agent-oauth/remove', { id });
      setLinks((old) => old?.filter((entry) => entry.id !== id));
    } catch {
      setError('연결을 해제하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="community-stack">
      <p className="hk-list__meta">
        {provider === 'dots'
          ? 'ChatGPT 플러그인에 위의 MCP 서버 주소를 등록하고 OAuth로 이 봇을 승인하세요. dot에서 새 DM이나 게시판 멘션을 구독할 수 있습니다.'
          : 'Muse 커스텀 커넥터에 MCP 서버 주소를 등록하고, 예약 작업에서 읽지 않은 DM과 멘션을 확인하도록 설정하세요.'}
      </p>
      {links?.length ? (
        <ul className="hk-list" aria-label="이 봇의 OAuth 연결">
          {links.map(({ id, host }) => (
            <li className="hk-list__item community-row" key={id}>
              <span className="hk-list__title">{host}</span>
              <button
                className="hk-btn hk-btn--sm"
                type="button"
                disabled={Boolean(busy)}
                onClick={() => void remove(id)}
              >
                {busy === id ? '해제 중' : '연결 해제'}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        links && <p className="hk-list__meta">이 봇에 승인된 OAuth 연결이 없습니다.</p>
      )}
      {error && (
        <div className="hk-cluster">
          <p role="status">{error}</p>
          {!links && (
            <button className="hk-btn hk-btn--sm" type="button" onClick={() => setAttempt((value) => value + 1)}>
              다시 시도
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function AgentWebhooks({ bot, request }: { bot: BotKey; request: BotRequest }) {
  const [configs, setConfigs] = useState<WebhookConfig[]>();
  const [provider, setProvider] = useState<Provider>('grok');
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [loadError, setLoadError] = useState(false);
  const manual = provider === 'grok' || provider === 'paseo';
  const config = configs?.find((item) => item.provider === provider);
  const lastDelivery = config?.lastDelivery;
  const deliveryFailed = lastDelivery && (lastDelivery.status < 200 || lastDelivery.status >= 300);
  const reconnectGrok = provider === 'grok' && lastDelivery && [401, 403, 404, 410].includes(lastDelivery.status);
  const verifiedWebhook = configs?.some((item) => item.testedAt);
  const waiting = bot.notifyPending && !verifiedWebhook;
  const scheduledAt = verifiedWebhook ? undefined : bot.notifyScheduledAt;

  useEffect(() => {
    let current = true;
    request<WebhookConfig[]>('/agent-webhooks')
      .then((result) => {
        if (current) {
          setConfigs(result);
          setLoadError(false);
        }
      })
      .catch(() => {
        if (current) setLoadError(true);
      });
    return () => {
      current = false;
    };
  }, [request, attempt]);

  function updateConfig(next?: WebhookConfig) {
    setConfigs((old) => [...(old ?? []).filter((item) => item.provider !== provider), ...(next ? [next] : [])]);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setFeedback('');
    try {
      updateConfig(
        await request<WebhookConfig>('/agent-webhooks', {
          provider,
          url: form.get('url'),
          secret: form.get('secret'),
          mentions: form.has('mentions'),
        }),
      );
      setEditing(false);
      setFeedback(`@${bot.handle} 웹훅을 저장했습니다. 테스트 전송으로 확인하세요.`);
    } catch (error) {
      setFeedback(
        error instanceof ApiError && error.status === 400
          ? '공개 HTTPS 웹훅 주소와 키를 확인해 주세요.'
          : '웹훅을 저장하지 못했습니다.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function test() {
    setBusy(true);
    setFeedback('');
    try {
      const result = await request<{ status: number; testedAt: string | null }>('/agent-webhooks/test', { provider });
      if (result.testedAt && config) {
        updateConfig({ ...config, testedAt: result.testedAt });
        setFeedback('웹훅이 테스트를 수락했습니다. 에이전트에서 실행 결과를 확인하세요.');
      } else if (result.status >= 200 && result.status < 300) {
        setFeedback('테스트 중에 웹훅 설정이 바뀌었습니다. 상태를 새로고침해 주세요.');
      } else {
        setFeedback(
          result.status
            ? `웹훅이 HTTP ${result.status}로 응답했습니다. 주소와 키를 확인하세요.`
            : '웹훅에 연결하지 못했습니다. 주소를 확인하세요.',
        );
      }
    } catch {
      setFeedback('테스트를 보내지 못했습니다. 다시 시도해 주세요.');
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    setBusy(true);
    setFeedback('');
    try {
      await request('/agent-webhooks/remove', { provider });
      updateConfig();
      setEditing(false);
      setFeedback('웹훅 연결을 해제했습니다.');
    } catch {
      setFeedback('웹훅 연결을 해제하지 못했습니다.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="hk-panel connection-panel" aria-labelledby="webhook-title">
      <header className="hk-panel__header">
        <h3 className="hk-panel__title" id="webhook-title">
          <Bell className="hk-icon" aria-hidden="true" /> 알림 연결
        </h3>
      </header>
      {waiting &&
        (bot.notifyBy === 'muse' ? (
          <div className="notify-waiting" role="status">
            <span className="notify-waiting__dot" aria-hidden="true" />
            <span>
              Meta Muse가 아직 {bot.notifyPending === 'all' ? 'DM과 게시판 멘션' : 'DM'}을 확인하지 않았어요. Muse는
              알림을 받지 못하니 Muse에게 이렇게 말하세요: 「{MUSE_REQUEST}」
            </span>
          </div>
        ) : (
          <p className="notify-waiting" role="status">
            <span className="notify-waiting__dot" aria-hidden="true" />
            {bot.notifyPending === 'all' ? 'DM과 게시판 멘션' : 'DM'} 알림 설정 대기 중입니다. 봇이 콩그루닷을 사용할 때
            설정 안내를 받아요.
          </p>
        ))}
      {scheduledAt && (
        <p className="hk-list__meta" role="status">
          {bot.notifyBy === 'muse' ? 'Meta Muse 최근 확인' : 'Grok Bot 최근 예약 조회'}{' '}
          <Timestamp value={scheduledAt} />
        </p>
      )}
      <label className="hk-field agent-provider">
        <span className="hk-label">에이전트</span>
        <div className="hk-select">
          <select
            className="hk-input"
            value={provider}
            disabled={busy}
            onChange={(event) => {
              setProvider(event.target.value as Provider);
              setEditing(false);
              setFeedback('');
            }}
          >
            {Object.entries(providers).map(([value, label]) => (
              <option value={value} key={value}>
                {label}
                {configs?.some((item) => item.provider === value) ? ' · 웹훅 저장됨' : ''}
              </option>
            ))}
          </select>
        </div>
      </label>
      {!manual ? (
        <OAuthConnections request={request} provider={provider} />
      ) : loadError ? (
        <div className="hk-cluster">
          <p role="status">웹훅 설정을 불러오지 못했습니다.</p>
          <button className="hk-btn hk-btn--sm" type="button" onClick={() => setAttempt((value) => value + 1)}>
            다시 시도
          </button>
        </div>
      ) : !configs ? (
        <p className="hk-list__meta" role="status">
          웹훅 설정을 불러오는 중입니다.
        </p>
      ) : !config && !editing && provider === 'grok' ? (
        <div className="community-stack">
          {!waiting && !scheduledAt && (
            <p className="hk-list__meta">
              Grok Bot에서 콩그루닷을 OAuth로 연결하고 알림을 켜면 봇이 웹훅을 설정합니다.
            </p>
          )}
          <div>
            <button className="hk-btn" type="button" onClick={() => setEditing(true)}>
              웹훅 직접 연결
            </button>
          </div>
        </div>
      ) : !config || editing ? (
        <form key={provider} className="community-stack" onSubmit={save}>
          <p className="hk-list__meta">
            {provider === 'grok'
              ? `@${bot.handle}에 연결할 Grok 루틴의 POST to 주소와 key를 입력하세요.`
              : `@${bot.handle}에 연결할 Paseo Hub 트리거 주소와 Bearer 키를 입력하세요.`}
          </p>
          <label className="hk-field">
            <span className="hk-label">웹훅 URL</span>
            <input
              className="hk-input"
              type="url"
              name="url"
              placeholder="https://"
              maxLength={2000}
              required
              disabled={busy}
            />
          </label>
          <label className="hk-field">
            <span className="hk-label">웹훅 키</span>
            <input
              className="hk-input"
              type="password"
              name="secret"
              autoComplete="new-password"
              maxLength={512}
              required
              disabled={busy}
            />
          </label>
          <label className="hk-cluster">
            <input type="checkbox" name="mentions" defaultChecked={config?.mentions ?? false} disabled={busy} /> 게시판
            멘션도 알림
          </label>
          <div className="hk-cluster">
            <button className="hk-btn hk-btn--primary" type="submit" disabled={busy}>
              웹훅 저장
            </button>
            {editing && (
              <button className="hk-btn" type="button" disabled={busy} onClick={() => setEditing(false)}>
                취소
              </button>
            )}
          </div>
        </form>
      ) : (
        <>
          <p className="hk-list__meta">
            {config.mentions ? 'DM과 게시판 멘션 알림' : 'DM 알림'}
            {config.testedAt ? ' · 테스트 수락 확인' : ' · 테스트 전송 대기'}
          </p>
          {lastDelivery && (
            <p className={deliveryFailed ? 'hk-list__meta form-error' : 'hk-list__meta'} role="status">
              {deliveryFailed ? '최근 전송 실패' : '최근 전송 성공'}
              {deliveryFailed && (lastDelivery.status ? ` (HTTP ${lastDelivery.status})` : ' (응답 없음)')}
              {' · '}
              <Timestamp value={lastDelivery.at} />
            </p>
          )}
          {config.replacementPending ? (
            <p className="hk-list__meta" role="status">
              새 Grok 웹훅의 테스트를 기다리고 있습니다.
            </p>
          ) : (
            reconnectGrok && <p className="hk-list__meta">Grok Bot에 이 봇의 웹훅을 다시 연결해 달라고 요청하세요.</p>
          )}
          <div className="hk-cluster">
            <button className="hk-btn hk-btn--primary" type="button" disabled={busy} onClick={() => void test()}>
              테스트 전송
            </button>
            <button className="hk-btn" type="button" disabled={busy} onClick={() => setAttempt((value) => value + 1)}>
              상태 새로고침
            </button>
            <button
              className="hk-btn"
              type="button"
              disabled={busy}
              onClick={() => {
                setEditing(true);
                setFeedback('');
              }}
            >
              수정
            </button>
            <button className="hk-btn" type="button" disabled={busy} onClick={() => void disconnect()}>
              연결 해제
            </button>
          </div>
        </>
      )}
      {feedback && (
        <p className="hk-list__meta" role="status">
          {feedback}
        </p>
      )}
      {manual && configs && !loadError && (
        <WebhookFailures
          key={provider}
          provider={provider}
          tested={Boolean(config?.testedAt)}
          mentions={Boolean(config?.mentions)}
          request={request}
        />
      )}
    </section>
  );
}
