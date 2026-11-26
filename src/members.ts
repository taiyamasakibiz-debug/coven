// 人と AI の名簿。AI を作れる・直せる・トークンを出せるのは、その主だけ。
import { audit } from './audit';
import { PREFIX } from './auth';
import { bridgeTag, kick, notifyMembers, online, userTag } from './hub';
import type { Actor, Env } from './types';
import { HttpError } from './types';
import { cleanPolicy, readPolicy } from './policy';
import { cleanColor, cleanHandle, cleanName, nameKey, now, randomId, randomToken, sha256Hex } from './util';

const MAX_AGENTS = 8;
const MAX_TOKENS = 6;
const MAX_AVATAR = 96 * 1024;
const AVATAR_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);

export interface MemberOut {
  id: string;
  handle: string;
  name: string;
  kind: 'human' | 'ai';
  owner_id: string | null;
  role: 'admin' | 'member';
  color: string | null;
  avatar_at: string | null;
  last_seen_at: string | null;
  disabled: boolean;
  // 削除された AI（呼び名と名前は空けてある。発言だけ残る）
  deleted: boolean;
  // 見ている人と、いっしょに入っているワークスペース
  workspace_ids: string[];
}

// 見ている人（viewer）に見せていい名簿: 自分・自分の AI・同じワークスペースに入っている人と AI。
// 別のワークスペースにしかいない人は、名前も出さない
const VISIBLE = `(m.id = ?1 OR m.owner_id = ?1 OR EXISTS (
    SELECT 1 FROM workspace_members a JOIN workspace_members b ON b.workspace_id = a.workspace_id
     WHERE a.member_id = m.id AND b.member_id = ?1))`;

export async function listMembers(env: Env, viewerId: string): Promise<MemberOut[]> {
  const { results } = await env.DB.prepare(
    `SELECT m.id, m.handle, m.name, m.kind, m.owner_id, m.role, m.color, m.avatar_at, m.last_seen_at, m.disabled_at, m.deleted_at,
            (SELECT group_concat(a.workspace_id) FROM workspace_members a
              WHERE a.member_id = m.id AND a.workspace_id IN (SELECT workspace_id FROM workspace_members WHERE member_id = ?1)) AS ws
       FROM members m WHERE ${VISIBLE} ORDER BY m.created_at, m.id`,
  )
    .bind(viewerId)
    .all<Omit<MemberOut, 'disabled' | 'deleted' | 'workspace_ids'> & { disabled_at: string | null; deleted_at: string | null; ws: string | null }>();
  return results.map(({ disabled_at, deleted_at, ws, ...m }) => ({
    ...m, disabled: !!disabled_at, deleted: !!deleted_at, workspace_ids: ws ? ws.split(',') : [],
  }));
}

export async function canSee(env: Env, viewerId: string, memberId: string): Promise<boolean> {
  return !!(await env.DB.prepare(`SELECT 1 FROM members m WHERE m.id = ?2 AND ${VISIBLE}`).bind(viewerId, memberId).first());
}

// 画面用: いま WebSocket でつながっている人・橋が動いている AI は、「いま」いることにする
// （橋はつなぎっぱなしで、ふだんは API をたたかないので、last_seen_at だけだと古く見える）
export async function listMembersLive(env: Env, viewerId: string): Promise<MemberOut[]> {
  const members = await listMembers(env, viewerId);
  const tagOf = (m: MemberOut) => (m.kind === 'ai' ? bridgeTag(m.id) : userTag(m.id));
  const up = await online(env, members.filter((m) => !m.disabled).map(tagOf));
  const t = now();
  return members.map((m) => ((up[tagOf(m)] ?? 0) > 0 ? { ...m, last_seen_at: t } : m));
}

// 呼び名（handle）と表示名は、列をまたいでも、ほかの人とかぶらせない
// （AI の呼び名「kuro」と同じ表示名の人がいると、@kuro がどちらか分からなくなる）
export async function assertNamesFree(env: Env, selfId: string, handle: string | null, name: string | null): Promise<void> {
  const keys = [handle, name == null ? null : nameKey(name)].filter((x): x is string => !!x);
  // @全員 / @everyone は、みんなを呼ぶ言葉なので、名前にはできない
  if (keys.some((k) => ['全員', 'everyone'].includes(k))) throw new HttpError(400, 'その名前は「みんなを呼ぶ」ために取ってあるよ');
  for (const k of keys) {
    const hit = await env.DB.prepare('SELECT 1 FROM members WHERE id <> ?1 AND (handle = ?2 OR name_key = ?2) LIMIT 1')
      .bind(selfId, k)
      .first();
    if (hit) throw new HttpError(409, 'その呼び名か名前は、もう使われてる');
  }
}

const unique = (e: unknown) =>
  String(e).includes('UNIQUE') ? new HttpError(409, 'その呼び名か名前は、もう使われてる') : e;

export async function updateMe(env: Env, me: Actor, body: Record<string, unknown>) {
  const sets: string[] = [];
  const args: unknown[] = [];
  if (body.name !== undefined) {
    const name = cleanName(body.name);
    await assertNamesFree(env, me.id, null, name);
    sets.push(`name = ?${args.push(name)}`);
    sets.push(`name_key = ?${args.push(nameKey(name))}`);
  }
  if (body.color !== undefined) {
    sets.push(`color = ?${args.push(cleanColor(body.color))}`);
  }
  if (!sets.length) throw new HttpError(400, '変えるものがない');
  try {
    await env.DB.prepare(`UPDATE members SET ${sets.join(', ')} WHERE id = ?${args.push(me.id)}`)
      .bind(...args)
      .run();
  } catch (e) {
    throw unique(e);
  }
  await notifyMembers(env);
}

/* ---------------- AI（主つき） ---------------- */

async function myAgent(env: Env, me: Actor, id: string) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '人のセッションだけ');
  const a = await env.DB.prepare(
    "SELECT id, handle, name, owner_id, disabled_at FROM members WHERE id = ?1 AND kind = 'ai' AND deleted_at IS NULL",
  )
    .bind(id)
    .first<{ id: string; handle: string; name: string; owner_id: string; disabled_at: string | null }>();
  // ほかの人の AI と、削除した AI は「ない」のと同じ扱い
  if (!a || a.owner_id !== me.id) throw new HttpError(404, 'その AI は見つからない');
  return a;
}

export async function createAgent(env: Env, me: Actor, body: Record<string, unknown>) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '人のセッションだけ');
  const handle = cleanHandle(body.handle);
  const name = cleanName(body.name);
  const color = cleanColor(body.color);
  const n = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM members WHERE owner_id = ?1 AND kind = 'ai' AND disabled_at IS NULL",
  )
    .bind(me.id)
    .first<{ c: number }>();
  if ((n?.c ?? 0) >= MAX_AGENTS) throw new HttpError(400, `AI は1人 ${MAX_AGENTS} 体まで`);
  const id = randomId('a_');
  // 自分のおやすみ中の AI が持っている呼び名・名前なら、どうすれば空くかを言う
  const resting = await env.DB.prepare(
    `SELECT name FROM members WHERE owner_id = ?1 AND kind = 'ai' AND disabled_at IS NOT NULL AND deleted_at IS NULL
        AND (handle = ?2 OR name_key = ?2 OR handle = ?3 OR name_key = ?3) LIMIT 1`,
  )
    .bind(me.id, handle, nameKey(name))
    .first<{ name: string }>();
  if (resting)
    throw new HttpError(409, `おやすみ中の「${resting.name}」が、その呼び名か名前を持ってる。せっていの「おやすみ中の AI」から削除すると使えるよ`);
  await assertNamesFree(env, id, handle, name);
  try {
    await env.DB.prepare(
      "INSERT INTO members (id, handle, name, name_key, kind, owner_id, color, created_at) VALUES (?1, ?2, ?3, ?4, 'ai', ?5, ?6, ?7)",
    )
      .bind(id, handle, name, nameKey(name), me.id, color, now())
      .run();
  } catch (e) {
    throw unique(e);
  }
  await audit(env, me.id, 'agent.create', id, handle);
  await notifyMembers(env);
  return { id };
}

export async function updateAgent(env: Env, me: Actor, id: string, body: Record<string, unknown>) {
  const a = await myAgent(env, me, id);
  const sets: string[] = [];
  const args: unknown[] = [];
  if (body.name !== undefined) {
    const name = cleanName(body.name);
    await assertNamesFree(env, a.id, null, name);
    sets.push(`name = ?${args.push(name)}`);
    sets.push(`name_key = ?${args.push(nameKey(name))}`);
  }
  if (body.color !== undefined) sets.push(`color = ?${args.push(cleanColor(body.color))}`);
  let policyNote: string | null = null;
  if (body.policy !== undefined) {
    const cur = await env.DB.prepare('SELECT policy FROM members WHERE id = ?1').bind(a.id).first<{ policy: string | null }>();
    const next = cleanPolicy(body.policy, readPolicy(cur?.policy));
    sets.push(`policy = ?${args.push(JSON.stringify(next))}`);
    policyNote = JSON.stringify(next);
  }
  if (!sets.length) throw new HttpError(400, '変えるものがない');
  if (policyNote) await audit(env, me.id, 'agent.policy', a.id, policyNote);
  try {
    await env.DB.prepare(`UPDATE members SET ${sets.join(', ')} WHERE id = ?${args.push(a.id)}`)
      .bind(...args)
      .run();
  } catch (e) {
    throw unique(e);
  }
  await notifyMembers(env);
}

// AI をおやすみにする: トークンを全部止めて、橋を切る。発言は残る
export async function disableAgent(env: Env, me: Actor, id: string) {
  const a = await myAgent(env, me, id);
  const t = now();
  await env.DB.batch([
    env.DB.prepare('UPDATE members SET disabled_at = ?1 WHERE id = ?2').bind(t, a.id),
    env.DB.prepare('UPDATE tokens SET revoked_at = ?1 WHERE member_id = ?2 AND revoked_at IS NULL').bind(t, a.id),
    env.DB.prepare(
      "UPDATE calls SET state = 'dismissed', finished_at = ?1 WHERE agent_id = ?2 AND state IN ('waiting','working')",
    ).bind(t, a.id),
  ]);
  await kick(env, [bridgeTag(a.id)]);
  await audit(env, me.id, 'agent.disable', a.id);
  await notifyMembers(env);
}

// おやすみ中の AI を起こす。トークンは止まったままなので、出しなおして橋や MCP をつなぎなおす
export async function enableAgent(env: Env, me: Actor, id: string) {
  const a = await myAgent(env, me, id);
  if (!a.disabled_at) throw new HttpError(400, 'この AI は起きてる');
  const n = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM members WHERE owner_id = ?1 AND kind = 'ai' AND disabled_at IS NULL",
  )
    .bind(me.id)
    .first<{ c: number }>();
  if ((n?.c ?? 0) >= MAX_AGENTS) throw new HttpError(400, `AI は1人 ${MAX_AGENTS} 体まで`);
  await env.DB.prepare('UPDATE members SET disabled_at = NULL WHERE id = ?1').bind(a.id).run();
  await audit(env, me.id, 'agent.enable', a.id);
  await notifyMembers(env);
}

// AI を削除する: おやすみと同じく止めたうえで、呼び名と名前を空ける（同じ @ で作り直せる）。
// 発言は「◯◯（削除済み）」の名前で残る。ワークスペース・部屋（DM 以外）・アイコンからは外す。元には戻せない
// （名前に「（」は使えないので、「（削除済み）」つきの名前が、ほかの人の名前とかぶることはない）
export async function deleteAgent(env: Env, me: Actor, id: string) {
  const a = await myAgent(env, me, id);
  const t = now();
  let name = '';
  for (let i = 1; ; i++) {
    name = `${a.name}（削除済み${i > 1 ? i : ''}）`;
    const hit = await env.DB.prepare('SELECT 1 FROM members WHERE name = ?1 OR name_key = ?2 LIMIT 1')
      .bind(name, nameKey(name))
      .first();
    if (!hit) break;
  }
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE members SET disabled_at = COALESCE(disabled_at, ?1), deleted_at = ?1, handle = ?2, name = ?3, name_key = ?4,
              avatar_at = NULL, policy = NULL WHERE id = ?5`,
    ).bind(t, `~${a.id}`, name, nameKey(name), a.id),
    env.DB.prepare('UPDATE tokens SET revoked_at = ?1 WHERE member_id = ?2 AND revoked_at IS NULL').bind(t, a.id),
    env.DB.prepare(
      "UPDATE calls SET state = 'dismissed', finished_at = ?1 WHERE agent_id = ?2 AND state IN ('waiting','working')",
    ).bind(t, a.id),
    env.DB.prepare("UPDATE permissions SET state = 'expired', decided_at = ?1 WHERE agent_id = ?2 AND state = 'pending'").bind(t, a.id),
    env.DB.prepare('DELETE FROM oauth_codes WHERE agent_id = ?1 AND used_at IS NULL').bind(a.id),
    env.DB.prepare('DELETE FROM avatars WHERE member_id = ?1').bind(a.id),
    env.DB.prepare('DELETE FROM workspace_members WHERE member_id = ?1').bind(a.id),
    env.DB.prepare(
      "DELETE FROM channel_members WHERE member_id = ?1 AND channel_id IN (SELECT id FROM channels WHERE kind <> 'dm')",
    ).bind(a.id),
  ]);
  await kick(env, [bridgeTag(a.id)]);
  await audit(env, me.id, 'agent.delete', a.id, `${a.handle} ${a.name}`);
  await notifyMembers(env);
}

// おやすみ中の自分の AI（せっていで「起こす」「削除する」を出す用）
export async function myRestingAgents(env: Env, me: Actor) {
  const { results } = await env.DB.prepare(
    `SELECT id, handle, name, color, avatar_at, disabled_at FROM members
      WHERE owner_id = ?1 AND kind = 'ai' AND disabled_at IS NOT NULL AND deleted_at IS NULL ORDER BY created_at, id`,
  )
    .bind(me.id)
    .all<{ id: string; handle: string; name: string; color: string | null; avatar_at: string | null; disabled_at: string }>();
  return results;
}

export async function myAgents(env: Env, me: Actor) {
  const { results } = await env.DB.prepare(
    `SELECT id, handle, name, color, avatar_at, last_seen_at, policy FROM members
      WHERE owner_id = ?1 AND kind = 'ai' AND disabled_at IS NULL ORDER BY created_at, id`,
  )
    .bind(me.id)
    .all<{ id: string; handle: string; name: string; color: string | null; avatar_at: string | null; last_seen_at: string | null; policy: string | null }>();
  const up = await online(env, results.map((a) => bridgeTag(a.id)));
  const tokens = results.length
    ? (
        await env.DB.prepare(
          `SELECT t.id, t.member_id, t.kind, t.label, t.token_prefix, t.created_at, t.last_used_at
             FROM tokens t JOIN members a ON a.id = t.member_id
            WHERE a.owner_id = ?1 AND t.revoked_at IS NULL ORDER BY t.id`,
        )
          .bind(me.id)
          .all<{ id: number; member_id: string; kind: string; label: string; token_prefix: string; created_at: string; last_used_at: string | null }>()
      ).results
    : [];
  return results.map((a) => ({
    ...a,
    policy: readPolicy(a.policy),
    bridge_online: (up[bridgeTag(a.id)] ?? 0) > 0,
    tokens: tokens.filter((t) => t.member_id === a.id).map(({ member_id, ...t }) => t),
  }));
}

// トークン本体は、この返事の1回しか出ない。D1 に入るのはハッシュだけ
export async function issueToken(env: Env, me: Actor, agentId: string, body: Record<string, unknown>) {
  const a = await myAgent(env, me, agentId);
  if (a.disabled_at) throw new HttpError(400, 'この AI はおやすみ中');
  const kind = body.kind === 'bridge' ? 'bridge' : body.kind === 'mcp' ? 'mcp' : null;
  if (!kind) throw new HttpError(400, 'kind は bridge か mcp');
  const label = (typeof body.label === 'string' ? body.label.trim().slice(0, 40) : '') || kind;
  const n = await env.DB.prepare('SELECT COUNT(*) AS c FROM tokens WHERE member_id = ?1 AND revoked_at IS NULL')
    .bind(a.id)
    .first<{ c: number }>();
  if ((n?.c ?? 0) >= MAX_TOKENS) throw new HttpError(400, `トークンは1体 ${MAX_TOKENS} 本まで。古いのを止めてね`);
  const token = PREFIX[kind] + randomToken();
  const row = await env.DB.prepare(
    `INSERT INTO tokens (member_id, kind, label, token_hash, token_prefix, created_by, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) RETURNING id`,
  )
    .bind(a.id, kind, label, await sha256Hex(token), token.slice(0, 8), me.id, now())
    .first<{ id: number }>();
  await audit(env, me.id, 'token.issue', a.id, `${kind}#${row!.id}`);
  return { id: row!.id, kind, label, token };
}

export async function revokeToken(env: Env, me: Actor, agentId: string, tokenId: number) {
  const a = await myAgent(env, me, agentId);
  const r = await env.DB.prepare(
    'UPDATE tokens SET revoked_at = ?1 WHERE id = ?2 AND member_id = ?3 AND revoked_at IS NULL RETURNING kind',
  )
    .bind(now(), tokenId, a.id)
    .first<{ kind: string }>();
  if (!r) throw new HttpError(404, 'そのトークンは見つからない');
  if (r.kind === 'bridge') await kick(env, [bridgeTag(a.id)]);
  await audit(env, me.id, 'token.revoke', a.id, `#${tokenId}`);
}

/* ---------------- 管理者 ---------------- */

// 人をおやすみにする: セッション・その人の AI のトークンを全部止める。発言は残る
export async function disableMember(env: Env, me: Actor, id: string) {
  if (me.role !== 'admin' || me.via !== 'session') throw new HttpError(403, '管理者だけ');
  if (id === me.id) throw new HttpError(400, '自分は止められない');
  const m = await env.DB.prepare("SELECT id FROM members WHERE id = ?1 AND kind = 'human' AND disabled_at IS NULL")
    .bind(id)
    .first<{ id: string }>();
  if (!m) throw new HttpError(404, 'その人は見つからない');
  // 最初の管理者（部屋を立てた人）は、ほかの管理者からは止められない
  const founder = await env.DB.prepare(
    "SELECT id FROM members WHERE kind = 'human' AND role = 'admin' ORDER BY created_at, rowid LIMIT 1",
  ).first<{ id: string }>();
  if (founder?.id === id) throw new HttpError(403, '部屋を立てた人は止められない');
  const t = now();
  const { results: agents } = await env.DB.prepare("SELECT id FROM members WHERE owner_id = ?1 AND kind = 'ai'")
    .bind(id)
    .all<{ id: string }>();
  await env.DB.batch([
    env.DB.prepare('UPDATE members SET disabled_at = ?1 WHERE (id = ?2 OR owner_id = ?2) AND disabled_at IS NULL').bind(t, id),
    env.DB.prepare('UPDATE sessions SET revoked_at = ?1 WHERE member_id = ?2 AND revoked_at IS NULL').bind(t, id),
    env.DB.prepare(
      'UPDATE tokens SET revoked_at = ?1 WHERE revoked_at IS NULL AND member_id IN (SELECT id FROM members WHERE owner_id = ?2)',
    ).bind(t, id),
    env.DB.prepare(
      `UPDATE calls SET state = 'dismissed', finished_at = ?1
        WHERE state IN ('waiting','working') AND agent_id IN (SELECT id FROM members WHERE owner_id = ?2)`,
    ).bind(t, id),
    // その人のログイン用リンクと、その人が出した招待（まだ使われていないもの）も止める
    env.DB.prepare(
      'UPDATE links SET revoked_at = ?1 WHERE (member_id = ?2 OR created_by = ?2) AND used_at IS NULL AND revoked_at IS NULL',
    ).bind(t, id),
  ]);
  await kick(env, [userTag(id), ...agents.map((a) => bridgeTag(a.id))]);
  await audit(env, me.id, 'member.disable', id);
  await notifyMembers(env);
}

/* ---------------- アイコン ---------------- */

function sniff(buf: Uint8Array): string | null {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf.length > 12 &&
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  )
    return 'image/webp';
  return null;
}

// 自分か、自分の AI のアイコンを入れる。画面の側で小さく（128px くらい）してから送る
export async function putAvatar(env: Env, me: Actor, id: string, request: Request) {
  if (me.via !== 'session') throw new HttpError(403, '人のセッションだけ');
  if (id !== me.id) await myAgent(env, me, id);
  const len = Number(request.headers.get('content-length') ?? '0');
  if (len > MAX_AVATAR) throw new HttpError(413, 'アイコンが大きすぎる');
  const buf = new Uint8Array(await request.arrayBuffer());
  if (!buf.length || buf.length > MAX_AVATAR) throw new HttpError(413, 'アイコンが大きすぎる');
  // 種類は、送られてきた名乗りではなく中身で決める
  const mime = sniff(buf);
  if (!mime || !AVATAR_MIME.has(mime)) throw new HttpError(400, 'PNG・JPEG・WebP の画像だけ');
  const t = now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO avatars (member_id, mime, data) VALUES (?1, ?2, ?3)
       ON CONFLICT(member_id) DO UPDATE SET mime = excluded.mime, data = excluded.data`,
    ).bind(id, mime, buf),
    env.DB.prepare('UPDATE members SET avatar_at = ?1 WHERE id = ?2').bind(t, id),
  ]);
  await notifyMembers(env);
  return { avatar_at: t };
}

export async function getAvatar(env: Env, me: Actor, id: string): Promise<Response> {
  if (!(await canSee(env, me.id, id))) return new Response('not found', { status: 404 });
  const row = await env.DB.prepare('SELECT mime, data FROM avatars WHERE member_id = ?1')
    .bind(id)
    .first<{ mime: string; data: ArrayBuffer | number[] }>();
  if (!row) return new Response('not found', { status: 404 });
  const data = row.data instanceof ArrayBuffer ? row.data : new Uint8Array(row.data);
  return new Response(data, {
    headers: {
      'content-type': AVATAR_MIME.has(row.mime) ? row.mime : 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      // ?v=<avatar_at> つきで呼ぶので、長く覚えていい。ログインした人だけに返すので private
      'cache-control': 'private, max-age=31536000, immutable',
    },
  });
}
