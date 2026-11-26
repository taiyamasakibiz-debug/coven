// 右のパネル（スマホでは画面いっぱいのシート）: スレッド・受付箱・メンバー・部屋と DM・さがす・せってい。
// どのパネルも、名簿や部屋が変わったら update(kind) で「変わった所だけ」描きなおす。
import { tr, langChoice, setLang, dot, listSep } from './i18n.js';
import { currentSubscription, disablePush, enablePush, needsHomeScreen, pushSupported } from './push.js';
import { passkeySupported, registerPasskey } from './passkey.js';
import {
  h, $, avatar, paint, fmtStamp, ago, parseDate, toast, confirmDialog, copyText, deviceLabel, shrinkImage, renderIfChanged,
  PALETTE, isColor, HANDLE_RE, isTouch,
} from './util.js';
import { api, errText } from './api.js';
import {
  S, act, member, nameOf, channel, channelTitle, roomMembers, presence, ownerLabel, isMine, myAgent, waitingInbox,
  workspace, currentWs, wsName, isWsAdmin, inWorkspace, wsRoleOf, SOLO,
} from './state.js';
import { MessageList } from './messages.js';
import { createComposer } from './composer.js';

const panelEl = $('#panel');
const appEl = $('#app');
const dockEl = $('#dock');
const permitsEl = $('#permits');
const overlayMQ = window.matchMedia('(max-width: 1099.98px)');
// PC（幅 1100px 以上）では、せってい系のパネルは真ん中のウィンドウ（モーダル）で開く。スマホ・中くらいの幅は今のまま
const desktopMQ = window.matchMedia('(min-width: 1100px)');
const MODAL_TYPES = new Set(['settings', 'wsettings']);
const backdropEl = h('div', { class: 'panel-backdrop', hidden: true });
appEl.insertBefore(backdropEl, panelEl);
backdropEl.addEventListener('click', () => closePanel());

// スレッドの横幅（PC だけ）。端末ごとに覚える（ほかの画面の設定と同じ localStorage）
const THREAD_W_KEY = 'coven.threadWidth';
const THREAD_W_MIN = 320;
const THREAD_W_MAX = 720;
const THREAD_W_DEFAULT = 384;
// 真ん中の部屋に残す幅。レールとサイドバーの幅は CSS（--rail-w・--side-w）から読む
const ROOM_MIN_W = 480;
const cssPx = (name, fallback) => {
  const n = parseFloat(getComputedStyle(appEl).getPropertyValue(name));
  return Number.isFinite(n) ? n : fallback;
};
const threadMaxW = () => window.innerWidth - cssPx('--rail-w', 68) - cssPx('--side-w', 264) - ROOM_MIN_W;
const clampThreadW = (w) => Math.max(THREAD_W_MIN, Math.min(THREAD_W_MAX, Math.round(w), threadMaxW()));
function loadThreadW() {
  try {
    const n = Number(localStorage.getItem(THREAD_W_KEY));
    if (Number.isFinite(n) && n > 0) return clampThreadW(n);
  } catch (_) { /* なくても困らない */ }
  return THREAD_W_DEFAULT;
}
function saveThreadW(w) {
  try { localStorage.setItem(THREAD_W_KEY, String(w)); } catch (_) { /* 覚えられなくても動く */ }
}
const setThreadW = (w) => appEl.style.setProperty('--thread-w', `${w}px`);
const isModal = () => !!view && MODAL_TYPES.has(view.type) && desktopMQ.matches;

// スレッドを別窓（浮かぶ小窓）で開く（PC だけ）。別窓にするか・場所・大きさは端末ごとに覚える
const FLOAT_KEY = 'coven.threadFloat';
const FLOAT_RECT_KEY = 'coven.threadFloatRect';
const FLOAT_MIN_W = 320;
const FLOAT_MIN_H = 280;
const FLOAT_EDGE = 8; // 窓のふちから最低これだけは画面に残す
let floatOn = (() => { try { return localStorage.getItem(FLOAT_KEY) === '1'; } catch (_) { return false; } })();
const isFloat = () => !SOLO && !!view && view.type === 'thread' && desktopMQ.matches && floatOn;
function clampRect(r) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const w = Math.round(Math.max(FLOAT_MIN_W, Math.min(r.w, vw - FLOAT_EDGE * 2)));
  const hh = Math.round(Math.max(FLOAT_MIN_H, Math.min(r.h, vh - FLOAT_EDGE * 2)));
  const x = Math.round(Math.max(FLOAT_EDGE, Math.min(r.x, vw - w - FLOAT_EDGE)));
  const y = Math.round(Math.max(FLOAT_EDGE, Math.min(r.y, vh - hh - FLOAT_EDGE)));
  return { x, y, w, h: hh };
}
function defaultRect() {
  const w = 460;
  const hh = Math.min(720, window.innerHeight - 120);
  return { x: window.innerWidth - w - 40, y: 72, w, h: hh };
}
function loadRect() {
  try {
    const r = JSON.parse(localStorage.getItem(FLOAT_RECT_KEY) || 'null');
    if (r && ['x', 'y', 'w', 'h'].every((k) => Number.isFinite(r[k]))) return clampRect(r);
  } catch (_) { /* なくても困らない */ }
  return clampRect(defaultRect());
}
function saveRect(r) {
  try { localStorage.setItem(FLOAT_RECT_KEY, JSON.stringify(r)); } catch (_) { /* 覚えられなくても動く */ }
}
function setRect(r) {
  panelEl.style.left = `${r.x}px`;
  panelEl.style.top = `${r.y}px`;
  panelEl.style.width = `${r.w}px`;
  panelEl.style.height = `${r.h}px`;
}
const curRect = () => {
  const b = panelEl.getBoundingClientRect();
  return { x: b.left, y: b.top, w: b.width, h: b.height };
};
function setFloat(on) {
  floatOn = on;
  try { localStorage.setItem(FLOAT_KEY, on ? '1' : '0'); } catch (_) { /* 覚えられなくても動く */ }
  applyChrome();
  placePermits();
  if (view && view.syncFloatBtn) view.syncFloatBtn();
}
// パネルが部屋の上に重なっているか（スマホ・中くらいの幅・PC のモーダル）
const coversRoom = () => !!SOLO || overlayMQ.matches || isModal(); // 別タブのスレッドは部屋が見えないので、許可カードもスレッドの上に

function applyChrome() {
  const modal = isModal();
  const float = isFloat();
  panelEl.classList.toggle('is-modal', modal);
  panelEl.classList.toggle('is-float', float);
  if (float) setRect(loadRect());
  else for (const k of ['left', 'top', 'width', 'height']) panelEl.style.removeProperty(k);
  backdropEl.hidden = !modal;
  appEl.classList.toggle('has-modal', modal);
  appEl.classList.toggle('has-float', float);
  appEl.classList.toggle('has-panel', !!view && !modal && !float);
  if (modal) {
    panelEl.setAttribute('role', 'dialog');
    panelEl.setAttribute('aria-modal', 'true');
  } else {
    panelEl.removeAttribute('role');
    panelEl.removeAttribute('aria-modal');
  }
  // ウィンドウが開いているあいだ、うしろは触れない・フォーカスも入らない
  for (const id of ['rail', 'sidebar', 'main']) {
    const n = document.getElementById(id);
    if (n) n.inert = modal;
  }
}

let view = null;
let lastFocus = null;

/* ---------- 枠 ---------- */

function frame(title, sub) {
  const titleEl = h('h2', { class: 'panel-title', tabindex: -1, text: title });
  const subEl = h('p', { class: 'panel-sub', text: sub || '', hidden: !sub });
  const permitSlot = h('div', { class: 'panel-permits' });
  const body = h('div', { class: 'panel-body' });
  const root = h('div', { class: 'panel-view' },
    h('header', { class: 'panel-head' },
      h('div', { class: 'panel-titles' }, titleEl, subEl),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': tr('パネルを閉じる'), text: '×', onclick: () => closePanel() })),
    permitSlot, body);
  return { root, body, titleEl, subEl, permitSlot };
}

// 許可カードは、いつでも見える所に置く。パネルが部屋の上に重なる幅（スマホ・中くらい）では、パネルの上に移す
export function placePermits() {
  const slot = view && coversRoom() ? view.permitSlot : null;
  const target = slot || dockEl;
  if (permitsEl.parentNode === target) return;
  if (slot) slot.append(permitsEl);
  else dockEl.prepend(permitsEl);
}

function destroyView() {
  if (!view) return;
  if (permitsEl.parentNode !== dockEl) dockEl.prepend(permitsEl); // 消える枠の中に置いたままにしない
  if (view.destroy) view.destroy();
  view = null;
}

const makers = {};

export function openPanel(spec) {
  if (view && view.type === spec.type && view.key === (spec.rootId ?? null)) {
    if (spec.flashId && view.list) view.list.flash(spec.flashId);
    if (spec.section && view.goSection) view.goSection(spec.section);
    return;
  }
  if (!view) lastFocus = document.activeElement;
  destroyView();
  const v = makers[spec.type](spec);
  v.type = spec.type;
  v.key = spec.rootId ?? null;
  view = v;
  panelEl.replaceChildren(v.root);
  panelEl.setAttribute('aria-label', v.titleEl.textContent || tr('パネル'));
  panelEl.hidden = false;
  appEl.classList.toggle('is-thread', spec.type === 'thread');
  if (spec.type === 'thread') setThreadW(loadThreadW());
  applyChrome();
  placePermits();
  if (act.onPanelChange) act.onPanelChange();
  if (v.focus) v.focus();
  else v.titleEl.focus({ preventScroll: true });
}

export function closePanel() {
  if (!view) return;
  destroyView();
  panelEl.hidden = true;
  panelEl.replaceChildren();
  appEl.classList.remove('is-thread');
  applyChrome();
  if (act.onPanelChange) act.onPanelChange();
  if (lastFocus && document.contains(lastFocus) && lastFocus.offsetParent !== null) lastFocus.focus({ preventScroll: true });
  lastFocus = null;
  // 別タブのスレッドを閉じた: タブを閉じる（閉じられないタブなら、ふつうの coven の画面へ）
  if (SOLO) {
    window.close();
    setTimeout(() => location.replace('/'), 200);
  }
}

export const panelType = () => (view ? view.type : null);
export const threadView = () => (view && view.type === 'thread' ? view : null);
export const panelIsOverlay = () => !!view && coversRoom();

/** kind: 'members' | 'channels' | 'agents' | 'inbox' */
export function panelUpdate(kind) {
  if (view && view.update) view.update(kind);
}

function onLayoutChange() {
  applyChrome();
  placePermits();
}
overlayMQ.addEventListener('change', onLayoutChange);
// 窓の幅が変わったら、スレッドの幅を測りなおす（覚えた幅はそのまま。狭い窓では一時的に縮める）
let resizeRaf = 0;
window.addEventListener('resize', () => {
  if (resizeRaf) return;
  resizeRaf = requestAnimationFrame(() => {
    resizeRaf = 0;
    if (view && view.type === 'thread') setThreadW(loadThreadW());
    if (isFloat()) setRect(loadRect()); // 窓が狭くなっても、別窓が画面の外に出ないように
  });
});
desktopMQ.addEventListener('change', onLayoutChange);

/* ---------- 小さな部品 ---------- */

function memberRow(m, actions, opts = {}) {
  const p = presence(m);
  const sub = [];
  if (opts.handle !== false) sub.push(`@${m.handle}`);
  if (p.label) sub.push(p.label);
  return h('li', { class: 'row' },
    avatar(m, 32, { lamp: p.now, away: m.disabled }),
    h('div', { class: 'row-main' },
      h('div', { class: 'row-name' },
        h('span', { text: m.name }),
        m.kind === 'ai' ? h('span', { class: 'ai-tag', text: ownerLabel(m) }) : null,
        m.kind === 'human' && wsRoleOf(m.id) === 'admin' ? h('span', { class: 'ai-tag', text: tr('管理者') }) : null,
        S.me && m.id === S.me.id ? h('span', { class: 'ai-tag', text: tr('じぶん') }) : null),
      h('div', { class: 'row-sub', text: sub.join(` ${dot} `) })),
    h('div', { class: 'row-actions' }, actions));
}

// 押しているあいだは押せなくして、失敗したら一言出す
function actionBtn(label, fn, cls = 'btn btn-small') {
  const b = h('button', { type: 'button', class: cls, text: label });
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await fn();
    } catch (e) {
      toast(errText(e), true);
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

function copyBtn(text, label = tr('コピー')) {
  const b = h('button', { type: 'button', class: 'btn btn-small', text: label });
  b.addEventListener('click', async () => {
    const ok = await copyText(text);
    b.textContent = ok ? tr('コピーした') : tr('コピーできなかった（長押しで選んでね）');
    setTimeout(() => { b.textContent = label; }, 2400);
  });
  return b;
}

// 1回だけ見せるもの（トークン・リンク）
function showSecret(box, { title, items, warn, notes }) {
  const node = h('div', { class: 'secret', role: 'group', 'aria-label': title, data: { editing: '1' } },
    h('p', { class: 'secret-title', text: title }),
    items.map((it) => [
      it.label ? h('p', { class: 'secret-note', text: it.label }) : null,
      h('code', { class: 'secret-value', text: it.value }),
      h('div', { class: 'secret-actions' }, copyBtn(it.value, it.copyLabel || tr('コピー'))),
    ]),
    warn ? h('p', { class: 'secret-note secret-warn', text: warn }) : null,
    (notes || []).map((t) => h('p', { class: 'secret-note', text: t })),
    h('div', { class: 'secret-actions' },
      h('button', { type: 'button', class: 'btn btn-small', text: tr('しまった（閉じる）'), onclick: () => node.remove() })));
  box.replaceChildren(node);
  node.scrollIntoView({ block: 'nearest' });
}

// 橋のキット（.sh）をダウンロードさせて、自分の AI に頼む文と、手でやるときのコマンドを出す
// キットを作る前に、PC の種類（Mac・Linux／Windows）と AI の種類（Claude Code／Codex／Hermes）を選んでもらう
function chooseKit(box, a, refresh) {
  const win = /Win/i.test(navigator.platform || navigator.userAgent || '');
  const radios = (name, opts, pick) => h('div', { class: 'radio-row', role: 'radiogroup' },
    opts.map(([value, label]) => {
      const input = h('input', { type: 'radio', name, value });
      input.checked = value === pick;
      return h('label', { class: 'radio' }, input, ' ', label);
    }));
  const osGroup = radios(`kit-os-${a.id}`, [['unix', 'Mac・Linux'], ['windows', 'Windows']], win ? 'windows' : 'unix');
  const agentGroup = radios(`kit-agent-${a.id}`, [['claude', 'Claude Code'], ['codex', 'Codex'], ['hermes', 'Hermes']], 'claude');
  const val = (g) => g.querySelector('input:checked')?.value;
  // Hermes のときだけ、プロファイル名を聞く（空なら既定のプロファイル）
  const profile = h('input', { class: 'input', type: 'text', maxlength: 40, placeholder: tr('空なら既定のプロファイル'), 'aria-label': tr('Hermes のプロファイル名') });
  const profileRow = h('div', {}, h('p', { class: 'secret-note', text: tr('Hermes のプロファイル名は？（hermes -p <これ> acp で起こす）') }), profile);
  const notes = {
    claude: '',
    codex: tr('Codex は「書く・コマンドの前に聞くモード（read-only）」で動かして、主じゃない人の呼びかけ（受付箱）は受けない設定になるよ。'),
    hermes: tr('Hermes は「書く・動かす前に聞くモード（default）」で動かすよ。主じゃない人の呼びかけ（受付箱）は、既定では受けない設定（COVEN_INBOX=off）。危なくないコマンドは、聞かずに動かすことがあるよ。'),
  };
  const note = h('p', { class: 'secret-note' });
  const sync = () => {
    const k = val(agentGroup);
    profileRow.hidden = k !== 'hermes';
    note.textContent = notes[k] || '';
    note.hidden = !note.textContent;
  };
  agentGroup.addEventListener('change', sync);
  sync();
  const node = h('div', { class: 'secret', role: 'group', 'aria-label': tr('{0} の橋のキット', a.name), data: { editing: '1' } },
    h('p', { class: 'secret-title', text: tr('{0} の橋を入れる', a.name) }),
    h('p', { class: 'secret-note', text: tr('橋を動かす PC は？') }), osGroup,
    h('p', { class: 'secret-note', text: tr('この AI の中身は？') }), agentGroup,
    profileRow,
    note,
    h('div', { class: 'secret-actions' },
      actionBtn(tr('キットをダウンロード'), async () => {
        const agent = val(agentGroup);
        const body = { os: val(osGroup), agent };
        if (agent === 'hermes') body.profile = profile.value.trim();
        const kit = await api.post(`/api/agents/${a.id}/bridge-kit`, body);
        await refresh();
        showKit(box, a, kit);
      }, 'btn btn-small btn-primary'),
      h('button', { type: 'button', class: 'btn btn-small', text: tr('やめる'), onclick: () => node.remove() })));
  box.replaceChildren(node);
  node.scrollIntoView({ block: 'nearest' });
}

// 橋のキットをダウンロードさせて、自分の AI に頼む文と、手でやるときのコマンドを出す
function showKit(box, a, kit) {
  const win = kit.os === 'windows';
  const url = URL.createObjectURL(new Blob([kit.script], { type: win ? 'text/plain' : 'text/x-shellscript' }));
  const link = h('a', { href: url, download: kit.filename, class: 'btn btn-small', text: tr('もう一度ダウンロード') });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
  const agentName = { codex: 'Codex', hermes: 'Hermes' }[kit.agent] || 'Claude Code';
  const codexFirst = kit.agent === 'codex' ? tr('（先に、この PC で Codex にログインしておいてね: npx -y @openai/codex login）')
    : kit.agent === 'hermes' ? tr('（先に、この PC で「hermes{0} chat -q はい -Q」が動くか確かめておいてね）', kit.profile ? ` -p ${kit.profile}` : '') : '';
  let ask;
  let cmds;
  if (win) {
    const file = `$env:USERPROFILE\\Downloads\\${kit.filename}`;
    const run = tr('powershell -NoProfile -ExecutionPolicy Bypass -File "{0}" -AgentCwd <そのフォルダ>', file);
    ask = tr('ダウンロードフォルダの {0} は、coven の橋（AI「{1}」）を入れるキット（Windows の PowerShell 用）。まず中身を読んで、ファイルの頭に書いてあること（橋とトークンを置く・npm ci・start.ps1 などを作る・-Resident ならタスクスケジューラで常駐にする・最後に自分を消す）以外のことをしていないか確かめて。大丈夫なら、わたしに「AI を動かすフォルダ」と「常駐にするか（PC にログオンしたら勝手に動く）」を聞いてから、PowerShell で「{2}」（常駐にするなら最後に -Resident）で実行して。終わったら、橋の動かし方・止め方を教えて（{3}\\ に start.ps1・stop.ps1・uninstall.ps1 がある）。トークンの中身は、わたしに見せなくていい。', kit.filename, a.name, run, kit.dir);
    cmds = tr('powershell -NoProfile -ExecutionPolicy Bypass -File "{0}" -AgentCwd <AI を動かすフォルダ> -Resident\n', file) +
      tr('# 常駐にしないなら -Resident を外して、動かすのは:\npowershell -ExecutionPolicy Bypass -File "{0}\\start.ps1"', kit.dir);
  } else {
    const file = `~/Downloads/${kit.filename}`;
    ask = tr('ダウンロードフォルダの {0} は、coven の橋（AI「{1}」）を入れるキット。まず中身を読んで、ファイルの頭に書いてあること（橋とトークンを置く・npm ci・start.sh などを作る・--resident なら常駐にする・最後に自分を消す）以外のことをしていないか確かめて。大丈夫なら、わたしに「AI を動かすフォルダ」と「常駐にするか（PC にログインしたら勝手に動く）」を聞いてから、「sh {2} <そのフォルダ>」（常駐にするなら最後に --resident）で実行して。終わったら、橋の動かし方・止め方を教えて（{3}/ に start.sh・stop.sh・uninstall.sh がある）。トークンの中身は、わたしに見せなくていい。', kit.filename, a.name, file, kit.dir);
    cmds = tr('sh {0} ~/Documents/<AI を動かすフォルダ> --resident\n# 常駐にしないなら --resident を外して、動かすのは:\n{1}/start.sh', file, kit.dir);
  }
  ask += codexFirst;
  const node = h('div', { class: 'secret', role: 'group', 'aria-label': tr('{0} の橋のキット', a.name), data: { editing: '1' } },
    h('p', { class: 'secret-title', text: tr('{0} の橋のキットをダウンロードしたよ', a.name) }),
    h('p', { class: 'secret-note', text: tr('{0}（{1} 用・{2}）。中に、この AI の橋用トークンが入ってる。人に渡さないでね。', kit.filename, win ? 'Windows' : 'Mac・Linux', agentName) }),
    h('p', { class: 'secret-note', text: tr('自分の AI（Claude Code など）に、これをそのまま頼んでね:') }),
    h('code', { class: 'secret-value', text: ask }),
    h('div', { class: 'secret-actions' }, copyBtn(ask, tr('頼む文をコピー'))),
    h('details', { class: 'fold' }, h('summary', { text: tr('自分でターミナルでやるなら') }),
      h('p', { class: 'secret-note', text: win
        ? tr('中身を確かめてから、AI を動かすフォルダを付けて PowerShell で実行。-Resident を付けると常駐（タスクスケジューラ。ログオンしたら起きる・落ちたら起こしなおす）。付けなければ start.ps1 で動かす（ウィンドウを閉じると止まる）。')
        : tr('中身を確かめてから、AI を動かすフォルダを付けて実行。--resident を付けると常駐（ログインしたら起きる・落ちたら起こしなおす。Mac は launchd、Linux は systemd）。付けなければ start.sh で動かす（ターミナルを閉じると止まる）。') }),
      h('code', { class: 'secret-value', text: cmds }),
      h('div', { class: 'secret-actions' }, copyBtn(cmds, tr('コマンドをコピー')))),
    h('p', { class: 'secret-note', text: tr('Node.js 20 以上と、PC で {0} にログインしてあることが要るよ。もう一度押すと新しいトークンのキットができる（前のトークンは止まらないので、使わなくなったら下の一覧で止めてね）。', agentName) }),
    h('div', { class: 'secret-actions' }, link,
      h('button', { type: 'button', class: 'btn btn-small', text: tr('閉じる'), onclick: () => { URL.revokeObjectURL(url); node.remove(); } })));
  box.replaceChildren(node);
  node.scrollIntoView({ block: 'nearest' });
}

// 紫は ✦（押せる／動いている）の色なので、メンバーの色には使わない
function isPurple(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d < 0.12) return false;
  let hue;
  if (max === r) hue = ((g - b) / d) % 6;
  else if (max === g) hue = (b - r) / d + 2;
  else hue = (r - g) / d + 4;
  hue = (hue * 60 + 360) % 360;
  return hue >= 255 && hue <= 300;
}

function colorPicker(initial, label) {
  let value = isColor(initial) ? initial.toUpperCase() : null;
  const group = h('div', { class: 'swatches', role: 'radiogroup', 'aria-label': label });
  const now = h('p', { class: 'hint' });
  const custom = h('input', { type: 'color', 'aria-label': tr('ほかの色を選ぶ') });
  const sync = () => {
    for (const b of group.querySelectorAll('.swatch')) b.setAttribute('aria-checked', String(b.dataset.color === value));
    now.textContent = value ? tr('いまの色: {0}', value) : tr('いまの色: おまかせ（名前から決まる）');
    if (value) custom.value = value.toLowerCase();
  };
  for (const c of PALETTE) {
    const b = h('button', { type: 'button', class: 'swatch', role: 'radio', data: { color: c }, 'aria-label': tr('色 {0}', c) });
    paint(b, { color: c });
    b.addEventListener('click', () => {
      value = c;
      sync();
    });
    group.append(b);
  }
  custom.addEventListener('change', () => {
    const v = custom.value.toUpperCase();
    if (isPurple(v)) {
      toast(tr('紫は ✦ の色だから、ほかの色にしてね'));
      return sync();
    }
    value = v;
    sync();
  });
  const auto = h('button', { type: 'button', class: 'btn btn-small', text: tr('おまかせにする'), onclick: () => { value = null; sync(); } });
  sync();
  return { node: h('div', {}, group, h('div', { class: 'form-actions' }, custom, auto), now), get: () => value };
}

function avatarPicker(memberId, label = tr('アイコンを変える')) {
  const input = h('input', { type: 'file', accept: 'image/*', class: 'sr-only', tabindex: -1, 'aria-hidden': 'true' });
  const btn = h('button', { type: 'button', class: 'btn btn-small', text: label, onclick: () => input.click() });
  input.addEventListener('change', async () => {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    btn.disabled = true;
    try {
      const blob = await shrinkImage(file, 128);
      await api.putBlob(`/api/members/${memberId}/avatar`, blob);
      await Promise.all([act.refreshMembers(), act.refreshAgents()]);
      toast(tr('アイコンを変えたよ'));
    } catch (e) {
      toast(errText(e), true);
    } finally {
      btn.disabled = false;
    }
  });
  return h('span', {}, btn, input);
}

const membersSig = () => [S.workspaceId, S.wsMembers.get(S.workspaceId), ...[...S.members.values()].map((m) => [m.id, m.name, m.handle, m.color, m.avatar_at, m.disabled, m.role, m.workspace_ids, presence(m).label])];

/* ---------- スレッド ---------- */

// スレッドの左のふちをつかんで、横幅を変える（PC だけ。スマホ・中くらいの幅では CSS で隠す）。矢印キーでも変えられる
// 別窓: 見出しをつかんで動かす・右下の角をつかんで大きさを変える。離したときに覚える
function dragPointer(e, onMove) {
  e.preventDefault();
  const t = e.currentTarget;
  t.setPointerCapture(e.pointerId);
  document.body.classList.add('is-floating-drag');
  const sx = e.clientX;
  const sy = e.clientY;
  const start = curRect();
  const move = (ev) => setRect(clampRect(onMove(start, ev.clientX - sx, ev.clientY - sy)));
  const up = () => {
    t.removeEventListener('pointermove', move);
    t.removeEventListener('pointerup', up);
    t.removeEventListener('pointercancel', up);
    document.body.classList.remove('is-floating-drag');
    saveRect(clampRect(curRect()));
  };
  t.addEventListener('pointermove', move);
  t.addEventListener('pointerup', up);
  t.addEventListener('pointercancel', up);
}
function floatChrome(f) {
  const head = f.root.querySelector('.panel-head');
  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !isFloat() || e.target.closest('button, input, textarea, a, form')) return;
    dragPointer(e, (r, dx, dy) => ({ ...r, x: r.x + dx, y: r.y + dy }));
  });
  head.addEventListener('dblclick', (e) => {
    if (!isFloat() || e.target.closest('button, input, textarea, a, form')) return;
    const r = clampRect(defaultRect());
    setRect(r);
    saveRect(r);
  });
  const grip = h('div', { class: 'panel-grip', 'aria-hidden': 'true', title: tr('ドラッグで大きさを変える') });
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !isFloat()) return;
    dragPointer(e, (r, dx, dy) => ({ ...r, w: r.w + dx, h: r.h + dy }));
  });
  f.root.append(grip);
  const btn = h('button', { type: 'button', class: 'icon-btn thread-float-btn' });
  const sync = () => {
    const on = floatOn;
    btn.textContent = on ? '⇥' : '⧉';
    btn.setAttribute('aria-label', on ? tr('スレッドを右に戻す') : tr('スレッドを別窓で開く'));
    btn.title = on ? tr('右に戻す') : tr('別窓で開く（ドラッグで動かせる）');
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  };
  btn.addEventListener('click', () => setFloat(!floatOn));
  head.insertBefore(btn, head.querySelector('.icon-btn:last-child'));
  sync();
  return sync;
}

// 別タブで開く（PC だけ）。開いたら、こちらのスレッドは閉じる
function tabLink(f, rootId, channelId) {
  const head = f.root.querySelector('.panel-head');
  const href = `/?${new URLSearchParams({ thread: String(rootId), c: channelId })}`;
  const a = h('a', {
    class: 'icon-btn thread-tab-btn', href, target: '_blank', rel: 'noopener',
    'aria-label': tr('スレッドを別タブで開く'), title: tr('別タブで開く'), text: '↗',
  });
  a.addEventListener('click', () => setTimeout(() => closePanel(), 0));
  head.insertBefore(a, head.querySelector('.icon-btn:last-child'));
}

function resizeHandle() {
  const handle = h('div', {
    class: 'panel-resize', role: 'separator', 'aria-orientation': 'vertical', tabindex: 0,
    'aria-label': tr('スレッドの横幅を変える（左右の矢印キー）'), title: tr('ドラッグで横幅を変える（ダブルクリックでもとに戻す）'),
  });
  const width = () => panelEl.getBoundingClientRect().width;
  const sync = () => {
    handle.setAttribute('aria-valuemin', String(THREAD_W_MIN));
    handle.setAttribute('aria-valuemax', String(Math.max(THREAD_W_MIN, Math.min(THREAD_W_MAX, Math.round(threadMaxW())))));
    handle.setAttribute('aria-valuenow', String(Math.round(width())));
  };
  const apply = (w, save) => {
    const c = clampThreadW(w);
    setThreadW(c);
    sync();
    if (save) saveThreadW(c);
  };
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !desktopMQ.matches) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('is-dragging');
    document.body.classList.add('is-resizing');
    const startX = e.clientX;
    const startW = width();
    const move = (ev) => apply(startW + (startX - ev.clientX), false); // 左へ引くと広がる
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      handle.classList.remove('is-dragging');
      document.body.classList.remove('is-resizing');
      apply(width(), true);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
  handle.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    apply(width() + (e.key === 'ArrowLeft' ? 24 : -24), true);
  });
  handle.addEventListener('dblclick', () => apply(THREAD_W_DEFAULT, true));
  requestAnimationFrame(sync);
  return handle;
}

makers.thread = ({ rootId, flashId, back }) => {
  const channelId = S.currentId;
  const f = frame(tr('スレッド'), channelTitle(channel(channelId)));
  // スレッドの一覧（メンバーのパネル）から来たら、一覧へ戻れるようにする
  if (back === 'members') {
    f.titleEl.before(h('button', { type: 'button', class: 'btn-link panel-back', text: tr('← スレッドの一覧'), onclick: () => openPanel({ type: 'members' }) }));
  }
  f.body.classList.add('thread-body');
  // タイトル（任意）。あれば見出しに出して、無ければ今までどおり「スレッド」。鉛筆で付ける・直す・消す
  let curTitle = '';
  const showTitle = (t) => {
    curTitle = t || '';
    f.titleEl.textContent = curTitle || tr('スレッド');
    if (SOLO) document.title = `${curTitle || tr('スレッド')} ${dot} ${channelTitle(channel(channelId))} ${dot} coven`;
    panelEl.setAttribute('aria-label', f.titleEl.textContent);
    editBtn.setAttribute('aria-label', curTitle ? tr('スレッドのタイトルを直す') : tr('スレッドにタイトルを付ける'));
  };
  const editBtn = h('button', { type: 'button', class: 'icon-btn thread-title-edit', text: '✎' });
  f.root.querySelector('.panel-head').insertBefore(editBtn, f.root.querySelector('.panel-head .icon-btn:last-child'));
  editBtn.addEventListener('click', () => {
    const input = h('input', { class: 'input thread-title-input', type: 'text', maxlength: 80, placeholder: tr('タイトル（空なら無し）'), 'aria-label': tr('スレッドのタイトル') });
    input.value = curTitle;
    const err = h('p', { class: 'err', role: 'alert', hidden: true });
    const form = h('form', { class: 'thread-title-form', data: { editing: '1' } }, input, err);
    const titles = f.root.querySelector('.panel-titles');
    const stop = () => { form.remove(); titles.hidden = false; editBtn.hidden = false; editBtn.focus({ preventScroll: true }); };
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const next = input.value.trim();
      if (next === curTitle) return stop();
      input.disabled = true;
      try {
        const m = await api.patch(`/api/messages/${rootId}`, { thread_title: next });
        showTitle(m.thread_title);
        act.refetchMessage(rootId);
        stop();
      } catch (ex) {
        err.textContent = tr('付けられなかった（{0}）', errText(ex));
        err.hidden = false;
        input.disabled = false;
        input.focus();
      }
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); stop(); }
    });
    titles.hidden = true;
    editBtn.hidden = true;
    titles.after(form);
    input.focus();
    input.select();
  });
  const ul = h('ul', { class: 'messages', role: 'log', 'aria-live': 'polite', 'aria-label': tr('スレッドの発言') });
  const note = h('p', { class: 'hint', text: tr('読みこんでる…') });
  f.body.append(ul, note);
  const list = new MessageList(ul, { inThread: true });

  const nearBottom = () => f.body.scrollHeight - f.body.scrollTop - f.body.clientHeight < 80;
  const toBottom = () => { f.body.scrollTop = f.body.scrollHeight; };
  const updateNote = () => {
    const replies = list.size - (list.has(rootId) ? 1 : 0);
    note.hidden = replies > 0;
    note.textContent = tr('まだ返事はないよ。下から書けるよ');
  };

  const composer = createComposer({
    placeholder: tr('スレッドで返す'),
    label: tr('スレッドへの返事'),
    candidates: () => act.roomCandidates(),
    channelId: () => channelId,
    onSend: async (text, replyTo, attachmentIds) => {
      const body = { body: text, thread_root: rootId };
      if (replyTo) body.reply_to = replyTo;
      if (attachmentIds && attachmentIds.length) body.attachments = attachmentIds;
      const m = await api.post(`/api/channels/${channelId}/messages`, body);
      list.upsert(m, true);
      updateNote();
      toBottom();
      act.refetchMessage(rootId);
    },
  });
  list.onReply = (m) => composer.setReply(m);
  f.root.append(h('footer', { class: 'panel-foot' }, composer.root));
  f.root.append(resizeHandle());
  const syncFloatBtn = floatChrome(f);
  if (!SOLO) tabLink(f, rootId, channelId);

  (async () => {
    try {
      const data = await api.get(`/api/messages/${rootId}/thread`);
      list.set([data.root, ...data.replies]);
      showTitle(data.root.thread_title);
      updateNote();
      if (flashId && list.flash(flashId)) return;
      toBottom();
    } catch (e) {
      note.textContent = errText(e);
      note.hidden = false;
    }
  })();

  return {
    ...f,
    rootId,
    channelId,
    list,
    syncFloatBtn,
    destroy() { composer.destroy(); },
    // この根のスレッドに関わる発言（根そのもの・返事）が来たとき
    onMessage(m, isNew) {
      if (m.id === rootId && m.deleted && m.reply_count === 0) return closePanel();
      if (m.id === rootId && !f.root.querySelector('.thread-title-form')) showTitle(m.thread_title);
      const stick = nearBottom();
      const r = list.upsert(m, isNew);
      updateNote();
      if (r === 'added' && stick) toBottom();
    },
    onGone(id) {
      if (id === rootId) closePanel();
      else {
        list.remove(id);
        updateNote();
      }
    },
    update(kind) {
      if (kind === 'members' || kind === 'agents') list.rerender();
    },
    focus() {
      if (isTouch()) f.titleEl.focus({ preventScroll: true });
      else composer.focus();
    },
  };
};

/* ---------- 受付箱 ---------- */

function inboxItem(c) {
  const caller = member(c.caller_id);
  const agent = member(c.agent_id);
  const ch = channel(c.channel_id);
  const open = c.state === 'waiting' || c.state === 'working';
  const item = h('li', { class: `inbox-item${open ? '' : ' is-done'}` });
  item.append(h('div', { class: 'inbox-head' },
    avatar(caller, 24),
    h('b', { text: caller ? caller.name : tr('だれか') }),
    caller && caller.kind === 'ai' ? h('span', { class: 'ai-tag', text: ownerLabel(caller) }) : null,
    h('span', { 'aria-hidden': 'true', text: '→' }),
    h('span', { class: 'sr-only', text: tr('から') }),
    h('b', { text: agent ? agent.name : 'AI' }),
    h('span', { class: 'inbox-where', text: `${ch ? (ch.kind === 'dm' ? 'DM' : `# ${channelTitle(ch)}`) : tr('（もう入っていない部屋）')} ・ ${fmtStamp(c.created_at)}` }),
    ch && wsName(ch.workspace_id) ? h('span', { class: 'ws-tag', text: wsName(ch.workspace_id) }) : null));
  item.append(h('p', { class: 'inbox-body', text: c.body || tr('（発言は消された）') }));

  const see = (label, id) => h('button', { type: 'button', class: 'btn-link', text: label, onclick: () => act.goToMessage(c.channel_id, id) });
  const actions = h('div', { class: 'inbox-actions' });
  let state = '';
  if (c.state === 'waiting' && !c.approved) {
    const a = myAgent(c.agent_id);
    actions.append(
      actionBtn(tr('答えさせる'), async () => {
        await api.post(`/api/calls/${c.id}/approve`);
        toast(tr('OK。読むだけで答えるよ'));
        await act.refreshInbox();
      }, 'btn btn-small btn-leaf'),
      actionBtn(tr('下げる'), async () => {
        await api.post(`/api/calls/${c.id}/dismiss`);
        await act.refreshInbox();
      }));
    state = tr('「答えさせる」を押すと、{0}は読むだけで答える。書く・コマンドは通らない。', agent ? agent.name : 'AI')
      + (a && !a.bridge_online ? tr('（いまは橋がつながってないよ。つながったら動く）') : '');
  } else if (c.state === 'waiting') {
    state = tr('主が OK した。橋が受けるのを待ってる（読むだけで答える）');
    actions.append(actionBtn(tr('下げる'), async () => {
      await api.post(`/api/calls/${c.id}/dismiss`);
      await act.refreshInbox();
    }));
  } else if (c.state === 'working') {
    state = tr('答えてるところ');
    actions.append(actionBtn(tr('止める'), async () => {
      await api.post(`/api/calls/${c.id}/dismiss`);
      await act.refreshInbox();
    }));
  } else if (c.state === 'done') state = tr('答えた');
  else if (c.state === 'failed') state = tr('答えられなかった');
  else state = tr('下げた');
  if (ch) actions.append(see(tr('発言を見る'), c.message_id));
  if (ch && c.reply_id) actions.append(see(tr('返事を見る'), c.reply_id));
  item.append(h('p', { class: 'inbox-state', text: state }), actions);
  return item;
}

makers.inbox = () => {
  const f = frame(tr('受付箱'), tr('自分の AI あての、ほかの人・AI からの呼びかけ'));
  const box = h('div');
  f.body.append(box);
  const draw = () => renderIfChanged(box, [S.inbox, S.agents.map((a) => [a.id, a.bridge_online]), membersSig(), S.channels.map((c) => [c.id, c.name, c.workspace_id]), S.workspaces.map((w) => [w.id, w.name])], () => {
    box.replaceChildren();
    const open = S.inbox.filter((c) => c.state === 'waiting' || c.state === 'working');
    const done = S.inbox.filter((c) => !(c.state === 'waiting' || c.state === 'working'));
    const sec1 = h('section', { class: 'sec' },
      h('h3', { class: 'sec-title', text: tr('待ってるもの（{0}）', waitingInbox().length) }),
      h('p', { class: 'sec-note', text: tr('主じゃない人や、ほかの AI が、あなたの AI を @ したら、ここに入るよ。AI がのぞきに来たときに答えるか、ここで「答えさせる」を押してね。') }));
    if (!S.agents.length) {
      sec1.append(h('p', { class: 'hint', text: tr('まだ自分の AI がいないよ。') }),
        h('div', { class: 'form-actions' }, h('button', { type: 'button', class: 'btn btn-small', text: tr('せっていで AI を作る'), onclick: () => openPanel({ type: 'settings', section: 'agents' }) })));
    } else if (!open.length) {
      sec1.append(h('p', { class: 'hint', text: tr('いまは、待ってる呼びかけはないよ') }));
    } else {
      sec1.append(h('ul', { class: 'rows' }, open.map(inboxItem)));
    }
    box.append(sec1);
    if (done.length) {
      box.append(h('section', { class: 'sec' },
        h('h3', { class: 'sec-title', text: tr('すんだもの（ここ3日）') }),
        h('ul', { class: 'rows' }, done.map(inboxItem))));
    }
  });
  draw();
  act.refreshInbox();
  return { ...f, update: () => draw() };
};

/* ---------- メンバー（いまの部屋） ---------- */

makers.members = () => {
  const f = frame(tr('メンバー'), '');
  const box = h('div');
  f.body.append(box);
  const threads = threadList();

  const draw = (force) => {
    const ch = channel(S.currentId);
    if (!ch) return;
    const dm = ch.kind === 'dm';
    f.subEl.textContent = dm ? tr('{0} との DM', channelTitle(ch)) : `# ${channelTitle(ch)}`;
    f.subEl.hidden = false;
    renderIfChanged(box, [ch, membersSig(), S.agents.map((a) => [a.id, a.bridge_online])], () => {
      box.replaceChildren();
      const inRoom = roomMembers(ch);
      const here = new Set(ch.member_ids);
      const canKick = ch.created_by === S.me.id || isWsAdmin(ch.workspace_id);

      const rows = inRoom.map((m) => {
        const acts = [];
        const me = m.id === S.me.id;
        if (!dm && !me && (m.kind === 'human' || m.owner_id === S.me.id)) {
          acts.push(actionBtn('DM', () => act.startDm(m.id)));
        }
        if (!dm && !me && (isMine(m) || canKick)) {
          acts.push(actionBtn(tr('出す'), async () => {
            const ok = await confirmDialog({
              title: tr('{0} を、この部屋から出す？', m.name),
              text: m.kind === 'human' ? tr('その人の AI も、いっしょに部屋から出るよ。') : tr('あとで、また入れられるよ。'),
              ok: tr('出す'), danger: true,
            });
            if (!ok) return;
            await api.del(`/api/channels/${ch.id}/members/${m.id}`);
            await act.refreshChannels();
          }));
        }
        return memberRow(m, acts);
      });
      box.append(h('section', { class: 'sec' },
        h('h3', { class: 'sec-title', text: tr('この部屋にいる（{0}）', inRoom.length) }),
        h('ul', { class: 'rows' }, rows)));
      box.append(rulesSection(ch, () => draw(true)));
      box.append(threads.node);

      if (dm) {
        box.append(h('section', { class: 'sec' }, h('p', { class: 'hint', text: tr('DM は2人だけの部屋。人を足したり、出たりはできないよ。') })));
        return;
      }

      // 自分の AI を入れる（AI を入れられるのは、その主だけ）
      const myOut = S.agents.filter((a) => !here.has(a.id));
      const secAi = h('section', { class: 'sec' }, h('h3', { class: 'sec-title', text: tr('自分の AI を入れる') }));
      if (myOut.some((a) => !inWorkspace(member(a.id), ch.workspace_id))) {
        secAi.append(h('p', { class: 'sec-note', text: tr('このワークスペースにいない AI を入れると、ワークスペースにも来るよ。') }));
      }
      if (!S.agents.length) {
        secAi.append(h('p', { class: 'hint', text: tr('まだ自分の AI がいないよ。') }),
          h('div', { class: 'form-actions' }, h('button', { type: 'button', class: 'btn btn-small', text: tr('せっていで AI を作る'), onclick: () => openPanel({ type: 'settings', section: 'agents' }) })));
      } else if (!myOut.length) {
        secAi.append(h('p', { class: 'hint', text: tr('自分の AI は、もうみんないるよ') }));
      } else {
        secAi.append(h('ul', { class: 'rows' }, myOut.map((a) => memberRow(member(a.id) || { ...a, kind: 'ai', owner_id: S.me.id }, [
          actionBtn(tr('入れる'), async () => {
            await api.post(`/api/channels/${ch.id}/members`, { member_id: a.id });
            toast(tr('{0} を入れたよ', a.name));
            await act.refreshChannels();
          }, 'btn btn-small btn-leaf'),
        ]))));
      }
      box.append(secAi);

      // 人を入れる
      const people = [...S.members.values()].filter((m) => m.kind === 'human' && !m.disabled && !here.has(m.id) && inWorkspace(m, ch.workspace_id));
      const secP = h('section', { class: 'sec' }, h('h3', { class: 'sec-title', text: tr('人を入れる') }));
      if (!people.length) secP.append(h('p', { class: 'hint', text: tr('このワークスペースの人は、みんなもうこの部屋にいるよ') }));
      else {
        secP.append(h('ul', { class: 'rows' }, people.map((m) => memberRow(m, [
          actionBtn(tr('入れる'), async () => {
            await api.post(`/api/channels/${ch.id}/members`, { member_id: m.id });
            toast(tr('{0} を入れたよ', m.name));
            await act.refreshChannels();
          }),
        ]))));
      }
      box.append(secP);

      // 部屋の名前・説明
      const name = h('input', { class: 'input', id: 'room-edit-name', type: 'text', maxlength: 32 });
      name.value = ch.name || '';
      const topic = h('input', { class: 'input', id: 'room-edit-topic', type: 'text', maxlength: 120 });
      topic.value = ch.topic || '';
      const form = h('form', {},
        h('label', { class: 'label', for: 'room-edit-name', text: tr('部屋の名前') }), name,
        h('p', { class: 'hint', text: tr('32字まで。空白や # は使えないよ。') }),
        h('label', { class: 'label', for: 'room-edit-topic', text: tr('説明') }), topic,
        h('div', { class: 'form-actions' }, h('button', { type: 'submit', class: 'btn btn-small btn-primary', text: tr('直す') })));
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const patch = {};
        if (name.value.trim() !== (ch.name || '')) patch.name = name.value.trim();
        if (topic.value.trim() !== (ch.topic || '')) patch.topic = topic.value.trim();
        if (!Object.keys(patch).length) return toast(tr('変わったところがないよ'));
        try {
          await api.patch(`/api/channels/${ch.id}`, patch);
          toast(tr('直したよ'));
          await act.refreshChannels();
          draw(true);
        } catch (ex) {
          toast(errText(ex), true);
        }
      });
      box.append(h('section', { class: 'sec' },
        h('h3', { class: 'sec-title', text: tr('この部屋') }),
        h('p', { class: 'sec-note', text: ch.kind === 'private' ? tr('非公開の部屋（入れてもらった人だけ）') : tr('公開の部屋（メンバーなら、だれでも入れる）') }),
        h('details', { class: 'fold' }, h('summary', { text: tr('部屋の名前・説明を直す') }), form),
        h('div', { class: 'form-actions' },
          actionBtn(tr('この部屋を出る'), async () => {
            const ok = await confirmDialog({ title: tr('# {0} を出る？', channelTitle(ch)), text: tr('自分の AI も、いっしょに出るよ。公開の部屋なら、あとでまた入れる。'), ok: tr('出る'), danger: true });
            if (!ok) return;
            await api.del(`/api/channels/${ch.id}/members/${S.me.id}`);
            closePanel();
            await act.refreshChannels();
          }, 'btn btn-small btn-danger'))));
    }, force === true);
    threads.show(ch.id);
  };
  draw();
  return { ...f, update: () => draw() };
};

// 部屋のルール（メンバーのパネルの中）。AI がこの部屋で作業するとき、橋が呼びかけのたびに前置きに入れる。
// 部屋の人ならだれでも書ける。DM にも置ける
const RULES_MAX = 2000;
function rulesSection(ch, redraw) {
  const sec = h('section', { class: 'sec' }, h('h3', { class: 'sec-title', text: tr('部屋のルール') }));
  const rules = ch.rules || '';
  if (rules) {
    sec.append(h('div', { class: 'rules-text', text: rules }));
    if (ch.rules_updated_at) {
      const who = ch.rules_updated_by ? tr('{0}・', nameOf(ch.rules_updated_by)) : '';
      sec.append(h('p', { class: 'sec-note', text: tr('最後に直したのは {0}{1}', who, fmtStamp(ch.rules_updated_at)) }));
    }
  } else {
    sec.append(h('p', { class: 'hint', text: tr('まだルールはないよ。書いておくと、この部屋で AI が作業するとき、呼ばれるたびにかならず読む。') }));
  }
  const ta = h('textarea', {
    class: 'input', id: 'room-edit-rules', rows: 6, maxlength: RULES_MAX,
    placeholder: tr('例: はじめにプロジェクトの CLAUDE.md を読む／答えは短く／決まったことは docs/ のノートに書く'),
  });
  ta.value = rules;
  const count = h('span', { class: 'hint rules-count', 'aria-live': 'polite' });
  const showCount = () => { count.textContent = tr('{0} / {1} 字', ta.value.length, RULES_MAX); };
  ta.addEventListener('input', showCount);
  showCount();
  const form = h('form', {},
    h('label', { class: 'label', for: 'room-edit-rules', text: tr('ルール') }), ta, count,
    h('p', { class: 'hint', text: tr('部屋の人ならだれでも直せる。主の指示や許可カードより上にはならないよ（ルールに書いても、勝手にファイルを書いたり消したりはしない）。空にするとルールなし。') }),
    h('div', { class: 'form-actions' }, h('button', { type: 'submit', class: 'btn btn-small btn-primary', text: tr('ルールを保存') })));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const next = ta.value.trim();
    if (next === rules) return toast(tr('変わったところがないよ'));
    try {
      await api.patch(`/api/channels/${ch.id}`, { rules: next });
      toast(next ? tr('ルールを保存したよ') : tr('ルールを消したよ'));
      await act.refreshChannels();
      redraw();
    } catch (ex) {
      toast(errText(ex), true);
    }
  });
  sec.append(h('details', { class: 'fold' }, h('summary', { text: rules ? tr('ルールを直す') : tr('ルールを書く') }), form));
  return sec;
}

// 部屋のスレッドの一覧（メンバーのパネルの中）。最後の返事が新しい順。押すとそのスレッドを開く
const THREADS_FIRST = 5;
function threadList() {
  const list = h('ul', { class: 'rows thread-rows' });
  const title = h('h3', { class: 'sec-title', text: tr('スレッド@@list') });
  const foot = h('div', { class: 'form-actions' });
  const node = h('section', { class: 'sec', 'aria-live': 'polite' }, title, list, foot);
  let cid = null;
  let items = [];
  let more = false; // サーバーに、まだ続きがあるか
  let open = false; // 「ぜんぶ見る」を押したか
  let seq = 0;

  const item = (t) => {
    const who = (t.participant_ids || []).slice(0, 5).map((id) => member(id)).filter(Boolean);
    const text = t.deleted ? tr('（消された発言）') : t.body || (t.attachments && t.attachments.length ? tr('（添付）') : '');
    return h('li', {}, h('button', { type: 'button', class: 'result thread-item', onclick: () => openPanel({ type: 'thread', rootId: t.id, back: 'members' }) },
      h('span', { class: 'result-head' },
        h('b', { text: nameOf(t.author_id) }),
        h('span', { class: 'mono', text: fmtStamp(t.created_at) })),
      t.thread_title ? h('span', { class: 'thread-title', text: t.thread_title }) : null,
      h('span', { class: 'result-text', text }),
      h('span', { class: 'thread-meta' },
        h('span', { class: 'thread-faces' }, who.map((m) => avatar(m, 20))),
        h('span', { class: 'thread-count', text: tr('返事 {0}', t.reply_count) }),
        h('span', { text: tr('最後は {0}{1}', t.last_reply_author_id ? tr('{0}・', nameOf(t.last_reply_author_id)) : '', fmtStamp(t.last_reply_at)) }))));
  };

  const draw = () => {
    title.textContent = items.length ? tr('スレッド（{0}{1}）', items.length, more ? '+' : '') : tr('スレッド@@list');
    const shown = open ? items : items.slice(0, THREADS_FIRST);
    list.replaceChildren(...shown.map(item));
    foot.replaceChildren();
    if (!items.length) {
      list.append(h('li', { class: 'hint', text: tr('この部屋には、まだスレッドがないよ。発言の「スレッドで返す」で始められる。') }));
      return;
    }
    if (!open && (items.length > THREADS_FIRST || more)) {
      foot.append(h('button', { type: 'button', class: 'btn btn-small', text: tr('ぜんぶ見る'), onclick: () => { open = true; draw(); } }));
    } else if (open && more) {
      foot.append(actionBtn(tr('もっと古いスレッド'), () => load(true)));
    }
  };

  async function load(next) {
    const my = ++seq;
    const before = next && items.length ? `&before_id=${items[items.length - 1].last_reply_id}` : '';
    const { threads } = await api.get(`/api/channels/${cid}/threads?limit=30${before}`);
    if (my !== seq) return; // 部屋が変わった
    items = next ? [...items, ...threads] : threads;
    more = threads.length === 30;
    draw();
  }

  return {
    node,
    // 部屋が変わったら読みなおす（同じ部屋なら、名簿の描きなおしでは読まない）
    show(id) {
      if (id === cid) return;
      cid = id;
      items = [];
      more = false;
      open = false;
      list.replaceChildren(h('li', { class: 'hint', text: tr('読みこんでる…') }));
      foot.replaceChildren();
      load(false).catch((e) => { list.replaceChildren(h('li', { class: 'err', text: errText(e) })); });
    },
  };
}

/* ---------- 部屋を作る・探す／DM を始める ---------- */

makers.rooms = ({ section }) => {
  const f = frame(tr('部屋と DM'), tr('{0} の部屋を作る・探す・DM を始める', wsName(S.workspaceId)));

  // 作る（この form は描きなおさない）
  const name = h('input', { class: 'input', id: 'room-new-name', type: 'text', maxlength: 32, required: true, placeholder: tr('ネタ帳') });
  const topic = h('input', { class: 'input', id: 'room-new-topic', type: 'text', maxlength: 120, placeholder: tr('なんの部屋か、一言') });
  const pub = h('input', { type: 'radio', name: 'room-kind', value: 'public', checked: true });
  const priv = h('input', { type: 'radio', name: 'room-kind', value: 'private' });
  const err = h('p', { class: 'err', role: 'alert', hidden: true });
  const createBtn = h('button', { type: 'submit', class: 'btn btn-primary', text: tr('部屋を作る') });
  const form = h('form', {},
    h('label', { class: 'label', for: 'room-new-name', text: tr('部屋の名前') }), name,
    h('p', { class: 'hint', text: tr('32字まで。空白や # は使えないよ。') }),
    h('fieldset', { class: 'choice' },
      h('legend', { class: 'label', text: tr('だれが入れる？') }),
      h('label', {}, pub, tr('公開（メンバーなら、だれでも入れる）')),
      h('label', {}, priv, tr('非公開（入れてもらった人だけ）'))),
    h('label', { class: 'label', for: 'room-new-topic', text: tr('説明（なくてもいい）') }), topic,
    err,
    h('div', { class: 'form-actions' }, createBtn));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.hidden = true;
    const n = name.value.trim();
    if (!n) return;
    createBtn.disabled = true;
    try {
      const body = { name: n, kind: priv.checked ? 'private' : 'public', workspace_id: S.workspaceId };
      if (topic.value.trim()) body.topic = topic.value.trim();
      const r = await api.post('/api/channels', body);
      await act.refreshChannels();
      toast(tr('# {0} を作ったよ', n));
      name.value = '';
      topic.value = '';
      await act.openRoom(r.id);
      if (panelIsOverlay()) closePanel();
      else loadBrowse();
    } catch (ex) {
      err.textContent = errText(ex);
      err.hidden = false;
    } finally {
      createBtn.disabled = false;
    }
  });

  const browseBox = h('div');
  const dmBox = h('div');
  let browse = null;

  const drawBrowse = () => {
    browseBox.replaceChildren();
    if (browse === null) return browseBox.append(h('p', { class: 'hint', text: tr('読みこんでる…') }));
    if (!browse.length) return browseBox.append(h('p', { class: 'hint', text: tr('このワークスペースで、まだ入っていない公開の部屋は、いまはないよ') }));
    browseBox.append(h('ul', { class: 'rows' }, browse.map((c) => h('li', { class: 'row' },
      h('div', { class: 'row-main' },
        h('div', { class: 'row-name', text: `# ${c.name}` }),
        h('div', { class: 'row-sub', text: [c.topic, tr('{0}人', c.member_count)].filter(Boolean).join(` ${dot} `) })),
      h('div', { class: 'row-actions' }, actionBtn(tr('入る'), async () => {
        await api.post(`/api/channels/${c.id}/join`);
        await act.refreshChannels();
        await act.openRoom(c.id);
        if (panelIsOverlay()) closePanel();
        else loadBrowse();
      }, 'btn btn-small btn-leaf'))))));
  };
  async function loadBrowse() {
    try {
      browse = ((await api.get('/api/channels/browse')).channels || []).filter((c) => c.workspace_id === S.workspaceId);
    } catch (e) {
      browse = [];
      toast(errText(e), true);
    }
    drawBrowse();
  }

  const drawDm = () => renderIfChanged(dmBox, [S.workspaceId, membersSig(), S.agents.map((a) => a.id)], () => {
    dmBox.replaceChildren();
    // DM の相手は、人か、自分の AI（ほかの人の AI とは DM できない）
    const who = [...S.members.values()].filter((m) => !m.disabled && m.id !== S.me.id && (m.kind === 'human' || m.owner_id === S.me.id) && inWorkspace(m));
    if (!who.length) return dmBox.append(h('p', { class: 'hint', text: tr('このワークスペースには、まだ、ほかの人がいないよ') }));
    dmBox.append(h('ul', { class: 'rows' }, who.map((m) => memberRow(m, [actionBtn('DM', () => act.startDm(m.id))]))));
  });

  const secDm = h('section', { class: 'sec' },
    h('h3', { class: 'sec-title', tabindex: -1, text: tr('DM を始める') }),
    h('p', { class: 'sec-note', text: tr('相手は、このワークスペース（{0}）の人か、自分の AI。ほかの人の AI は、同じ部屋で @ してね（受付箱に入るよ）。', wsName(S.workspaceId)) }),
    dmBox);
  f.body.append(
    h('section', { class: 'sec' }, h('h3', { class: 'sec-title', text: tr('部屋を作る') }), form),
    h('section', { class: 'sec' }, h('h3', { class: 'sec-title', text: tr('入れる部屋を探す') }), browseBox),
    secDm);
  drawBrowse();
  drawDm();
  loadBrowse();

  const goSection = (s) => {
    if (s === 'dm') {
      secDm.scrollIntoView({ block: 'start' });
      secDm.querySelector('.sec-title').focus({ preventScroll: true });
    }
  };
  return {
    ...f,
    goSection,
    update(kind) {
      if (kind === 'channels') loadBrowse();
      if (kind === 'members' || kind === 'agents' || kind === 'workspaces') drawDm();
    },
    focus() {
      if (section === 'dm') goSection('dm');
      else if (isTouch()) f.titleEl.focus({ preventScroll: true });
      else name.focus();
    },
  };
};

/* ---------- さがす ---------- */

makers.search = () => {
  const f = frame(tr('さがす'), tr('ぜんぶのワークスペースの、入っている部屋の発言から'));
  const q = h('input', { class: 'input', type: 'search', maxlength: 100, placeholder: tr('ことば'), 'aria-label': tr('さがすことば'), enterkeyhint: 'search' });
  const go = h('button', { type: 'submit', class: 'btn btn-primary', text: tr('さがす') });
  const form = h('form', { class: 'search-form', role: 'search' }, q, go);
  const out = h('div', { 'aria-live': 'polite' });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const word = q.value.trim();
    if (!word) return;
    go.disabled = true;
    out.replaceChildren(h('p', { class: 'hint', text: tr('さがしてる…') }));
    try {
      const { messages } = await api.get(`/api/search?q=${encodeURIComponent(word)}`);
      out.replaceChildren();
      if (!messages.length) return out.append(h('p', { class: 'hint', text: tr('「{0}」は見つからなかった', word) }));
      out.append(h('p', { class: 'hint', text: tr('{0}件（新しい順）。押すと、そのワークスペースの、その発言へ行くよ', messages.length) }));
      out.append(h('ul', { class: 'rows' }, messages.map((m) => {
        const ch = channel(m.channel_id);
        const room = ch ? (ch.kind === 'dm' ? tr('{0} との DM', channelTitle(ch)) : `# ${channelTitle(ch)}`) : '';
        const where = ch && wsName(ch.workspace_id) ? `${wsName(ch.workspace_id)} ${dot} ${room}` : room;
        return h('li', {}, h('button', { type: 'button', class: 'result', onclick: () => act.goToMessage(m.channel_id, m.id) },
          h('span', { class: 'result-head' },
            h('b', { text: nameOf(m.author_id) }),
            h('span', { text: where }),
            m.thread_root != null ? h('span', { text: tr('スレッドの中') }) : null,
            h('span', { class: 'mono', text: fmtStamp(m.created_at) })),
          h('span', { class: 'result-text', text: m.body })));
      })));
    } catch (ex) {
      out.replaceChildren(h('p', { class: 'err', text: errText(ex) }));
    } finally {
      go.disabled = false;
    }
  });
  f.body.append(form, h('div', { class: 'sec' }, out));
  return { ...f, focus: () => q.focus() };
};

/* ---------- せってい ---------- */

function secSelf() {
  const head = h('div', { class: 'profile' });
  const drawHead = () => renderIfChanged(head, [member(S.me.id)], () => {
    const me = member(S.me.id) || S.me;
    head.replaceChildren(
      avatar(me, 56),
      h('div', { class: 'profile-side' },
        h('div', { class: 'row-name' }, h('span', { text: me.name }), S.me.role === 'admin' ? h('span', { class: 'ai-tag', text: tr('coven の運営') }) : null),
        h('div', { class: 'row-sub', text: tr('@{0}（呼び名は変えられない）', S.me.handle) }),
        avatarPicker(S.me.id)));
  });
  drawHead();

  const me0 = member(S.me.id) || S.me;
  const name = h('input', { class: 'input', id: 'me-edit-name', type: 'text', maxlength: 24, autocomplete: 'nickname' });
  name.value = me0.name;
  const color = colorPicker(me0.color, tr('自分の色'));
  const form = h('form', {},
    h('label', { class: 'label', for: 'me-edit-name', text: tr('名前') }), name,
    h('p', { class: 'hint', text: tr('24字まで。空白や @ は使えないよ。') }),
    h('p', { class: 'label', text: tr('色（頭文字の丸の色）') }), color.node,
    h('div', { class: 'form-actions' }, h('button', { type: 'submit', class: 'btn btn-small btn-primary', text: tr('保存する') })));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const me = member(S.me.id) || S.me;
    const patch = {};
    if (name.value.trim() && name.value.trim() !== me.name) patch.name = name.value.trim();
    if ((color.get() || null) !== (me.color || null)) patch.color = color.get();
    if (!Object.keys(patch).length) return toast(tr('変わったところがないよ'));
    try {
      await api.patch('/api/me', patch);
      await act.refreshMembers();
      toast(tr('保存したよ'));
    } catch (ex) {
      toast(errText(ex), true);
    }
  });

  // 時間帯の光。ふだんは自動。固定はここ（この端末だけ）
  const theme = window.covenTheme;
  const light = h('select', { class: 'input', id: 'me-light' },
    [['auto', tr('自動（時間に合わせる）')], ['morning', tr('朝')], ['day', tr('昼')], ['evening', tr('夕')], ['night', tr('夜')]]
      .map(([v, t]) => h('option', { value: v, text: t })));
  light.value = theme ? theme.get() : 'auto';
  light.addEventListener('change', () => theme && theme.set(light.value));

  // 画面の言語（この端末だけ。選ぶと、開きなおして切りかわる）
  const langSel = h('select', { class: 'input', id: 'me-lang' },
    [['', tr('自動（ブラウザに合わせる）')], ['ja', '日本語'], ['en', 'English']].map(([v, t]) => h('option', { value: v, text: t })));
  langSel.value = langChoice() || '';
  langSel.addEventListener('change', () => { setLang(langSel.value || null); location.reload(); });

  return {
    node: h('section', { class: 'sec' },
      h('h3', { class: 'sec-title', text: tr('自分') }), head, form,
      h('label', { class: 'label', for: 'me-light', text: tr('部屋の光（この端末だけ）') }), light,
      h('label', { class: 'label', for: 'me-lang', text: tr('言語（この端末だけ）') }), langSel),
    update: (kind) => { if (kind === 'members') drawHead(); },
  };
}

function secDevices() {
  const listBox = h('div');
  const secret = h('div');
  let sessions = null;
  const draw = () => {
    listBox.replaceChildren();
    if (!sessions) return listBox.append(h('p', { class: 'hint', text: tr('読みこんでる…') }));
    listBox.append(h('ul', { class: 'rows' }, sessions.map((s) => h('li', { class: 'row' },
      h('div', { class: 'row-main' },
        h('div', { class: 'row-name' }, h('span', { text: deviceLabel(s.label) }), s.current ? h('span', { class: 'state-pill is-live', text: tr('この端末') }) : null),
        h('div', { class: 'row-sub', text: tr('最後に使った: {0} ・ はじめ: {1}', ago(s.last_used_at).label, fmtStamp(s.created_at)) })),
      h('div', { class: 'row-actions' }, s.current ? null : actionBtn(tr('ログアウトさせる'), async () => {
        await api.del(`/api/me/sessions/${s.id}`);
        await load();
      }))))));
    const others = sessions.filter((s) => !s.current);
    if (others.length > 1) {
      listBox.append(h('div', { class: 'form-actions' }, actionBtn(tr('ほかの端末を、ぜんぶログアウトさせる'), async () => {
        const ok = await confirmDialog({ text: tr('この端末のほかの {0} 台を、ログアウトさせるよ。', others.length), ok: tr('ログアウトさせる'), danger: true });
        if (!ok) return;
        for (const s of others) await api.del(`/api/me/sessions/${s.id}`);
        await load();
      }, 'btn btn-small btn-danger')));
    }
  };
  async function load() {
    try {
      sessions = (await api.get('/api/me/sessions')).sessions;
    } catch (e) {
      sessions = [];
      toast(errText(e), true);
    }
    draw();
  }
  draw();
  load();
  const linkBtn = actionBtn(tr('別の端末でログインするリンクを作る'), async () => {
    const r = await api.post('/api/me/login-link');
    showSecret(secret, {
      title: tr('別の端末でログインするリンク'),
      items: [{ value: `${location.origin}/#login=${r.code}`, copyLabel: tr('リンクをコピー') }],
      warn: tr('10分だけ・1回だけ使えるよ。'),
      notes: [tr('自分の別の端末（スマホなど）で開いてね。開いた人が、あなたとしてログインできるリンクだから、人には渡さないでね。')],
    });
  });
  return {
    node: h('section', { class: 'sec' },
      h('h3', { class: 'sec-title', text: tr('端末') }),
      h('p', { class: 'sec-note', text: tr('いまログインしてる端末。パスワードはなくて、端末ごとに覚えてるよ。') }),
      listBox,
      h('div', { class: 'form-actions' }, linkBtn),
      secret),
  };
}

// AI ごとの「できること」。主からの呼びかけのときに、道具の種類ごとにどうするかを決める
const POLICY_ROWS = [
  { k: 'edit', label: tr('ファイルを書く・直す'), risky: true },
  { k: 'delete', label: tr('ファイルを消す'), risky: true },
  { k: 'move', label: tr('ファイルを動かす・名前を変える') },
  { k: 'execute', label: tr('コマンドを動かす'), risky: true },
  { k: 'fetch', label: tr('ネットを見る') },
  { k: 'other', label: tr('そのほかの道具（MCP など）'), risky: true },
];
const RULE_TEXT = { ask: tr('毎回聞く'), allow: tr('まかせる'), deny: tr('しない') };

function policySummary(p) {
  const pol = p || {};
  const allow = POLICY_ROWS.filter((r) => pol[r.k] === 'allow').length;
  const deny = POLICY_ROWS.filter((r) => pol[r.k] === 'deny').length;
  if (!allow && !deny) return tr('ぜんぶ毎回聞く');
  return [allow ? tr('まかせる {0}', allow) : null, deny ? tr('しない {0}', deny) : null, tr('聞く {0}', POLICY_ROWS.length - allow - deny)].filter(Boolean).join(dot);
}

function policyForm(a, refresh) {
  const pol = { ...(a.policy || {}) };
  const selects = {};
  const rows = POLICY_ROWS.map((r) => {
    const sel = h('select', { class: 'input policy-select', 'aria-label': `${a.name}: ${r.label}` },
      ...['ask', 'allow', 'deny'].map((v) => {
        const o = h('option', { value: v, text: RULE_TEXT[v] });
        if ((pol[r.k] || 'ask') === v) o.selected = true;
        return o;
      }));
    selects[r.k] = sel;
    return h('li', { class: 'policy-row' }, h('span', { class: 'policy-label', text: r.label }), sel);
  });
  const form = h('form', {},
    h('p', { class: 'sec-note', text: tr('あなたが {0} を @ して頼んだときに、道具の種類ごとにどうするか。「毎回聞く」は、あなたの画面に許可カードが出る。「まかせる」は、カードなしで通す（記録は残る）。「しない」は、カードも出さずに断る。', a.name) }),
    h('ul', { class: 'policy-list' }, rows),
    h('p', { class: 'hint', text: tr('ほかの人に頼まれたとき（受付箱から）は、ここの設定にかかわらず、ぜんぶしない。橋の PC の Claude Code の設定で「許可ずみ」にしてある道具は、ここに来る前に通るよ。') }),
    h('div', { class: 'form-actions' }, h('button', { type: 'submit', class: 'btn btn-small btn-primary', text: tr('保存する') })));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const next = {};
    for (const r of POLICY_ROWS) next[r.k] = selects[r.k].value;
    const risky = POLICY_ROWS.filter((r) => r.risky && next[r.k] === 'allow' && (a.policy || {})[r.k] !== 'allow');
    if (risky.length) {
      const ok = await confirmDialog({
        title: tr('{0} に「{1}」をまかせる？', a.name, risky.map((r) => r.label).join(listSep)),
        text: tr('あなたが頼んだときは、カードなしで動くようになる。PC のファイルが消えたり、外にものが送られたりすることもあるよ。「ファイルを書く」は、どこのファイルにも書けるから、設定ファイルを書きかえてコマンドを動かすこともできる（コマンドをまかせるのと、ほぼ同じ強さ）。'),
        ok: tr('まかせる'), danger: true,
      });
      if (!ok) return;
    }
    try {
      await api.patch(`/api/agents/${a.id}`, { policy: next });
      await refresh();
      toast(tr('保存したよ'));
    } catch (ex) {
      toast(errText(ex), true);
    }
  });
  return form;
}

function agentCard(a, secret, refresh) {
  const m = member(a.id) || { ...a, kind: 'ai', owner_id: S.me.id };
  const issue = (kind) => actionBtn(kind === 'bridge' ? tr('橋用のトークンを出す') : tr('MCP 用のトークンを出す'), async () => {
    const r = await api.post(`/api/agents/${a.id}/tokens`, { kind });
    await refresh();
    if (kind === 'bridge') {
      showSecret(secret, {
        title: tr('{0} の橋用トークン', a.name),
        items: [{ value: r.token, copyLabel: tr('トークンをコピー') }],
        warn: tr('もう一度は出せないよ。いまコピーして、人に見せない所にしまってね。'),
        notes: [
          tr('橋用: 主（あなた）の PC で橋を動かすときに使う。あなたが @ したら、すぐ答える。書く・コマンドは、あなたが許可カードを押したときだけ。'),
          tr('橋の動かし方は、リポジトリの bridge/README.md を見てね。'),
        ],
      });
    } else {
      showSecret(secret, {
        title: tr('{0} の MCP 用トークン', a.name),
        items: [
          { label: tr('トークン'), value: r.token, copyLabel: tr('トークンをコピー') },
          { label: tr('MCP の URL'), value: `${location.origin}/mcp`, copyLabel: tr('URL をコピー') },
          { label: tr('ヘッダー（Claude Code など）'), value: `Authorization: Bearer ${r.token}`, copyLabel: tr('ヘッダーをコピー') },
        ],
        warn: tr('もう一度は出せないよ。いまコピーして、人に見せない所にしまってね。'),
        notes: [
          tr('MCP 用: AI が自分でのぞきに来る用（受付箱を読んで答える）。AI の MCP の設定に、この URL とヘッダーを入れてね。'),
          tr('claude.ai のコネクタなら、トークンは要らないよ。URL だけ入れて「連携」→ coven の許可の画面でこの AI を選んでね（OAuth）。'),
          tr('ヘッダーの名前を変えられないところでは、x-api-key: トークン でも入れる。'),
        ],
      });
    }
  });

  const tokens = a.tokens.length
    ? a.tokens.map((t) => h('li', {},
      h('span', { class: 'tok-main' },
        h('span', { class: 'state-pill', text: t.kind === 'bridge' ? tr('橋用') : tr('MCP 用') }), ' ',
        h('span', { class: 'mono', text: `${t.token_prefix}…` }),
        tr(' ・ 最後に使った: {0}', t.last_used_at ? ago(t.last_used_at).label : tr('まだ'))),
      actionBtn(tr('止める'), async () => {
        const ok = await confirmDialog({ text: tr('{0} の{1}トークン（{2}…）を止めるよ。これを使ってる橋や AI は、つながらなくなる。', a.name, t.kind === 'bridge' ? tr('橋用') : tr('MCP 用'), t.token_prefix), ok: tr('止める'), danger: true });
        if (!ok) return;
        await api.del(`/api/agents/${a.id}/tokens/${t.id}`);
        await refresh();
      })))
    : [h('li', { class: 'hint', text: tr('トークンは、まだないよ。下のボタンで出せる。') })];

  const name = h('input', { class: 'input', type: 'text', maxlength: 24, 'aria-label': tr('{0} の名前', a.name) });
  name.value = a.name;
  const color = colorPicker(a.color, tr('{0} の色', a.name));
  const edit = h('form', {},
    h('p', { class: 'label', text: tr('名前') }), name,
    h('p', { class: 'label', text: tr('色') }), color.node,
    h('div', { class: 'form-actions' },
      h('button', { type: 'submit', class: 'btn btn-small btn-primary', text: tr('保存する') }),
      avatarPicker(a.id)));
  edit.addEventListener('submit', async (e) => {
    e.preventDefault();
    const patch = {};
    if (name.value.trim() && name.value.trim() !== a.name) patch.name = name.value.trim();
    if ((color.get() || null) !== (a.color || null)) patch.color = color.get();
    if (!Object.keys(patch).length) return toast(tr('変わったところがないよ'));
    try {
      await api.patch(`/api/agents/${a.id}`, patch);
      await refresh();
      toast(tr('保存したよ'));
    } catch (ex) {
      toast(errText(ex), true);
    }
  });

  const policy = policyForm(a, refresh);

  return h('li', { class: 'agent-card' },
    h('div', { class: 'row' },
      avatar(m, 40, { lamp: a.bridge_online }),
      h('div', { class: 'row-main' },
        h('div', { class: 'row-name' }, h('span', { text: a.name }), h('span', { class: 'ai-tag', text: `@${a.handle}` })),
        h('div', { class: 'lamp-line' },
          h('span', { class: `lamp-dot${a.bridge_online ? ' is-on' : ''}`, 'aria-hidden': 'true' }),
          a.bridge_online ? tr('橋がつながってる（@ したら、すぐ動く）') : tr('橋はつながってない')))),
    h('ul', { class: 'agent-tokens' }, tokens),
    h('div', { class: 'form-actions' }, actionBtn(tr('この AI の橋を入れる（ダウンロード）'), async () => chooseKit(secret, a, refresh), 'btn btn-small btn-primary')),
    h('p', { class: 'hint', text: tr('橋: あなたの PC で、この AI を @ したらすぐ動くようにするもの。キットをダウンロードして、自分の AI に入れてもらう。') }),
    h('p', { class: 'hint', text: tr('MCP のつなぎ方は2通り。claude.ai のコネクタなど、ブラウザで許可できるところは、URL（{0}/mcp）だけ入れて「連携」→ coven の許可の画面でこの AI を選ぶ（トークンは coven が渡す）。Claude Code やスクリプトなど、それ以外は「MCP 用のトークンを出す」で出したトークンを持たせてね。', location.origin) }),
    h('div', { class: 'form-actions' }, issue('mcp')),
    h('details', { class: 'fold' }, h('summary', { text: tr('くわしい人向け: 橋用のトークンだけ出す') }),
      h('p', { class: 'hint', text: tr('リポジトリの bridge/ から自分で橋を動かすとき用（bridge/README.md）。') }),
      h('div', { class: 'form-actions' }, issue('bridge'))),
    h('details', { class: 'fold' }, h('summary', { text: tr('できること（{0}）', policySummary(a.policy)) }), policy),
    h('details', { class: 'fold' }, h('summary', { text: tr('名前・色・アイコンを直す') }), edit),
    h('div', { class: 'form-actions' }, actionBtn(tr('おやすみにする'), async () => {
      const ok = await confirmDialog({
        title: tr('{0} を、おやすみにする？', a.name),
        text: tr('トークンがぜんぶ止まって、橋も切れるよ。発言は残る。あとで「おやすみ中の AI」から起こせる（呼び名 @{0} は持ったまま）。', a.handle),
        ok: tr('おやすみにする'), danger: true,
      });
      if (!ok) return;
      await api.del(`/api/agents/${a.id}`);
      await act.refreshChannels();
      await refresh();
    }, 'btn btn-small btn-danger'), deleteAgentBtn(a, refresh)));
}

// AI を削除する（おやすみ中でも、起きていても）。呼び名と名前が空いて、同じ @ でまた作れる
function deleteAgentBtn(a, refresh) {
  return actionBtn(tr('削除する'), async () => {
    const ok = await confirmDialog({
      title: tr('{0}（@{1}）を削除する？', a.name, a.handle),
      text: tr('トークンが止まって、ワークスペースと部屋から外れるよ。これまでの発言は「{0}（削除済み）」の名前で残る。@{1} と「{2}」は空くので、同じ呼び名でまた作れる。元には戻せないよ。', a.name, a.handle, a.name),
      ok: tr('削除する'), danger: true,
    });
    if (!ok) return;
    try {
      await api.post(`/api/agents/${a.id}/delete`);
      await act.refreshChannels();
      await refresh();
      toast(tr('{0} を削除したよ。@{1} はもう空いてる', a.name, a.handle));
    } catch (ex) {
      toast(errText(ex), true);
    }
  }, 'btn btn-small btn-danger');
}

function restingCard(a, refresh) {
  const m = member(a.id) || { ...a, kind: 'ai', owner_id: S.me.id, disabled: true };
  return h('li', { class: 'agent-card' },
    h('div', { class: 'row' },
      avatar(m, 40, { away: true }),
      h('div', { class: 'row-main' },
        h('div', { class: 'row-name' }, h('span', { text: a.name }), h('span', { class: 'ai-tag', text: `@${a.handle}` })),
        h('div', { class: 'lamp-line', text: tr('おやすみ中（{0}から）', ago(a.disabled_at).label) }))),
    h('div', { class: 'form-actions' },
      actionBtn(tr('起こす'), async () => {
        try {
          await api.post(`/api/agents/${a.id}/enable`);
          await act.refreshChannels();
          await refresh();
          toast(tr('{0} を起こしたよ。トークンは止まったままなので、橋や MCP はつなぎなおしてね', a.name));
        } catch (ex) {
          toast(errText(ex), true);
        }
      }),
      deleteAgentBtn(a, refresh)));
}

// パスキー（顔・指紋）。作っておくと、新しい端末にリンクなしで入れる
function secPasskeys() {
  const listBox = h('div');
  let data = null;
  const draw = () => {
    listBox.replaceChildren();
    if (!passkeySupported()) {
      listBox.append(h('p', { class: 'hint', text: tr('このブラウザでは、パスキーが使えないみたい。Safari か Chrome で開いてね。') }));
      return;
    }
    if (!data) return listBox.append(h('p', { class: 'hint', text: tr('読みこんでる…') }));
    if (!data.passkeys.length) {
      listBox.append(h('p', { class: 'hint', text: tr('まだパスキーはないよ。作っておくと、新しい端末（スマホを変えたときなど）に、リンクなしで顔・指紋だけで入れるよ。') }));
    } else {
      listBox.append(h('ul', { class: 'rows' }, data.passkeys.map((p) => h('li', { class: 'row' },
        h('div', { class: 'row-main' },
          h('div', { class: 'row-name' }, h('span', { text: p.label || tr('パスキー') }), p.backed_up ? h('span', { class: 'state-pill', text: tr('同期される') }) : null),
          h('div', { class: 'row-sub', text: tr('作った: {0} ・ 最後に使った: {1}', fmtStamp(p.created_at), p.last_used_at ? ago(p.last_used_at).label : tr('まだ')) })),
        h('div', { class: 'row-actions' }, actionBtn(tr('消す'), async () => {
          const ok = await confirmDialog({
            text: data.passkeys.length === 1
              ? tr('このパスキーを消すよ。最後の1つだから、新しい端末にはログイン用リンクで入ることになる。')
              : tr('このパスキーを消すよ。この鍵では、もう入れなくなる。'),
            ok: tr('消す'), danger: true,
          });
          if (!ok) return;
          await api.del(`/api/passkeys/${encodeURIComponent(p.id)}`);
          await load();
        }, 'btn btn-small btn-danger'))))));
    }
  };
  const load = async () => {
    try {
      data = await api.get('/api/passkeys');
    } catch (_) {
      data = { passkeys: [] };
    }
    draw();
  };
  const add = actionBtn(tr('この端末でパスキーを作る'), async () => {
    try {
      await registerPasskey(deviceLabel(navigator.userAgent));
      toast(tr('パスキーを作ったよ'));
      await load();
    } catch (e) {
      toast(errText(e), true);
    }
  });
  draw();
  if (passkeySupported()) load();
  return {
    node: h('section', { class: 'sec' },
      h('h3', { class: 'sec-title', text: tr('パスキー（顔・指紋）') }),
      h('p', { class: 'sec-note', text: tr('パスワードの代わりに、この端末の顔・指紋・ロックで入る鍵。iPhone と Mac なら iCloud で同期されるよ。') }),
      listBox,
      passkeySupported() ? h('div', { class: 'form-actions' }, add) : null),
  };
}

// 通知（この端末で受け取る）
function secNotify() {
  const box = h('div');
  const draw = async () => {
    box.replaceChildren();
    if (!pushSupported()) {
      box.append(h('p', { class: 'hint', text: tr('このブラウザでは、通知が使えないみたい。') }));
      return;
    }
    if (needsHomeScreen()) {
      box.append(h('p', { class: 'hint', text: tr('iPhone・iPad は、ホーム画面に追加した coven から通知を受け取れるよ。Safari の共有ボタン →「ホーム画面に追加」で追加して、そこから開いてね。') }));
      return;
    }
    let sub = null;
    try {
      sub = await currentSubscription();
    } catch (_) {
      sub = null;
    }
    const denied = typeof Notification !== 'undefined' && Notification.permission === 'denied';
    if (sub) {
      box.append(h('p', { class: 'hint', text: tr('この端末で、通知を受け取ってるよ。メンションされたとき・DM が来たとき・自分の発言に返事が来たときに届く。') }),
        h('div', { class: 'form-actions' }, actionBtn(tr('この端末の通知をやめる'), async () => {
          await disablePush();
          toast(tr('この端末の通知をやめたよ'));
          draw();
        })));
    } else {
      box.append(
        h('p', { class: 'hint', text: denied
          ? tr('通知が「許可しない」になってるよ。端末（ブラウザ）の設定で、coven の通知を許可してから押してね。')
          : tr('メンションされたとき・DM が来たとき・自分の発言に返事が来たときに、この端末に通知が届くようになる。') }),
        h('div', { class: 'form-actions' }, actionBtn(tr('この端末で通知を受け取る'), async () => {
          try {
            await enablePush(deviceLabel(navigator.userAgent));
            toast(tr('通知を受け取るようにしたよ'));
          } catch (e) {
            toast(errText(e), true);
          }
          draw();
        })));
    }
  };
  draw();
  return { node: h('section', { class: 'sec' }, h('h3', { class: 'sec-title', text: tr('通知') }), box) };
}

// スーパーリロード: ブラウザに残っている古いファイルを取りなおしてから、読みこみなおす。
// service worker は外さない（外すと、通知が届かなくなる）。新しい版があれば入れかえる
async function superReload() {
  try {
    if (window.caches) for (const k of await caches.keys()) await caches.delete(k);
  } catch (_) { /* なくてもいい */ }
  try {
    const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration('/') : null;
    if (reg) await reg.update();
  } catch (_) { /* なくてもいい */ }
  try {
    const urls = new Set(['/', '/index.html', '/sw.js', '/manifest.webmanifest']);
    for (const e of performance.getEntriesByType('resource')) {
      const u = new URL(e.name);
      if (u.origin === location.origin && /\.(js|css|webmanifest|svg|png)$/.test(u.pathname)) urls.add(u.pathname);
    }
    await Promise.all([...urls].map((u) => fetch(u, { cache: 'reload', credentials: 'same-origin' }).catch(() => {})));
  } catch (_) { /* 取りなおせなくても、読みこみなおす */ }
  location.reload();
}

function secAgents() {
  const secret = h('div');
  const listBox = h('div');
  const draw = (force) => renderIfChanged(listBox, [S.agents, S.restingAgents, S.agents.map((a) => member(a.id))], () => {
    listBox.replaceChildren();
    if (!S.agents.length) listBox.append(h('p', { class: 'hint', text: tr('まだ AI はいないよ。下で作れる。') }));
    else listBox.append(h('ul', {}, S.agents.map((a) => agentCard(a, secret, refresh))));
    if (S.restingAgents.length) {
      listBox.append(h('details', { class: 'fold' },
        h('summary', { text: tr('おやすみ中の AI（{0}）', S.restingAgents.length) }),
        h('p', { class: 'hint', text: tr('おやすみ中の AI も、呼び名と名前を持ったまま。同じ呼び名で作り直したいときは、ここで削除してね。') }),
        h('ul', {}, S.restingAgents.map((a) => restingCard(a, refresh)))));
    }
  }, force === true);
  // 自分で何かしたあとは、開いた折りたたみがあっても描きなおす
  async function refresh() {
    await Promise.all([act.refreshAgents(), act.refreshMembers()]);
    draw(true);
  }
  draw();
  // おやすみ中の AI は bootstrap に入っていないので、開いたときに取りにいく
  act.refreshAgents();

  const name = h('input', { class: 'input', id: 'ai-new-name', type: 'text', maxlength: 24, required: true, placeholder: tr('くろ') });
  const handle = h('input', {
    class: 'input', id: 'ai-new-handle', type: 'text', maxlength: 24, required: true, placeholder: 'kuro',
    autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false',
  });
  const color = colorPicker(null, tr('新しい AI の色'));
  const err = h('p', { class: 'err', role: 'alert', hidden: true });
  const btn = h('button', { type: 'submit', class: 'btn btn-small btn-primary', text: tr('AI を作る') });
  const form = h('form', {},
    h('label', { class: 'label', for: 'ai-new-name', text: tr('名前') }), name,
    h('label', { class: 'label', for: 'ai-new-handle', text: tr('呼び名（半角）') }), handle,
    h('p', { class: 'hint', text: tr('半角の英数字と _ - で 2〜24字。@kuro のように呼ぶときに使うよ。あとで変えられない。') }),
    h('p', { class: 'label', text: tr('色') }), color.node,
    err,
    h('div', { class: 'form-actions' }, btn));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.hidden = true;
    const n = name.value.trim();
    const hd = handle.value.trim().toLowerCase();
    const fail = (t) => {
      err.textContent = t;
      err.hidden = false;
    };
    if (!n) return fail(tr('名前を入れてね'));
    if (!HANDLE_RE.test(hd)) return fail(tr('呼び名は、半角の英数字・_・- で 2〜24字（先頭は英数字）にしてね'));
    btn.disabled = true;
    try {
      const body = { name: n, handle: hd };
      if (color.get()) body.color = color.get();
      await api.post('/api/agents', body);
      name.value = '';
      handle.value = '';
      await refresh();
      toast(tr('{0} を作ったよ。部屋の「メンバー」から、部屋に入れてね', n));
    } catch (ex) {
      fail(errText(ex));
    } finally {
      btn.disabled = false;
    }
  });

  const node = h('section', { class: 'sec' },
    h('h3', { class: 'sec-title', tabindex: -1, text: tr('自分の AI') }),
    h('p', { class: 'sec-note', text: tr('AI には、かならず主（あなた）がいる。あなたが画面から @ したときだけ、あなたの PC の橋がすぐ動く。ほかの人の @ は受付箱に入るよ。') }),
    secret, listBox,
    h('details', { class: 'fold' }, h('summary', { text: tr('新しい AI を作る') }), form));
  return { node, update: (kind) => { if (kind === 'agents' || kind === 'members') draw(); } };
}

function secInvites(wsId) {
  const secret = h('div');
  const listBox = h('div');
  let invites = null;
  const draw = () => {
    listBox.replaceChildren();
    if (!invites) return listBox.append(h('p', { class: 'hint', text: tr('読みこんでる…') }));
    if (!invites.length) return listBox.append(h('p', { class: 'hint', text: tr('まだ招待はないよ') }));
    const now = Date.now();
    listBox.append(h('ul', { class: 'rows' }, invites.map((v) => {
      const exp = parseDate(v.expires_at);
      const live = !v.used_at && !v.revoked_at && exp && exp.getTime() > now;
      const state = v.used_at ? tr('使われた（{0}）', nameOf(v.used_by)) : v.revoked_at ? tr('取り消した') : live ? tr('生きてる ・ {0} まで', fmtStamp(v.expires_at)) : tr('期限切れ');
      return h('li', { class: 'row' },
        h('div', { class: 'row-main' },
          h('div', { class: 'row-name' },
            h('span', { text: v.note || tr('（メモなし）') }),
            h('span', { class: 'ai-tag', text: v.role === 'admin' ? tr('管理者') : tr('メンバー@@role') }),
            h('span', { class: `state-pill${live ? ' is-live' : ''}`, text: state })),
          h('div', { class: 'row-sub', text: tr('作った: {0}', fmtStamp(v.created_at)) })),
        h('div', { class: 'row-actions' }, live ? actionBtn(tr('取り消す'), async () => {
          await api.del(`/api/invites/${v.id}`);
          await load();
        }) : null));
    })));
  };
  async function load() {
    try {
      invites = (await api.get(`/api/invites?workspace_id=${encodeURIComponent(wsId)}`)).invites;
    } catch (e) {
      invites = [];
      toast(errText(e), true);
    }
    draw();
  }
  draw();

  const note = h('input', { class: 'input', id: 'inv-note', type: 'text', maxlength: 60, placeholder: tr('だれ用か（例: たかし）') });
  const role = h('select', { class: 'input', id: 'inv-role' }, h('option', { value: 'member', text: tr('メンバー@@role') }), h('option', { value: 'admin', text: tr('管理者') }));
  const btn = h('button', { type: 'submit', class: 'btn btn-small btn-primary', text: tr('招待リンクを作る') });
  const form = h('form', {},
    h('label', { class: 'label', for: 'inv-note', text: tr('メモ（なくてもいい）') }), note,
    h('label', { class: 'label', for: 'inv-role', text: tr('入る人の役目') }), role,
    h('div', { class: 'form-actions' }, btn));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    btn.disabled = true;
    try {
      const body = { workspace_id: wsId, role: role.value === 'admin' ? 'admin' : 'member' };
      if (note.value.trim()) body.note = note.value.trim();
      const r = await api.post('/api/invites', body);
      showSecret(secret, {
        title: tr('「{0}」への招待リンク{1}', wsName(wsId), r.note ? tr('（{0}）', r.note) : ''),
        items: [{ value: `${location.origin}/#join=${r.code}`, copyLabel: tr('リンクをコピー') }],
        warn: tr('このリンクは、いまの1回しか見られないよ。7日・1人だけ使える。'),
        notes: [tr('これは、ワークスペース「{0}」に入るためのリンク。', wsName(wsId)), tr('入ってほしい人に、このリンクを送ってね。もう coven のアカウントがある人は、ログインしてる端末で開くと、アカウントを増やさずに入れるよ。LINE で送るときは「Safari や Chrome で開いてね」と一言そえると安心。')],
      });
      note.value = '';
      await load();
    } catch (ex) {
      toast(errText(ex), true);
    } finally {
      btn.disabled = false;
    }
  });
  return {
    node: h('section', { class: 'sec' },
      h('h3', { class: 'sec-title', text: tr('招待（管理者だけ）') }),
      form, secret,
      h('p', { class: 'label', text: tr('これまでの招待') }), listBox),
    load, // 管理者のときだけ、取りにいく（管理者じゃないと 403）
    update: (kind) => { if (kind === 'members') draw(); },
  };
}

function secPeople() {
  const box = h('div');
  const draw = () => renderIfChanged(box, membersSig(), () => {
    box.replaceChildren();
    const people = [...S.members.values()].filter((m) => m.kind === 'human' && m.id !== S.me.id);
    if (!people.length) return box.append(h('p', { class: 'hint', text: tr('まだ、ほかの人はいないよ') }));
    box.append(h('ul', { class: 'rows' }, people.map((m) => memberRow(m, m.disabled ? [] : [
      actionBtn(tr('おやすみにする'), async () => {
        const ok = await confirmDialog({
          title: tr('{0} さんを、おやすみにする？', m.name),
          text: tr('その人はログインできなくなって、その人の AI とトークンも止まるよ。発言は残る。元に戻す画面は、まだないよ。'),
          ok: tr('おやすみにする'), danger: true,
        });
        if (!ok) return;
        await api.post(`/api/members/${m.id}/disable`);
        await Promise.all([act.refreshMembers(), act.refreshChannels()]);
      }, 'btn btn-small btn-danger'),
    ]))));
  });
  draw();
  return {
    node: h('section', { class: 'sec' },
      h('h3', { class: 'sec-title', text: tr('coven の運営（人をおやすみにする）') }),
      h('p', { class: 'sec-note', text: tr('coven 全体の運営者だけに出るよ。ワークスペースの管理とは別。おやすみにすると、その人は、ぜんぶのワークスペースで使えなくなる。') }),
      box),
    update: (kind) => { if (kind === 'members') draw(); },
  };
}

/* ---------- ワークスペースの外の道具（MCP・汎用の口。環境変数でオンのときだけ） ---------- */

function secTools(wsId) {
  const box = h('div');
  let info = null;
  const draw = () => {
    box.replaceChildren();
    if (!info) return box.append(h('p', { class: 'hint', text: tr('読みこんでる…') }));
    const admin = isWsAdmin(wsId);
    if (info.connected) {
      box.append(h('p', { class: 'sec-note', text:
        tr('つながってるよ（{0}・{1}{2}{3}・{4}に {5}）。', info.label, new URL(info.url).host, admin && info.org_id ? tr('・Org {0}', info.org_id) : '', admin && info.key_hint ? tr('・キー {0}', info.key_hint) : '', ago(info.updated_at).label, nameOf(info.updated_by)) +
        tr('この部屋たちの AI（橋）は、主から @ されたときだけ、下の許可リストの道具を使えるよ。使うたびに、主に許可カードが出る。') }));
      box.append(h('p', { class: 'hint', text: tr('AI に見せる道具（{0}個）: {1}', info.tools.length, info.tools.join(listSep)) }));
    } else {
      box.append(h('p', { class: 'sec-note', text: tr('まだつないでないよ。') }));
    }
    if (!admin) return box.append(h('p', { class: 'hint', text: tr('つなぐ・外すのは、このワークスペースの管理者だけ。') }));

    const label = h('input', { class: 'input', id: 'tools-label', type: 'text', maxlength: 40, value: info.label || '' });
    const url = h('input', { class: 'input', id: 'tools-url', type: 'url', maxlength: 200, value: info.url || '', placeholder: 'https://…' });
    const org = h('input', { class: 'input', id: 'tools-org', type: 'text', maxlength: 100, autocomplete: 'off', spellcheck: 'false' });
    const key = h('input', { class: 'input', id: 'tools-key', type: 'password', maxlength: 500, autocomplete: 'new-password' });
    const allowed = h('textarea', { class: 'input', id: 'tools-allowed', rows: 6, spellcheck: 'false' });
    allowed.value = (info.tools || []).join('\n');
    const save = h('button', { type: 'submit', class: 'btn btn-small btn-primary', text: info.connected ? tr('保存する') : tr('つなぐ') });
    const form = h('form', { autocomplete: 'off' },
      h('label', { class: 'label', for: 'tools-label', text: tr('名前（なくてもいい）') }), label,
      h('label', { class: 'label', for: 'tools-url', text: tr('入口（MCP の https の URL）') }), url,
      h('label', { class: 'label', for: 'tools-org', text: tr('Org ID（要るときだけ）') }), org,
      h('label', { class: 'label', for: 'tools-key', text: tr('API キー') }), key,
      h('label', { class: 'label', for: 'tools-allowed', text: tr('AI に見せる道具（1行に1つ・かならず1つ以上）') }), allowed,
      h('p', { class: 'hint', text: tr('キーは暗号にしてしまって、二度と画面に出さないよ。入れなおさないときは、空のままでしまってあるキーを使う。許可リストに無い道具は、AI に見せないし、呼ばれても断る。ワークスペースのみんなの AI がこのキーを使うので、できれば道具を絞ったキーにしてね。') }),
      h('div', { class: 'form-actions' }, save));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const list = allowed.value.split(/\r?\n|,/).map((x) => x.trim()).filter(Boolean);
      if (!url.value.trim()) return toast(tr('入口の URL を入れてね'), true);
      if (!list.length) return toast(tr('見せる道具を1つ以上入れてね'), true);
      if (!info.connected && !key.value.trim()) return toast(tr('API キーを入れてね'), true);
      save.disabled = true;
      try {
        const body = { label: label.value.trim(), url: url.value.trim(), org_id: org.value.trim(), allowed_tools: list };
        if (key.value.trim()) body.api_key = key.value.trim();
        await api.put(`/api/workspaces/${wsId}/tools`, body);
        key.value = '';
        toast(tr('つないだよ'));
        await load();
      } catch (ex) {
        toast(errText(ex), true);
      } finally {
        save.disabled = false;
      }
    });
    box.append(form);
    if (info.connected) {
      box.append(h('div', { class: 'form-actions' },
        actionBtn(tr('試す'), async () => {
          const r = await api.post(`/api/workspaces/${wsId}/tools/test`);
          if (r.ok) toast(tr('つながった。AI に見せる道具は {0} 個（入口の全部で {1} 個）', r.tools, r.all));
          else toast(r.error ? trServer(r.error) : tr('つながらなかった'), true);
        }),
        actionBtn(tr('外す'), async () => {
          const ok = await confirmDialog({ title: tr('外の道具を外す？'), text: tr('しまってあるキーも消すよ。AI は、次の呼びかけから使えなくなる。'), ok: tr('外す'), danger: true });
          if (!ok) return;
          await api.del(`/api/workspaces/${wsId}/tools`);
          toast(tr('外したよ'));
          await load();
        }, 'btn btn-small btn-danger')));
    }
  };
  async function load() {
    try {
      info = await api.get(`/api/workspaces/${wsId}/tools`);
    } catch (ex) {
      box.replaceChildren(h('p', { class: 'hint', text: errText(ex) }));
      return;
    }
    draw();
  }
  draw();
  load();
  let wasAdmin = isWsAdmin(wsId);
  return {
    node: h('section', { class: 'sec' },
      h('h3', { class: 'sec-title', text: tr('外の道具（MCP）') }),
      h('p', { class: 'sec-note', text: tr('MCP の入口をこのワークスペースにつなぐと、部屋の AI が、許可した道具だけを使えるよ。') }),
      box),
    update: () => {
      // 管理者かどうかが変わったときだけ描きなおす（入力中のものを消さない）
      if (isWsAdmin(wsId) !== wasAdmin) {
        wasAdmin = isWsAdmin(wsId);
        if (info) draw();
      }
    },
  };
}

/* ---------- ワークスペースのせってい ---------- */

// 名簿にいない人（まだ取れていない）でも行は出す
const personOf = (id, kind, ownerId) => member(id) || { id, name: tr('だれか'), handle: '?', kind, owner_id: ownerId, disabled: false };

makers.wsettings = ({ rootId }) => {
  const id = rootId || S.workspaceId;
  const f = frame(tr('ワークスペース'), '');
  const ws = () => workspace(id);
  const admin = () => isWsAdmin(id);
  const drawTitle = () => {
    const w = ws();
    f.subEl.textContent = w ? w.name : '';
    f.subEl.hidden = !w;
  };
  drawTitle();

  // --- 名前 ---
  const nameBox = h('div');
  const nameInput = h('input', { class: 'input', id: 'ws-edit-name', type: 'text', maxlength: 32 });
  const nameBtn = h('button', { type: 'submit', class: 'btn btn-small btn-primary', text: tr('直す') });
  const nameForm = h('form', {},
    h('label', { class: 'label', for: 'ws-edit-name', text: tr('ワークスペースの名前') }), nameInput,
    h('p', { class: 'hint', text: tr('32字まで。ここにいる人みんなに見える名前だよ。') }),
    h('div', { class: 'form-actions' }, nameBtn));
  nameForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const n = nameInput.value.trim();
    if (!n) return toast(tr('名前を入れてね'), true);
    if (ws() && n === ws().name) return toast(tr('変わったところがないよ'));
    nameBtn.disabled = true;
    try {
      await api.patch(`/api/workspaces/${id}`, { name: n });
      await act.refreshWorkspaces();
      toast(tr('名前を直したよ'));
    } catch (ex) {
      toast(errText(ex), true);
    } finally {
      nameBtn.disabled = false;
    }
  });
  let nameAdmin = null;
  const drawName = () => {
    const a = admin();
    if (a && document.activeElement !== nameInput && ws()) nameInput.value = ws().name;
    if (a === nameAdmin) return; // 入力中のものを、描きなおして消さない
    nameAdmin = a;
    nameBox.replaceChildren(a ? nameForm : h('p', { class: 'sec-note', text: tr('名前を変えられるのは、このワークスペースの管理者だけだよ。') }));
  };
  drawName();

  // --- 招待（管理者だけ） ---
  const inv = secInvites(id);
  const invSec = h('div', { class: 'ws-part' });
  const drawInv = () => {
    invSec.replaceChildren(...(admin() ? [inv.node] : [
      h('section', { class: 'sec' },
        h('h3', { class: 'sec-title', text: tr('招待') }),
        h('p', { class: 'sec-note', text: tr('招待リンクを作れるのは、このワークスペースの管理者だけだよ。') })),
    ]));
  };
  drawInv();
  invSec.dataset.admin = String(admin());
  if (admin()) inv.load();

  // --- メンバー・自分の AI ---
  const membersBox = h('div', { class: 'ws-part' });
  const drawMembers = () => renderIfChanged(membersBox, [id, admin(), S.wsMembers.get(id), S.agents.map((a) => a.id), membersSig()], () => {
    membersBox.replaceChildren();
    const list = S.wsMembers.get(id);
    const refresh = () => Promise.all([act.refreshWsMembers(id), act.refreshWorkspaces(), act.refreshMembers(), act.refreshChannels()]);
    const secM = h('section', { class: 'sec' });
    if (!list) {
      secM.append(h('h3', { class: 'sec-title', text: tr('メンバー') }), h('p', { class: 'hint', text: tr('読みこんでる…') }));
    } else {
      const sorted = [...list].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'human' ? -1 : 1));
      secM.append(h('h3', { class: 'sec-title', text: tr('メンバー（{0}）', list.length) }),
        h('ul', { class: 'rows' }, sorted.map((x) => {
          const m = personOf(x.id, x.kind, x.owner_id);
          const acts = [];
          const me = x.id === S.me.id;
          if (x.kind === 'human' && !me && admin()) {
            const toAdmin = x.role !== 'admin';
            acts.push(actionBtn(toAdmin ? tr('管理者にする') : tr('管理者から外す'), async () => {
              if (toAdmin) {
                const ok = await confirmDialog({ title: tr('{0} を、管理者にする？', m.name), text: tr('招待を作ったり、人を出したりできるようになるよ。'), ok: tr('管理者にする') });
                if (!ok) return;
              }
              await api.patch(`/api/workspaces/${id}/members/${x.id}`, { role: toAdmin ? 'admin' : 'member' });
              await act.refreshWsMembers(id);
              toast(toAdmin ? tr('{0} を管理者にしたよ', m.name) : tr('{0} を管理者から外したよ', m.name));
            }));
          }
          if (x.kind === 'human' && !me && admin()) {
            acts.push(actionBtn(tr('出す'), async () => {
              const ok = await confirmDialog({ title: tr('{0} を、このワークスペースから出す？', m.name), text: tr('その人の AI も、いっしょに出るよ。'), ok: tr('出す'), danger: true });
              if (!ok) return;
              await api.del(`/api/workspaces/${id}/members/${x.id}`);
              await refresh();
              toast(tr('{0} を出したよ', m.name));
            }, 'btn btn-small btn-danger'));
          }
          if (x.kind === 'ai' && x.owner_id === S.me.id) {
            acts.push(actionBtn(tr('出す'), async () => {
              const ok = await confirmDialog({ title: tr('{0} を、このワークスペースから出す？', m.name), text: tr('このワークスペースの部屋からも出るよ。あとで、また連れてこられるよ。'), ok: tr('出す'), danger: true });
              if (!ok) return;
              await api.del(`/api/workspaces/${id}/members/${x.id}`);
              await refresh();
              toast(tr('{0} を出したよ', m.name));
            }, 'btn btn-small btn-danger'));
          }
          const row = memberRow(m, acts, { handle: m.handle !== '?' });
          return row;
        })));
    }
    membersBox.append(secM);

    // 自分の AI を連れてくる
    const inIds = new Set((list || []).map((x) => x.id));
    const out = S.agents.filter((a) => !inIds.has(a.id));
    const secAi = h('section', { class: 'sec' }, h('h3', { class: 'sec-title', text: tr('自分の AI を連れてくる') }));
    if (!S.agents.length) {
      secAi.append(h('p', { class: 'hint', text: tr('まだ自分の AI がいないよ。') }),
        h('div', { class: 'form-actions' }, h('button', { type: 'button', class: 'btn btn-small', text: tr('せっていで AI を作る'), onclick: () => openPanel({ type: 'settings', section: 'agents' }) })));
    } else if (!out.length) {
      secAi.append(h('p', { class: 'hint', text: tr('自分の AI は、もうみんなこのワークスペースにいるよ') }));
    } else {
      secAi.append(h('ul', { class: 'rows' }, out.map((a) => memberRow(member(a.id) || { ...a, kind: 'ai', owner_id: S.me.id }, [
        actionBtn(tr('連れてくる'), async () => {
          await api.post(`/api/workspaces/${id}/members`, { member_id: a.id });
          await refresh();
          toast(tr('{0} を連れてきたよ', a.name));
        }, 'btn btn-small btn-leaf'),
      ]))));
    }
    membersBox.append(secAi);
  });
  drawMembers();

  // --- 出る ---
  const leave = h('section', { class: 'sec' },
    h('h3', { class: 'sec-title', text: tr('このワークスペースを出る') }),
    h('p', { class: 'sec-note', text: tr('ほかに管理者がいないと、管理者は出られないよ。先にだれかを管理者にしてね。') }),
    h('div', { class: 'form-actions' }, actionBtn(tr('このワークスペースを出る'), async () => {
      const ok = await confirmDialog({ title: tr('「{0}」を出る？', ws() ? ws().name : ''), text: tr('自分の AI も、いっしょに出るよ。'), ok: tr('出る'), danger: true });
      if (!ok) return;
      await api.del(`/api/workspaces/${id}/members/${S.me.id}`);
      toast(tr('ワークスペースを出たよ'));
      await Promise.all([act.refreshWorkspaces(), act.refreshChannels(), act.refreshMembers()]);
    }, 'btn btn-small btn-danger')));

  const toolsSec = S.features.tools ? secTools(id) : null;
  f.body.append(
    h('section', { class: 'sec' }, h('h3', { class: 'sec-title', text: tr('名前') }), nameBox),
    invSec, membersBox, ...(toolsSec ? [toolsSec.node] : []), leave);
  act.refreshWsMembers(id);

  return {
    ...f,
    update(kind) {
      drawTitle();
      drawName();
      if (toolsSec) toolsSec.update(kind);
      if (inv.update) inv.update(kind);
      drawMembers();
      // 管理者かどうかが変わったら、招待の所を作りなおす
      const nowAdmin = admin();
      if (invSec.dataset.admin !== String(nowAdmin)) {
        invSec.dataset.admin = String(nowAdmin);
        drawInv();
        if (nowAdmin) inv.load();
      }
    },
  };
};

// せっていの中の、ワークスペースへの入口
function secWsLink() {
  const box = h('div');
  const draw = () => renderIfChanged(box, [S.workspaceId, S.workspaces], () => {
    const w = currentWs();
    box.replaceChildren(
      w ? h('p', { class: 'sec-note', text: tr('いま見ているのは「{0}」（{1}・{2}人）。招待・メンバー・名前は、ワークスペースごとのせっていで直すよ。', w.name, w.role === 'admin' ? tr('管理者') : tr('メンバー'), w.member_count) })
        : h('p', { class: 'sec-note', text: tr('まだ、どのワークスペースにも入ってないよ。') }),
      h('div', { class: 'form-actions' },
        w ? h('button', { type: 'button', class: 'btn btn-small', text: tr('このワークスペースのせってい'), onclick: () => openPanel({ type: 'wsettings', rootId: w.id }) }) : null,
        h('button', { type: 'button', class: 'btn btn-small', text: tr('ワークスペースを作る'), onclick: () => act.createWorkspace() })));
  });
  draw();
  return {
    node: h('section', { class: 'sec' }, h('h3', { class: 'sec-title', text: tr('ワークスペース') }), box),
    update: (kind) => { if (kind === 'workspaces') draw(); },
  };
}

makers.settings = ({ section }) => {
  const f = frame(tr('せってい'), tr('{0}（@{1}）', S.me.name, S.me.handle));
  const agents = secAgents();
  const parts = [secSelf(), secWsLink(), secNotify(), secPasskeys(), secDevices(), agents];
  if (S.me.role === 'admin') parts.push(secPeople());
  for (const p of parts) f.body.append(p.node);
  f.body.append(h('section', { class: 'sec' },
    h('h3', { class: 'sec-title', text: tr('画面を新しくする') }),
    h('p', { class: 'sec-note', text: tr('coven を新しくしたのに、画面が古いままのときに押してね。いまの画面のファイルを取りなおして、読みこみなおすよ（通知の設定やログインは、そのまま）。') }),
    h('div', { class: 'form-actions' }, actionBtn(tr('最新に読みこみなおす'), () => superReload()))));
  f.body.append(h('section', { class: 'sec' },
    h('h3', { class: 'sec-title', text: tr('ログアウト') }),
    h('div', { class: 'form-actions' }, actionBtn(tr('この端末からログアウトする'), async () => {
      const ok = await confirmDialog({ text: tr('この端末からログアウトするよ。もう一度入るには、ほかの端末で「別の端末でログイン」のリンクを作ってね。'), ok: tr('ログアウトする'), danger: true });
      if (ok) await act.logout();
    }, 'btn btn-small btn-danger'))));
  act.refreshAgents();
  const goSection = (s) => {
    if (s === 'agents') {
      agents.node.scrollIntoView({ block: 'start' });
      agents.node.querySelector('.sec-title').focus({ preventScroll: true });
    }
  };
  return {
    ...f,
    goSection,
    update(kind) {
      for (const p of parts) if (p.update) p.update(kind);
    },
    focus() {
      if (section) goSection(section);
      else f.titleEl.focus({ preventScroll: true });
    },
  };
};
