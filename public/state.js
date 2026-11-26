// 画面の状態は、ここ1か所に持つ。合図（WebSocket）や API の返事で書きかえて、必要な所だけ描きなおす。
import { tr } from './i18n.js';
import { ago } from './util.js';

export const S = {
  me: null,                 // { id, handle, name, role }
  features: {},             // 開発用の coven だけの機能（{ tools: true } など）
  members: new Map(),       // id -> member（おやすみ中の人も入る）
  workspaces: [],           // 自分が入っているワークスペース { id, name, role, member_count }
  workspaceId: null,        // いま見ているワークスペース
  wsMembers: new Map(),     // workspace_id -> [{ id, kind, owner_id, role, joined_at }]
  channels: [],             // 自分が入っている部屋（ぜんぶのワークスペースぶん）
  agents: [],               // 自分の AI（bridge_online・tokens つき）
  restingAgents: [],        // おやすみ中の自分の AI（せっていで起こす・削除する）
  inbox: [],                // 自分の AI あての受付箱
  permissions: [],          // 自分が決める許可カード
  activity: new Map(),      // call_id -> { call_id, channel_id, agent_id, text }
  currentId: null,          // いま見ている部屋
  wsUp: false,
};

// モジュールどうしが呼び合うための入口（app.js が中身を入れる）
export const act = {};

export const member = (id) => S.members.get(id) || null;
export const nameOf = (id) => (member(id) ? member(id).name : tr('だれか'));
export const channel = (id) => S.channels.find((c) => c.id === id) || null;
export const myAgent = (id) => S.agents.find((a) => a.id === id) || null;

export const workspace = (id) => S.workspaces.find((w) => w.id === id) || null;
export const currentWs = () => workspace(S.workspaceId);
export const wsName = (id) => (workspace(id) ? workspace(id).name : '');
export const isWsAdmin = (id = S.workspaceId) => !!workspace(id) && workspace(id).role === 'admin';

// いまのワークスペースの部屋・DM だけ
export const wsChannels = (id = S.workspaceId) => S.channels.filter((c) => c.workspace_id === id);

// 名簿の workspace_ids（見ている人といっしょに入っているワークスペース）に、このワークスペースが入っているか
export const inWorkspace = (m, id = S.workspaceId) => !!m && (Array.isArray(m.workspace_ids) ? m.workspace_ids.includes(id) : true);

// そのワークスペースの管理者か（ワークスペースの人一覧を取ってあるときだけ分かる）
export function wsRoleOf(memberId, id = S.workspaceId) {
  const list = S.wsMembers.get(id);
  const hit = list && list.find((x) => x.id === memberId);
  return hit ? hit.role : null;
}

export function setMembers(list) {
  S.members = new Map((Array.isArray(list) ? list : []).map((m) => [m.id, m]));
  if (S.me && S.members.has(S.me.id)) S.me.name = S.members.get(S.me.id).name;
}

export function isMine(m) {
  return !!m && !!S.me && (m.id === S.me.id || (m.kind === 'ai' && m.owner_id === S.me.id));
}

// AI には必ず主がいる。例:「<主の名前>の AI」
export function ownerLabel(m) {
  if (!m || m.kind !== 'ai') return '';
  return tr('{0}の AI', nameOf(m.owner_id));
}

// DM の相手（部屋の名前が null なので、相手の名前を出す）
export function dmOther(ch) {
  if (!ch || ch.kind !== 'dm') return null;
  const otherId = ch.member_ids.find((id) => id !== S.me.id);
  return otherId ? member(otherId) : null;
}

export function channelTitle(ch) {
  if (!ch) return '';
  if (ch.kind === 'dm') {
    const o = dmOther(ch);
    return o ? o.name : 'DM';
  }
  return ch.name || tr('（名前のない部屋）');
}

// 部屋にいる人（おやすみ中は外す）。人が先、AI があと
export function roomMembers(ch) {
  if (!ch) return [];
  return ch.member_ids
    .map((id) => member(id))
    .filter((m) => m && !m.disabled)
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'human' ? -1 : 1));
}

// 在席の気配。緑の点ではなく、灯り（now）と「いま／さっき／2時間前」
export function presence(m) {
  if (!m) return { label: '', now: false };
  if (m.disabled) return { label: tr('おやすみ中'), now: false };
  if (S.me && m.id === S.me.id) return { label: tr('いま'), now: true };
  if (m.kind === 'ai') {
    const mine = myAgent(m.id);
    if (mine && mine.bridge_online) return { label: tr('いま（橋がつながってる）'), now: true };
  }
  return ago(m.last_seen_at);
}

export const waitingInbox = () => S.inbox.filter((c) => c.state === 'waiting' && !c.approved);

export function totalUnread() {
  return S.channels.reduce((n, c) => n + (c.unread || 0), 0);
}

// ワークスペースごとの未読（部屋の unread / unread_mentions を足す）
export function wsUnread(id) {
  let unread = 0;
  let mentions = 0;
  for (const c of S.channels) {
    if (c.workspace_id !== id) continue;
    unread += c.unread || 0;
    mentions += c.unread_mentions || 0;
  }
  return { unread, mentions };
}

// 別タブで「スレッドだけ」を出しているとき: /?thread=<根の id>&c=<部屋>（読みこみなおしても同じスレッド）
export const SOLO = (() => {
  const p = new URLSearchParams(location.search);
  const c = p.get('c');
  const t = Number(p.get('thread'));
  if (!c || !/^c_[a-z0-9]+$/.test(c) || !Number.isInteger(t) || t <= 0) return null;
  return { channelId: c, rootId: t };
})();
if (SOLO) document.documentElement.classList.add('solo-thread');
