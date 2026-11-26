// 発言の読み書き。画面・橋・MCP の3つの入口が、ぜんぶここを通る。
//
// スレッドのきまり（Buzz と違うところ）:
//   - AI の返事は、呼ばれた発言と同じ場所に出る。表で呼ばれたら表に、引用つきで。
//   - スレッドに入るのは、だれかが自分で thread_root を付けたときだけ。
//
// 呼びかけのきまり（門）:
//   - AI が @ されると calls に1つ入る。DM では @ がなくても、相手の AI への呼びかけになる。
//   - 人が、自分が主の AI を、画面（セッション）から呼んだときだけ mode = 'run'（橋がすぐ動く）。
//   - それ以外（ほかの人・AI・MCP や橋からの発言）は、ぜんぶ mode = 'inbox'（受付箱）。
import { bridgeTag, notify, userTag } from './hub';
import { requireMember, screenTags } from './channels';
import type { Actor, Env } from './types';
import { HttpError } from './types';
import { clamp, cleanBody, now } from './util';
import { type AttachmentOut, checkAttachments, dropMessageAttachments } from './files';
import { pushTo } from './push';

export const MAX_BODY = 8000;
export const MAX_THREAD_TITLE = 80;
const EXCERPT = 80;
const MAX_EMOJI_KINDS = 20;
const IN_CHUNK = 90; // D1 は1つの文に 100 個までしか値を渡せない

export interface CallOut {
  id: number;
  agent_id: string;
  mode: 'run' | 'inbox';
  state: string;
  approved: boolean;
}

export interface MessageOut {
  id: number;
  channel_id: string;
  author_id: string;
  body: string;
  created_at: string;
  edited_at: string | null;
  deleted: boolean;
  reply_to: number | null;
  reply_author_id: string | null;
  reply_excerpt: string | null;
  thread_root: number | null;
  thread_title: string | null;
  reply_count: number;
  last_reply_at: string | null;
  mentions: string[];
  reactions: { emoji: string; member_ids: string[] }[];
  calls: CallOut[];
  attachments: AttachmentOut[];
}

interface Row {
  id: number;
  channel_id: string;
  author_id: string;
  body: string;
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
  reply_to: number | null;
  thread_root: number | null;
  thread_title: string | null;
  reply_author_id: string | null;
  reply_excerpt: string | null;
  reply_deleted: string | null;
  reply_files: number;
}

const COLS = `m.id, m.channel_id, m.author_id, m.body, m.created_at, m.edited_at, m.deleted_at, m.reply_to, m.thread_root, m.thread_title,
  p.author_id AS reply_author_id, substr(p.body, 1, ${EXCERPT}) AS reply_excerpt, p.deleted_at AS reply_deleted,
  (SELECT COUNT(*) FROM attachments f WHERE f.message_id = m.reply_to AND f.deleted_at IS NULL) AS reply_files`;
const FROM = 'messages m LEFT JOIN messages p ON p.id = m.reply_to';

async function selectIn<T>(env: Env, head: string, ids: (number | string)[], tail = ''): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const part = ids.slice(i, i + IN_CHUNK);
    const ph = part.map((_, j) => `?${j + 1}`).join(',');
    const r = await env.DB.prepare(`${head} (${ph}) ${tail}`)
      .bind(...part)
      .all<T>();
    out.push(...r.results);
  }
  return out;
}

// 発言の行に、メンション・リアクション・呼びかけ・スレッドの数を付ける
async function hydrate(env: Env, rows: Row[]): Promise<MessageOut[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [mentions, reactions, calls, replies, files] = await Promise.all([
    selectIn<{ message_id: number; member_id: string }>(
      env,
      'SELECT message_id, member_id FROM mentions WHERE message_id IN',
      ids,
    ),
    selectIn<{ message_id: number; member_id: string; emoji: string }>(
      env,
      'SELECT message_id, member_id, emoji FROM reactions WHERE message_id IN',
      ids,
      'ORDER BY created_at',
    ),
    selectIn<{ id: number; message_id: number; agent_id: string; mode: 'run' | 'inbox'; state: string; approved_by: string | null }>(
      env,
      'SELECT id, message_id, agent_id, mode, state, approved_by FROM calls WHERE message_id IN',
      ids,
      'ORDER BY id',
    ),
    selectIn<{ thread_root: number; c: number; last_at: string }>(
      env,
      'SELECT thread_root, COUNT(*) AS c, MAX(created_at) AS last_at FROM messages WHERE deleted_at IS NULL AND thread_root IN',
      ids,
      'GROUP BY thread_root',
    ),
    selectIn<AttachmentOut & { message_id: number }>(
      env,
      'SELECT id, message_id, name, kind, mime, size FROM attachments WHERE deleted_at IS NULL AND message_id IN',
      ids,
      'ORDER BY created_at, id',
    ),
  ]);
  const byMsg = <T extends { message_id: number }>(list: T[]) => {
    const map = new Map<number, T[]>();
    for (const x of list) map.set(x.message_id, [...(map.get(x.message_id) ?? []), x]);
    return map;
  };
  const mMap = byMsg(mentions);
  const rMap = byMsg(reactions);
  const cMap = byMsg(calls);
  const tMap = new Map(replies.map((r) => [r.thread_root, r]));
  const fMap = byMsg(files);
  return rows.map((r) => {
    const emoji = new Map<string, string[]>();
    for (const x of rMap.get(r.id) ?? []) emoji.set(x.emoji, [...(emoji.get(x.emoji) ?? []), x.member_id]);
    const deleted = !!r.deleted_at;
    return {
      id: r.id,
      channel_id: r.channel_id,
      author_id: r.author_id,
      body: deleted ? '' : r.body,
      created_at: r.created_at,
      edited_at: r.edited_at,
      deleted,
      reply_to: r.reply_to,
      reply_author_id: r.reply_author_id,
      // 元の発言が添付だけ（本文なし）なら「（添付）」。消されていたら ''
      reply_excerpt:
        r.reply_to == null ? null : r.reply_deleted ? '' : r.reply_excerpt || (r.reply_files ? '（添付）' : r.reply_excerpt),
      thread_root: r.thread_root,
      thread_title: deleted ? null : r.thread_title,
      reply_count: tMap.get(r.id)?.c ?? 0,
      last_reply_at: tMap.get(r.id)?.last_at ?? null,
      mentions: deleted ? [] : (mMap.get(r.id) ?? []).map((x) => x.member_id),
      reactions: [...emoji].map(([e, member_ids]) => ({ emoji: e, member_ids })),
      calls: (cMap.get(r.id) ?? []).map((c) => ({
        id: c.id,
        agent_id: c.agent_id,
        mode: c.mode,
        state: c.state,
        approved: !!c.approved_by,
      })),
      attachments: deleted ? [] : (fMap.get(r.id) ?? []).map(({ message_id, ...f }) => f),
    };
  });
}

/* ---------------- メンション ---------------- */

interface Nameable {
  id: string;
  handle: string;
  name: string;
}

const ASCII_WORD = /[A-Za-z0-9_-]/;

// 本文の @名前 を拾う。長い名前から先に当てる（「くろ」と「くろすけ」がいても、まちがえない）。
// 半角の名前は、うしろに英数字が続いたら別の言葉として数えない（@kuro と @kurosawa）
export function extractMentions(body: string, members: Nameable[], authorId: string): string[] {
  const keys: { key: string; id: string; ascii: boolean }[] = [];
  for (const m of members) {
    keys.push({ key: m.handle.toLowerCase(), id: m.id, ascii: true });
    keys.push({ key: m.name.toLowerCase(), id: m.id, ascii: /^[\x21-\x7e]+$/.test(m.name) });
  }
  keys.sort((a, b) => b.key.length - a.key.length);
  const lower = body.toLowerCase();
  const found = new Set<string>();
  let i = -1;
  while ((i = lower.indexOf('@', i + 1)) >= 0) {
    for (const k of keys) {
      if (!lower.startsWith(k.key, i + 1)) continue;
      if (k.ascii) {
        const next = lower[i + 1 + k.key.length];
        if (next && ASCII_WORD.test(next)) continue;
      }
      if (k.id !== authorId) found.add(k.id);
      break;
    }
  }
  return [...found];
}

// @全員 / @everyone: 部屋にいる「人」みんなを呼ぶ（AI は入れない。AI を動かすのは、いままでどおり名前で呼んだときだけ）。
// 使えるのは人だけ（AI が全員を鳴らさないように）。半角の everyone は、うしろに英数字が続いたら別の言葉
const EVERYONE_RE = /@(?:全員|everyone(?![A-Za-z0-9_-]))/i;
export function mentionsEveryone(body: string): boolean {
  return EVERYONE_RE.test(body);
}
// 名前で拾った人に、@全員 のぶん（部屋の人で、書いた本人と AI をのぞく）を足す
function withEveryone(
  mentioned: string[],
  body: string,
  members: { id: string; kind: 'human' | 'ai' }[],
  actor: { id: string; kind: string },
): string[] {
  if (actor.kind !== 'human' || !mentionsEveryone(body)) return mentioned;
  const out = new Set(mentioned);
  for (const m of members) if (m.kind === 'human' && m.id !== actor.id) out.add(m.id);
  return [...out];
}

/* ---------------- 書く ---------------- */

export interface PostResult {
  message: MessageOut;
  calls: { id: number; agent_id: string; owner_id: string; mode: 'run' | 'inbox' }[];
}

export async function postMessage(
  env: Env,
  actor: Actor,
  channelId: string,
  input: { body: unknown; reply_to?: unknown; thread_root?: unknown; attachments?: unknown },
): Promise<PostResult> {
  const ch = await requireMember(env, channelId, actor.id);
  if (ch.archived_at) throw new HttpError(400, 'この部屋は、もう閉じてる');
  if (typeof input.body !== 'string') throw new HttpError(400, '本文が要るよ');
  const body = cleanBody(input.body);
  const attachmentIds = await checkAttachments(env, actor, channelId, input.attachments);
  if (!body && !attachmentIds.length) throw new HttpError(400, '本文が空だよ');
  if (body.length > MAX_BODY) throw new HttpError(400, `長すぎる（${MAX_BODY}字まで）`);

  const asId = (v: unknown, name: string): number | null => {
    if (v === undefined || v === null) return null;
    if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) throw new HttpError(400, `${name} が変だよ`);
    return v;
  };
  const replyTo = asId(input.reply_to, 'reply_to');
  let threadRoot = asId(input.thread_root, 'thread_root');

  // 返事の元は、同じ部屋の発言であること。元がスレッドの中なら、返事もそのスレッドに入る
  if (replyTo != null) {
    const p = await env.DB.prepare('SELECT channel_id, thread_root FROM messages WHERE id = ?1')
      .bind(replyTo)
      .first<{ channel_id: string; thread_root: number | null }>();
    if (!p || p.channel_id !== channelId) throw new HttpError(400, '返事の元の発言が見つからない');
    if (threadRoot == null) threadRoot = p.thread_root;
    else if (p.thread_root != null && p.thread_root !== threadRoot) {
      throw new HttpError(400, '返事の元と、スレッドが合ってない');
    }
  }
  // スレッドの根は、同じ部屋の「表の発言」であること（スレッドの中のスレッドは作らない）
  if (threadRoot != null) {
    const root = await env.DB.prepare('SELECT channel_id, thread_root FROM messages WHERE id = ?1')
      .bind(threadRoot)
      .first<{ channel_id: string; thread_root: number | null }>();
    if (!root || root.channel_id !== channelId || root.thread_root != null) {
      throw new HttpError(400, 'スレッドの元の発言が見つからない');
    }
  }

  const { results: members } = await env.DB.prepare(
    `SELECT m.id, m.handle, m.name, m.kind, m.owner_id
       FROM channel_members cm JOIN members m ON m.id = cm.member_id
      WHERE cm.channel_id = ?1 AND m.disabled_at IS NULL`,
  )
    .bind(channelId)
    .all<{ id: string; handle: string; name: string; kind: 'human' | 'ai'; owner_id: string | null }>();
  const mentioned = withEveryone(extractMentions(body, members, actor.id), body, members, actor);

  const t = now();
  const ins = await env.DB.prepare(
    'INSERT INTO messages (channel_id, author_id, body, reply_to, thread_root, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING id',
  )
    .bind(channelId, actor.id, body, replyTo, threadRoot, t)
    .first<{ id: number }>();
  const id = ins!.id;

  // ---- 門: だれの呼びかけを、すぐ動かすか ----
  // すぐ動く（run）のは「人が・画面のセッションから・自分が主の AI を」呼んだときだけ。
  // 名前や本文では決めない。セッションで決まった actor と、AI の owner_id だけで決める。
  const called = members.filter(
    (m) => m.kind === 'ai' && m.id !== actor.id && (mentioned.includes(m.id) || ch.kind === 'dm'),
  );
  const stmts: D1PreparedStatement[] = mentioned.map((mid) =>
    env.DB.prepare('INSERT INTO mentions (message_id, member_id) VALUES (?1, ?2)').bind(id, mid),
  );
  const planned = called.map((a) => {
    const fromOwner = actor.via === 'session' && actor.kind === 'human' && a.owner_id === actor.id;
    return { agent_id: a.id, owner_id: a.owner_id!, mode: fromOwner ? ('run' as const) : ('inbox' as const), fromOwner };
  });
  for (const c of planned) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO calls (message_id, channel_id, agent_id, caller_id, from_owner, mode, prompt_body, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      ).bind(id, channelId, c.agent_id, actor.id, c.fromOwner ? 1 : 0, c.mode, body, t),
    );
  }
  // 添付をこの発言につける（まだどの発言にもついていない、自分の添付だけ）
  for (const fid of attachmentIds) {
    stmts.push(
      env.DB.prepare(
        'UPDATE attachments SET message_id = ?1 WHERE id = ?2 AND uploader_id = ?3 AND channel_id = ?4 AND message_id IS NULL AND deleted_at IS NULL',
      ).bind(id, fid, actor.id, channelId),
    );
  }
  // 書いた人は、ここまで読んだことにする
  stmts.push(
    env.DB.prepare(
      'UPDATE channel_members SET last_read_id = MAX(last_read_id, ?3) WHERE channel_id = ?1 AND member_id = ?2',
    ).bind(channelId, actor.id, id),
  );
  await env.DB.batch(stmts);

  let calls: PostResult['calls'] = [];
  if (planned.length) {
    const { results } = await env.DB.prepare('SELECT id, agent_id FROM calls WHERE message_id = ?1')
      .bind(id)
      .all<{ id: number; agent_id: string }>();
    calls = results.map((r) => {
      const p = planned.find((x) => x.agent_id === r.agent_id)!;
      return { id: r.id, agent_id: r.agent_id, owner_id: p.owner_id, mode: p.mode };
    });
  }
  const message = (await getMessageById(env, id))!;
  return { message, calls };
}

// 書いたあとの知らせ。画面（部屋の人）・橋（すぐ動く呼びかけ）・主（受付箱に入った）
export async function afterPost(env: Env, r: PostResult): Promise<void> {
  const m = r.message;
  await notify(env, await screenTags(env, m.channel_id), {
    type: 'message',
    channel_id: m.channel_id,
    id: m.id,
    thread_root: m.thread_root,
  });
  for (const c of r.calls) {
    if (c.mode === 'run') await notify(env, [bridgeTag(c.agent_id)], { type: 'call', id: c.id });
    else await notify(env, [userTag(c.owner_id)], { type: 'inbox' });
  }
  await pushForMessage(env, m);
}

// プッシュ通知: メンションされた人・DM の相手・返事の元の発言を書いた人（どれも人で、いまもその部屋にいる人）
async function pushForMessage(env: Env, m: MessageOut): Promise<void> {
  const info = await env.DB.prepare(
    `SELECT a.name AS author_name, a.kind AS author_kind, c.kind AS channel_kind, c.name AS channel_name, w.name AS workspace_name,
            (SELECT author_id FROM messages WHERE id = ?3) AS reply_author
       FROM members a, channels c LEFT JOIN workspaces w ON w.id = c.workspace_id
      WHERE a.id = ?1 AND c.id = ?2`,
  )
    .bind(m.author_id, m.channel_id, m.reply_to ?? -1)
    .first<{ author_name: string; author_kind: string; channel_kind: string; channel_name: string | null; workspace_name: string | null; reply_author: string | null }>();
  if (!info) return;
  const { results: people } = await env.DB.prepare(
    `SELECT m.id FROM channel_members cm JOIN members m ON m.id = cm.member_id
      WHERE cm.channel_id = ?1 AND m.kind = 'human' AND m.disabled_at IS NULL AND m.id <> ?2`,
  )
    .bind(m.channel_id, m.author_id)
    .all<{ id: string }>();
  const inRoom = new Set(people.map((p) => p.id));
  const to = new Set<string>();
  for (const id of m.mentions) if (inRoom.has(id)) to.add(id);
  if (info.channel_kind === 'dm') for (const id of inRoom) to.add(id);
  if (info.reply_author && inRoom.has(info.reply_author)) to.add(info.reply_author);
  if (!to.size) return;
  const place = info.channel_kind === 'dm' ? 'DM' : `#${info.channel_name ?? ''}`;
  const text = m.body ? m.body.replace(/\s+/g, ' ').slice(0, 140) : m.attachments.length ? '（添付）' : '';
  const hash = `c=${encodeURIComponent(m.channel_id)}&m=${m.id}${m.thread_root != null ? `&t=${m.thread_root}` : ''}`;
  pushTo(env, [...to], {
    title: `${info.author_name}${info.author_kind === 'ai' ? '（AI）' : ''} ・ ${place}${info.workspace_name ? `（${info.workspace_name}）` : ''}`,
    body: text,
    url: `/#${hash}`,
    tag: `m:${m.id}`,
  });
}

async function getMessageById(env: Env, id: number): Promise<MessageOut | null> {
  const row = await env.DB.prepare(`SELECT ${COLS} FROM ${FROM} WHERE m.id = ?1`).bind(id).first<Row>();
  if (!row) return null;
  return (await hydrate(env, [row]))[0];
}

async function ownMessage(env: Env, actor: Actor, id: number) {
  const row = await env.DB.prepare('SELECT id, channel_id, author_id, thread_root, deleted_at FROM messages WHERE id = ?1')
    .bind(id)
    .first<{ id: number; channel_id: string; author_id: string; thread_root: number | null; deleted_at: string | null }>();
  if (!row) throw new HttpError(404, '見つからない');
  await requireMember(env, row.channel_id, actor.id);
  if (row.deleted_at) throw new HttpError(404, '見つからない');
  return row;
}

// スレッドのタイトルを付ける・直す・消す（根の発言だけ。部屋の人ならだれでも。空にすると無しに戻る）
async function setThreadTitle(env: Env, row: { id: number; channel_id: string; thread_root: number | null }, raw: unknown) {
  if (row.thread_root != null) throw new HttpError(400, 'タイトルを付けられるのは、スレッドの根の発言だけ');
  if (typeof raw !== 'string') throw new HttpError(400, 'タイトルは文字で');
  const title = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (title.length > MAX_THREAD_TITLE) throw new HttpError(400, `タイトルが長すぎる（${MAX_THREAD_TITLE}字まで）`);
  await env.DB.prepare('UPDATE messages SET thread_title = ?1 WHERE id = ?2').bind(title || null, row.id).run();
  await notify(env, await screenTags(env, row.channel_id), {
    type: 'message_update',
    channel_id: row.channel_id,
    id: row.id,
    thread_root: null,
  });
  return (await getMessageById(env, row.id))!;
}

// 書きなおす。できるのは書いた本人だけ。呼びかけは増やさない（頼んだ中身は、最初の本文のまま）。
// { thread_title } だけを送ると、本文はそのままで、スレッドのタイトルだけ変える
export async function editMessage(env: Env, actor: Actor, id: number, input: { body?: unknown; thread_title?: unknown }) {
  const row = await ownMessage(env, actor, id);
  if (input.body === undefined && input.thread_title !== undefined) return setThreadTitle(env, row, input.thread_title);
  if (row.author_id !== actor.id) throw new HttpError(403, '書きなおせるのは、書いた本人だけ');
  if (typeof input.body !== 'string') throw new HttpError(400, '本文が要るよ');
  const body = cleanBody(input.body);
  if (!body) throw new HttpError(400, '本文が空だよ');
  if (body.length > MAX_BODY) throw new HttpError(400, `長すぎる（${MAX_BODY}字まで）`);
  const { results: members } = await env.DB.prepare(
    `SELECT m.id, m.handle, m.name, m.kind FROM channel_members cm JOIN members m ON m.id = cm.member_id
      WHERE cm.channel_id = ?1 AND m.disabled_at IS NULL`,
  )
    .bind(row.channel_id)
    .all<Nameable & { kind: 'human' | 'ai' }>();
  const mentioned = withEveryone(extractMentions(body, members, actor.id), body, members, actor);
  await env.DB.batch([
    env.DB.prepare('UPDATE messages SET body = ?1, edited_at = ?2 WHERE id = ?3').bind(body, now(), id),
    env.DB.prepare('DELETE FROM mentions WHERE message_id = ?1').bind(id),
    ...mentioned.map((mid) => env.DB.prepare('INSERT INTO mentions (message_id, member_id) VALUES (?1, ?2)').bind(id, mid)),
  ]);
  await notify(env, await screenTags(env, row.channel_id), {
    type: 'message_update',
    channel_id: row.channel_id,
    id,
    thread_root: row.thread_root,
  });
  return (await getMessageById(env, id))!;
}

// 消す。できるのは書いた本人か、管理者（人のセッション）。本文は捨てて、跡だけ残す
export async function deleteMessage(env: Env, actor: Actor, id: number) {
  const row = await ownMessage(env, actor, id);
  const ws = await env.DB.prepare(
    `SELECT wm.role FROM channels c JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.member_id = ?2
      WHERE c.id = ?1`,
  )
    .bind(row.channel_id, actor.id)
    .first<{ role: string }>();
  const admin = actor.via === 'session' && actor.kind === 'human' && ws?.role === 'admin';
  if (row.author_id !== actor.id && !admin) throw new HttpError(403, '消せるのは、書いた本人か管理者だけ');
  const t = now();
  await env.DB.batch([
    env.DB.prepare("UPDATE messages SET body = '', deleted_at = ?1 WHERE id = ?2").bind(t, id),
    env.DB.prepare('DELETE FROM mentions WHERE message_id = ?1').bind(id),
    env.DB.prepare('DELETE FROM reactions WHERE message_id = ?1').bind(id),
    // まだ始まっていない呼びかけは下げる。写してあった本文も消す
    env.DB.prepare("UPDATE calls SET state = 'dismissed', finished_at = ?1 WHERE message_id = ?2 AND state = 'waiting'").bind(t, id),
    env.DB.prepare("UPDATE calls SET prompt_body = '' WHERE message_id = ?1").bind(id),
    env.DB.prepare('UPDATE attachments SET deleted_at = ?1 WHERE message_id = ?2 AND deleted_at IS NULL').bind(t, id),
  ]);
  await dropMessageAttachments(env, id);
  await notify(env, await screenTags(env, row.channel_id), {
    type: 'message_update',
    channel_id: row.channel_id,
    id,
    thread_root: row.thread_root,
  });
}

// リアクションを付ける／外す（同じ絵文字をもう一度押すと外れる）
export async function toggleReaction(env: Env, actor: Actor, id: number, input: { emoji: unknown }) {
  const row = await ownMessage(env, actor, id);
  if (typeof input.emoji !== 'string') throw new HttpError(400, '絵文字が要るよ');
  const emoji = input.emoji.trim();
  if (!emoji || emoji.length > 16 || /[\s<>&"'\u0000-\u001f\u007f]/u.test(emoji) || /^[\x21-\x7e]+$/.test(emoji)) {
    throw new HttpError(400, '絵文字を1つだけ');
  }
  const del = await env.DB.prepare('DELETE FROM reactions WHERE message_id = ?1 AND member_id = ?2 AND emoji = ?3')
    .bind(id, actor.id, emoji)
    .run();
  if (!del.meta.changes) {
    const kinds = await env.DB.prepare('SELECT COUNT(DISTINCT emoji) AS c FROM reactions WHERE message_id = ?1 AND emoji <> ?2')
      .bind(id, emoji)
      .first<{ c: number }>();
    if ((kinds?.c ?? 0) >= MAX_EMOJI_KINDS) throw new HttpError(400, 'リアクションの種類が多すぎる');
    await env.DB.prepare('INSERT OR IGNORE INTO reactions (message_id, member_id, emoji, created_at) VALUES (?1, ?2, ?3, ?4)')
      .bind(id, actor.id, emoji, now())
      .run();
  }
  await notify(env, await screenTags(env, row.channel_id), { type: 'reaction', channel_id: row.channel_id, id });
  return (await getMessageById(env, id))!;
}

/* ---------------- 読む ---------------- */

export async function getMessage(env: Env, actor: Actor, id: number): Promise<MessageOut> {
  const m = await getMessageById(env, id);
  if (!m) throw new HttpError(404, '見つからない');
  await requireMember(env, m.channel_id, actor.id);
  return m;
}

// 部屋の表（スレッドの中は入れない）。最新N件 / after_id より新しい / before_id より古い。どれも古い順で返す
// 消した発言は、スレッドの返事が残っているときだけ跡を返す
export async function listMessages(
  env: Env,
  actor: Actor,
  channelId: string,
  q: { afterId?: number; beforeId?: number; limit?: number },
): Promise<MessageOut[]> {
  await requireMember(env, channelId, actor.id);
  const limit = clamp(q.limit ?? 50, 1, 100);
  const visible = `m.channel_id = ?1 AND m.thread_root IS NULL
    AND (m.deleted_at IS NULL OR EXISTS (SELECT 1 FROM messages r WHERE r.thread_root = m.id AND r.deleted_at IS NULL))`;
  let rows: Row[];
  if (q.afterId != null) {
    rows = (
      await env.DB.prepare(`SELECT ${COLS} FROM ${FROM} WHERE ${visible} AND m.id > ?2 ORDER BY m.id LIMIT ?3`)
        .bind(channelId, q.afterId, limit)
        .all<Row>()
    ).results;
  } else {
    rows = (
      await env.DB.prepare(
        `SELECT ${COLS} FROM ${FROM} WHERE ${visible} AND (?2 IS NULL OR m.id < ?2) ORDER BY m.id DESC LIMIT ?3`,
      )
        .bind(channelId, q.beforeId ?? null, limit)
        .all<Row>()
    ).results.reverse();
  }
  return hydrate(env, rows);
}

// スレッド: 根の発言と、その返事ぜんぶ（古い順。多いときは新しい 200 件）
export async function listThread(env: Env, actor: Actor, rootId: number) {
  const root = await getMessageById(env, rootId);
  if (!root || root.thread_root != null) throw new HttpError(404, '見つからない');
  await requireMember(env, root.channel_id, actor.id);
  const rows = (
    await env.DB.prepare(
      `SELECT ${COLS} FROM ${FROM} WHERE m.thread_root = ?1 AND m.deleted_at IS NULL ORDER BY m.id DESC LIMIT 200`,
    )
      .bind(rootId)
      .all<Row>()
  ).results.reverse();
  return { root, replies: await hydrate(env, rows) };
}

// 部屋のスレッドの一覧: 返事がひとつ以上ある根の発言を、最後の返事が新しい順に。
// before_id（前のページの最後の last_reply_id）より古いものだけ、で続きを読む。根が消されていても、返事が残っていれば跡を出す
export async function listChannelThreads(
  env: Env,
  actor: Actor,
  channelId: string,
  q: { beforeId?: number; limit?: number },
): Promise<{ threads: (MessageOut & { last_reply_id: number; last_reply_author_id: string | null; participant_ids: string[] })[] }> {
  await requireMember(env, channelId, actor.id);
  const limit = clamp(q.limit ?? 30, 1, 100);
  const stats = (
    await env.DB.prepare(
      `SELECT thread_root, MAX(id) AS last_id FROM messages
        WHERE channel_id = ?1 AND thread_root IS NOT NULL AND deleted_at IS NULL
        GROUP BY thread_root
       HAVING (?2 IS NULL OR MAX(id) < ?2)
        ORDER BY last_id DESC LIMIT ?3`,
    )
      .bind(channelId, q.beforeId ?? null, limit)
      .all<{ thread_root: number; last_id: number }>()
  ).results;
  if (!stats.length) return { threads: [] };
  const roots = stats.map((x) => x.thread_root);
  const [rows, lasts, people] = await Promise.all([
    selectIn<Row>(env, `SELECT ${COLS} FROM ${FROM} WHERE m.id IN`, roots),
    selectIn<{ id: number; author_id: string }>(env, 'SELECT id, author_id FROM messages WHERE id IN', stats.map((x) => x.last_id)),
    selectIn<{ thread_root: number; author_id: string; last_id: number }>(
      env,
      'SELECT thread_root, author_id, MAX(id) AS last_id FROM messages WHERE deleted_at IS NULL AND thread_root IN',
      roots,
      'GROUP BY thread_root, author_id',
    ),
  ]);
  const byId = new Map((await hydrate(env, rows)).map((m) => [m.id, m]));
  const lastAuthor = new Map(lasts.map((x) => [x.id, x.author_id]));
  const who = new Map<number, { author_id: string; last_id: number }[]>();
  for (const p of people) who.set(p.thread_root, [...(who.get(p.thread_root) ?? []), p]);
  const threads = [];
  for (const s of stats) {
    const m = byId.get(s.thread_root);
    if (!m) continue;
    // 返事をした人（最近の人から。根の人は先頭に）
    const ids = (who.get(s.thread_root) ?? []).sort((a, b) => b.last_id - a.last_id).map((x) => x.author_id);
    const participant_ids = [...new Set([m.author_id, ...ids])];
    threads.push({ ...m, last_reply_id: s.last_id, last_reply_author_id: lastAuthor.get(s.last_id) ?? null, participant_ids });
  }
  return { threads };
}

// さがす。自分が入っている部屋の中だけ
export async function searchMessages(env: Env, actor: Actor, query: string, limit = 30): Promise<MessageOut[]> {
  const q = query.trim();
  if (q.length < 1) return [];
  if (q.length > 100) throw new HttpError(400, 'ことばが長すぎる');
  const like = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
  const rows = (
    await env.DB.prepare(
      `SELECT ${COLS} FROM ${FROM}
         JOIN channel_members cm ON cm.channel_id = m.channel_id AND cm.member_id = ?1
         JOIN channels c ON c.id = m.channel_id AND c.archived_at IS NULL
        WHERE m.deleted_at IS NULL AND m.body LIKE ?2 ESCAPE '\\'
        ORDER BY m.id DESC LIMIT ?3`,
    )
      .bind(actor.id, like, clamp(limit, 1, 50))
      .all<Row>()
  ).results;
  return hydrate(env, rows);
}

// 橋用: 呼ばれた発言までの直前の流れ（「読んだ」にはしない）。古い順
// スレッドの中で呼ばれたら、根の発言とそのスレッドの流れ。表で呼ばれたら、表の流れ
export async function contextBefore(env: Env, channelId: string, messageId: number, threadRoot: number | null, limit = 20) {
  let rows: Row[];
  if (threadRoot != null) {
    rows = (
      await env.DB.prepare(
        `SELECT ${COLS} FROM ${FROM}
          WHERE m.channel_id = ?1 AND m.deleted_at IS NULL AND m.id < ?2 AND (m.id = ?3 OR m.thread_root = ?3)
          ORDER BY m.id DESC LIMIT ?4`,
      )
        .bind(channelId, messageId, threadRoot, limit)
        .all<Row>()
    ).results.reverse();
  } else {
    rows = (
      await env.DB.prepare(
        `SELECT ${COLS} FROM ${FROM}
          WHERE m.channel_id = ?1 AND m.deleted_at IS NULL AND m.id < ?2 AND m.thread_root IS NULL
          ORDER BY m.id DESC LIMIT ?3`,
      )
        .bind(channelId, messageId, limit)
        .all<Row>()
    ).results.reverse();
  }
  return rows.map((r) => ({
    id: r.id,
    author_id: r.author_id,
    body: r.body,
    created_at: r.created_at,
    reply_to: r.reply_to,
    thread_root: r.thread_root,
  }));
}

// MCP 用: 前回のあとの発言を読む（自分あてのメンションを先に）。返した分は「読んだ」になる
export async function readUnread(env: Env, actor: Actor, opts: { channelId?: string; limit?: number; peek?: boolean }) {
  const limit = clamp(opts.limit ?? 50, 1, 100);
  if (opts.channelId) await requireMember(env, opts.channelId, actor.id);
  const rows = (
    await env.DB.prepare(
      `SELECT ${COLS} FROM ${FROM}
         JOIN channel_members cm ON cm.channel_id = m.channel_id AND cm.member_id = ?1
         JOIN channels c ON c.id = m.channel_id AND c.archived_at IS NULL
        WHERE m.id > cm.last_read_id AND m.deleted_at IS NULL AND m.author_id <> ?1
          AND (?2 IS NULL OR m.channel_id = ?2)
        ORDER BY m.id LIMIT ?3`,
    )
      .bind(actor.id, opts.channelId ?? null, limit)
      .all<Row>()
  ).results;
  const messages = await hydrate(env, rows);
  if (!opts.peek && messages.length) {
    const maxBy = new Map<string, number>();
    for (const m of messages) maxBy.set(m.channel_id, Math.max(maxBy.get(m.channel_id) ?? 0, m.id));
    await env.DB.batch(
      [...maxBy].map(([cid, max]) =>
        env.DB.prepare(
          'UPDATE channel_members SET last_read_id = MAX(last_read_id, ?3) WHERE channel_id = ?1 AND member_id = ?2',
        ).bind(cid, actor.id, max),
      ),
    );
  }
  const items = messages.map((m) => ({ ...m, mentioned_you: m.mentions.includes(actor.id) }));
  // 読んだ発言がある部屋の、部屋のルール（あれば）。答えるときに、かならず守る
  const seen = new Set(messages.map((m) => m.channel_id));
  const channel_rules: Record<string, string> = {};
  if (seen.size) {
    const { results } = await env.DB.prepare(
      `SELECT c.id, c.rules FROM channels c JOIN channel_members cm ON cm.channel_id = c.id AND cm.member_id = ?1
        WHERE c.rules IS NOT NULL`,
    )
      .bind(actor.id)
      .all<{ id: string; rules: string }>();
    for (const r of results) if (seen.has(r.id)) channel_rules[r.id] = r.rules;
  }
  return {
    you: actor.id,
    channel_rules,
    messages: [...items.filter((m) => m.mentioned_you), ...items.filter((m) => !m.mentioned_you)],
    maybe_more: messages.length === limit,
  };
}

