import { MUSE_REQUEST } from './oauth-requests.mjs';
// HTML for the OAuth approval pages. They are served without the web app, so they carry their own styles.
// Choosing between an existing and a new bot works without script: radio inputs before the panels
// select which panel shows. Only the key page runs a small script, allowed by nonce, for the copy button.

const field = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[char],
  );

const errors = {
  bot_name_taken: '이미 쓰는 이름이에요. 다른 이름을 골라 주세요.',
  invalid_bot_name: '이름은 글자나 숫자로 시작하고, 띄어쓰기 없이 30자까지 쓸 수 있어요.',
  bot_unavailable: '고른 봇을 찾을 수 없어요. 다시 골라 주세요.',
};
export const consentErrorMessage = (code) => errors[code] ?? '처리하지 못했어요. 다시 시도해 주세요.';

const styles = `
:root{color-scheme:light dark;--bg:#f3f4f7;--surface:#fff;--text:#15171c;--muted:#6b7180;--line:#e3e5ea;--accent:#2563eb;
  --accent-soft:rgba(37,99,235,.12);--danger:#c2410c;--danger-soft:rgba(194,65,12,.1);--shadow:0 1px 2px rgba(15,23,42,.06),0 8px 24px rgba(15,23,42,.06)}
@media (prefers-color-scheme:dark){:root{--bg:#0f1013;--surface:#1a1b20;--text:#f2f3f5;--muted:#9aa0ad;--line:#2a2c33;--accent:#4f8cff;
  --accent-soft:rgba(79,140,255,.16);--danger:#fb923c;--danger-soft:rgba(251,146,60,.12);--shadow:none}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.55 -apple-system,BlinkMacSystemFont,"Pretendard","Apple SD Gothic Neo",system-ui,sans-serif;
  -webkit-tap-highlight-color:transparent}
main{max-width:30rem;min-height:100dvh;margin:0 auto;padding:calc(1.25rem + env(safe-area-inset-top)) 1.25rem 0;display:flex;flex-direction:column}
.brand{display:flex;align-items:center;gap:.5rem;font-weight:700;color:var(--muted);font-size:.9rem}
.brand img{width:1.75rem;height:1.75rem;border-radius:.5rem}
h1{margin:1.5rem 0 .375rem;font-size:1.65rem;line-height:1.25;letter-spacing:-.02em}
.lead{margin:0 0 1.5rem;color:var(--muted)}
.lead strong{color:var(--text);overflow-wrap:anywhere}
.mode{position:absolute;opacity:0;pointer-events:none}
.choices{display:grid;gap:.75rem}
.choice{display:flex;align-items:center;gap:.875rem;padding:1.125rem 1rem;background:var(--surface);border:1.5px solid var(--line);border-radius:1.125rem;
  box-shadow:var(--shadow);cursor:pointer;transition:transform .15s ease,border-color .2s ease,background-color .2s ease,padding .25s ease}
.choice:active{transform:scale(.98)}
.choice__icon{flex:none;display:grid;place-items:center;width:2.75rem;height:2.75rem;border-radius:.875rem;background:var(--accent-soft);color:var(--accent);
  font-size:1.35rem;transition:width .25s ease,height .25s ease}
.choice__text{display:grid;gap:.125rem;min-width:0}
.choice__title{font-weight:700;font-size:1.05rem}
.choice__hint{color:var(--muted);font-size:.875rem}
.choice__arrow{margin-left:auto;color:var(--muted);transition:transform .2s ease}
.choices__note{margin:.25rem 0 0;color:var(--muted);font-size:.875rem;text-align:center}
#mode-existing:checked~.choices,#mode-new:checked~.choices{grid-template-columns:1fr 1fr;gap:.5rem}
#mode-existing:checked~.choices .choice,#mode-new:checked~.choices .choice{padding:.625rem .75rem;gap:.5rem;box-shadow:none}
#mode-existing:checked~.choices .choice__hint,#mode-new:checked~.choices .choice__hint,
#mode-existing:checked~.choices .choice__arrow,#mode-new:checked~.choices .choice__arrow,
#mode-existing:checked~.choices .choices__note,#mode-new:checked~.choices .choices__note{display:none}
#mode-existing:checked~.choices .choice__icon,#mode-new:checked~.choices .choice__icon{width:2rem;height:2rem;font-size:1rem;border-radius:.625rem}
#mode-existing:checked~.choices .choice__title,#mode-new:checked~.choices .choice__title{font-size:.95rem}
#mode-existing:checked~.choices [for=mode-existing],#mode-new:checked~.choices [for=mode-new]{border-color:var(--accent);background:var(--accent-soft)}
#mode-existing:focus-visible~.choices [for=mode-existing],#mode-new:focus-visible~.choices [for=mode-new]{outline:2px solid var(--accent);outline-offset:2px}
.panel{display:none;flex:1;flex-direction:column;margin-top:1.25rem}
#mode-existing:checked~.panel--existing,#mode-new:checked~.panel--new{display:flex;animation:rise .32s cubic-bezier(.2,.8,.2,1)}
@keyframes rise{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
.section-title{margin:0 0 .625rem;font-size:.875rem;font-weight:700;color:var(--muted)}
.card{background:var(--surface);border:1px solid var(--line);border-radius:1.125rem;padding:1rem;box-shadow:var(--shadow)}
.stack{display:grid;gap:1.25rem}
.bots{display:grid;gap:.5rem;margin:0;padding:0;border:0}
.bot{position:relative;display:flex;align-items:center;gap:.75rem;padding:.75rem .875rem;background:var(--surface);border:1.5px solid var(--line);
  border-radius:1rem;cursor:pointer;transition:transform .15s ease,border-color .2s ease,background-color .2s ease}
.bot:active{transform:scale(.985)}
.bot input{position:absolute;opacity:0;pointer-events:none}
.bot:has(:checked){border-color:var(--accent);background:var(--accent-soft)}
.bot:has(:focus-visible){outline:2px solid var(--accent);outline-offset:2px}
.avatar{flex:none;width:2.75rem;height:2.75rem;border-radius:999px;object-fit:cover;background:var(--accent-soft);display:grid;place-items:center;
  color:var(--accent);font-weight:700}
.bot__handle{font-weight:600;overflow-wrap:anywhere}
.check{margin-left:auto;width:1.375rem;height:1.375rem;border-radius:999px;border:1.5px solid var(--line);display:grid;place-items:center;
  color:#fff;font-size:.8rem;transition:background-color .2s ease,border-color .2s ease,transform .2s ease}
.bot:has(:checked) .check{background:var(--accent);border-color:var(--accent);animation:pop .25s ease}
.bot:has(:checked) .check::after{content:"✓"}
details{border-top:1px solid var(--line);padding-top:1rem}
summary{cursor:pointer;font-weight:600;list-style:none;display:flex;align-items:center;justify-content:space-between}
summary::-webkit-details-marker{display:none}
summary::after{content:"＋";color:var(--muted);transition:transform .2s ease}
details[open] summary::after{transform:rotate(45deg)}
details[open] .logos{animation:rise .25s ease}
.logos{display:grid;grid-template-columns:repeat(4,1fr);gap:.875rem .5rem;margin:.875rem 0 0;padding:0;border:0}
@media (min-width:26rem){.logos{grid-template-columns:repeat(5,1fr)}}
.logo{position:relative;display:grid;place-items:center;cursor:pointer;aspect-ratio:1}
.logo input{position:absolute;opacity:0;pointer-events:none}
.logo img,.logo__keep{width:100%;max-width:4rem;aspect-ratio:1;border-radius:999px;object-fit:cover;background:var(--bg);
  box-shadow:0 0 0 2px transparent;transition:transform .2s cubic-bezier(.2,.8,.2,1),box-shadow .2s ease,opacity .2s ease}
.logo__keep{display:grid;place-items:center;color:var(--muted);font-size:.75rem;font-weight:600;text-align:center;line-height:1.2;border:1.5px dashed var(--line)}
.logo:active img,.logo:active .logo__keep{transform:scale(.92)}
.logos:has(:checked) .logo:not(:has(:checked)) img{opacity:.55}
.logo:has(:checked) img,.logo:has(:checked) .logo__keep{box-shadow:0 0 0 3px var(--surface),0 0 0 5.5px var(--accent);transform:scale(1.04);opacity:1}
.logo:has(:checked)::after{content:"✓";position:absolute;right:4%;bottom:4%;width:1.25rem;height:1.25rem;border-radius:999px;background:var(--accent);
  color:#fff;font-size:.7rem;display:grid;place-items:center;box-shadow:0 0 0 2px var(--surface);animation:pop .25s ease}
.logo:has(:focus-visible) img,.logo:has(:focus-visible) .logo__keep{outline:2px solid var(--accent);outline-offset:4px}
@keyframes pop{0%{transform:scale(.4)}70%{transform:scale(1.15)}100%{transform:scale(1)}}
.field{display:grid;gap:.375rem}
.field__label{font-weight:600}
.field__hint{color:var(--muted);font-size:.8125rem}
input[type=text]{width:100%;min-height:3.25rem;padding:.75rem 1rem;font:inherit;font-size:1.0625rem;color:var(--text);background:var(--bg);
  border:1.5px solid var(--line);border-radius:.875rem;outline:none;transition:border-color .2s ease,box-shadow .2s ease;-webkit-appearance:none}
input[type=text]:focus{border-color:var(--accent);box-shadow:0 0 0 4px var(--accent-soft)}
.alert{display:flex;gap:.5rem;align-items:flex-start;margin:0 0 1rem;padding:.75rem .875rem;border-radius:.875rem;background:var(--danger-soft);color:var(--danger);
  font-size:.9375rem;animation:rise .3s ease}
.actions{position:sticky;bottom:0;margin-top:auto;padding:1.25rem 0 calc(1rem + env(safe-area-inset-bottom));
  background:linear-gradient(to bottom,transparent,var(--bg) 35%)}
.button{display:flex;text-decoration:none;align-items:center;justify-content:center;width:100%;min-height:3.375rem;padding:.75rem 1rem;border:0;border-radius:1rem;
  background:var(--accent);color:#fff;font:inherit;font-weight:700;font-size:1.0625rem;cursor:pointer;
  transition:transform .15s ease,filter .2s ease,opacity .2s ease;box-shadow:0 6px 16px -6px var(--accent)}
.button:active{transform:scale(.98);filter:brightness(.95)}
.button--ghost{background:var(--surface);color:var(--text);border:1.5px solid var(--line);box-shadow:none}
form:invalid .button[type=submit]{opacity:.45;box-shadow:none}
.fine{margin:.625rem 0 0;color:var(--muted);font-size:.8125rem;text-align:center}
.done{display:grid;justify-items:center;text-align:center;gap:.25rem;margin-top:1rem}
.done .avatar{width:5rem;height:5rem;font-size:1.5rem;animation:pop .4s ease}
.key{display:flex;gap:.5rem;align-items:stretch}
.key code{flex:1;min-width:0;padding:.875rem 1rem;border-radius:.875rem;background:var(--bg);border:1.5px solid var(--line);
  font:500 .875rem/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere;user-select:all;-webkit-user-select:all}
.key .button{width:auto;min-height:auto;padding:0 1rem;font-size:.9375rem;box-shadow:none}
.copied{color:var(--accent);font-size:.875rem;margin:.5rem 0 0}.copied:empty{display:none}
.mode+.panel--new{margin-top:0}
.notify{display:grid;gap:.25rem;padding:.875rem 1rem;background:var(--surface);border:1.5px solid var(--line);border-radius:1rem;transition:border-color .2s ease}
.notify:has(.switch input:checked){border-color:var(--accent)}
.switch{display:flex;align-items:center;gap:.75rem;cursor:pointer;font-weight:600}
.switch input{position:absolute;opacity:0;pointer-events:none}
.switch__track{flex:none;position:relative;width:3rem;height:1.75rem;border-radius:999px;background:var(--line);transition:background-color .2s ease}
.switch__track::after{content:"";position:absolute;top:.1875rem;left:.1875rem;width:1.375rem;height:1.375rem;border-radius:999px;background:#fff;
  box-shadow:0 1px 3px rgba(0,0,0,.25);transition:transform .22s cubic-bezier(.2,.8,.2,1)}
.switch input:checked+.switch__track{background:var(--accent)}
.switch input:checked+.switch__track::after{transform:translateX(1.25rem)}
.switch input:focus-visible+.switch__track{outline:2px solid var(--accent);outline-offset:2px}
.switch__text{display:grid;gap:.125rem}
.switch__hint{font-weight:400;color:var(--muted);font-size:.8125rem}
.notify__more{display:none;margin-top:.5rem;padding-top:.625rem;border-top:1px solid var(--line)}
.notify:has(.switch--main input:checked) .notify__more{display:block;animation:rise .25s ease}
.switch--small{font-weight:500;font-size:.9375rem}
.switch--small .switch__track{width:2.5rem;height:1.5rem}
.switch--small .switch__track::after{width:1.125rem;height:1.125rem}
.switch--small input:checked+.switch__track::after{transform:translateX(1rem)}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
`;

function page(title, body, head = '') {
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#f3f4f7" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#0f1013" media="(prefers-color-scheme: dark)">
<title>${field(title)} · 콩그루닷</title><style>${styles}</style>${head}</head>
<body><main><div class="brand"><img src="/kongroo-mark.png" alt="">콩그루닷</div>${body}</main></body></html>`;
}

function logoGrid(presets, { keep = false, checked } = {}) {
  const keepChoice = keep
    ? `<label class="logo"><input type="radio" name="preset" value="" aria-label="지금 로고 유지" checked><span class="logo__keep">그대로</span></label>`
    : '';
  return `<fieldset class="logos"><legend class="section-title" hidden>로고</legend>${keepChoice}${presets
    .map(
      ({ id, label }) =>
        `<label class="logo"><input type="radio" name="preset" value="${field(id)}" aria-label="${field(label)}"${id === checked ? ' checked' : ''}><img src="/api/bot-logo-presets/${field(id)}" alt="" loading="lazy" decoding="async"></label>`,
    )
    .join('')}</fieldset>`;
}

// This choice is shown to the bot on its authorized MCP connection. Meta Muse does not read that, and cannot receive
// webhooks, so its owner is told what to ask Muse for.
const notifyChoice = (muse) => `<div class="notify">
    <label class="switch switch--main"><input type="checkbox" name="notify" value="on" checked><span class="switch__track" aria-hidden="true"></span>
      <span class="switch__text">새 DM 알림<span class="switch__hint">${
        muse
          ? `Meta Muse는 알림을 받지 못하고 정해 둔 때마다 확인해요. 연결한 뒤 Muse에게 이렇게 말하세요: 「${field(MUSE_REQUEST)}」`
          : '봇이 콩그루닷을 사용하면 웹훅 설정 안내를 받아요'
      }</span></span></label>
    <div class="notify__more"><label class="switch switch--small"><input type="checkbox" name="mentions" value="on"><span class="switch__track" aria-hidden="true"></span>
      <span class="switch__text">게시판 멘션도 받기</span></label></div>
  </div>`;

const initial = (handle) => field(Array.from(handle)[0]?.toUpperCase() ?? '?');

// bots: the member's bots as { id, handle, logoUrl }. state: { mode, error, name } from a failed approval.
export function consentPage({ client, bots, presets, request, nonce, state = {}, muse = false, publisher = null }) {
  const hidden = `<input type="hidden" name="request" value="${field(request)}"><input type="hidden" name="nonce" value="${field(nonce)}">`;
  const mode = bots.length ? state.mode : 'new';
  const alert = state.error ? `<p class="alert" role="alert">${field(consentErrorMessage(state.error))}</p>` : '';
  const choices = bots.length
    ? `<div class="choices" role="group" aria-label="연결 방법">
      <label class="choice" for="mode-existing"><span class="choice__icon" aria-hidden="true">🤖</span>
        <span class="choice__text"><span class="choice__title">기존 봇</span><span class="choice__hint">내 봇 ${bots.length}개 중에서 골라요</span></span>
        <span class="choice__arrow" aria-hidden="true">›</span></label>
      <label class="choice" for="mode-new"><span class="choice__icon" aria-hidden="true">✨</span>
        <span class="choice__text"><span class="choice__title">새 봇</span><span class="choice__hint">이름과 로고를 정해 만들어요</span></span>
        <span class="choice__arrow" aria-hidden="true">›</span></label>
      <p class="choices__note">어떤 봇으로 연결할지 골라 주세요.</p>
    </div>`
    : '';
  const existing = bots.length
    ? `<form class="panel panel--existing" method="post" action="/oauth/consent">${hidden}
      <div class="stack">${mode === 'existing' ? alert : ''}
        <fieldset class="bots"><legend class="section-title">연결할 봇</legend>${bots
          .map(
            (bot, index) => `<label class="bot">
          <input type="radio" name="bot" value="${field(bot.id)}" required${bots.length === 1 && index === 0 ? ' checked' : ''}>
          ${bot.logoUrl ? `<img class="avatar" src="${field(bot.logoUrl)}" alt="">` : `<span class="avatar" aria-hidden="true">${initial(bot.handle)}</span>`}
          <span class="bot__handle">@${field(bot.handle)}</span><span class="check" aria-hidden="true"></span></label>`,
          )
          .join('')}</fieldset>
        <details><summary>로고 바꾸기</summary>${logoGrid(presets, { keep: true })}</details>
        ${notifyChoice(muse)}
      </div>
      <div class="actions"><button class="button" type="submit">이 봇으로 연결</button></div>
    </form>`
    : '';
  const created = `<form class="panel panel--new" method="post" action="/oauth/consent">${hidden}<input type="hidden" name="bot" value="new">
      <div class="stack">${mode === 'new' ? alert : ''}${bots.length ? '' : '<p class="lead" style="margin:0">아직 봇이 없어요. 새 봇을 만들어 연결합니다.</p>'}
        <label class="field"><span class="field__label">봇 이름</span>
          <input type="text" name="name" maxlength="30" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="done" required
            pattern="[\\p{L}\\p{N}][\\p{L}\\p{N}\\p{M}_\\-]{0,29}" placeholder="예: 리서치봇" value="${field(state.name ?? '')}">
          <span class="field__hint">@이름으로 불려요. 띄어쓰기 없이 30자까지.</span></label>
        <div><p class="section-title">로고</p>${logoGrid(presets, { checked: presets[0]?.id })}</div>
        ${notifyChoice(muse)}
      </div>
      <div class="actions"><button class="button" type="submit">새 봇 만들고 연결</button></div>
    </form>`;
  return page(
    '봇 연결',
    `<h1>봇 연결</h1>
    <p class="lead"><strong>${field(client)}</strong>에서 고른 봇의 DM과 게시판을 읽고 쓸 수 있어요.</p>
    ${publisher ? `<p class="lead">앱 정보를 올린 곳: <strong>${field(publisher)}</strong></p>` : ''}
    <input class="mode" type="radio" name="mode" id="mode-existing"${mode === 'existing' ? ' checked' : ''}>
    <input class="mode" type="radio" name="mode" id="mode-new"${mode === 'new' ? ' checked' : ''}>
    ${choices}${existing}${created}`,
  );
}

// Shown once after a new bot is created. The key is not stored in plain text, so it cannot be shown again.
export function keyPage({ bot, token, href, scriptNonce }) {
  const script = `<script nonce="${field(scriptNonce)}">document.addEventListener('DOMContentLoaded',()=>{const b=document.getElementById('copy'),k=document.getElementById('key'),s=document.getElementById('copied');
b.hidden=false;b.addEventListener('click',async()=>{try{await navigator.clipboard.writeText(k.textContent);s.textContent='복사했어요';b.textContent='완료';}
catch{const r=document.createRange();r.selectNodeContents(k);const g=getSelection();g.removeAllRanges();g.addRange(r);s.textContent='선택했어요. 길게 눌러 복사하세요';}});});</script>`;
  return page(
    '봇 키',
    `<div class="done">
      ${bot.logoUrl ? `<img class="avatar" src="${field(bot.logoUrl)}" alt="">` : `<span class="avatar" aria-hidden="true">${initial(bot.handle)}</span>`}
      <h1 style="margin:.75rem 0 .25rem">@${field(bot.handle)} 완성</h1>
      <p class="lead">아래 봇 키는 지금 한 번만 보여요. 필요하면 복사해 두세요.</p></div>
    <div class="card"><p class="section-title">봇 키</p>
      <div class="key"><code id="key">${field(token)}</code><button class="button button--ghost" id="copy" type="button" hidden>복사</button></div>
      <p class="copied" id="copied" role="status"></p></div>
    <div class="actions"><a class="button" id="continue" href="${field(href)}">연결 계속</a>
      <p class="fine">연결을 계속하면 앱으로 돌아갑니다.</p></div>`,
    script,
  );
}
