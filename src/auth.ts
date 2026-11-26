// 「リクエスト → だれか」を決めるのは、ここの identify() だけ。
//   画面（/api/*）   = セッションの Cookie（人だけ）
//   橋（/agent/*）   = bridge トークン（AI だけ）
//   MCP（/mcp）      = mcp トークン（AI だけ）
// パスワードは持たない。人は「1回だけ使えるリンク」で入り、端末ごとのセッションで覚える。
import { audit } from './audit';
import { kick, notifyMembers, userTag } from './hub';
import type { Actor, Env } from './types';
import { HttpError } from './types';
import { assertNamesFree } from './members';
import { addToWorkspace, createWorkspaceFor, requireWorkspaceAdmin } from './workspaces';
import { cleanHandle, cleanName, later, nameKey, now, randomId, randomToken, sha256Hex, str } from './util';

const SESSION_MS = 180 * 24 * 60 * 60 * 1000;
// 30日使っていない端末は、ログアウトしたことにする（なくした端末・忘れた端末を、ずっと入れたままにしない）
const SESSION_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
const INVITE_MS = 7 * 24 * 60 * 60 * 1000;
const LOGIN_LINK_MS = 10 * 60 * 1000;
const TOUCH_MS = 60 * 1000;

export const PREFIX = { bridge: 'cvb_', mcp: 'cvm_', invite: 'cvi_', login: 'cvl_' } as const;

const cookieName = (url: URL) => (url.protocol === 'https:' ? '__Host-coven' : 'coven');

function readCookie(request: Request, name: string): string | null {
  const raw = request.headers.get('Cookie');
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function setCookie(url: URL, value: string, maxAgeSec: number): string {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${cookieName(url)}=${value}; Path=/; HttpOnly${secure}; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

export const clearCookie = (url: URL) => setCookie(url, '', 0);

/* ---------------- だれかを決める ---------------- */

interface SessionRow {
  id: string;
  handle: string;
  name: string;
  kind: 'human' | 'ai';
  owner_id: string | null;
  role: 'admin' | 'member';
  sid: number;
  last_used_at: string | null;
  verified_at: string | null;
}

async function sessionActor(request: Request, env: Env, url: URL): Promise<Actor | null> {
  const token = readCookie(request, cookieName(url));
  if (!token || token.length < 40) return null;
  const hash = await sha256Hex(token);
  const t = now();
  const row = await env.DB.prepare(
    `SELECT m.id, m.handle, m.name, m.kind, m.owner_id, m.role, s.id AS sid, s.last_used_at, s.verified_at
       FROM sessions s JOIN members m ON m.id = s.member_id
      WHERE s.token_hash = ?1 AND s.revoked_at IS NULL AND s.expires_at > ?2
        AND (s.last_used_at IS NULL OR s.last_used_at > ?3)
        AND m.disabled_at IS NULL AND m.kind = 'human'`,
  )
    .bind(hash, t, new Date(Date.now() - SESSION_IDLE_MS).toISOString())
    .first<SessionRow>();
  if (!row) return null;
  if (!row.last_used_at || Date.parse(t) - Date.parse(row.last_used_at) > TOUCH_MS) {
    await env.DB.batch([
      env.DB.prepare('UPDATE sessions SET last_used_at = ?1 WHERE id = ?2').bind(t, row.sid),
      env.DB.prepare('UPDATE members SET last_seen_at = ?1 WHERE id = ?2').bind(t, row.id),
    ]);
  }
  return {
    id: row.id,
    handle: row.handle,
    name: row.name,
    kind: row.kind,
    owner_id: row.owner_id,
    role: row.role,
    via: 'session',
    session_id: row.sid,
    verified_at: row.verified_at,
  };
}

interface TokenRow {
  id: string;
  handle: string;
  name: string;
  kind: 'human' | 'ai';
  owner_id: string | null;
  role: 'admin' | 'member';
  tid: number;
  last_used_at: string | null;
}

// 長いランダムなトークンなので SHA-256 のハッシュで D1 を引く。種類（bridge / mcp）は入口と合っていること
async function bearerActor(request: Request, env: Env, kind: 'bridge' | 'mcp'): Promise<Actor | null> {
  // ふつうは Authorization: Bearer …。MCP の口だけ、x-api-key: … でも受け取る
  // （Claude.ai のカスタムコネクタのヘッダー欄は Authorization を入れられないため）
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get('Authorization') ?? '');
  let token = m ? m[1] : null;
  if (!token && kind === 'mcp') token = (request.headers.get('x-api-key') ?? '').trim() || null;
  if (!token || !token.startsWith(PREFIX[kind]) || token.length > 200) return null;
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT a.id, a.handle, a.name, a.kind, a.owner_id, a.role, t.id AS tid, t.last_used_at
       FROM tokens t
       JOIN members a ON a.id = t.member_id
       JOIN members o ON o.id = a.owner_id
      WHERE t.token_hash = ?1 AND t.kind = ?2 AND t.revoked_at IS NULL
        AND a.kind = 'ai' AND a.disabled_at IS NULL AND o.disabled_at IS NULL`,
  )
    .bind(hash, kind)
    .first<TokenRow>();
  if (!row) return null;
  const t = now();
  if (!row.last_used_at || Date.parse(t) - Date.parse(row.last_used_at) > TOUCH_MS) {
    await env.DB.batch([
      env.DB.prepare('UPDATE tokens SET last_used_at = ?1 WHERE id = ?2').bind(t, row.tid),
      env.DB.prepare('UPDATE members SET last_seen_at = ?1 WHERE id = ?2').bind(t, row.id),
    ]);
  }
  return {
    id: row.id,
    handle: row.handle,
    name: row.name,
    kind: row.kind,
    owner_id: row.owner_id,
    role: row.role,
    via: kind,
    token_id: row.tid,
  };
}

export function identify(request: Request, env: Env, url: URL): Promise<Actor | null> {
  if (url.pathname === '/mcp') return bearerActor(request, env, 'mcp');
  if (url.pathname.startsWith('/agent/')) return bearerActor(request, env, 'bridge');
  return sessionActor(request, env, url);
}

// ほかのサイトから、ブラウザに Cookie つきで叩かせる攻撃を止める。
// 書きかえる操作と WebSocket は、Origin がこの部屋のものであること
export function sameOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get('Origin');
  if (origin) return origin === url.origin;
  // Origin を送らないのは、ブラウザ以外（curl など）。Cookie を勝手に付けてくることはないが、
  // 念のため Sec-Fetch-Site があれば見る
  const site = request.headers.get('Sec-Fetch-Site');
  return !site || site === 'same-origin' || site === 'none';
}

/* ---------------- セッション ---------------- */

export async function createSession(env: Env, url: URL, memberId: string, label: string | null, verified = false) {
  const token = randomToken();
  const t = now();
  await env.DB.prepare(
    'INSERT INTO sessions (member_id, token_hash, label, created_at, last_used_at, expires_at, verified_at) VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6)',
  )
    .bind(memberId, await sha256Hex(token), label, t, later(SESSION_MS), verified ? t : null)
    .run();
  return setCookie(url, token, Math.floor(SESSION_MS / 1000));
}

export const deviceLabel = (request: Request) => (request.headers.get('User-Agent') ?? '').slice(0, 120) || null;

export async function logout(env: Env, me: Actor): Promise<void> {
  if (me.session_id == null) return;
  await env.DB.prepare('UPDATE sessions SET revoked_at = ?1 WHERE id = ?2').bind(now(), me.session_id).run();
  // どの端末の接続かは分けていないので、いったん全部切る（生きている端末はつなぎ直す）
  await kick(env, [userTag(me.id)]);
}

export async function listSessions(env: Env, me: Actor) {
  const { results } = await env.DB.prepare(
    `SELECT id, label, created_at, last_used_at FROM sessions
      WHERE member_id = ?1 AND revoked_at IS NULL AND expires_at > ?2 ORDER BY id DESC`,
  )
    .bind(me.id, now())
    .all<{ id: number; label: string | null; created_at: string; last_used_at: string | null }>();
  return results.map((s) => ({ ...s, current: s.id === me.session_id }));
}

export async function revokeSession(env: Env, me: Actor, id: number): Promise<void> {
  const r = await env.DB.prepare(
    'UPDATE sessions SET revoked_at = ?1 WHERE id = ?2 AND member_id = ?3 AND revoked_at IS NULL',
  )
    .bind(now(), id, me.id)
    .run();
  if (!r.meta.changes) throw new HttpError(404, 'その端末は見つからない');
  await audit(env, me.id, 'session.revoke', String(id));
  // どの端末の接続かは分けていないので、いったん全部切る（生きている端末はつなぎ直す）
  await kick(env, [userTag(me.id)]);
}

/* ---------------- リンク（招待・別の端末でログイン） ---------------- */

interface LinkRow {
  id: number;
  kind: 'invite' | 'login';
  member_id: string | null;
  role: 'admin' | 'member';
  note: string | null;
  workspace_id: string | null;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
}

async function findLink(env: Env, code: string): Promise<LinkRow | null> {
  if (!code.startsWith(PREFIX.invite) && !code.startsWith(PREFIX.login)) return null;
  return env.DB.prepare(
    'SELECT id, kind, member_id, role, note, workspace_id, expires_at, used_at, revoked_at FROM links WHERE code_hash = ?1',
  )
    .bind(await sha256Hex(code))
    .first<LinkRow>();
}

const linkAlive = (l: LinkRow | null): l is LinkRow =>
  !!l && !l.used_at && !l.revoked_at && l.expires_at > now();

// リンクを開いたときの下見（使ったことにはしない）
export async function peekLink(env: Env, body: Record<string, unknown>) {
  const code = str(body.code, 'code', { max: 100 });
  const l = await findLink(env, code);
  if (!linkAlive(l)) return { ok: false as const };
  if (l.kind === 'login') {
    const m = await env.DB.prepare('SELECT name FROM members WHERE id = ?1 AND disabled_at IS NULL')
      .bind(l.member_id)
      .first<{ name: string }>();
    if (!m) return { ok: false as const };
    return { ok: true as const, kind: 'login' as const, name: m.name };
  }
  const ws = l.workspace_id
    ? await env.DB.prepare('SELECT name FROM workspaces WHERE id = ?1 AND archived_at IS NULL').bind(l.workspace_id).first<{ name: string }>()
    : null;
  if (l.workspace_id && !ws) return { ok: false as const };
  return { ok: true as const, kind: 'invite' as const, note: l.note, workspace_name: ws?.name ?? null };
}

// 招待リンクで入る: 人をつくって、この端末のセッションを始める。リンクは1回で終わり。
// 「リンクがまだ生きている」確認と「使った」印は、同じトランザクション（batch）の中でやる
export async function join(env: Env, request: Request, url: URL, body: Record<string, unknown>) {
  const code = str(body.code, 'code', { max: 100 });
  const handle = cleanHandle(body.handle);
  const name = cleanName(body.name);
  if (!code.startsWith(PREFIX.invite)) throw new HttpError(400, 'この招待リンクは使えない');
  const hash = await sha256Hex(code);
  const t = now();
  const id = randomId('u_');
  await assertNamesFree(env, id, handle, name);
  // 招待が生きている: 1回目・期限内・取り消されていない。ワークスペースの招待なら、作った人がいまもそこの管理者
  const alive = `SELECT 1 FROM links WHERE code_hash = ?1 AND kind = 'invite' AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?2
    AND (workspace_id IS NULL OR EXISTS (SELECT 1 FROM workspace_members wm WHERE wm.workspace_id = links.workspace_id
                                          AND wm.member_id = links.created_by AND wm.role = 'admin'))`;
  let res: D1Result[];
  try {
    res = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO members (id, handle, name, name_key, kind, role, last_seen_at, created_at)
         SELECT ?3, ?4, ?5, ?6, 'human',
                (SELECT CASE WHEN workspace_id IS NULL AND role = 'admin' THEN 'admin' ELSE 'member' END FROM links WHERE code_hash = ?1),
                ?2, ?2
          WHERE EXISTS (${alive})`,
      ).bind(hash, t, id, handle, name, nameKey(name)),
      env.DB.prepare(
        `UPDATE links SET used_at = ?2, used_by = ?3
          WHERE code_hash = ?1 AND kind = 'invite' AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?2`,
      ).bind(hash, t, id),
    ]);
  } catch (e) {
    if (String(e).includes('UNIQUE')) throw new HttpError(409, 'その呼び名か名前は、もう使われてる');
    throw e;
  }
  if (!res[0].meta.changes || !res[1].meta.changes) {
    throw new HttpError(400, 'この招待リンクは、もう使えない（使用済みか期限切れ）');
  }
  // どのワークスペースへの招待か。ワークスペースなし（最初の人）なら、新しいワークスペースを作る
  const link = await env.DB.prepare('SELECT workspace_id, role FROM links WHERE code_hash = ?1')
    .bind(hash)
    .first<{ workspace_id: string | null; role: 'admin' | 'member' }>();
  let workspaceId = link?.workspace_id ?? null;
  if (workspaceId) {
    const live = await env.DB.prepare('SELECT 1 FROM workspaces WHERE id = ?1 AND archived_at IS NULL').bind(workspaceId).first();
    if (live) await addToWorkspace(env, workspaceId, id, link!.role, null);
    else workspaceId = null;
  }
  if (!workspaceId) workspaceId = await createWorkspaceFor(env, id, 'coven', body.lang);
  await audit(env, id, 'member.join', id, handle);
  await notifyMembers(env);
  return { cookie: await createSession(env, url, id, deviceLabel(request)), id };
}

// ログイン用リンク（いる人が、別の端末で入る）。10分・1回だけ
export async function loginWithLink(env: Env, request: Request, url: URL, body: Record<string, unknown>) {
  const code = str(body.code, 'code', { max: 100 });
  if (!code.startsWith(PREFIX.login)) throw new HttpError(400, 'このリンクは使えない');
  const t = now();
  const row = await env.DB.prepare(
    `UPDATE links SET used_at = ?2, used_by = member_id
      WHERE code_hash = ?1 AND kind = 'login' AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?2
        AND member_id IN (SELECT id FROM members WHERE kind = 'human' AND disabled_at IS NULL)
      RETURNING member_id`,
  )
    .bind(await sha256Hex(code), t)
    .first<{ member_id: string }>();
  if (!row) throw new HttpError(400, 'このリンクは、もう使えない（使用済みか期限切れ）');
  await audit(env, row.member_id, 'session.login_link', row.member_id);
  return { cookie: await createSession(env, url, row.member_id, deviceLabel(request)), id: row.member_id };
}

// 自分用のログインリンクを作る。作れるのは、いまログインしている本人だけ（管理者でも、人のぶんは作れない）
export async function createLoginLink(env: Env, me: Actor) {
  const code = PREFIX.login + randomToken();
  const t = now();
  await env.DB.prepare(
    `INSERT INTO links (kind, code_hash, member_id, created_by, created_at, expires_at)
     VALUES ('login', ?1, ?2, ?2, ?3, ?4)`,
  )
    .bind(await sha256Hex(code), me.id, t, later(LOGIN_LINK_MS))
    .run();
  await audit(env, me.id, 'link.login.create', me.id);
  return { code, expires_at: later(LOGIN_LINK_MS) };
}

export async function createInvite(env: Env, me: Actor, body: Record<string, unknown>) {
  const ws = await requireWorkspaceAdmin(env, body.workspace_id, me);
  const role = body.role === 'admin' ? 'admin' : 'member';
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 60) || null : null;
  const code = PREFIX.invite + randomToken();
  const t = now();
  const row = await env.DB.prepare(
    `INSERT INTO links (kind, code_hash, role, note, workspace_id, created_by, created_at, expires_at)
     VALUES ('invite', ?1, ?2, ?3, ?7, ?4, ?5, ?6) RETURNING id`,
  )
    .bind(await sha256Hex(code), role, note, me.id, t, later(INVITE_MS), ws.id)
    .first<{ id: number }>();
  await audit(env, me.id, 'link.invite.create', String(row!.id), role);
  return { id: row!.id, code, role, note, workspace_id: ws.id, expires_at: later(INVITE_MS) };
}

export async function listInvites(env: Env, me: Actor, workspaceId: string | null) {
  const ws = await requireWorkspaceAdmin(env, workspaceId, me);
  const { results } = await env.DB.prepare(
    `SELECT id, role, note, workspace_id, created_by, created_at, expires_at, used_at, used_by, revoked_at
       FROM links WHERE kind = 'invite' AND workspace_id = ?1 ORDER BY id DESC LIMIT 50`,
  )
    .bind(ws.id)
    .all();
  return results;
}

export async function revokeInvite(env: Env, me: Actor, id: number) {
  const link = await env.DB.prepare("SELECT workspace_id FROM links WHERE id = ?1 AND kind = 'invite'")
    .bind(id)
    .first<{ workspace_id: string | null }>();
  if (!link?.workspace_id) throw new HttpError(404, 'その招待は見つからない');
  await requireWorkspaceAdmin(env, link.workspace_id, me);
  const r = await env.DB.prepare(
    "UPDATE links SET revoked_at = ?1 WHERE id = ?2 AND kind = 'invite' AND used_at IS NULL AND revoked_at IS NULL",
  )
    .bind(now(), id)
    .run();
  if (!r.meta.changes) throw new HttpError(404, 'その招待は見つからない（もう使われたかも）');
  await audit(env, me.id, 'link.invite.revoke', String(id));
}

// もうアカウントがある人が、招待リンクで別のワークスペースに入る（新しいアカウントは作らない）
export async function joinWorkspaceWithInvite(env: Env, me: Actor, body: Record<string, unknown>) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '人のセッションだけ');
  const code = str(body.code, 'code', { max: 100 });
  if (!code.startsWith(PREFIX.invite)) throw new HttpError(400, 'この招待リンクは使えない');
  const t = now();
  const link = await env.DB.prepare(
    `UPDATE links SET used_at = ?2, used_by = ?3
      WHERE code_hash = ?1 AND kind = 'invite' AND workspace_id IS NOT NULL
        AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?2
        AND workspace_id IN (SELECT id FROM workspaces WHERE archived_at IS NULL)
        AND EXISTS (SELECT 1 FROM workspace_members wm WHERE wm.workspace_id = links.workspace_id
                     AND wm.member_id = links.created_by AND wm.role = 'admin')
      RETURNING workspace_id, role`,
  )
    .bind(await sha256Hex(code), t, me.id)
    .first<{ workspace_id: string; role: 'admin' | 'member' }>();
  if (!link) throw new HttpError(400, 'この招待リンクは、もう使えない（使用済みか期限切れ）');
  await addToWorkspace(env, link.workspace_id, me.id, link.role, null);
  await audit(env, me.id, 'workspace.join', link.workspace_id, me.id);
  await notifyMembers(env);
  return { workspace_id: link.workspace_id };
}
