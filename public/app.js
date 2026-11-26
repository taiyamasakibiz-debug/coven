// coven の画面の本体。
// - 状態は state.js の S に1か所。合図（WebSocket）が来たら API で取りにいって、変わった所だけ描きなおす
// - 人や AI が書いたものは、ぜんぶ textContent で出す（innerHTML は使わない）
import { tr, dot, lang } from './i18n.js';
import { h, $, avatar, paint, toast, confirmDialog, askText, renderIfChanged, isNarrow, isTouch, copyText } from './util.js';
import { api, errText, setUnauthorizedHandler } from './api.js';
import {
  S, act, member, channel, setMembers, channelTitle, dmOther, roomMembers, presence, ownerLabel, myAgent,
  waitingInbox, totalUnread, workspace, currentWs, wsChannels, wsUnread, wsName, SOLO,
} from './state.js';
import { MessageList } from './messages.js';
import { createComposer } from './composer.js';
import { pickEmoji } from './emoji-picker.js';
import { fillIcons } from './icons.js';
import { takeHashCode, showLink, showJoinExisting, peekCode, showLoggedOut, showOffline, hideGate } from './gate.js';
import { openPanel, closePanel, panelUpdate, panelType, threadView, placePermits, panelIsOverlay } from './panels.js';

const PAGE = 50;
const POLL_MS = 45000;
const TICK_MS = 60000;
const WS_RETRY_MAX = 30000;
const NEAR_BOTTOM_PX = 80;
const PERMIT_MS = 10 * 60 * 1000;
const ROOM_KEY = 'coven.room';
const WS_KEY = 'coven.workspace';

const els = {
  app: $('#app'),
  scrim: $('#scrim'),
  sidebar: $('#sidebar'),
  rail: $('#rail'),
  wsStrip: $('#ws-strip'),
  wsNameBtn: $('#btn-ws'),
  wsNameText: $('#ws-name-text'),
  roomList: $('#room-list'),
  dmList: $('#dm-list'),
  inboxBadge: $('#inbox-badge'),
  drawerBtn: $('#btn-drawer'),
  drawerBadge: $('#drawer-badge'),
  meAvatar: $('#me-avatar'),
  meName: $('#me-name'),
  roomName: $('#room-name'),
  roomTopic: $('#room-topic'),
  roomFaces: $('#room-faces'),
  membersBtn: $('#btn-members'),
  timeline: $('#timeline'),
  loadMore: $('#load-more'),
  empty: $('#empty'),
  emptyText: $('#empty-text'),
  messages: $('#messages'),
  jump: $('#jump-new'),
  dock: $('#dock'),
  permits: $('#permits'),
  activity: $('#activity'),
  composerSlot: $('#composer-slot'),
};

let list = null;          // 部屋の表の発言
let composer = null;
let started = false;
let loggedOut = false;
let roomToken = 0;        // 部屋を切りかえたら進める（古い返事を捨てる）
let hasMore = false;
let loadingOlder = false;
let roomLoaded = false;
fillIcons(); // HTML に書いた線のアイコン（歯車・受付箱）
const drafts = new Map(); // 部屋ごとの書きかけ
const lastRoom = new Map(); // ワークスペースごとの、最後に見ていた部屋

let ws = null;
let wsRetry = 1000;
let wsTimer = null;
let wsEver = false;
let pollTimer = null;
let pollCount = 0;

/* ================= 起動 ================= */

async function boot() {
  setUnauthorizedHandler(onLoggedOut);
  const link = takeHashCode();
  const notice = takeNoticeHash();
  let data = null;
  try {
    data = await api.get('/api/bootstrap');
  } catch (e) {
    if (e.status !== 401 && !link) return showOffline(() => location.reload());
  }
  if (link) {
    if (data && link.kind === 'join') return joinWhileLoggedIn(link, data);
    return showLink(link, afterGate, data ? data.me.name : null);
  }
  if (!data) return showLoggedOut();
  start(data);
  if (notice) openNotice(notice);
}

// 通知から開いたとき: #c=<部屋>&m=<発言>。読んだら # を消す
function parseNotice(hash) {
  const p = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  const c = p.get('c');
  const m = Number(p.get('m'));
  if (!c || !/^c_[a-z0-9]+$/.test(c) || !Number.isInteger(m) || m <= 0) return null;
  return { channelId: c, messageId: m };
}

function takeNoticeHash() {
  const n = parseNotice(location.hash);
  if (n) {
    try { history.replaceState(null, '', location.pathname + location.search); } catch (_) { /* 消せなくても動く */ }
  }
  return n;
}

function openNotice(n) {
  const ch = channel(n.channelId);
  if (!ch) return toast(tr('その部屋には、いま入ってないみたい'), true);
  if (ch.workspace_id && ch.workspace_id !== S.workspaceId) switchWorkspaceState(ch.workspace_id);
  goToMessage(n.channelId, n.messageId);
}

// ログインしている人が招待リンクを開いた: 新しいアカウントは作らず、ワークスペースに入るか聞く
async function joinWhileLoggedIn(link, data) {
  let peek = null;
  try {
    peek = await peekCode(link.code);
  } catch (e) {
    start(data);
    toast(errText(e), true);
    return;
  }
  if (!peek || !peek.ok || peek.kind !== 'invite') {
    start(data);
    toast(tr('この招待リンクは、もう使えないみたい'), true);
    return;
  }
  if (!peek.workspace_name) {
    start(data);
    toast(tr('もうログインしてるよ（招待リンクは使わなかった）'));
    return;
  }
  showJoinExisting({
    code: link.code,
    workspaceName: peek.workspace_name,
    currentName: data.me.name,
    onJoined: async (workspaceId) => {
      try {
        start(await api.get('/api/bootstrap'), { workspaceId });
        toast(tr('「{0}」に入ったよ', peek.workspace_name));
      } catch (e) {
        start(data);
      }
    },
    onCancel: () => start(data),
  });
}

async function afterGate() {
  try {
    const data = await api.get('/api/bootstrap');
    start(data);
  } catch (e) {
    if (e.status === 401) showLoggedOut(tr('入れなかったみたい'));
    else showOffline(() => location.reload());
  }
}

function applyBootstrap(data) {
  S.me = data.me;
  S.features = data.features || {};
  setMembers(data.members);
  S.workspaces = data.workspaces || [];
  S.channels = data.channels || [];
  S.agents = data.agents || [];
  S.inbox = data.inbox || [];
  S.permissions = data.permissions || [];
  S.activity = new Map((data.activity || []).map((c) => [c.id, { call_id: c.id, channel_id: c.channel_id, agent_id: c.agent_id, text: c.status_text }]));
}

function start(data, opts = {}) {
  applyBootstrap(data);
  loggedOut = false;
  // いまのワークスペース: 入ったばかりのもの → 覚えていたもの → 最初のもの
  let savedWs = null;
  try { savedWs = localStorage.getItem(WS_KEY); } catch (_) { /* なくても困らない */ }
  S.workspaceId = [opts.workspaceId, savedWs].find((id) => id && workspace(id)) || (S.workspaces[0] ? S.workspaces[0].id : null);
  S.wsMembers = new Map();
  if (S.workspaceId) {
    if (!SOLO) try { localStorage.setItem(WS_KEY, S.workspaceId); } catch (_) { /* 覚えられなくても動く */ }
  }
  hideGate();
  els.app.hidden = false;
  if (!started) {
    started = true;
    wireOnce();
  }
  renderAll();
  let saved = null;
  try { saved = localStorage.getItem(ROOM_KEY); } catch (_) { /* なくても困らない */ }
  const mine = wsChannels();
  const first = (channel(saved) && channel(saved).workspace_id === S.workspaceId ? channel(saved) : null)
    || mine.find((c) => c.kind !== 'dm') || mine[0];
  S.currentId = null;
  roomLoaded = false;
  // 別タブのスレッド: その部屋を（見えないところで）開いて、スレッドを出す
  const solo = SOLO && channel(SOLO.channelId);
  if (solo) {
    openRoom(solo.id);
    openPanel({ type: 'thread', rootId: SOLO.rootId });
  } else if (SOLO) showSoloGone();
  else if (first) openRoom(first.id);
  else showNoRoom();
  refreshWsMembers();
  connectWs();
  if (!pollTimer) pollTimer = setInterval(poll, POLL_MS);
}

// 別タブで開いたスレッドの部屋が見つからない（出た・消えた）
function showSoloGone() {
  showNoRoom();
  toast(tr('このスレッドの部屋には、いま入ってないみたい'), true);
}

// 401 が返ってきた（ログインが切れた・おやすみになった）→ 入る画面へ
function onLoggedOut() {
  if (!started || loggedOut) return;
  loggedOut = true;
  if (ws) {
    try { ws.close(); } catch (_) { /* もう閉じている */ }
  }
  clearTimeout(wsTimer);
  closePanel();
  els.app.hidden = true;
  showLoggedOut(tr('ログインが切れたみたい'));
}

/* ================= サイドバー ================= */

function unreadMarks(ch) {
  const out = [];
  if (ch.unread_mentions) {
    out.push(h('span', { class: 'mark-at' }, h('span', { 'aria-hidden': 'true', text: '@' }), h('span', { class: 'sr-only', text: tr('自分あてのメンション {0}件', ch.unread_mentions) })));
  }
  if (ch.unread) {
    out.push(h('span', { class: 'badge' }, h('span', { 'aria-hidden': 'true', text: ch.unread > 99 ? '99+' : String(ch.unread) }), h('span', { class: 'sr-only', text: tr('未読 {0}件', ch.unread) })));
  }
  return out;
}

function sideItem(ch) {
  const cur = ch.id === S.currentId;
  const btn = h('button', {
    type: 'button', class: `side-item${cur ? ' is-current' : ''}${ch.unread ? ' is-unread' : ''}`, data: { id: ch.id },
    'aria-current': cur ? 'page' : null,
  });
  if (ch.kind === 'dm') {
    const o = dmOther(ch);
    btn.append(avatar(o, 24, { lamp: presence(o).now, away: o && o.disabled }));
  } else {
    btn.append(h('span', { class: 'side-ico', 'aria-hidden': 'true', text: ch.kind === 'private' ? '🔒' : '#' }));
  }
  btn.append(h('span', { class: 'side-name', text: channelTitle(ch) }));
  if (ch.kind === 'private') btn.append(h('span', { class: 'sr-only', text: tr('（非公開）') }));
  btn.append(...unreadMarks(ch));
  return h('li', {}, btn);
}

/* ---------- ワークスペースの列・名前 ---------- */

function wsButton(w) {
  const cur = w.id === S.workspaceId;
  const { unread, mentions } = wsUnread(w.id);
  const btn = h('button', {
    type: 'button', class: `ws-item${cur ? ' is-current' : ''}`, data: { id: w.id }, title: w.name,
    'aria-current': cur ? 'true' : null,
    'aria-label': `${w.name}${!cur && mentions ? tr('（自分あてのメンション {0}件）', mentions) : !cur && unread ? tr('（未読あり）') : ''}`,
    onclick: () => setWorkspace(w.id),
  });
  paint(btn, { id: w.id });
  btn.append(h('span', { 'aria-hidden': 'true', text: Array.from(w.name)[0] || '?' }));
  if (!cur && mentions) btn.append(h('span', { class: 'ws-mark', 'aria-hidden': 'true', text: mentions > 99 ? '99+' : String(mentions) }));
  else if (!cur && unread) btn.append(h('span', { class: 'ws-mark is-dot', 'aria-hidden': 'true' }));
  return btn;
}

function wsAddButton() {
  return h('button', {
    type: 'button', class: 'ws-item is-add', data: { id: '+add' }, title: tr('ワークスペースを作る'), 'aria-label': tr('ワークスペースを作る'),
    onclick: () => createWorkspace(),
  }, h('span', { 'aria-hidden': 'true', text: '＋' }));
}

function renderRail() {
  const sig = [S.workspaceId, S.workspaces.map((w) => [w.id, w.name, wsUnread(w.id)])];
  for (const box of [els.rail, els.wsStrip]) {
    renderIfChanged(box, sig, () => {
      const focusId = box.contains(document.activeElement) ? document.activeElement.dataset.id : null;
      box.replaceChildren(...S.workspaces.map(wsButton), wsAddButton());
      if (focusId) {
        const again = box.querySelector(`[data-id="${CSS.escape(focusId)}"]`);
        if (again) again.focus({ preventScroll: true });
      }
    });
  }
  const cur = currentWs();
  els.wsNameText.textContent = cur ? cur.name : tr('ワークスペースがないよ');
  els.wsNameBtn.setAttribute('aria-label', cur ? tr('ワークスペース「{0}」のせっていを開く', cur.name) : tr('ワークスペースを作る'));
}

// ワークスペースの状態だけ切りかえる（部屋は開かない）
function switchWorkspaceState(id) {
  if (S.workspaceId === id) return;
  S.workspaceId = id;
  if (!SOLO) try { localStorage.setItem(WS_KEY, id); } catch (_) { /* 覚えられなくても動く */ }
  const t = panelType();
  if (t === 'thread' || t === 'members' || t === 'rooms') closePanel();
  else if (t === 'wsettings' && id) openPanel({ type: 'wsettings', rootId: id });
  renderSidebar();
  renderRoomHead();
  refreshWsMembers();
}

function setWorkspace(id) {
  if (!workspace(id)) return;
  switchWorkspaceState(id);
  const mine = wsChannels(id);
  const back = channel(lastRoom.get(id));
  const next = (back && back.workspace_id === id ? back : null) || mine.find((c) => c.kind !== 'dm') || mine[0];
  if (next) openRoom(next.id);
  else showNoRoom();
}

// いまのワークスペースが、なくなった・出された: ほかのものへ。変えたら true
function ensureWorkspace() {
  if (S.workspaceId && workspace(S.workspaceId)) return false;
  if (!S.workspaceId && !S.workspaces.length) return false; // 行き先がない（もう「ないよ」の画面にしてある）
  S.workspaceId = null;
  S.currentId = null;
  if (panelType() === 'wsettings') closePanel();
  const next = S.workspaces[0];
  if (next) setWorkspace(next.id);
  else {
    closePanel();
    showNoRoom();
  }
  return true;
}

async function createWorkspace() {
  const name = await askText({ title: tr('ワークスペースを作る'), label: tr('ワークスペースの名前を入れてね（あとで変えられる）'), placeholder: tr('劇団の稽古場'), ok: tr('作る'), maxLength: 32 });
  if (!name) return;
  try {
    const r = await api.post('/api/workspaces', { name, lang });
    await Promise.all([refreshWorkspaces(), refreshChannels(), refreshMembers()]);
    setWorkspace(r.id);
    toast(tr('「{0}」を作ったよ', name));
  } catch (e) {
    toast(errText(e), true);
  }
}

function renderSidebar() {
  renderRail();
  const mineChannels = wsChannels();
  const rooms = mineChannels.filter((c) => c.kind !== 'dm');
  const dms = mineChannels.filter((c) => c.kind === 'dm');
  const sig = (arr) => [S.currentId, S.workspaceId, arr.map((c) => [c.id, c.kind, channelTitle(c), c.unread, c.unread_mentions, c.kind === 'dm' ? [presence(dmOther(c)).now, (dmOther(c) || {}).avatar_at, (dmOther(c) || {}).color] : 0])];
  const keepFocus = (box, render) => {
    const focusId = box.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    render();
    if (focusId) {
      const again = box.querySelector(`[data-id="${CSS.escape(focusId)}"]`);
      if (again) again.focus({ preventScroll: true });
    }
  };
  renderIfChanged(els.roomList, sig(rooms), () => keepFocus(els.roomList, () => {
    els.roomList.replaceChildren(...(rooms.length ? rooms.map(sideItem) : [h('li', { class: 'side-empty', text: S.workspaceId ? tr('まだ部屋がないよ') : tr('ワークスペースを作るか、招待してもらってね') })]));
  }));
  renderIfChanged(els.dmList, sig(dms), () => keepFocus(els.dmList, () => {
    els.dmList.replaceChildren(...(dms.length ? dms.map(sideItem) : [h('li', { class: 'side-empty', text: tr('まだ DM はないよ') })]));
  }));

  const waiting = waitingInbox().length;
  els.inboxBadge.hidden = waiting === 0;
  els.inboxBadge.replaceChildren(h('span', { 'aria-hidden': 'true', text: String(waiting) }), h('span', { class: 'sr-only', text: tr('待ち {0}件', waiting) }));

  // スマホの ☰ には、ほかの部屋の未読と受付箱の待ちを足した数を出す
  const others = S.channels.reduce((n, c) => n + (c.id === S.currentId ? 0 : c.unread || 0), 0) + waiting;
  els.drawerBadge.hidden = others === 0;
  els.drawerBadge.textContent = others > 99 ? '99+' : String(others);
  els.drawerBtn.setAttribute('aria-label', others ? tr('部屋の一覧を開く（未読や待ちが {0}件）', others) : tr('部屋の一覧を開く'));
}

function renderMe() {
  const me = member(S.me.id) || S.me;
  renderIfChanged(els.meAvatar, [me.name, me.color, me.avatar_at], () => {
    els.meAvatar.replaceChildren(avatar(me, 32));
    els.meName.textContent = me.name;
  });
}

function updateTitle() {
  if (SOLO) return; // 別タブのスレッドは、スレッドの名前を出す（panels.js）
  const n = totalUnread();
  const permits = S.permissions.length;
  document.title = `${permits ? tr('✦ 許可待ち ・ ') : ''}${n ? `(${n > 99 ? '99+' : n}) ` : ''}coven`;
}

/* ================= 部屋の上（名前・説明・顔と灯り） ================= */

function renderRoomHead() {
  const ch = channel(S.currentId);
  if (!ch) {
    els.roomName.textContent = 'coven';
    els.roomTopic.textContent = '';
    els.roomFaces.replaceChildren();
    els.membersBtn.hidden = true;
    return;
  }
  els.membersBtn.hidden = false;
  const people = roomMembers(ch);
  const others = people.filter((m) => m.id !== S.me.id);
  renderIfChanged(els.roomFaces, [ch.id, ch.name, ch.topic, ch.kind, isNarrow(), people.map((m) => [m.id, m.name, m.color, m.avatar_at, presence(m).now])], () => {
    if (ch.kind === 'dm') {
      const o = dmOther(ch);
      els.roomName.replaceChildren(o ? o.name : 'DM');
      els.roomTopic.textContent = o && o.kind === 'ai' ? tr('自分の AI との DM（@ を付けなくても呼べるよ）') : tr('ふたりだけの DM');
    } else {
      els.roomName.replaceChildren(h('span', { 'aria-hidden': 'true', text: ch.kind === 'private' ? '🔒 ' : '# ' }), ch.name || '');
      els.roomTopic.textContent = ch.topic || (ch.kind === 'private' ? tr('非公開の部屋') : '');
    }
    const show = others.slice(0, isNarrow() ? 3 : 5);
    els.roomFaces.replaceChildren(...[
      ...show.map((m) => avatar(m, 28, { lamp: presence(m).now })),
      others.length > show.length ? h('span', { class: 'faces-more', text: `+${others.length - show.length}` }) : null,
      h('span', { class: 'faces-text', text: tr('{0}人', people.length) }),
    ].filter(Boolean));
    els.membersBtn.setAttribute('aria-label', tr('メンバーを見る（{0}人）', people.length));
  });
}

/* ================= 発言（部屋の表） ================= */

const atBottom = () => els.timeline.scrollHeight - els.timeline.scrollTop - els.timeline.clientHeight < NEAR_BOTTOM_PX;

let stuck = true; // いちばん下を見ている（新しい発言・幅や高さの変化で、下に付いたままにする）

function scrollToBottom() {
  els.timeline.scrollTop = els.timeline.scrollHeight;
  els.jump.hidden = true;
  stuck = true;
}

function updateControls(errorText) {
  const has = list.size > 0;
  els.empty.hidden = has || (!roomLoaded && !errorText);
  els.emptyText.textContent = errorText || tr('まだ誰も話してないよ');
  els.loadMore.hidden = !has || !hasMore;
}

function showNoRoom() {
  S.currentId = null;
  roomToken++;
  roomLoaded = true;
  list.set([]);
  hasMore = false;
  renderSidebar();
  renderRoomHead();
  updateControls(S.workspaceId
    ? tr('まだ、このワークスペースの部屋には入ってないよ。「作る・探す」から、部屋を作るか入ってね')
    : tr('まだ、どのワークスペースにも入ってないよ。左の「＋」から作るか、招待のリンクをもらってね'));
  els.composerSlot.hidden = true;
  renderActivity();
}

function saveDraft() {
  if (S.currentId && composer) drafts.set(S.currentId, composer.getDraft());
}

async function openRoom(id) {
  const ch = channel(id);
  if (!ch) return;
  if (S.currentId === id && roomLoaded) return;
  if (ch.workspace_id && ch.workspace_id !== S.workspaceId) switchWorkspaceState(ch.workspace_id);
  saveDraft();
  composer.discardAttachments(); // 送っていない添付は、部屋を出るとき取り消す
  const token = ++roomToken;
  S.currentId = id;
  lastRoom.set(ch.workspace_id, id);
  roomLoaded = false;
  if (!SOLO) try { localStorage.setItem(ROOM_KEY, id); } catch (_) { /* 覚えられなくても動く */ }
  if (panelType() === 'thread') closePanel();
  els.composerSlot.hidden = false;
  composer.setDraft(drafts.get(id) || '');
  composer.setReply(null);
  composer.setPlaceholder(ch.kind === 'dm' ? tr('{0} に話しかける', channelTitle(ch)) : tr('# {0} に話しかける', channelTitle(ch)));
  list.set([]);
  hasMore = false;
  els.jump.hidden = true;
  renderSidebar();
  renderRoomHead();
  renderActivity();
  updateControls();
  panelUpdate('channels');
  try {
    const data = await api.get(`/api/channels/${id}/messages?limit=${PAGE}`);
    if (token !== roomToken) return;
    const msgs = data.messages || [];
    roomLoaded = true;
    hasMore = msgs.length >= PAGE;
    list.set(msgs);
    for (const m of msgs) syncActivity(m, false);
    renderActivity();
    updateControls();
    scrollToBottom();
    maybeMarkRead();
  } catch (e) {
    if (token !== roomToken) return;
    roomLoaded = true;
    updateControls(tr('つながらなかった。すこしあとで開きなおしてみてね'));
  }
}

async function loadOlder() {
  if (loadingOlder || !hasMore || !list.firstId || !S.currentId) return false;
  loadingOlder = true;
  els.loadMore.disabled = true;
  const token = roomToken;
  try {
    const data = await api.get(`/api/channels/${S.currentId}/messages?limit=${PAGE}&before_id=${list.firstId}`);
    if (token !== roomToken) return false;
    const msgs = data.messages || [];
    const beforeH = els.timeline.scrollHeight;
    const top = els.timeline.scrollTop;
    hasMore = msgs.length >= PAGE;
    list.addMany(msgs);
    updateControls();
    // 上に足したぶんだけ、読んでいた位置を保つ
    els.timeline.scrollTop = top + (els.timeline.scrollHeight - beforeH);
    return true;
  } catch (e) {
    toast(tr('もっと前がよめなかった。もういちど押してね'), true);
    return false;
  } finally {
    loadingOlder = false;
    els.loadMore.disabled = false;
  }
}

// 部屋を見ていて、下まで読んでいるときだけ「ここまで読んだ」を送る
function maybeMarkRead() {
  if (document.hidden || !S.currentId || !roomLoaded || !atBottom()) return;
  if (panelIsOverlay() && isNarrow()) return; // シートで部屋が隠れているあいだは、読んだことにしない
  const ch = channel(S.currentId);
  if (!ch) return;
  const last = Math.max(list.lastId || 0, ch.last_message_id || 0);
  if (!last || (last <= (ch.last_read_id || 0) && !ch.unread)) return;
  ch.last_read_id = last;
  ch.unread = 0;
  ch.unread_mentions = 0;
  renderSidebar();
  updateTitle();
  api.post(`/api/channels/${ch.id}/read`, { last_read_id: last }).catch(() => { /* 次の機会にまた送る */ });
}

// 発言の calls から、「考え中」の印を合わせる
function syncActivity(m, draw = true) {
  let changed = false;
  for (const c of m.calls || []) {
    if (c.state === 'working') {
      if (!S.activity.has(c.id)) {
        S.activity.set(c.id, { call_id: c.id, channel_id: m.channel_id, agent_id: c.agent_id, text: null });
        changed = true;
      }
    } else if (S.activity.delete(c.id)) changed = true;
  }
  if (changed && draw) renderActivity();
}

/** 取ってきた発言を、あるべき場所（表・開いているスレッド）に置く */
function placeMessage(m, isNew) {
  if (!m || m.channel_id !== S.currentId) return;
  // 知らない人の発言（入ったばかりの人・作ったばかりの AI）なら、名簿と部屋を取りなおす
  if (!member(m.author_id) || (m.mentions || []).some((id) => !member(id))) scheduleRoster();
  syncActivity(m);
  const tv = threadView();
  if (m.thread_root == null) {
    if (isNew || list.has(m.id)) {
      const stick = atBottom();
      const r = list.upsert(m, isNew);
      if (r === 'added') {
        updateControls();
        if (stick || (S.me && m.author_id === S.me.id)) scrollToBottom();
        else els.jump.hidden = false;
      } else if (r === 'removed') updateControls();
    }
    if (tv && tv.rootId === m.id) tv.onMessage(m, false);
    maybeMarkRead();
  } else if (tv && tv.rootId === m.thread_root) {
    tv.onMessage(m, isNew);
  }
}

async function refetchMessage(id) {
  try {
    const m = await api.get(`/api/messages/${id}`);
    placeMessage(m, false);
    return m;
  } catch (e) {
    if (e.status === 404) {
      list.remove(id);
      updateControls();
      const tv = threadView();
      if (tv) tv.onGone(id);
    }
    return null;
  }
}

async function goToMessage(channelId, id) {
  try {
    if (channelId !== S.currentId) {
      if (!channel(channelId)) return toast(tr('その部屋には、いま入ってないみたい'), true);
      await openRoom(channelId);
    }
    const settle = () => {
      if (panelIsOverlay() && panelType() !== 'thread') closePanel();
      closeDrawer();
    };
    if (list.has(id)) {
      settle();
      list.flash(id);
      return;
    }
    const m = await api.get(`/api/messages/${id}`);
    if (m.deleted) return toast(tr('その発言は、もう消されてる'));
    if (m.thread_root != null) {
      closeDrawer();
      return openPanel({ type: 'thread', rootId: m.thread_root, flashId: id });
    }
    // 表の古い発言: そこが出てくるまで、前を読みこむ
    let guard = 0;
    while (!list.has(id) && hasMore && guard++ < 20) {
      if (!(await loadOlder())) break;
    }
    settle();
    if (!list.flash(id)) toast(tr('古すぎて、たどれなかった'), true);
  } catch (e) {
    toast(errText(e), true);
  }
}

/* ================= 「考え中」 ================= */

function renderActivity() {
  const rows = [...S.activity.values()].filter((a) => a.channel_id === S.currentId);
  renderIfChanged(els.activity, [S.currentId, rows, rows.map((a) => (member(a.agent_id) || {}).name)], () => {
    els.activity.replaceChildren(...rows.map((a) => {
      const m = member(a.agent_id);
      return h('p', { class: 'activity-item' },
        h('span', { class: 'activity-spark', 'aria-hidden': 'true', text: '✦' }),
        avatar(m, 20),
        h('span', { class: 'activity-name', text: m ? m.name : 'AI' }),
        h('span', { class: 'activity-text', text: !a.text || a.text === '考え中' ? tr('考え中') : a.text }), // i18n-ja（サーバーの汎用の文言「考え中」だけ訳す。AI が出す細かい中身は訳さない）
        myAgent(a.agent_id) ? h('button', { type: 'button', class: 'btn-link', text: tr('止める'), 'aria-label': tr('{0} を止める', m ? m.name : 'AI'), onclick: () => stopCall(a.call_id) }) : null);
    }));
    els.activity.hidden = rows.length === 0;
  });
}

async function stopCall(callId) {
  try {
    await api.post(`/api/calls/${callId}/dismiss`);
    S.activity.delete(callId);
    renderActivity();
  } catch (e) {
    toast(errText(e), true);
  }
}

/* ================= 許可カード（主の画面だけに出る） ================= */

const permitNodes = new Map();
let permitTick = null;

const permitLeft = (p) => Date.parse(p.created_at) + PERMIT_MS - Date.now();

function buildPermit(p) {
  const agent = member(p.agent_id);
  const name = agent ? agent.name : 'AI';
  const ch = channel(p.channel_id);
  const room = ch ? (ch.kind === 'dm' ? tr('{0} との DM', channelTitle(ch)) : `# ${channelTitle(ch)}`) : tr('部屋@@place');
  const where = ch && wsName(ch.workspace_id) ? `${wsName(ch.workspace_id)} ${dot} ${room}` : room;
  const left = h('span', { class: 'permit-left' });
  const allow = h('button', { type: 'button', class: 'btn btn-leaf', text: tr('許可する') });
  const deny = h('button', { type: 'button', class: 'btn btn-deny', text: tr('断る') });
  const decide = async (decision) => {
    allow.disabled = true;
    deny.disabled = true;
    try {
      await api.post(`/api/permissions/${p.id}`, { decision });
      S.permissions = S.permissions.filter((x) => x.id !== p.id);
      renderPermits();
      toast(decision === 'allow' ? tr('{0} に許可したよ', name) : tr('{0} に、断ったよ', name));
    } catch (e) {
      toast(errText(e), true);
      allow.disabled = false;
      deny.disabled = false;
      refreshPermissions();
    }
  };
  allow.addEventListener('click', () => decide('allow'));
  deny.addEventListener('click', () => decide('deny'));

  const detail = typeof p.detail === 'string' && p.detail ? p.detail : '';
  const short = detail.length <= 400 && detail.split('\n').length <= 8;
  const titleId = `permit-title-${p.id}`;
  const node = h('article', { class: 'permit', 'aria-labelledby': titleId },
    h('div', { class: 'permit-head' },
      avatar(agent, 28),
      h('h3', { class: 'permit-who', id: titleId }, h('span', { class: 'spark', 'aria-hidden': 'true', text: '✦ ' }), tr('{0}が、許可を待ってる', name)),
      left),
    h('p', { class: 'permit-title' },
      p.tool_kind ? h('span', { class: 'permit-kind', text: p.tool_kind }) : null,
      p.title || ''),
    detail
      ? h('details', { class: 'permit-detail', open: short }, h('summary', { text: tr('中身（差分・コマンド）') }), h('pre', { text: detail, tabindex: 0 }))
      : null,
    h('p', { class: 'permit-from' }, tr('{0} の発言から。 ', where),
      h('button', { type: 'button', class: 'btn-link', text: tr('元の発言を見る'), onclick: () => goToMessage(p.channel_id, p.message_id) })),
    h('div', { class: 'permit-actions' }, allow, deny));
  node.permitLeftEl = left;
  return node;
}

function tickPermits() {
  let expired = false;
  for (const p of S.permissions) {
    const node = permitNodes.get(p.id);
    if (!node) continue;
    const ms = permitLeft(p);
    if (ms <= 0) {
      expired = true;
      continue;
    }
    const s = Math.ceil(ms / 1000);
    node.permitLeftEl.textContent = tr('あと {0}:{1}', Math.floor(s / 60), String(s % 60).padStart(2, '0'));
  }
  if (expired) {
    // 10分たったカードは消す
    S.permissions = S.permissions.filter((p) => permitLeft(p) > 0);
    renderPermits();
  }
}

function renderPermits() {
  S.permissions = S.permissions.filter((p) => permitLeft(p) > 0);
  const ids = new Set(S.permissions.map((p) => p.id));
  for (const [id, node] of permitNodes) {
    if (!ids.has(id)) {
      node.remove();
      permitNodes.delete(id);
    }
  }
  for (const p of S.permissions) {
    if (permitNodes.has(p.id)) continue;
    const node = buildPermit(p);
    permitNodes.set(p.id, node);
    els.permits.append(node);
  }
  if (permitNodes.size && !permitTick) permitTick = setInterval(tickPermits, 1000);
  if (!permitNodes.size && permitTick) {
    clearInterval(permitTick);
    permitTick = null;
  }
  tickPermits();
  updateTitle();
}

/* ================= 取りなおし ================= */

const quiet = (p) => p.catch((e) => { if (e && e.status !== 401) console.warn('refresh failed', e); });
let lastMembersSig = '';
let lastAgentsSig = '';

function afterChannels() {
  if (ensureWorkspace()) return;
  const mine = wsChannels();
  if (S.currentId && !channel(S.currentId)) {
    // いまの部屋から出た（出された）
    const next = mine.find((c) => c.kind !== 'dm') || mine[0];
    S.currentId = null;
    if (panelType() === 'thread' || panelType() === 'members') closePanel();
    if (next) openRoom(next.id);
    else showNoRoom();
  } else if (!S.currentId && mine.length) {
    openRoom((mine.find((c) => c.kind !== 'dm') || mine[0]).id);
  }
  renderSidebar();
  renderRoomHead();
  updateTitle();
  panelUpdate('channels');
  maybeMarkRead();
}

function refreshChannels() {
  return quiet((async () => {
    const d = await api.get('/api/channels');
    S.channels = d.channels || [];
    afterChannels();
  })());
}

function afterWorkspaces() {
  if (ensureWorkspace()) return;
  renderSidebar();
  panelUpdate('workspaces');
}

function refreshWorkspaces() {
  return quiet((async () => {
    const d = await api.get('/api/workspaces');
    S.workspaces = d.workspaces || [];
    afterWorkspaces();
    refreshWsMembers();
  })());
}

// いまのワークスペースの人（管理者の印・メンバーの一覧に使う）
function refreshWsMembers(id = S.workspaceId) {
  if (!id) return Promise.resolve();
  return quiet((async () => {
    const d = await api.get(`/api/workspaces/${id}/members`);
    S.wsMembers.set(id, d.members || []);
    panelUpdate('workspaces');
  })());
}

let channelsTimer = null;
function scheduleChannels() {
  if (channelsTimer) return;
  channelsTimer = setTimeout(() => {
    channelsTimer = null;
    refreshChannels();
  }, 300);
}

let rosterTimer = null;
let rosterAt = 0;
function scheduleRoster() {
  // 知らない id が続いても、取りなおしは 5秒に1回まで
  if (rosterTimer || Date.now() - rosterAt < 5000) return;
  rosterTimer = setTimeout(() => {
    rosterTimer = null;
    rosterAt = Date.now();
    refreshMembers();
    refreshChannels();
  }, 200);
}

function afterMembers() {
  // 名前・色・アイコンが変わったときだけ、発言を描きなおす（在席の時刻だけなら触らない）
  const sig = JSON.stringify([...S.members.values()].map((m) => [m.id, m.name, m.handle, m.color, m.avatar_at, m.disabled, m.owner_id]));
  if (sig !== lastMembersSig) {
    const first = lastMembersSig === '';
    lastMembersSig = sig;
    if (!first) list.rerender();
  }
  renderSidebar();
  renderMe();
  renderRoomHead();
  renderActivity();
  panelUpdate('members');
}

function refreshMembers() {
  return quiet((async () => {
    const d = await api.get('/api/members');
    setMembers(d.members);
    afterMembers();
  })());
}

function afterAgents() {
  const sig = JSON.stringify(S.agents.map((a) => [a.id, a.bridge_online, a.tokens.map((t) => t.kind)]));
  if (sig !== lastAgentsSig) {
    const first = lastAgentsSig === '';
    lastAgentsSig = sig;
    // 橋の灯りが変わったら、「呼んだ」の印（橋がつながってないよ）を描きなおす
    if (!first) {
      const waiting = (m) => (m.calls || []).some((c) => c.state === 'waiting');
      list.rerender(waiting);
      const tv = threadView();
      if (tv) tv.list.rerender(waiting);
    }
  }
  renderSidebar();
  renderRoomHead();
  panelUpdate('agents');
}

function refreshAgents() {
  return quiet((async () => {
    const d = await api.get('/api/agents');
    S.agents = d.agents || [];
    S.restingAgents = d.resting || [];
    afterAgents();
  })());
}

function refreshInbox() {
  return quiet((async () => {
    const d = await api.get('/api/inbox');
    S.inbox = d.calls || [];
    renderSidebar();
    panelUpdate('inbox');
  })());
}

function refreshPermissions() {
  return quiet((async () => {
    const d = await api.get('/api/permissions');
    S.permissions = d.permissions || [];
    renderPermits();
  })());
}

function refreshActivity() {
  return quiet((async () => {
    const d = await api.get('/api/activity');
    const keep = S.activity;
    S.activity = new Map((d.calls || []).map((c) => {
      const old = keep.get(c.id);
      // 主には細かい中身が届く。取りなおしで「考え中」に戻さない
      const text = c.status_text && c.status_text !== '考え中' ? c.status_text : (old && old.text) || c.status_text; // i18n-ja（サーバーの文言と比べる）
      return [c.id, { call_id: c.id, channel_id: c.channel_id, agent_id: c.agent_id, text }];
    }));
    renderActivity();
  })());
}

// いまの部屋の、まだ持っていない新しい発言を取る（つなぎ直したあと・保険のポーリング）
async function catchUp() {
  if (!S.currentId || !roomLoaded) return;
  const token = roomToken;
  const id = S.currentId;
  try {
    for (let i = 0; i < 5; i++) {
      const data = await api.get(`/api/channels/${id}/messages?limit=${PAGE}&after_id=${list.lastId}`);
      if (token !== roomToken) return;
      const msgs = data.messages || [];
      for (const m of msgs) placeMessage(m, true);
      if (msgs.length < PAGE) return;
    }
    // 離れているあいだに、たくさん進んでいた: 読みこみなおす
    roomLoaded = false;
    S.currentId = null;
    openRoom(id);
  } catch (e) {
    if (e.status !== 401) console.warn('catch up failed', e);
  }
}

async function resync() {
  try {
    const data = await api.get('/api/bootstrap');
    applyBootstrap(data);
    afterWorkspaces();
    afterChannels();
    afterMembers();
    afterAgents();
    renderPermits();
    renderActivity();
    panelUpdate('inbox');
    await catchUp();
  } catch (e) {
    if (e.status !== 401) console.warn('resync failed', e);
  }
}

// 保険のポーリング（WebSocket が切れているあいだも、これで追いつく）
function poll() {
  if (loggedOut || document.hidden || !started) return;
  pollCount++;
  refreshChannels();
  refreshAgents();
  refreshActivity();
  catchUp();
  if (pollCount % 2 === 0 || !S.wsUp) {
    refreshMembers();
    refreshWorkspaces();
  }
  if (!S.wsUp) {
    refreshInbox();
    refreshPermissions();
  }
}

/* ================= 知らせ（WebSocket） ================= */

async function onMessageEvent(ev, isNew) {
  scheduleChannels(); // 未読の数・最後の発言
  if (ev.channel_id !== S.currentId) return;
  let m = null;
  try {
    m = await api.get(`/api/messages/${ev.id}`);
  } catch (e) {
    if (e.status === 404) {
      list.remove(ev.id);
      updateControls();
      const tv = threadView();
      if (tv) tv.onGone(ev.id);
    }
    return;
  }
  placeMessage(m, isNew);
  // スレッドの中の発言なら、根の「返事 N件」を取り直す
  if (m.thread_root != null && list.has(m.thread_root)) refetchMessage(m.thread_root);
}

function onEvent(ev) {
  if (!ev || typeof ev.type !== 'string') return;
  switch (ev.type) {
    case 'message':
      onMessageEvent(ev, true);
      break;
    case 'message_update':
      onMessageEvent(ev, false);
      break;
    case 'reaction':
      if (ev.channel_id === S.currentId) refetchMessage(ev.id);
      break;
    case 'calls':
      if (ev.channel_id === S.currentId) refetchMessage(ev.message_id);
      // 橋が受けた・答えたときは 'inbox' の合図が来ないので、自分の AI がいるなら受付箱も取りなおす
      if (S.agents.length) refreshInbox();
      break;
    case 'status':
      if (ev.text) S.activity.set(ev.call_id, { call_id: ev.call_id, channel_id: ev.channel_id, agent_id: ev.agent_id, text: String(ev.text) });
      else S.activity.delete(ev.call_id);
      renderActivity();
      break;
    case 'inbox':
      refreshInbox();
      break;
    case 'permission':
      refreshPermissions();
      break;
    case 'channels':
      refreshChannels();
      refreshMembers();
      refreshWorkspaces();
      break;
    case 'members':
      refreshMembers();
      refreshAgents();
      refreshWorkspaces();
      break;
    default:
      break;
  }
}

function connectWs() {
  if (ws || loggedOut || !('WebSocket' in window)) return;
  clearTimeout(wsTimer);
  let sock;
  try {
    sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws`);
  } catch (e) {
    console.warn('ws failed', e);
    return;
  }
  ws = sock;
  let pinger = null;
  let lastPing = 0;
  let lastHeard = 0;
  sock.addEventListener('open', () => {
    wsRetry = 1000;
    S.wsUp = true;
    lastHeard = Date.now();
    // 30秒ごとに ping。前の ping に返事がなければ、つなぎ直す
    pinger = setInterval(() => {
      if (lastPing && lastHeard < lastPing) {
        try { sock.close(); } catch (_) { /* close で片づく */ }
        return;
      }
      lastPing = Date.now();
      try { sock.send('ping'); } catch (_) { /* close で片づく */ }
    }, 30000);
    if (wsEver) resync(); // 切れていたあいだの分を取りなおす
    wsEver = true;
  });
  sock.addEventListener('message', (e) => {
    lastHeard = Date.now();
    if (e.data === 'pong') return;
    let ev = null;
    try { ev = JSON.parse(e.data); } catch (_) { return; }
    onEvent(ev);
  });
  sock.addEventListener('close', () => {
    if (pinger) clearInterval(pinger);
    if (ws !== sock) return;
    ws = null;
    S.wsUp = false;
    if (loggedOut) return;
    // だんだん間をあけて、つなぎ直す
    const wait = wsRetry + Math.random() * 400;
    wsRetry = Math.min(wsRetry * 2, WS_RETRY_MAX);
    wsTimer = setTimeout(connectWs, wait);
  });
}

/* ================= 引き出し（スマホのサイドバー） ================= */

function openDrawer() {
  els.app.classList.add('drawer-open');
  els.scrim.hidden = false;
  els.drawerBtn.setAttribute('aria-expanded', 'true');
  const cur = els.sidebar.querySelector('.side-item.is-current') || els.sidebar.querySelector('.side-item');
  if (cur) cur.focus({ preventScroll: true });
}

function closeDrawer(refocus = false) {
  if (!els.app.classList.contains('drawer-open')) return;
  els.app.classList.remove('drawer-open');
  els.scrim.hidden = true;
  els.drawerBtn.setAttribute('aria-expanded', 'false');
  if (refocus) els.drawerBtn.focus({ preventScroll: true });
}

function openSide(spec) {
  closeDrawer();
  openPanel(spec);
}

/* ================= 画面の大きさ（スマホのキーボード） ================= */

function fitViewport() {
  const vv = window.visualViewport;
  if (!vv || !isTouch() || Math.abs(vv.scale - 1) > 0.01) return;
  // キーボードが出たら、見えている高さに合わせる（入力欄がキーボードのすぐ上に来る）
  document.documentElement.style.setProperty('--app-h', `${Math.round(vv.height)}px`);
  if (window.scrollY) window.scrollTo(0, 0);
}

/* ================= つなぐ（最初の1回だけ） ================= */

function renderAll() {
  lastMembersSig = '';
  lastAgentsSig = '';
  afterMembers();
  afterAgents();
  renderSidebar();
  renderMe();
  renderRoomHead();
  renderPermits();
  renderActivity();
  updateTitle();
}

function wireOnce() {
  // 通知を押したとき、もう開いている coven で発言を開く
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (!e.data || e.data.type !== 'open') return;
      const n = parseNotice(new URL(e.data.url, location.origin).hash);
      if (n) openNotice(n);
    });
    // 通知を受け取っている端末では、service worker を新しい版にしておく
    navigator.serviceWorker.getRegistration('/').then((r) => r && r.update()).catch(() => {});
  }
  list = new MessageList(els.messages);
  composer = createComposer({
    placeholder: tr('みんなに話しかける'),
    label: tr('メッセージ'),
    candidates: () => act.roomCandidates(),
    channelId: () => S.currentId,
    onSend: async (text, replyTo, attachmentIds) => {
      const id = S.currentId;
      if (!id) throw new Error(tr('部屋を選んでね'));
      const body = { body: text };
      if (replyTo) body.reply_to = replyTo;
      if (attachmentIds && attachmentIds.length) body.attachments = attachmentIds;
      const m = await api.post(`/api/channels/${id}/messages`, body);
      if (id === S.currentId) {
        placeMessage(m, true);
        scrollToBottom();
      }
      drafts.delete(id);
    },
  });
  els.composerSlot.append(composer.root);
  list.onReply = (m) => composer.setReply(m);

  // モジュールどうしの入口
  Object.assign(act, {
    copy: async (text) => {
      const ok = await copyText(text);
      toast(ok === false ? tr('コピーできなかった') : tr('コピーしたよ'), ok === false);
    },
    openRoom,
    goToMessage,
    openPanel,
    closePanel,
    openThread: (rootId) => openPanel({ type: 'thread', rootId }),
    refetchMessage,
    refreshChannels,
    refreshMembers,
    refreshWorkspaces,
    refreshWsMembers,
    setWorkspace,
    createWorkspace,
    refreshAgents,
    refreshInbox,
    refreshPermissions,
    roomCandidates: () => roomMembers(channel(S.currentId)).filter((m) => m.id !== S.me.id),
    onPanelChange: () => {
      placePermits();
      maybeMarkRead();
    },
    async react(m, emoji) {
      try {
        const updated = await api.post(`/api/messages/${m.id}/reactions`, { emoji });
        placeMessage(updated, false);
      } catch (e) {
        toast(errText(e), true);
      }
    },
    async reactAsk(m, at = null) {
      const emoji = await pickEmoji({ at });
      if (emoji) act.react(m, emoji);
    },
    async deleteMessage(m) {
      const ok = await confirmDialog({ title: tr('この発言を消す？'), text: tr('消したら、元には戻せないよ。'), ok: tr('消す'), danger: true });
      if (!ok) return;
      try {
        await api.del(`/api/messages/${m.id}`);
        await refetchMessage(m.id);
        if (m.thread_root != null) refetchMessage(m.thread_root);
      } catch (e) {
        toast(errText(e), true);
      }
    },
    saveEdit: (m, body) => api.patch(`/api/messages/${m.id}`, { body }),
    async startDm(memberId) {
      try {
        const r = await api.post('/api/dm', { member_id: memberId, workspace_id: S.workspaceId });
        await refreshChannels();
        await openRoom(r.id);
        if (panelIsOverlay()) closePanel();
        closeDrawer();
      } catch (e) {
        toast(errText(e), true);
      }
    },
    async logout() {
      try {
        await api.post('/api/auth/logout');
      } catch (_) {
        /* 切れていても、入る画面には戻す */
      }
      location.reload();
    },
  });

  // サイドバー
  const pickRoom = (e) => {
    const btn = e.target.closest('.side-item[data-id]');
    if (!btn) return;
    closeDrawer();
    if (panelIsOverlay() && isNarrow()) closePanel();
    openRoom(btn.dataset.id);
  };
  els.roomList.addEventListener('click', pickRoom);
  els.dmList.addEventListener('click', pickRoom);
  $('#btn-rooms').addEventListener('click', () => openSide({ type: 'rooms' }));
  $('#btn-dm').addEventListener('click', () => openSide({ type: 'rooms', section: 'dm' }));
  $('#btn-inbox').addEventListener('click', () => openSide({ type: 'inbox' }));
  $('#btn-search').addEventListener('click', () => openSide({ type: 'search' }));
  $('#btn-settings').addEventListener('click', () => openSide({ type: 'settings' }));
  els.wsNameBtn.addEventListener('click', () => {
    if (S.workspaceId) openSide({ type: 'wsettings', rootId: S.workspaceId });
    else createWorkspace();
  });
  els.membersBtn.addEventListener('click', () => openPanel({ type: 'members' }));
  els.drawerBtn.addEventListener('click', () => (els.app.classList.contains('drawer-open') ? closeDrawer(true) : openDrawer()));
  els.scrim.addEventListener('click', () => closeDrawer(true));

  // 発言
  els.loadMore.addEventListener('click', loadOlder);
  els.jump.addEventListener('click', () => {
    scrollToBottom();
    maybeMarkRead();
  });
  let scrollRaf = 0;
  els.timeline.addEventListener('scroll', () => {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      stuck = atBottom();
      if (stuck) {
        els.jump.hidden = true;
        maybeMarkRead();
      }
    });
  }, { passive: true });

  // パネルが開いた・許可カードが出た・キーボードが出たなどで広さが変わっても、下を見ていたなら下のまま
  if ('ResizeObserver' in window) {
    new ResizeObserver(() => {
      if (stuck && roomLoaded) els.timeline.scrollTop = els.timeline.scrollHeight;
    }).observe(els.timeline);
  }

  // 「新しい発言」のボタンは、下の入力欄のすぐ上に置く
  if ('ResizeObserver' in window) {
    new ResizeObserver(() => {
      document.documentElement.style.setProperty('--jump-bottom', `${els.dock.offsetHeight + 12}px`);
    }).observe(els.dock);
  }

  // Esc: 引き出し → パネル の順に閉じる
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (document.querySelector('dialog[open]')) return;
    if (SOLO) return; // 別タブのスレッドは、Esc でタブごと閉じない
    if (els.app.classList.contains('drawer-open')) closeDrawer(true);
    else if (panelType()) closePanel();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden || loggedOut) return;
    if (!ws) connectWs();
    poll();
    maybeMarkRead();
  });
  window.addEventListener('focus', maybeMarkRead);
  window.addEventListener('online', () => { if (!ws) connectWs(); });

  window.addEventListener('resize', () => {
    renderRoomHead();
    placePermits();
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', fitViewport);
    fitViewport();
  }

  // 「いま／さっき」の文字を、ときどき進める
  setInterval(() => {
    if (document.hidden || loggedOut) return;
    renderSidebar();
    renderRoomHead();
    panelUpdate('members');
  }, TICK_MS);

  // 部屋を閉じる前に、書きかけを覚えておく（タブを開いているあいだだけ）
  window.addEventListener('pagehide', saveDraft);
}

// 開いたままのタブに、招待やログインのリンクを貼ったとき（# だけ変わるので、読みこみなおして入る画面へ）
window.addEventListener('hashchange', () => {
  if (/^#(join|login)=/.test(location.hash)) location.reload();
});

boot();
