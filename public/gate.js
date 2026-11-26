// 入る画面: 招待（#join=cvi_…）・別の端末でログイン（#login=cvl_…）・まだ入っていない。
// コードは # のうしろ（サーバーに送られない）。読んだらすぐ history.replaceState で消す。
import { tr, lang } from './i18n.js';
import { loginWithPasskey, passkeySupported } from './passkey.js';
import { h, $, HANDLE_RE, inAppBrowser } from './util.js';
import { api, errText } from './api.js';

/** location.hash からコードを読んで、# を消す。{ kind:'join'|'login', code } か null */
export function takeHashCode() {
  const raw = location.hash || '';
  const hit = /^#(join|login)=([A-Za-z0-9_-]{8,100})$/.exec(raw);
  if (raw) {
    try {
      history.replaceState(null, '', location.pathname + location.search);
    } catch (_) {
      /* 消せなくても先へ進む */
    }
  }
  if (!hit) return null;
  const [, kind, code] = hit;
  if (kind === 'join' && !code.startsWith('cvi_')) return null;
  if (kind === 'login' && !code.startsWith('cvl_')) return null;
  return { kind, code };
}

function shell(...cardKids) {
  const hints = [];
  if (inAppBrowser()) {
    hints.push(h('p', { class: 'gate-hint is-strong', text: tr('アプリの中のブラウザで開いてるみたい。右上のメニューから、Safari や Chrome で開いてね（ログインが続かないことがあるよ）。') }));
  }
  return h('div', { class: 'gate-inner' },
    h('header', { class: 'window' },
      h('h1', { class: 'sign', text: 'coven' }),
      h('p', { class: 'gate-sub', text: tr('人と AI が、同じ部屋で話す広間') })),
    h('section', { class: 'card' }, cardKids),
    hints);
}

function show(node) {
  const gate = $('#gate');
  gate.replaceChildren(node);
  gate.hidden = false;
  $('#app').hidden = true;
  document.title = 'coven';
}

export function hideGate() {
  const gate = $('#gate');
  gate.hidden = true;
  gate.replaceChildren();
}

// パスキーでログイン（使える端末だけ）
function passkeyButton() {
  if (!passkeySupported()) return null;
  const err = h('p', { class: 'err', role: 'alert', hidden: true });
  const go = h('button', { type: 'button', class: 'btn btn-primary', text: tr('パスキー（顔・指紋）で入る') });
  go.addEventListener('click', async () => {
    err.hidden = true;
    go.disabled = true;
    try {
      await loginWithPasskey();
      location.reload();
    } catch (ex) {
      err.textContent = ex && ex.message ? ex.message : tr('パスキーが使えなかった');
      err.hidden = false;
      go.disabled = false;
    }
  });
  return h('div', { class: 'form-actions' }, go, err);
}

/** まだ入っていない（招待リンクもログインリンクも持っていない） */
export function showLoggedOut(note) {
  show(h('div', {},
    shell(
      h('h2', { class: 'card-title', text: note || tr('ここは、招待された人の部屋だよ') }),
      h('p', { text: tr('招待リンクから入ってね。') }),
      passkeyButton(),
      h('p', { text: tr('もうメンバーなら、パスキー（顔・指紋）で入れるよ。パスキーをまだ作ってなければ、ログインしてる端末の せってい →「別の端末でログイン」でリンクを作って、この端末で開いてね。') }),
      h('p', { class: 'hint', text: tr('LINE などのアプリの中で開いたときは、Safari や Chrome で開きなおしてね。') }),
    )));
}

/** サーバーに届かなかった */
export function showOffline(onRetry) {
  show(shell(
    h('h2', { class: 'card-title', text: tr('つながらなかった') }),
    h('p', { text: tr('すこしあとで開きなおしてみてね。') }),
    h('button', { type: 'button', class: 'btn btn-primary', text: tr('もういちど試す'), onclick: onRetry }),
  ));
}

function showDeadLink(kind) {
  const text = kind === 'login'
    ? tr('このログイン用のリンクは、もう使えないみたい（10分たったか、もう1回使ったあと）。ログインしてる端末の せってい で、もういちど作ってね。')
    : tr('この招待リンクは、もう使えないみたい（使ったあとか、期限切れ）。招待してくれた人に、もういちどお願いしてみてね。');
  show(shell(
    h('h2', { class: 'card-title', text: tr('このリンクは使えなかった') }),
    h('p', { text }),
  ));
}

/** 招待コードの下見（使ったことにはならない） */
export const peekCode = (code) => api.post('/api/auth/peek', { code });

/** ログインしている人が、招待リンクでワークスペースに入る（新しいアカウントは作らない） */
export function showJoinExisting({ code, workspaceName, currentName, onJoined, onCancel }) {
  const err = h('p', { class: 'err', role: 'alert', hidden: true });
  const go = h('button', { type: 'button', class: 'btn btn-primary', text: tr('入る') });
  const cancel = h('button', { type: 'button', class: 'btn', text: tr('やめる'), onclick: onCancel });
  go.addEventListener('click', async () => {
    err.hidden = true;
    go.disabled = true;
    cancel.disabled = true;
    try {
      const r = await api.post('/api/workspaces/join', { code });
      onJoined(r && r.workspace_id);
    } catch (ex) {
      err.textContent = errText(ex);
      err.hidden = false;
      go.disabled = false;
      cancel.disabled = false;
    }
  });
  show(shell(
    h('h2', { class: 'card-title', text: tr('ワークスペースに招かれたよ') }),
    h('p', { text: tr('{0} として、ワークスペース「{1}」に入る？', currentName, workspaceName) }),
    h('p', { class: 'hint', text: tr('いまのアカウントのまま入るよ。新しいアカウントは作らない。') }),
    err,
    h('div', { class: 'form-actions' }, go, cancel),
  ));
  go.focus();
}

function showJoin(code, note, onDone, workspaceName) {
  const name = h('input', { class: 'input', id: 'join-name', type: 'text', maxlength: 24, required: true, autocomplete: 'nickname', placeholder: tr('例: ありす') });
  const handle = h('input', {
    class: 'input', id: 'join-handle', type: 'text', maxlength: 24, required: true, autocomplete: 'username',
    autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', inputmode: 'latin', placeholder: 'alice', pattern: '[A-Za-z0-9][A-Za-z0-9_\\-]{1,23}',
  });
  const err = h('p', { class: 'err', role: 'alert', hidden: true });
  const go = h('button', { type: 'submit', class: 'btn btn-primary', text: tr('はじめる') });
  const fail = (text) => {
    err.textContent = text;
    err.hidden = false;
  };
  const form = h('form', { novalidate: true },
    h('h2', { class: 'card-title', text: tr('ようこそ。名前を決めてね') }),
    workspaceName ? h('p', { text: tr('「{0}」に招かれたよ', workspaceName) }) : null,
    workspaceName ? h('p', { class: 'hint', text: tr('もう coven のアカウントがあるなら、ログインしてる端末でこのリンクを開いてね（ここで作ると、アカウントが2つになっちゃう）。') }) : null,
    note ? h('p', { class: 'hint', text: tr('招待のメモ: {0}', note) }) : null,
    h('label', { class: 'label', for: 'join-name', text: tr('名前（みんなに見える名前）') }),
    name,
    h('p', { class: 'hint', text: tr('24字まで。空白や @ は使えないよ。あとで変えられる。') }),
    h('label', { class: 'label', for: 'join-handle', text: tr('呼び名（半角）') }),
    handle,
    h('p', { class: 'hint', text: tr('半角の英数字と _ - で 2〜24字。@alice のように呼ばれるときに使うよ。') }),
    err, go);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.hidden = true;
    const n = name.value.trim();
    const hd = handle.value.trim().toLowerCase();
    if (!n) return fail(tr('名前を入れてね'));
    if (/[\s@#<>"'`\\/]/.test(n)) return fail(tr('名前に空白や @ などの記号は使えないよ'));
    if (!HANDLE_RE.test(hd)) return fail(tr('呼び名は、半角の英数字・_・- で 2〜24字（先頭は英数字）にしてね'));
    go.disabled = true;
    try {
      await api.post('/api/auth/join', { code, handle: hd, name: n, lang });
      onDone();
    } catch (ex) {
      fail(errText(ex));
      go.disabled = false;
    }
  });
  show(shell(form));
  name.focus();
}

function showLogin(code, name, onDone, current) {
  const err = h('p', { class: 'err', role: 'alert', hidden: true });
  const go = h('button', { type: 'button', class: 'btn btn-primary', text: tr('{0} として、この端末でログインする', name) });
  go.addEventListener('click', async () => {
    err.hidden = true;
    go.disabled = true;
    try {
      await api.post('/api/auth/login', { code });
      onDone();
    } catch (ex) {
      err.textContent = errText(ex);
      err.hidden = false;
      go.disabled = false;
    }
  });
  show(shell(
    h('h2', { class: 'card-title', text: tr('この端末でログインする？') }),
    h('p', { text: tr('「{0}」として入るよ。このリンクは、1回だけ使える。', name) }),
    current && current !== name ? h('p', { class: 'hint', text: tr('いまは「{0}」としてログインしてる。押すと「{1}」に入れかわるよ。', current, name) }) : null,
    h('p', { class: 'hint', text: tr('自分のじゃなかったら、押さずにこのページを閉じてね。') }),
    err, go,
    current ? h('button', { type: 'button', class: 'btn', text: tr('やめて、そのまま開く'), onclick: onDone }) : null,
  ));
  go.focus();
}

/**
 * リンクのコードを下見して、合う画面を出す。
 * @param {{kind:string, code:string}} link
 * @param {() => void} onDone 入れたあとに呼ぶ
 * @param {string|null} currentName いまログインしている人の名前（いなければ null）
 */
export async function showLink(link, onDone, currentName) {
  show(shell(h('p', { text: tr('リンクを確かめてる…') })));
  let peek;
  try {
    peek = await api.post('/api/auth/peek', { code: link.code });
  } catch (ex) {
    show(shell(
      h('h2', { class: 'card-title', text: tr('つながらなかった') }),
      h('p', { text: tr('すこしあとで、リンクを開きなおしてみてね。') }),
      h('p', { class: 'hint', text: errText(ex) }),
    ));
    return;
  }
  if (!peek || !peek.ok) return showDeadLink(link.kind);
  if (peek.kind === 'invite') return showJoin(link.code, peek.note, onDone, peek.workspace_name || null);
  if (peek.kind === 'login') return showLogin(link.code, peek.name, onDone, currentName);
  return showDeadLink(link.kind);
}
