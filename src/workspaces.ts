// ワークスペース（Slack のように、入っている人がちがう場所）。
// アカウントは coven 全体で1つ。部屋・DM・招待は、どれか1つのワークスペースに属する。
// 「このワークスペースの人か」の確かめは、ここに集める。
import { audit } from './audit';
import { notify, notifyMembers, userTag } from './hub';
import type { Actor, Env } from './types';
import { HttpError } from './types';
import { now, randomId, str } from './util';

export interface WorkspaceRow {
  id: string;
  name: string;
  role: 'admin' | 'member';
}

const NAME_BAD = /[<>"'`\\\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}ㅤ]/u;
const MAX_WORKSPACES_PER_PERSON = 20;

export function cleanWorkspaceName(v: unknown): string {
  const s = str(v, 'ワークスペースの名前', { max: 32 }).normalize('NFKC').trim();
  if (!s || NAME_BAD.test(s)) throw new HttpError(400, 'ワークスペースの名前に、記号や見えない字は使えないよ');
  return s;
}

// このワークスペースの人なら、その行（自分の役割つき）を返す。違えば 404（あるかどうかも教えない）
export async function requireWorkspace(env: Env, workspaceId: unknown, memberId: string): Promise<WorkspaceRow> {
  if (typeof workspaceId !== 'string' || !workspaceId) throw new HttpError(400, 'workspace_id が要るよ');
  const row = await env.DB.prepare(
    `SELECT w.id, w.name, wm.role FROM workspaces w JOIN workspace_members wm ON wm.workspace_id = w.id
      WHERE w.id = ?1 AND wm.member_id = ?2 AND w.archived_at IS NULL`,
  )
    .bind(workspaceId, memberId)
    .first<WorkspaceRow>();
  if (!row) throw new HttpError(404, '見つからない');
  return row;
}

export async function requireWorkspaceAdmin(env: Env, workspaceId: unknown, me: Actor): Promise<WorkspaceRow> {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '人のセッションだけ');
  const ws = await requireWorkspace(env, workspaceId, me.id);
  if (ws.role !== 'admin') throw new HttpError(403, 'このワークスペースの管理者だけ');
  return ws;
}

// 2人が、同じワークスペースに入っているか
export async function inWorkspace(env: Env, workspaceId: string, memberId: string): Promise<boolean> {
  return !!(await env.DB.prepare('SELECT 1 FROM workspace_members WHERE workspace_id = ?1 AND member_id = ?2')
    .bind(workspaceId, memberId)
    .first());
}

// 自分が入っているワークスペース（未読の数つき）
export async function myWorkspaces(env: Env, me: Actor) {
  const { results } = await env.DB.prepare(
    `SELECT w.id, w.name, wm.role, w.created_at,
            (SELECT COUNT(*) FROM workspace_members x WHERE x.workspace_id = w.id) AS member_count
       FROM workspace_members wm JOIN workspaces w ON w.id = wm.workspace_id
      WHERE wm.member_id = ?1 AND w.archived_at IS NULL
      ORDER BY wm.joined_at, w.id`,
  )
    .bind(me.id)
    .all<{ id: string; name: string; role: 'admin' | 'member'; created_at: string; member_count: number }>();
  return results;
}

// ワークスペースの最初の公開の部屋（「ひろば」）
async function lobbyOf(env: Env, workspaceId: string): Promise<string | null> {
  const r = await env.DB.prepare(
    "SELECT id FROM channels WHERE workspace_id = ?1 AND kind = 'public' AND archived_at IS NULL ORDER BY created_at, id LIMIT 1",
  )
    .bind(workspaceId)
    .first<{ id: string }>();
  return r?.id ?? null;
}

// ワークスペースに人（か AI）を入れて、ひろばにも入れる。もう入っていれば何もしない
export async function addToWorkspace(
  env: Env,
  workspaceId: string,
  memberId: string,
  role: 'admin' | 'member',
  addedBy: string | null,
): Promise<void> {
  const t = now();
  await env.DB.prepare(
    'INSERT OR IGNORE INTO workspace_members (workspace_id, member_id, role, added_by, joined_at) VALUES (?1, ?2, ?3, ?4, ?5)',
  )
    .bind(workspaceId, memberId, role, addedBy, t)
    .run();
  const lobby = await lobbyOf(env, workspaceId);
  if (lobby) {
    await env.DB.prepare(
      'INSERT OR IGNORE INTO channel_members (channel_id, member_id, added_by, joined_at) VALUES (?1, ?2, ?3, ?4)',
    )
      .bind(lobby, memberId, addedBy ?? memberId, t)
      .run();
  }
}

// 最初の部屋の名前と説明。作った人の画面の言語（'en' なら英語）で付ける。あとから名前を変えても、そのまま
export function lobbyNames(lang: unknown): { name: string; topic: string } {
  return lang === 'en' ? { name: 'lobby', topic: 'The hall for everyone' } : { name: 'ひろば', topic: 'みんなの広間' };
}

// 新しいワークスペースを作る。作った人が管理者。最初の部屋「ひろば」（英語の画面からなら「lobby」）もいっしょに作る
export async function createWorkspaceFor(env: Env, ownerId: string, name: string, lang?: unknown): Promise<string> {
  const room = lobbyNames(lang);
  const id = randomId('w_');
  const lobby = randomId('c_');
  const t = now();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?1, ?2, ?3, ?4)').bind(id, name, ownerId, t),
    env.DB.prepare(
      "INSERT INTO workspace_members (workspace_id, member_id, role, added_by, joined_at) VALUES (?1, ?2, 'admin', ?2, ?3)",
    ).bind(id, ownerId, t),
    env.DB.prepare(
      "INSERT INTO channels (id, kind, name, topic, workspace_id, created_by, created_at) VALUES (?1, 'public', ?5, ?6, ?2, ?3, ?4)",
    ).bind(lobby, id, ownerId, t, room.name, room.topic),
    env.DB.prepare('INSERT INTO channel_members (channel_id, member_id, added_by, joined_at) VALUES (?1, ?2, ?2, ?3)').bind(
      lobby, ownerId, t,
    ),
  ]);
  return id;
}

// だれでも作れる
export async function createWorkspace(env: Env, me: Actor, body: Record<string, unknown>) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, 'ワークスペースを作れるのは人だけ');
  const name = cleanWorkspaceName(body.name);
  const n = await env.DB.prepare('SELECT COUNT(*) AS c FROM workspaces WHERE created_by = ?1 AND archived_at IS NULL')
    .bind(me.id)
    .first<{ c: number }>();
  if ((n?.c ?? 0) >= MAX_WORKSPACES_PER_PERSON) throw new HttpError(400, `ワークスペースは1人 ${MAX_WORKSPACES_PER_PERSON} 個まで`);
  const id = await createWorkspaceFor(env, me.id, name, body.lang);
  await audit(env, me.id, 'workspace.create', id, name);
  return { id };
}

export async function updateWorkspace(env: Env, me: Actor, workspaceId: string, body: Record<string, unknown>) {
  await requireWorkspaceAdmin(env, workspaceId, me);
  const name = cleanWorkspaceName(body.name);
  await env.DB.prepare('UPDATE workspaces SET name = ?1 WHERE id = ?2').bind(name, workspaceId).run();
  await audit(env, me.id, 'workspace.rename', workspaceId, name);
  await notify(env, await workspaceScreenTags(env, workspaceId), { type: 'channels' });
}

// ワークスペースのメンバー（画面のメンバー一覧用）
export async function workspaceMembers(env: Env, me: Actor, workspaceId: string) {
  await requireWorkspace(env, workspaceId, me.id);
  const { results } = await env.DB.prepare(
    `SELECT m.id, m.kind, m.owner_id, wm.role, wm.joined_at
       FROM workspace_members wm JOIN members m ON m.id = wm.member_id
      WHERE wm.workspace_id = ?1 AND m.disabled_at IS NULL ORDER BY wm.joined_at, m.id`,
  )
    .bind(workspaceId)
    .all();
  return results;
}

export async function workspaceScreenTags(env: Env, workspaceId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT m.id FROM workspace_members wm JOIN members m ON m.id = wm.member_id
      WHERE wm.workspace_id = ?1 AND m.kind = 'human' AND m.disabled_at IS NULL`,
  )
    .bind(workspaceId)
    .all<{ id: string }>();
  return results.map((r) => userTag(r.id));
}

// 自分の AI を、自分が入っているワークスペースに連れていく（AI を入れられるのは、その主だけ）
export async function addAgentToWorkspace(env: Env, me: Actor, workspaceId: string, body: Record<string, unknown>) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '人だけ');
  await requireWorkspace(env, workspaceId, me.id);
  const agentId = str(body.member_id, 'member_id', { max: 40 });
  const a = await env.DB.prepare("SELECT id, owner_id FROM members WHERE id = ?1 AND kind = 'ai' AND disabled_at IS NULL")
    .bind(agentId)
    .first<{ id: string; owner_id: string }>();
  if (!a || a.owner_id !== me.id) throw new HttpError(403, 'ワークスペースに連れていけるのは、自分の AI だけ（人は招待リンクで）');
  await addToWorkspace(env, workspaceId, a.id, 'member', me.id);
  await audit(env, me.id, 'workspace.add_agent', workspaceId, a.id);
  await notifyMembers(env);
  await notify(env, await workspaceScreenTags(env, workspaceId), { type: 'channels' });
}

// ワークスペースから出す。自分が出る／自分の AI を出す／管理者がほかの人を出す。
// 人が出ると、その人の AI もいっしょに出る。そのワークスペースの部屋からも全部出る
export async function removeWorkspaceMember(env: Env, me: Actor, workspaceId: string, targetId: string) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '人だけ');
  const ws = await requireWorkspace(env, workspaceId, me.id);
  const target = await env.DB.prepare(
    `SELECT m.id, m.kind, m.owner_id, wm.role FROM workspace_members wm JOIN members m ON m.id = wm.member_id
      WHERE wm.workspace_id = ?1 AND wm.member_id = ?2`,
  )
    .bind(workspaceId, targetId)
    .first<{ id: string; kind: 'human' | 'ai'; owner_id: string | null; role: 'admin' | 'member' }>();
  if (!target) throw new HttpError(404, '見つからない');
  const mine = target.id === me.id || (target.kind === 'ai' && target.owner_id === me.id);
  if (!mine && ws.role !== 'admin') throw new HttpError(403, 'ほかの人を出せるのは、このワークスペースの管理者だけ');
  // 管理者がいなくなるのは止める（ほかに人がいるとき）
  if (target.kind === 'human' && target.role === 'admin') {
    const others = await env.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM workspace_members wm JOIN members m ON m.id = wm.member_id
           WHERE wm.workspace_id = ?1 AND wm.role = 'admin' AND m.kind = 'human' AND m.disabled_at IS NULL AND m.id <> ?2) AS admins,
         (SELECT COUNT(*) FROM workspace_members wm JOIN members m ON m.id = wm.member_id
           WHERE wm.workspace_id = ?1 AND m.kind = 'human' AND m.disabled_at IS NULL AND m.id <> ?2) AS humans`,
    )
      .bind(workspaceId, target.id)
      .first<{ admins: number; humans: number }>();
    if ((others?.humans ?? 0) > 0 && (others?.admins ?? 0) === 0) {
      throw new HttpError(400, 'ほかに管理者がいないと出られない（だれかを管理者にしてからね）');
    }
  }
  const before = await workspaceScreenTags(env, workspaceId);
  const ids = target.kind === 'human' ? `SELECT ?2 UNION SELECT id FROM members WHERE owner_id = ?2` : 'SELECT ?2';
  const t = now();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE calls SET state = 'dismissed', finished_at = ?3
        WHERE state IN ('waiting','working') AND agent_id IN (${ids})
          AND channel_id IN (SELECT id FROM channels WHERE workspace_id = ?1)`,
    ).bind(workspaceId, target.id, t),
    env.DB.prepare(
      `DELETE FROM channel_members
        WHERE member_id IN (${ids}) AND channel_id IN (SELECT id FROM channels WHERE workspace_id = ?1)`,
    ).bind(workspaceId, target.id),
    env.DB.prepare(`DELETE FROM workspace_members WHERE workspace_id = ?1 AND member_id IN (${ids})`).bind(workspaceId, target.id),
    // その人が出していた、まだ使われていない招待も止める（出された管理者が、置いていった招待で戻ってこないように）
    env.DB.prepare(
      "UPDATE links SET revoked_at = ?3 WHERE workspace_id = ?1 AND created_by = ?2 AND kind = 'invite' AND used_at IS NULL AND revoked_at IS NULL",
    ).bind(workspaceId, target.id, t),
  ]);
  await audit(env, me.id, 'workspace.remove', workspaceId, target.id);
  await notifyMembers(env);
  await notify(env, [...before, userTag(target.id)], { type: 'channels' });
}

// 管理者にする・外す（このワークスペースの管理者だけ）
export async function setWorkspaceRole(env: Env, me: Actor, workspaceId: string, targetId: string, body: Record<string, unknown>) {
  await requireWorkspaceAdmin(env, workspaceId, me);
  const role = body.role === 'admin' ? 'admin' : body.role === 'member' ? 'member' : null;
  if (!role) throw new HttpError(400, "role は 'admin' か 'member'");
  if (targetId === me.id && role === 'member') {
    const n = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM workspace_members WHERE workspace_id = ?1 AND role = 'admin' AND member_id <> ?2",
    )
      .bind(workspaceId, me.id)
      .first<{ c: number }>();
    if (!n?.c) throw new HttpError(400, 'ほかに管理者がいないと、外れられない');
  }
  const r = await env.DB.prepare(
    `UPDATE workspace_members SET role = ?3 WHERE workspace_id = ?1 AND member_id = ?2
        AND member_id IN (SELECT id FROM members WHERE kind = 'human')`,
  )
    .bind(workspaceId, targetId, role)
    .run();
  if (!r.meta.changes) throw new HttpError(404, '見つからない');
  if (role === 'member') {
    // 管理者でなくなった人の、まだ使われていない招待は止める
    await env.DB.prepare(
      "UPDATE links SET revoked_at = ?3 WHERE workspace_id = ?1 AND created_by = ?2 AND kind = 'invite' AND used_at IS NULL AND revoked_at IS NULL",
    )
      .bind(workspaceId, targetId, now())
      .run();
  }
  await audit(env, me.id, 'workspace.role', workspaceId, `${targetId}:${role}`);
  await notifyMembers(env);
}
