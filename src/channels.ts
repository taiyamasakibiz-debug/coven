// 部屋（チャンネル・DM）と、だれが入っているか。
// 読む・書くの前に、かならず requireMember() で「この部屋の人か」を確かめる。
import { audit } from './audit';
import { notify, userTag } from './hub';
import type { Actor, Env } from './types';
import { HttpError } from './types';
import { now, optStr, randomId, str } from './util';
import { inWorkspace, requireWorkspace } from './workspaces';

export interface ChannelRow {
  id: string;
  kind: 'public' | 'private' | 'dm';
  name: string | null;
  topic: string | null;
  created_by: string;
  created_at: string;
  archived_at: string | null;
  workspace_id: string;
  rules: string | null;
  rules_updated_at: string | null;
  rules_updated_by: string | null;
}

// 部屋のルールの長さの上限（呼びかけのたびに前置きに入るので、長くしすぎない）
export const RULES_MAX = 2000;

const NAME_BAD = /[\s@#<>"'`\\/\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zs}\p{Zl}\p{Zp}\u3164]/u;

function cleanChannelName(v: unknown): string {
  const s = str(v, '部屋の名前', { max: 32 }).normalize('NFKC');
  if (NAME_BAD.test(s)) throw new HttpError(400, '部屋の名前に空白や # などの記号は使えないよ');
  return s;
}

// この部屋のメンバーなら、部屋の行を返す。違えば 404（あるかどうかも教えない）
export async function requireMember(env: Env, channelId: string, memberId: string): Promise<ChannelRow> {
  const row = await env.DB.prepare(
    `SELECT c.id, c.kind, c.name, c.topic, c.created_by, c.created_at, c.archived_at, c.workspace_id,
            c.rules, c.rules_updated_at, c.rules_updated_by
       FROM channels c JOIN channel_members cm ON cm.channel_id = c.id
       JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.member_id = cm.member_id
      WHERE c.id = ?1 AND cm.member_id = ?2`,
  )
    .bind(channelId, memberId)
    .first<ChannelRow>();
  if (!row) throw new HttpError(404, '見つからない');
  return row;
}

export async function channelMemberIds(env: Env, channelId: string): Promise<{ id: string; kind: 'human' | 'ai'; owner_id: string | null }[]> {
  const { results } = await env.DB.prepare(
    `SELECT m.id, m.kind, m.owner_id FROM channel_members cm JOIN members m ON m.id = cm.member_id
      WHERE cm.channel_id = ?1 AND m.disabled_at IS NULL`,
  )
    .bind(channelId)
    .all<{ id: string; kind: 'human' | 'ai'; owner_id: string | null }>();
  return results;
}

// 部屋の知らせを受ける人（人だけ。AI は橋か MCP で別に知る）
export async function screenTags(env: Env, channelId: string): Promise<string[]> {
  return (await channelMemberIds(env, channelId)).filter((m) => m.kind === 'human').map((m) => userTag(m.id));
}

// 自分が入っている部屋。未読の数と、自分あてのメンションの数つき
export async function myChannels(env: Env, me: Actor) {
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.workspace_id, c.kind, c.name, c.topic, c.created_by, cm.last_read_id,
            c.rules, c.rules_updated_at, c.rules_updated_by,
            (SELECT MAX(id) FROM messages WHERE channel_id = c.id) AS last_message_id,
            (SELECT COUNT(*) FROM messages x
              WHERE x.channel_id = c.id AND x.id > cm.last_read_id AND x.author_id <> ?1 AND x.deleted_at IS NULL) AS unread,
            (SELECT COUNT(*) FROM mentions mn JOIN messages x ON x.id = mn.message_id
              WHERE x.channel_id = c.id AND x.id > cm.last_read_id AND mn.member_id = ?1 AND x.deleted_at IS NULL) AS unread_mentions
       FROM channel_members cm JOIN channels c ON c.id = cm.channel_id
       JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.member_id = cm.member_id
      WHERE cm.member_id = ?1 AND c.archived_at IS NULL
      ORDER BY c.kind = 'dm', c.created_at, c.id`,
  )
    .bind(me.id)
    .all<{
      id: string;
      workspace_id: string;
      kind: 'public' | 'private' | 'dm';
      name: string | null;
      topic: string | null;
      created_by: string;
      rules: string | null;
      rules_updated_at: string | null;
      rules_updated_by: string | null;
      last_read_id: number;
      last_message_id: number | null;
      unread: number;
      unread_mentions: number;
    }>();
  if (!results.length) return [];
  // 自分が入っている部屋の顔ぶれ（D1 は1つの文に値を 100 個までしか渡せないので、部屋の id は渡さずに引く）
  const mem = await env.DB.prepare(
    `SELECT cm.channel_id, cm.member_id FROM channel_members cm
      WHERE cm.channel_id IN (SELECT channel_id FROM channel_members WHERE member_id = ?1)`,
  )
    .bind(me.id)
    .all<{ channel_id: string; member_id: string }>();
  const map = new Map<string, string[]>();
  for (const r of mem.results) map.set(r.channel_id, [...(map.get(r.channel_id) ?? []), r.member_id]);
  return results.map((c) => ({ ...c, member_ids: map.get(c.id) ?? [] }));
}

// まだ入っていない公開の部屋（人だけが見られる）
export async function browseChannels(env: Env, me: Actor) {
  if (me.kind !== 'human') throw new HttpError(403, '人だけ');
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.workspace_id, c.kind, c.name, c.topic,
            (SELECT COUNT(*) FROM channel_members WHERE channel_id = c.id) AS member_count
       FROM channels c
       JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.member_id = ?1
      WHERE c.kind = 'public' AND c.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM channel_members WHERE channel_id = c.id AND member_id = ?1)
      ORDER BY c.created_at, c.id`,
  )
    .bind(me.id)
    .all();
  return results;
}

export async function createChannel(env: Env, me: Actor, body: Record<string, unknown>) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '部屋を作れるのは人だけ');
  const ws = await requireWorkspace(env, body.workspace_id, me.id);
  const name = cleanChannelName(body.name);
  const kind = body.kind === 'private' ? 'private' : 'public';
  const topic = optStr(body.topic, '説明', 120);
  const id = randomId('c_');
  const t = now();
  try {
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO channels (id, kind, name, topic, workspace_id, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?7, ?5, ?6)',
      ).bind(id, kind, name, topic, me.id, t, ws.id),
      env.DB.prepare('INSERT INTO channel_members (channel_id, member_id, added_by, joined_at) VALUES (?1, ?2, ?2, ?3)').bind(
        id, me.id, t,
      ),
    ]);
  } catch (e) {
    if (String(e).includes('UNIQUE')) throw new HttpError(409, 'その名前の部屋は、もうある');
    throw e;
  }
  await audit(env, me.id, 'channel.create', id, `${kind}:${name}`);
  return { id };
}

export async function updateChannel(env: Env, me: Actor, channelId: string, body: Record<string, unknown>) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '人だけ');
  const ch = await requireMember(env, channelId, me.id);
  // DM は名前・説明は変えられない。部屋のルールは DM にも置ける（自分の AI との DM で決めごとをしたいとき）
  if (ch.kind === 'dm' && (body.name !== undefined || body.topic !== undefined)) throw new HttpError(400, 'DM は変えられない');
  const sets: string[] = [];
  const args: unknown[] = [];
  if (body.name !== undefined) sets.push(`name = ?${args.push(cleanChannelName(body.name))}`);
  if (body.topic !== undefined) sets.push(`topic = ?${args.push(optStr(body.topic, '説明', 120))}`);
  let rulesChanged = false;
  if (body.rules !== undefined) {
    const rules = cleanRules(body.rules);
    if (rules !== (ch.rules ?? null)) {
      rulesChanged = true;
      sets.push(`rules = ?${args.push(rules)}`);
      sets.push(`rules_updated_at = ?${args.push(now())}`);
      sets.push(`rules_updated_by = ?${args.push(me.id)}`);
    }
  }
  if (!sets.length) {
    if (body.rules !== undefined) return; // ルールが前と同じ
    throw new HttpError(400, '変えるものがない');
  }
  try {
    await env.DB.prepare(`UPDATE channels SET ${sets.join(', ')} WHERE id = ?${args.push(channelId)}`)
      .bind(...args)
      .run();
  } catch (e) {
    if (String(e).includes('UNIQUE')) throw new HttpError(409, 'その名前の部屋は、もうある');
    throw e;
  }
  if (rulesChanged) await audit(env, me.id, 'channel.rules', channelId, `${(body.rules as string | null)?.length ?? 0}字`);
  await notify(env, await screenTags(env, channelId), { type: 'channels' });
}

// 部屋のルール。空なら NULL（ルールなし）。改行はそのまま、行の区切りは \n にそろえる
function cleanRules(v: unknown): string | null {
  if (v === null) return null;
  if (typeof v !== 'string') throw new HttpError(400, '部屋のルールは文字で書いてね');
  const s = v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (!s) return null;
  if (s.length > RULES_MAX) throw new HttpError(400, `部屋のルールは ${RULES_MAX} 字までだよ`);
  return s;
}

// DM を開く（なければ作る）。相手は、同じワークスペースの人か、自分の AI。
// 別のワークスペースの人とは DM できない
// ほかの人の AI とは DM できない（AI がいる部屋には、かならず主もいる。主は自分の AI の話をぜんぶ見られる）
export async function openDm(env: Env, me: Actor, body: Record<string, unknown>) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, 'DM を開けるのは人だけ');
  const ws = await requireWorkspace(env, body.workspace_id, me.id);
  const otherId = str(body.member_id, 'member_id', { max: 40 });
  if (otherId === me.id) throw new HttpError(400, '自分との DM は作れない');
  const other = await env.DB.prepare('SELECT id, kind, owner_id FROM members WHERE id = ?1 AND disabled_at IS NULL')
    .bind(otherId)
    .first<{ id: string; kind: 'human' | 'ai'; owner_id: string | null }>();
  if (!other) throw new HttpError(404, 'その相手は見つからない');
  if (other.kind === 'ai' && other.owner_id !== me.id) {
    throw new HttpError(403, 'ほかの人の AI とは DM できない（同じ部屋で @ してね。受付箱に入るよ）');
  }
  if (!(await inWorkspace(env, ws.id, otherId))) throw new HttpError(404, 'その相手は、このワークスペースにいない');
  const key = `${ws.id}:${[me.id, otherId].sort().join(':')}`;
  const found = await env.DB.prepare('SELECT id FROM channels WHERE dm_key = ?1').bind(key).first<{ id: string }>();
  if (found) {
    // ワークスペースを出て戻ったあとも、同じ DM を2人で使えるように入れなおす
    const t0 = now();
    await env.DB.batch(
      [me.id, otherId].map((mid) =>
        env.DB.prepare(
          'INSERT OR IGNORE INTO channel_members (channel_id, member_id, added_by, joined_at) VALUES (?1, ?2, ?3, ?4)',
        ).bind(found.id, mid, me.id, t0),
      ),
    );
    return { id: found.id, created: false };
  }
  const id = randomId('c_');
  const t = now();
  try {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO channels (id, kind, dm_key, workspace_id, created_by, created_at) VALUES (?1, 'dm', ?2, ?5, ?3, ?4)",
      ).bind(id, key, me.id, t, ws.id),
      env.DB.prepare('INSERT INTO channel_members (channel_id, member_id, added_by, joined_at) VALUES (?1, ?2, ?2, ?3)').bind(
        id, me.id, t,
      ),
      env.DB.prepare('INSERT INTO channel_members (channel_id, member_id, added_by, joined_at) VALUES (?1, ?2, ?3, ?4)').bind(
        id, otherId, me.id, t,
      ),
    ]);
  } catch (e) {
    // 同時に開いたとき: 先にできたほうを返す
    const again = await env.DB.prepare('SELECT id FROM channels WHERE dm_key = ?1').bind(key).first<{ id: string }>();
    if (again) return { id: again.id, created: false };
    throw e;
  }
  await notify(env, [userTag(otherId)], { type: 'channels' });
  return { id, created: true };
}

export async function joinChannel(env: Env, me: Actor, channelId: string) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '人だけ');
  const ch = await env.DB.prepare(
    `SELECT c.id FROM channels c JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.member_id = ?2
      WHERE c.id = ?1 AND c.kind = 'public' AND c.archived_at IS NULL`,
  )
    .bind(channelId, me.id)
    .first<{ id: string }>();
  if (!ch) throw new HttpError(404, '見つからない');
  await env.DB.prepare(
    'INSERT OR IGNORE INTO channel_members (channel_id, member_id, added_by, joined_at) VALUES (?1, ?2, ?2, ?3)',
  )
    .bind(channelId, me.id, now())
    .run();
  await notify(env, await screenTags(env, channelId), { type: 'channels' });
}

// だれかを部屋に入れる。
// - 人を入れる: 部屋のメンバーならできる
// - AI を入れる: その AI の主だけ（人の AI を勝手に連れてこられない）
export async function addChannelMember(env: Env, me: Actor, channelId: string, body: Record<string, unknown>) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '人だけ');
  const ch = await requireMember(env, channelId, me.id);
  if (ch.kind === 'dm') throw new HttpError(400, 'DM には足せない');
  const targetId = str(body.member_id, 'member_id', { max: 40 });
  const target = await env.DB.prepare('SELECT id, kind, owner_id FROM members WHERE id = ?1 AND disabled_at IS NULL')
    .bind(targetId)
    .first<{ id: string; kind: 'human' | 'ai'; owner_id: string | null }>();
  if (!target) throw new HttpError(404, 'その相手は見つからない');
  if (target.kind === 'ai' && target.owner_id !== me.id) {
    throw new HttpError(403, 'AI を部屋に入れられるのは、その主だけ');
  }
  if (!(await inWorkspace(env, ch.workspace_id, targetId))) {
    if (target.kind === 'human') throw new HttpError(400, 'その人は、このワークスペースにいない（招待リンクで呼んでね）');
    // 自分の AI なら、このワークスペースにもいっしょに連れてくる（ひろばには勝手に入れない）
    await env.DB.prepare(
      "INSERT OR IGNORE INTO workspace_members (workspace_id, member_id, role, added_by, joined_at) VALUES (?1, ?2, 'member', ?3, ?4)",
    )
      .bind(ch.workspace_id, targetId, me.id, now())
      .run();
  }
  // 「入れる人（AI なら、その主）が、いまもこの部屋にいる」ことを、同じ1つの文の中で確かめる
  // （主が部屋から出されるのと同時に AI を入れて、AI だけ残る、を起こさない）
  const ins = await env.DB.prepare(
    `INSERT OR IGNORE INTO channel_members (channel_id, member_id, added_by, joined_at)
     SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM channel_members WHERE channel_id = ?1 AND member_id = ?3)
        AND EXISTS (SELECT 1 FROM workspace_members wm JOIN channels c ON c.workspace_id = wm.workspace_id
                     WHERE c.id = ?1 AND wm.member_id = ?2)`,
  )
    .bind(channelId, targetId, me.id, now())
    .run();
  if (!ins.meta.changes) {
    const still = await env.DB.prepare('SELECT 1 FROM channel_members WHERE channel_id = ?1 AND member_id = ?2')
      .bind(channelId, me.id)
      .first();
    if (!still) throw new HttpError(404, '見つからない');
  }
  await audit(env, me.id, 'channel.add', channelId, targetId);
  await notify(env, [...(await screenTags(env, channelId)), userTag(targetId)], { type: 'channels' });
}

// 部屋から出す。自分が出る／自分の AI を出す／部屋を作った人か管理者が、ほかの人を出す
export async function removeChannelMember(env: Env, me: Actor, channelId: string, targetId: string) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '人だけ');
  const ch = await requireMember(env, channelId, me.id);
  if (ch.kind === 'dm') throw new HttpError(400, 'DM からは出られない');
  const target = await env.DB.prepare('SELECT id, kind, owner_id FROM members WHERE id = ?1')
    .bind(targetId)
    .first<{ id: string; kind: 'human' | 'ai'; owner_id: string | null }>();
  if (!target) throw new HttpError(404, 'その相手は見つからない');
  const mine = target.id === me.id || (target.kind === 'ai' && target.owner_id === me.id);
  const wsAdmin = (await requireWorkspace(env, ch.workspace_id, me.id)).role === 'admin';
  if (!mine && ch.created_by !== me.id && !wsAdmin) {
    throw new HttpError(403, 'ほかの人を出せるのは、部屋を作った人か管理者だけ');
  }
  const before = await screenTags(env, channelId);
  const t = now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM channel_members WHERE channel_id = ?1 AND member_id = ?2').bind(channelId, targetId),
    // 出た AI あての、まだ始まっていない呼びかけは下げる
    env.DB.prepare(
      "UPDATE calls SET state = 'dismissed', finished_at = ?3 WHERE channel_id = ?1 AND agent_id = ?2 AND state = 'waiting'",
    ).bind(channelId, targetId, t),
    // 人が出たら、その人の AI も一緒に出る（主がいない部屋に AI だけ残さない）
    ...(target.kind === 'human'
      ? [
          env.DB.prepare(
            `UPDATE calls SET state = 'dismissed', finished_at = ?3
              WHERE channel_id = ?1 AND state = 'waiting' AND agent_id IN (SELECT id FROM members WHERE owner_id = ?2)`,
          ).bind(channelId, targetId, t),
          env.DB.prepare(
            'DELETE FROM channel_members WHERE channel_id = ?1 AND member_id IN (SELECT id FROM members WHERE owner_id = ?2)',
          ).bind(channelId, targetId),
        ]
      : []),
  ]);
  await audit(env, me.id, 'channel.remove', channelId, targetId);
  await notify(env, [...before, userTag(targetId)], { type: 'channels' });
}

export async function markRead(env: Env, me: Actor, channelId: string, body: Record<string, unknown>) {
  await requireMember(env, channelId, me.id);
  const n = Number(body.last_read_id);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, 'last_read_id が要るよ');
  // 部屋にある発言より先へは進めない。戻すこともしない
  await env.DB.prepare(
    `UPDATE channel_members
        SET last_read_id = MAX(last_read_id, MIN(?3, COALESCE((SELECT MAX(id) FROM messages WHERE channel_id = ?1), 0)))
      WHERE channel_id = ?1 AND member_id = ?2`,
  )
    .bind(channelId, me.id, n)
    .run();
}
