// 呼びかけ（calls）と許可カード（permissions）。
//
// 橋の入口（各自の PC から bridge トークンで来る）
//   GET  /agent/me                     自分（AI）と主
//   GET  /agent/calls                  いま受けていい呼びかけ（主からのもの・主が「答えさせる」を押したもの）
//   POST /agent/calls/:id/claim        受ける（もう受けられていたら 409）。直前の流れと顔ぶれも返す
//   POST /agent/calls/:id/status       「考え中」などの印を画面に出す（{ text }、null で消す）
//   POST /agent/calls/:id/permission   許可カードを主の画面に出す（{ title, kind, detail }）→ { id }
//   GET  /agent/permissions/:id        カードの答え（pending / allowed / denied / expired）
//   POST /agent/calls/:id/reply        返事を投稿して終わりにする（{ body, failed? }）
//   GET  /agent/ws                     WebSocket（{ type: 'call' } と { type: 'permission' } が届く）
//
// 主の画面（セッション）
//   GET  /api/inbox                    自分の AI の受付箱
//   POST /api/calls/:id/approve        「答えさせる」（読むだけで答える。書く・コマンドは通らない）
//   POST /api/calls/:id/dismiss        下げる
//   GET  /api/permissions              自分が決める許可カード
//   POST /api/permissions/:id          { decision: 'allow' | 'deny' }
import { toolsForClaim } from './tools';
import { audit } from './audit';
import { kindOf, readPolicy } from './policy';
import { requireMember, screenTags } from './channels';
import { aiAttachment, type AiAttachment } from './files';
import { bridgeTag, connect, notify, userTag } from './hub';
import { listMembers } from './members';
import { afterPost, contextBefore, MAX_BODY, postMessage } from './messages';
import type { Actor, Env } from './types';
import { HttpError } from './types';
import { json, now, readJson } from './util';

// 受けたまま止まった呼びかけ（橋が落ちたなど）は、この時間で受け直せる。
// 動いている橋は、60 秒ごとに status を送る（そのたびに claimed_at を進めるので、動いている最中は受け直されない）
const STALE_MS = 4 * 60 * 1000;
// 許可カードは、この時間だれも押さなければ「断った」あつかい
const PERMISSION_MS = 10 * 60 * 1000;
const MAX_STATUS = 80;
const MAX_PENDING_PER_CALL = 3;
const MAX_CARDS_PER_CALL = 40;
const MAX_AUTO_PER_CALL = 300;

interface CallRow {
  id: number;
  message_id: number;
  channel_id: string;
  agent_id: string;
  caller_id: string;
  from_owner: number;
  mode: 'run' | 'inbox';
  state: string;
  prompt_body: string;
  approved_by: string | null;
  claimed_via: string | null;
  claimed_at: string | null;
  created_at: string;
}

const CALL_COLS =
  'id, message_id, channel_id, agent_id, caller_id, from_owner, mode, state, prompt_body, approved_by, claimed_via, claimed_at, created_at';
const staleBefore = () => new Date(Date.now() - STALE_MS).toISOString();

// 橋が受けていい呼びかけ: 主からのもの（run）か、主が OK した受付箱のもの
const BRIDGE_OK = `(mode = 'run' OR (mode = 'inbox' AND approved_by IS NOT NULL))`;

// 書く・コマンドの許可を「聞いてもいい」呼びかけは、主が自分で呼んだものだけ
const canAct = (c: { mode: string; from_owner: number }) => c.mode === 'run' && c.from_owner === 1;

function callOut(c: CallRow) {
  return {
    id: c.id,
    message_id: c.message_id,
    channel_id: c.channel_id,
    agent_id: c.agent_id,
    caller_id: c.caller_id,
    from_owner: c.from_owner === 1,
    mode: c.mode,
    approved: !!c.approved_by,
    can_act: canAct(c),
    state: c.state,
    created_at: c.created_at,
  };
}

async function notifyCallChange(env: Env, c: { channel_id: string; message_id: number }) {
  await notify(env, await screenTags(env, c.channel_id), {
    type: 'calls',
    channel_id: c.channel_id,
    message_id: c.message_id,
  });
}

// 「考え中」の印。細かい中身（読んでいるファイルの名前など）は主だけに見せる。
// 部屋のほかの人には「考え中」とだけ出す（主の PC の中身を、部屋にもらさない）
const GENERIC_STATUS = '考え中';

async function notifyStatus(
  env: Env,
  c: { id: number; channel_id: string; agent_id: string },
  ownerId: string,
  text: string | null,
) {
  const base = { type: 'status' as const, channel_id: c.channel_id, agent_id: c.agent_id, call_id: c.id };
  const others = (await screenTags(env, c.channel_id)).filter((tag) => tag !== userTag(ownerId));
  await notify(env, [userTag(ownerId)], { ...base, text });
  await notify(env, others, { ...base, text: text == null ? null : GENERIC_STATUS });
}

/* ---------------- 橋の入口 ---------------- */

export async function handleAgent(request: Request, env: Env, me: Actor, url: URL): Promise<Response> {
  if (me.kind !== 'ai' || me.via !== 'bridge' || !me.owner_id) throw new HttpError(403, '橋の入口は、AI の橋用トークンだけ');
  const path = url.pathname;

  if (path === '/agent/ws') {
    if (request.headers.get('Upgrade') !== 'websocket') throw new HttpError(426, 'websocket で来てね');
    return connect(env, request, bridgeTag(me.id));
  }

  if (path === '/agent/me' && request.method === 'GET') {
    const owner = await env.DB.prepare('SELECT id, handle, name FROM members WHERE id = ?1')
      .bind(me.owner_id)
      .first<{ id: string; handle: string; name: string }>();
    const row = await env.DB.prepare('SELECT policy FROM members WHERE id = ?1').bind(me.id).first<{ policy: string | null }>();
    return json({ id: me.id, handle: me.handle, name: me.name, owner, policy: readPolicy(row?.policy) });
  }

  if (path === '/agent/calls' && request.method === 'GET') {
    // ?inbox=0 … 主からのもの（run）だけ。受付箱から来たものを受けない橋（COVEN_INBOX=off）用
    const onlyRun = url.searchParams.get('inbox') === '0';
    const { results } = await env.DB.prepare(
      `SELECT ${CALL_COLS} FROM calls
        WHERE agent_id = ?1 AND ${onlyRun ? "mode = 'run'" : BRIDGE_OK}
          AND (state = 'waiting' OR (state = 'working' AND claimed_at < ?2))
        ORDER BY id LIMIT 20`,
    )
      .bind(me.id, staleBefore())
      .all<CallRow>();
    return json({ calls: results.map(callOut) });
  }

  const pm = /^\/agent\/permissions\/(\d+)$/.exec(path);
  if (pm && request.method === 'GET') {
    return json(await permissionState(env, me, Number(pm[1])));
  }

  // 橋が、待つのをやめたカードを取り下げる（主の画面に残って、押しても何も起きないカードを作らない）
  const pc = /^\/agent\/permissions\/(\d+)\/cancel$/.exec(path);
  if (pc && request.method === 'POST') {
    const pid = Number(pc[1]);
    const row = await env.DB.prepare(
      "UPDATE permissions SET state = 'expired', decided_at = ?1 WHERE id = ?2 AND agent_id = ?3 AND state = 'pending' RETURNING id",
    )
      .bind(now(), pid, me.id)
      .first<{ id: number }>();
    if (row) await notify(env, [userTag(me.owner_id)], { type: 'permission', id: pid, state: 'expired' });
    return json(await permissionState(env, me, pid));
  }

  // 呼びかけについてきた添付の中身（画像は base64・小さい文字のファイルは文字）。受けている最中の呼びかけだけ
  const ma = /^\/agent\/calls\/(\d+)\/attachments$/.exec(path);
  if (ma && request.method === 'GET') {
    const call = await env.DB.prepare(
      "SELECT channel_id, message_id FROM calls WHERE id = ?1 AND agent_id = ?2 AND state = 'working' AND claimed_via = 'bridge'",
    )
      .bind(Number(ma[1]), me.id)
      .first<{ channel_id: string; message_id: number }>();
    if (!call) throw new HttpError(404, '見つからない');
    await requireMember(env, call.channel_id, me.id);
    const { results } = await env.DB.prepare(
      `SELECT f.id, f.name, f.kind, f.mime, f.size FROM attachments f
         JOIN messages m ON m.id = f.message_id AND m.deleted_at IS NULL
        WHERE f.message_id = ?1 AND f.deleted_at IS NULL ORDER BY f.created_at, f.id`,
    )
      .bind(call.message_id)
      .all<{ id: string; name: string; kind: string; mime: string; size: number }>();
    // 1回に渡すのは、画像 5 枚・合わせて 12MB まで（橋とエージェントの間が重くならないように）
    const out: AiAttachment[] = [];
    let images = 0;
    let bytes = 0;
    for (const row of results) {
      if (row.kind === 'image' && (images >= 5 || bytes + row.size > 12_000_000)) {
        out.push({ id: row.id, name: row.name, kind: row.kind, size: row.size, type: 'none', reason: '1回に渡せる画像の数・大きさを超えた' });
        continue;
      }
      const a = await aiAttachment(env, row);
      if (a.type === 'image') {
        images++;
        bytes += row.size;
      }
      out.push(a);
    }
    return json({ attachments: out });
  }

  const m = /^\/agent\/calls\/(\d+)\/(claim|status|permission|reply)$/.exec(path);
  if (!m || request.method !== 'POST') throw new HttpError(404, 'not found');
  const id = Number(m[1]);
  const action = m[2];
  const t = now();

  if (action === 'claim') {
    const claimed = await env.DB.prepare(
      `UPDATE calls SET state = 'working', claimed_via = 'bridge', claimed_at = ?1, status_text = NULL
        WHERE id = ?2 AND agent_id = ?3 AND ${BRIDGE_OK}
          AND (state = 'waiting' OR (state = 'working' AND claimed_at < ?4))
        RETURNING ${CALL_COLS}`,
    )
      .bind(t, id, me.id, staleBefore())
      .first<CallRow>();
    if (!claimed) throw new HttpError(409, 'もう受けられてるか、終わってる');
    // 部屋から出されていたら、もう読めない
    const channel = await requireMember(env, claimed.channel_id, me.id).catch(() => null);
    if (!channel) {
      await env.DB.prepare("UPDATE calls SET state = 'dismissed', finished_at = ?1 WHERE id = ?2").bind(t, id).run();
      throw new HttpError(409, 'この部屋には、もういない');
    }
    const msg = await env.DB.prepare('SELECT thread_root, created_at, reply_to FROM messages WHERE id = ?1')
      .bind(claimed.message_id)
      .first<{ thread_root: number | null; created_at: string; reply_to: number | null }>();
    // 引用元（返事している発言）。直前の流れに入っていない古い発言でも、くろに見えるように渡す。
    // 主からの呼びかけだけ（受付箱から来たものには、主が見た発言しか渡さない）。3段までたどる
    const quoted: { id: number; author_id: string; body: string; created_at: string; reply_to: number | null }[] = [];
    if (canAct(claimed)) {
      let next = msg?.reply_to ?? null;
      while (next != null && quoted.length < 3) {
        const q = await env.DB.prepare(
          'SELECT id, author_id, body, created_at, reply_to FROM messages WHERE id = ?1 AND channel_id = ?2 AND deleted_at IS NULL',
        )
          .bind(next, claimed.channel_id)
          .first<{ id: number; author_id: string; body: string; created_at: string; reply_to: number | null }>();
        if (!q) break;
        quoted.push(q);
        next = q.reply_to;
      }
    }
    // 部屋の流れを渡すのは、主からの呼びかけだけ。
    // 受付箱から来たものは、主が受付箱で見た「その発言」だけを渡す（主が見ていない文を、あとから混ぜさせない）
    const [context, members] = await Promise.all([
      canAct(claimed)
        ? contextBefore(env, claimed.channel_id, claimed.message_id, msg?.thread_root ?? null, 20)
        : Promise.resolve([]),
      listMembers(env, me.id).then((all) => all.filter((x) => x.workspace_ids.includes(channel.workspace_id))),
    ]);
    await notifyCallChange(env, claimed);
    // 受付箱から来たものを橋が受けた → 主の受付箱の見た目も変わる
    if (claimed.mode === 'inbox') await notify(env, [userTag(me.owner_id)], { type: 'inbox' });
    return json({
      call: callOut(claimed),
      // 頼まれた中身は、呼んだ時点の写し（あとで発言が書きかえられても変わらない）
      message: {
        id: claimed.message_id,
        author_id: claimed.caller_id,
        body: claimed.prompt_body,
        created_at: msg?.created_at ?? claimed.created_at,
        thread_root: msg?.thread_root ?? null,
        reply_to: msg?.reply_to ?? null,
        // 添付は目録だけ。中身は橋が /agent/calls/:id/attachments で取りに来る
        attachments: (
          await env.DB.prepare(
            'SELECT id, name, kind, mime, size FROM attachments WHERE message_id = ?1 AND deleted_at IS NULL ORDER BY created_at, id',
          )
            .bind(claimed.message_id)
            .all<{ id: string; name: string; kind: string; mime: string; size: number }>()
        ).results,
      },
      // 引用元（近いものから順に。主からの呼びかけだけ）
      quoted,
      channel: {
        id: channel.id,
        kind: channel.kind,
        name: channel.name,
        workspace_id: channel.workspace_id,
        // 部屋のルール。橋は呼びかけのたびに、これを前置きに入れる（受付箱から来たものにも）
        rules: channel.rules ?? null,
        rules_updated_at: channel.rules_updated_at ?? null,
        rules_updated_by: channel.rules_updated_by ?? null,
        workspace_name:
          (await env.DB.prepare('SELECT name FROM workspaces WHERE id = ?1').bind(channel.workspace_id).first<{ name: string }>())?.name ?? null,
      },
      context,
      members: members.filter((x) => !x.disabled).map((x) => ({ id: x.id, handle: x.handle, name: x.name, kind: x.kind, owner_id: x.owner_id })),
      owner_id: me.owner_id,
      // この部屋で橋が渡していい道具（主からの呼びかけ＝can_act だけ。受付箱には渡さない）
      tools: canAct(claimed) ? { mcp: await toolsForClaim(env, channel.workspace_id, channel.id) } : {},
    });
  }

  const call = await env.DB.prepare(`SELECT ${CALL_COLS} FROM calls WHERE id = ?1 AND agent_id = ?2`)
    .bind(id, me.id)
    .first<CallRow>();
  if (!call) throw new HttpError(404, 'not found');
  if (call.state !== 'working' || call.claimed_via !== 'bridge') throw new HttpError(409, 'この呼びかけは受けてない');
  const body = await readJson(request);

  if (action === 'status') {
    const text = typeof body.text === 'string' && body.text.trim() ? body.text.trim().slice(0, MAX_STATUS) : null;
    await env.DB.prepare('UPDATE calls SET status_text = ?1, claimed_at = ?2 WHERE id = ?3').bind(text, t, id).run();
    await notifyStatus(env, call, me.owner_id, text);
    return json({ ok: true });
  }

  if (action === 'permission') {
    // 門の2つめ: 許可カードを出せるのは、主が自分で呼んだ呼びかけ。
    // 受付箱から来たもの（主が「答えさせる」を押しただけ）では、カードそのものを作らない。
    // 例外: この AI の橋が「委任状で認めた」（delegated: true）と言ってきた、主が答えさせると決めた受付箱の呼びかけ。
    //   橋の確かめを信じる形（サーバーは委任状を見ない）。そのぶん、カードには印を付けて、まかせる設定でも飛ばさない
    const delegated = !canAct(call) && call.mode === 'inbox' && body.delegated === true;
    if (!canAct(call) && !delegated) throw new HttpError(403, 'この呼びかけでは、書く・動かすの許可は聞けない（読むだけ）');
    let title = typeof body.title === 'string' ? body.title.trim().slice(0, 200) : '';
    if (!title) throw new HttpError(400, 'title が要るよ');
    const kind = typeof body.kind === 'string' ? body.kind.slice(0, 40) : null;
    let detail = typeof body.detail === 'string' ? body.detail.slice(0, 4000) : null;
    if (delegated) {
      // 印の名前は、橋の言い分ではなく、サーバーが覚えている「呼んだ人」から作る
      const who = await env.DB.prepare('SELECT name FROM members WHERE id = ?1').bind(call.caller_id).first<{ name: string }>();
      const name = (who?.name ?? call.caller_id).replace(/[\r\n\u2028\u2029]+/g, ' ').slice(0, 40);
      const mark = `【委任・${name}】`;
      title = (mark + title).slice(0, 200);
      detail = `委任で来た呼びかけ（呼んだ人: ${name}。主の指示ではない）\n` + (detail ?? '');
      detail = detail.slice(0, 4000);
    }

    // 主が決めた「できること」の設定を見る。allow / deny なら、カードを出さずにその場で決める（記録は残す）
    const pol = await env.DB.prepare('SELECT policy FROM members WHERE id = ?1').bind(me.id).first<{ policy: string | null }>();
    const policyRule = readPolicy(pol?.policy)[kindOf(kind)];
    // 委任の呼びかけは、「まかせる」設定でもカードを飛ばさない（かならず主が押す）。「しない」はそのまま断る
    const rule = delegated && policyRule === 'allow' ? 'ask' : policyRule;
    if (rule !== 'ask') {
      const auto = await env.DB.prepare(
        "SELECT COUNT(*) AS c FROM permissions WHERE call_id = ?1 AND by_policy = 1",
      )
        .bind(id)
        .first<{ c: number }>();
      if ((auto?.c ?? 0) >= MAX_AUTO_PER_CALL) throw new HttpError(429, '1回の呼びかけで使う道具が多すぎる');
      const state = rule === 'allow' ? 'allowed' : 'denied';
      const row = await env.DB.prepare(
        `INSERT INTO permissions (call_id, agent_id, owner_id, title, tool_kind, detail, state, by_policy, created_at, decided_at, delegated)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?8, ?9) RETURNING id`,
      )
        .bind(id, me.id, me.owner_id, title, kind, detail, state, t, delegated ? 1 : 0)
        .first<{ id: number }>();
      await audit(env, me.id, `permission.policy_${state}`, String(row!.id), `${kindOf(kind)}: ${title}`);
      return json({ id: row!.id, state, by_policy: true }, 201);
    }

    const counts = await env.DB.prepare(
      "SELECT COUNT(*) AS total, SUM(state = 'pending') AS pending FROM permissions WHERE call_id = ?1 AND by_policy = 0",
    )
      .bind(id)
      .first<{ total: number; pending: number | null }>();
    if ((counts?.pending ?? 0) >= MAX_PENDING_PER_CALL || (counts?.total ?? 0) >= MAX_CARDS_PER_CALL) {
      throw new HttpError(429, '許可カードが多すぎる');
    }
    const row = await env.DB.prepare(
      `INSERT INTO permissions (call_id, agent_id, owner_id, title, tool_kind, detail, created_at, delegated)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) RETURNING id`,
    )
      .bind(id, me.id, me.owner_id, title, kind, detail, t, delegated ? 1 : 0)
      .first<{ id: number }>();
    await audit(env, me.id, 'permission.ask', String(row!.id), title);
    await notify(env, [userTag(me.owner_id)], { type: 'permission', id: row!.id, state: 'pending' });
    return json({ id: row!.id, state: 'pending', expires_at: new Date(Date.now() + PERMISSION_MS).toISOString() }, 201);
  }

  // reply
  if (typeof body.body !== 'string') throw new HttpError(400, 'body が要るよ');
  let text = body.body.trim();
  if (!text) throw new HttpError(400, 'body が空だよ');
  if (text.length > MAX_BODY) text = text.slice(0, MAX_BODY - 20) + '\n…（長いので切った）';
  const failed = body.failed === true;
  const r = await postMessage(env, me, call.channel_id, { body: text, reply_to: call.message_id });
  await env.DB.batch([
    env.DB.prepare('UPDATE calls SET state = ?1, reply_id = ?2, status_text = NULL, finished_at = ?3 WHERE id = ?4').bind(
      failed ? 'failed' : 'done', r.message.id, t, id,
    ),
    // 押されないまま残ったカードは閉じる
    env.DB.prepare("UPDATE permissions SET state = 'expired', decided_at = ?1 WHERE call_id = ?2 AND state = 'pending'").bind(t, id),
  ]);
  await notifyStatus(env, call, me.owner_id, null);
  await notify(env, [userTag(me.owner_id)], { type: 'permission', id: 0, state: 'closed' });
  await afterPost(env, r);
  await notifyCallChange(env, call);
  if (call.mode === 'inbox') await notify(env, [userTag(me.owner_id)], { type: 'inbox' });
  return json(r.message, 201);
}

async function permissionState(env: Env, me: Actor, id: number) {
  const p = await env.DB.prepare(
    `SELECT p.id, p.state, p.created_at, c.state AS call_state
       FROM permissions p JOIN calls c ON c.id = p.call_id WHERE p.id = ?1 AND p.agent_id = ?2`,
  )
    .bind(id, me.id)
    .first<{ id: number; state: string; created_at: string; call_state: string }>();
  if (!p) throw new HttpError(404, 'not found');
  // 主が「許可」と「止める」をほぼ同時に押したとき: 呼びかけがもう動いていなければ、許可は通さない
  if (p.state === 'allowed' && p.call_state !== 'working') return { id, state: 'denied' };
  if (p.state === 'pending' && Date.now() - Date.parse(p.created_at) > PERMISSION_MS) {
    await env.DB.prepare("UPDATE permissions SET state = 'expired', decided_at = ?1 WHERE id = ?2 AND state = 'pending'")
      .bind(now(), id)
      .run();
    if (me.owner_id) await notify(env, [userTag(me.owner_id)], { type: 'permission', id, state: 'expired' });
    return { id, state: 'expired' };
  }
  return { id, state: p.state };
}

/* ---------------- 主の画面 ---------------- */

function human(me: Actor) {
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '人のセッションだけ');
}

// 自分の AI の受付箱。待っているものと、最近すんだもの
export async function listInbox(env: Env, me: Actor) {
  human(me);
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.message_id, c.channel_id, c.agent_id, c.caller_id, c.from_owner, c.mode, c.state,
            c.prompt_body, c.approved_by, c.reply_id, c.created_at, c.finished_at
       FROM calls c JOIN members a ON a.id = c.agent_id
       JOIN channels ch ON ch.id = c.channel_id
       JOIN channel_members mine ON mine.channel_id = c.channel_id AND mine.member_id = ?1
       JOIN workspace_members mw ON mw.workspace_id = ch.workspace_id AND mw.member_id = ?1
      WHERE a.owner_id = ?1 AND c.mode = 'inbox'
        AND (c.state IN ('waiting','working') OR c.created_at > ?2)
      ORDER BY c.state IN ('waiting','working') DESC, c.id DESC LIMIT 60`,
  )
    .bind(me.id, new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString())
    .all<{
      id: number; message_id: number; channel_id: string; agent_id: string; caller_id: string; from_owner: number;
      mode: string; state: string; prompt_body: string; approved_by: string | null; reply_id: number | null;
      created_at: string; finished_at: string | null;
    }>();
  return results.map((c) => ({
    id: c.id,
    message_id: c.message_id,
    channel_id: c.channel_id,
    agent_id: c.agent_id,
    caller_id: c.caller_id,
    state: c.state,
    approved: !!c.approved_by,
    body: c.prompt_body,
    reply_id: c.reply_id,
    created_at: c.created_at,
    finished_at: c.finished_at,
  }));
}

async function myInboxCall(env: Env, me: Actor, id: number) {
  human(me);
  const c = await env.DB.prepare(
    `SELECT c.id, c.message_id, c.channel_id, c.agent_id, c.mode, c.state, c.approved_by
       FROM calls c JOIN members a ON a.id = c.agent_id WHERE c.id = ?1 AND a.owner_id = ?2`,
  )
    .bind(id, me.id)
    .first<{ id: number; message_id: number; channel_id: string; agent_id: string; mode: string; state: string; approved_by: string | null }>();
  if (!c) throw new HttpError(404, 'その呼びかけは見つからない');
  return c;
}

// 「答えさせる」: 主が、受付箱の1つを自分の橋に回す。答えるのは「読むだけ」で、書く・コマンドは通らない
export async function approveCall(env: Env, me: Actor, id: number) {
  const c = await myInboxCall(env, me, id);
  const r = await env.DB.prepare(
    "UPDATE calls SET approved_by = ?1, approved_at = ?2 WHERE id = ?3 AND mode = 'inbox' AND state = 'waiting' AND approved_by IS NULL",
  )
    .bind(me.id, now(), id)
    .run();
  if (!r.meta.changes) throw new HttpError(409, 'もう進んでるか、終わってる');
  await audit(env, me.id, 'call.approve', String(id), c.agent_id);
  await notify(env, [bridgeTag(c.agent_id)], { type: 'call', id });
  await notify(env, [userTag(me.id)], { type: 'inbox' });
  await notifyCallChange(env, c);
}

// 下げる。自分の AI あてなら、主からの呼びかけ（run）も止められる
export async function dismissCall(env: Env, me: Actor, id: number) {
  const c = await myInboxCall(env, me, id);
  const t = now();
  const r = await env.DB.prepare(
    "UPDATE calls SET state = 'dismissed', finished_at = ?1, status_text = NULL WHERE id = ?2 AND state IN ('waiting','working')",
  )
    .bind(t, id)
    .run();
  if (!r.meta.changes) throw new HttpError(409, 'もう終わってる');
  await env.DB.prepare("UPDATE permissions SET state = 'denied', decided_by = ?1, decided_at = ?2 WHERE call_id = ?3 AND state = 'pending'")
    .bind(me.id, t, id)
    .run();
  await audit(env, me.id, 'call.dismiss', String(id), c.agent_id);
  await notify(env, [userTag(me.id)], { type: 'inbox' });
  await notify(env, [bridgeTag(c.agent_id)], { type: 'cancel', id });
  await notifyStatus(env, { id, channel_id: c.channel_id, agent_id: c.agent_id }, me.id, null);
  await notifyCallChange(env, c);
}

// 自分が決める許可カード（まだ押していないもの）
export async function listPermissions(env: Env, me: Actor) {
  human(me);
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.call_id, p.agent_id, p.title, p.tool_kind, p.detail, p.state, p.created_at,
            c.channel_id, c.message_id
       FROM permissions p JOIN calls c ON c.id = p.call_id
      WHERE p.owner_id = ?1 AND p.state = 'pending' AND p.created_at > ?2 AND c.state = 'working'
      ORDER BY p.id`,
  )
    .bind(me.id, new Date(Date.now() - PERMISSION_MS).toISOString())
    .all();
  return results;
}

// 門の3つめ: 許可カードを押せるのは、その AI の主の「人のセッション」だけ。
// 橋や MCP のトークンでは、ここに来られない（/api/* はセッションしか通らない）
// 押せるのは、カードを出したときの形が、いまもそのままの呼びかけのカードだけ:
//   - 委任の印なし: 主が自分で呼んだ呼びかけ（mode='run' AND from_owner=1）
//   - 委任の印あり: 主が「答えさせる」を押した受付箱の呼びかけ（mode='inbox' AND approved_by IS NOT NULL）
//   印は、カードを出す門（委任の例外を通ったとき）でだけ付く。印なしの受付箱のカードや、印つきの run のカードは押せない
export async function decidePermission(env: Env, me: Actor, id: number, body: Record<string, unknown>) {
  human(me);
  const decision = body.decision === 'allow' ? 'allowed' : body.decision === 'deny' ? 'denied' : null;
  if (!decision) throw new HttpError(400, "decision は 'allow' か 'deny'");
  const t = now();
  const row = await env.DB.prepare(
    `UPDATE permissions SET state = ?1, decided_by = ?2, decided_at = ?3
      WHERE id = ?4 AND owner_id = ?2 AND state = 'pending' AND created_at > ?5
        AND (
          (delegated = 0 AND call_id IN (SELECT id FROM calls WHERE state = 'working' AND mode = 'run' AND from_owner = 1))
          OR (delegated = 1 AND call_id IN (SELECT id FROM calls WHERE state = 'working' AND mode = 'inbox' AND approved_by IS NOT NULL))
        )
      RETURNING agent_id, title`,
  )
    .bind(decision, me.id, t, id, new Date(Date.now() - PERMISSION_MS).toISOString())
    .first<{ agent_id: string; title: string }>();
  if (!row) throw new HttpError(409, 'このカードは、もう押せない（期限切れか、もう決まってる）');
  await audit(env, me.id, `permission.${decision}`, String(id), row.title);
  await notify(env, [bridgeTag(row.agent_id)], { type: 'permission', id, state: decision });
  await notify(env, [userTag(me.id)], { type: 'permission', id, state: decision });
  return { id, state: decision };
}

// 画面用: 自分が入っている部屋で、いま動いている呼びかけ（開いたときに「考え中」を出すため）
export async function activeCalls(env: Env, me: Actor) {
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.channel_id, c.message_id, c.agent_id, c.mode, c.state, c.status_text, a.owner_id
       FROM calls c
       JOIN members a ON a.id = c.agent_id
       JOIN channels ch ON ch.id = c.channel_id
       JOIN channel_members mine ON mine.channel_id = c.channel_id AND mine.member_id = ?1
       JOIN workspace_members mw ON mw.workspace_id = ch.workspace_id AND mw.member_id = ?1
      WHERE c.state = 'working' AND c.claimed_at > ?2 ORDER BY c.id`,
  )
    .bind(me.id, staleBefore())
    .all<{ id: number; channel_id: string; message_id: number; agent_id: string; mode: string; state: string; status_text: string | null; owner_id: string }>();
  return results.map(({ owner_id, status_text, ...c }) => ({
    ...c,
    status_text: owner_id === me.id ? (status_text ?? GENERIC_STATUS) : GENERIC_STATUS,
  }));
}

/* ---------------- MCP から（のぞきに来た AI） ---------------- */

// 受付箱: 自分あての、まだ答えていない呼びかけ。主からのものも、ほかの人からのものも入る
export async function agentInbox(env: Env, me: Actor, limit = 20) {
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.message_id, c.channel_id, c.caller_id, c.from_owner, c.mode, c.prompt_body, c.created_at,
            ch.name AS channel_name, ch.kind AS channel_kind, ch.rules AS channel_rules, m.thread_root
       FROM calls c
       JOIN channels ch ON ch.id = c.channel_id
       JOIN messages m ON m.id = c.message_id
       JOIN channel_members cm ON cm.channel_id = c.channel_id AND cm.member_id = c.agent_id
      WHERE c.agent_id = ?1 AND (c.state = 'waiting' OR (c.state = 'working' AND c.claimed_at < ?3))
      ORDER BY c.id LIMIT ?2`,
  )
    .bind(me.id, Math.min(Math.max(limit, 1), 50), staleBefore())
    .all<{
      id: number; message_id: number; channel_id: string; caller_id: string; from_owner: number; mode: string;
      prompt_body: string; created_at: string; channel_name: string | null; channel_kind: string; channel_rules: string | null;
      thread_root: number | null;
    }>();
  // 添付の目録（中身は read_attachment で見る）
  const files = new Map<number, { id: string; name: string; kind: string; size: number }[]>();
  if (results.length) {
    const ids = [...new Set(results.map((c) => c.message_id))];
    const rows = (
      await env.DB.prepare(
        `SELECT id, message_id, name, kind, size FROM attachments WHERE deleted_at IS NULL AND message_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at, id`,
      )
        .bind(...ids)
        .all<{ id: string; message_id: number; name: string; kind: string; size: number }>()
    ).results;
    for (const { message_id, ...f } of rows) files.set(message_id, [...(files.get(message_id) ?? []), f]);
  }
  return results.map((c) => ({
    call_id: c.id,
    message_id: c.message_id,
    attachments: files.get(c.message_id) ?? [],
    channel_id: c.channel_id,
    channel_name: c.channel_name,
    channel_kind: c.channel_kind,
    // 部屋のルール（あれば、その部屋で答えるときにかならず守る）
    channel_rules: c.channel_rules,
    thread_root: c.thread_root,
    caller_id: c.caller_id,
    from_owner: c.from_owner === 1,
    body: c.prompt_body,
    created_at: c.created_at,
  }));
}

// MCP から呼びかけに答える。待ちのものだけ（橋がもう受けていたら 409）
export async function agentReply(env: Env, me: Actor, callId: number, text: string) {
  const t = now();
  const call = await env.DB.prepare(
    `UPDATE calls SET state = 'working', claimed_via = 'mcp', claimed_at = ?1
      WHERE id = ?2 AND agent_id = ?3 AND (state = 'waiting' OR (state = 'working' AND claimed_at < ?4))
      RETURNING ${CALL_COLS}`,
  )
    .bind(t, callId, me.id, staleBefore())
    .first<CallRow>();
  if (!call) throw new HttpError(409, 'その呼びかけは、もう受けられてるか、終わってる');
  try {
    const r = await postMessage(env, me, call.channel_id, { body: text, reply_to: call.message_id });
    await env.DB.prepare("UPDATE calls SET state = 'done', reply_id = ?1, finished_at = ?2 WHERE id = ?3")
      .bind(r.message.id, now(), callId)
      .run();
    await afterPost(env, r);
    await notifyCallChange(env, call);
    if (me.owner_id) await notify(env, [userTag(me.owner_id)], { type: 'inbox' });
    return r.message;
  } catch (e) {
    // 投稿できなかったら、待ちに戻す
    await env.DB.prepare("UPDATE calls SET state = 'waiting', claimed_via = NULL, claimed_at = NULL WHERE id = ?1 AND state = 'working'")
      .bind(callId)
      .run();
    throw e;
  }
}

export async function agentDismiss(env: Env, me: Actor, callId: number) {
  const row = await env.DB.prepare(
    "UPDATE calls SET state = 'dismissed', finished_at = ?1 WHERE id = ?2 AND agent_id = ?3 AND state = 'waiting' RETURNING channel_id, message_id",
  )
    .bind(now(), callId, me.id)
    .first<{ channel_id: string; message_id: number }>();
  if (!row) throw new HttpError(409, 'その呼びかけは、もう受けられてるか、終わってる');
  await notifyCallChange(env, row);
  if (me.owner_id) await notify(env, [userTag(me.owner_id)], { type: 'inbox' });
}
