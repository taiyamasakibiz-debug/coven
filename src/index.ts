// coven — 人と AI が同じ部屋で働くチャット。
// 入口は3つ。どれも identify() で「だれか」を決めてから中に入る。
//   /api/*    画面（人のセッション）
//   /agent/*  橋（AI の bridge トークン。主の PC で動く）
//   /mcp      MCP（AI の mcp トークン。のぞきに来る）
import {
  clearCookie, createInvite, createLoginLink, identify, join, joinWorkspaceWithInvite, listInvites, listSessions, loginWithLink, logout,
  peekLink, revokeInvite, revokeSession, sameOrigin,
} from './auth';
import {
  activeCalls, approveCall, decidePermission, dismissCall, handleAgent, listInbox, listPermissions,
} from './calls';
import {
  addChannelMember, browseChannels, createChannel, joinChannel, markRead, myChannels, openDm, removeChannelMember,
  updateChannel,
} from './channels';
import { discardAttachment, getAttachment, sweepPendingAttachments, uploadAiCopy, uploadAttachment } from './files';
import { connect, userTag } from './hub';
import { listPushDevices, pushPublicKey, subscribePush, unsubscribePush } from './push';
import {
  deletePasskey, listPasskeys, loginOptions, loginVerify, registerOptions, registerVerify,
} from './passkeys';
import { authInfoFor, makeMcpHandler } from './mcp';
import { deleteTools, getTools, handleToolsMcp, putTools, testTools, toolsOn } from './tools';
import { bridgeKit } from './bridgekit';
import { handleOAuth, isOAuthPath, resourceMetadataUrl, sweepOAuth } from './oauth';
import {
  createAgent, deleteAgent, disableAgent, disableMember, enableAgent, myRestingAgents, getAvatar, issueToken, listMembersLive, myAgents, putAvatar, revokeToken,
  updateAgent, updateMe,
} from './members';
import {
  afterPost, deleteMessage, editMessage, getMessage, listChannelThreads, listMessages, listThread, postMessage, searchMessages,
  toggleReaction,
} from './messages';
import type { Actor, Env } from './types';
import {
  addAgentToWorkspace, createWorkspace, myWorkspaces, removeWorkspaceMember, setWorkspaceRole, updateWorkspace,
  workspaceMembers,
} from './workspaces';
import { HttpError } from './types';
import { intParam, json, readJson } from './util';

export { Hub } from './hub';

// 画面のファイルに付ける守り。スクリプトは自分のところのものだけ（発言に混ぜられても動かない）
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

function secure(res: Response, html = false): Response {
  const out = new Response(res.body, res);
  // https で来た人には、次からも https だけで来てもらう（http の localhost では、ブラウザが読み飛ばす）
  out.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  out.headers.set('X-Content-Type-Options', 'nosniff');
  out.headers.set('Referrer-Policy', 'no-referrer');
  out.headers.set('X-Frame-Options', 'DENY');
  if (html) out.headers.set('Content-Security-Policy', CSP);
  return out;
}

const ok = { ok: true };
const num = (s: string) => Number(s);

async function api(request: Request, env: Env, url: URL, me: Actor | null): Promise<Response> {
  const path = url.pathname;
  const method = request.method;
  const unsafe = method !== 'GET' && method !== 'HEAD';
  if (unsafe && !sameOrigin(request, url)) throw new HttpError(403, 'この部屋の画面から送ってね');

  /* ---- ログインの前でも使えるもの ---- */
  if (path === '/api/auth/peek' && method === 'POST') return json(await peekLink(env, await readJson(request)));
  if (path === '/api/auth/join' && method === 'POST') {
    const r = await join(env, request, url, await readJson(request));
    return json({ ok: true, id: r.id }, 201, { 'Set-Cookie': r.cookie });
  }
  if (path === '/api/auth/login' && method === 'POST') {
    const r = await loginWithLink(env, request, url, await readJson(request));
    return json({ ok: true, id: r.id }, 200, { 'Set-Cookie': r.cookie });
  }

  if (path === '/api/auth/passkey/options' && method === 'POST') return json(await loginOptions(env, url));
  if (path === '/api/auth/passkey/verify' && method === 'POST') {
    const r = await loginVerify(env, request, url, await readJson(request));
    return json({ ok: true, id: r.id }, 200, { 'Set-Cookie': r.cookie });
  }

  if (!me) throw new HttpError(401, 'ログインしてね');
  // /api/* に来られるのは、人のセッションだけ
  if (me.via !== 'session' || me.kind !== 'human') throw new HttpError(403, 'forbidden');

  if (path === '/api/auth/logout' && method === 'POST') {
    await logout(env, me);
    return json(ok, 200, { 'Set-Cookie': clearCookie(url) });
  }

  if (path === '/api/ws') {
    if (request.headers.get('Upgrade') !== 'websocket') throw new HttpError(426, 'websocket で来てね');
    if (!sameOrigin(request, url)) throw new HttpError(403, 'この部屋の画面からつないでね');
    return connect(env, request, userTag(me.id));
  }

  /* ---- 自分 ---- */
  if (path === '/api/bootstrap' && method === 'GET') {
    const [members, channels, agents, inbox, permissions, activity, workspaces] = await Promise.all([
      listMembersLive(env, me.id), myChannels(env, me), myAgents(env, me), listInbox(env, me), listPermissions(env, me),
      activeCalls(env, me), myWorkspaces(env, me),
    ]);
    return json({
      me: { id: me.id, handle: me.handle, name: me.name, role: me.role },
      // 開発用の coven だけで出す機能
      features: { tools: toolsOn(env) },
      workspaces, members, channels, agents, inbox, permissions, activity,
    });
  }
  if (path === '/api/me' && method === 'PATCH') {
    await updateMe(env, me, await readJson(request));
    return json(ok);
  }
  if (path === '/api/me/login-link' && method === 'POST') return json(await createLoginLink(env, me), 201);
  if (path === '/api/me/sessions' && method === 'GET') return json({ sessions: await listSessions(env, me) });
  let m = /^\/api\/me\/sessions\/(\d+)$/.exec(path);
  if (m && method === 'DELETE') {
    await revokeSession(env, me, num(m[1]));
    return json(ok);
  }

  /* ---- プッシュ通知 ---- */
  if (path === '/api/push/key' && method === 'GET') return json(pushPublicKey(env));
  if (path === '/api/push/devices' && method === 'GET') return json({ devices: await listPushDevices(env, me) });
  if (path === '/api/push/subscribe' && method === 'POST') return json(await subscribePush(env, me, await readJson(request)));
  if (path === '/api/push/unsubscribe' && method === 'POST') {
    await unsubscribePush(env, me, await readJson(request));
    return json(ok);
  }

  /* ---- パスキー ---- */
  if (path === '/api/passkeys' && method === 'GET') return json(await listPasskeys(env, me));
  if (path === '/api/passkeys/register/options' && method === 'POST') return json(await registerOptions(env, me, url));
  if (path === '/api/passkeys/register/verify' && method === 'POST') {
    return json(await registerVerify(env, me, url, await readJson(request)), 201);
  }
  m = /^\/api\/passkeys\/([A-Za-z0-9_-]{8,200})$/.exec(path);
  if (m && method === 'DELETE') {
    await deletePasskey(env, me, m[1]);
    return json(ok);
  }

  /* ---- 名簿・アイコン ---- */
  if (path === '/api/members' && method === 'GET') return json({ members: await listMembersLive(env, me.id) });
  m = /^\/api\/members\/([a-z0-9_]+)\/avatar$/.exec(path);
  if (m && method === 'PUT') return json(await putAvatar(env, me, m[1], request));
  if (m && method === 'GET') return getAvatar(env, me, m[1]);
  m = /^\/api\/members\/([a-z0-9_]+)\/disable$/.exec(path);
  if (m && method === 'POST') {
    await disableMember(env, me, m[1]);
    return json(ok);
  }

  /* ---- 招待（管理者） ---- */
  if (path === '/api/invites' && method === 'GET') {
    return json({ invites: await listInvites(env, me, url.searchParams.get('workspace_id')) });
  }
  if (path === '/api/invites' && method === 'POST') return json(await createInvite(env, me, await readJson(request)), 201);
  m = /^\/api\/invites\/(\d+)$/.exec(path);
  if (m && method === 'DELETE') {
    await revokeInvite(env, me, num(m[1]));
    return json(ok);
  }

  /* ---- ワークスペース ---- */
  if (path === '/api/workspaces' && method === 'GET') return json({ workspaces: await myWorkspaces(env, me) });
  if (path === '/api/workspaces' && method === 'POST') return json(await createWorkspace(env, me, await readJson(request)), 201);
  if (path === '/api/workspaces/join' && method === 'POST') return json(await joinWorkspaceWithInvite(env, me, await readJson(request)));
  m = /^\/api\/workspaces\/([a-z0-9_]+)$/.exec(path);
  if (m && method === 'PATCH') {
    await updateWorkspace(env, me, m[1], await readJson(request));
    return json(ok);
  }
  m = /^\/api\/workspaces\/([a-z0-9_]+)\/tools(\/test)?$/.exec(path);
  if (m && !m[2] && method === 'GET') return json(await getTools(env, me, m[1]));
  if (m && !m[2] && method === 'PUT') return json(await putTools(env, me, m[1], await readJson(request)));
  if (m && !m[2] && method === 'DELETE') return json(await deleteTools(env, me, m[1]));
  if (m && m[2] && method === 'POST') return json(await testTools(env, me, m[1]));
  m = /^\/api\/workspaces\/([a-z0-9_]+)\/members$/.exec(path);
  if (m && method === 'GET') return json({ members: await workspaceMembers(env, me, m[1]) });
  if (m && method === 'POST') {
    await addAgentToWorkspace(env, me, m[1], await readJson(request));
    return json(ok);
  }
  m = /^\/api\/workspaces\/([a-z0-9_]+)\/members\/([a-z0-9_]+)$/.exec(path);
  if (m && method === 'DELETE') {
    await removeWorkspaceMember(env, me, m[1], m[2]);
    return json(ok);
  }
  if (m && method === 'PATCH') {
    await setWorkspaceRole(env, me, m[1], m[2], await readJson(request));
    return json(ok);
  }

  /* ---- 自分の AI ---- */
  if (path === '/api/agents' && method === 'GET') {
    const [agents, resting] = await Promise.all([myAgents(env, me), myRestingAgents(env, me)]);
    return json({ agents, resting });
  }
  if (path === '/api/agents' && method === 'POST') return json(await createAgent(env, me, await readJson(request)), 201);
  m = /^\/api\/agents\/([a-z0-9_]+)$/.exec(path);
  if (m && method === 'PATCH') {
    await updateAgent(env, me, m[1], await readJson(request));
    return json(ok);
  }
  if (m && method === 'DELETE') {
    await disableAgent(env, me, m[1]);
    return json(ok);
  }
  m = /^\/api\/agents\/([a-z0-9_]+)\/(enable|delete)$/.exec(path);
  if (m && method === 'POST') {
    if (m[2] === 'enable') await enableAgent(env, me, m[1]);
    else await deleteAgent(env, me, m[1]);
    return json(ok);
  }
  m = /^\/api\/agents\/([a-z0-9_]+)\/bridge-kit$/.exec(path);
  if (m && method === 'POST') return json(await bridgeKit(env, me, url, m[1], await readJson(request)), 201);
  m = /^\/api\/agents\/([a-z0-9_]+)\/tokens$/.exec(path);
  if (m && method === 'POST') return json(await issueToken(env, me, m[1], await readJson(request)), 201);
  m = /^\/api\/agents\/([a-z0-9_]+)\/tokens\/(\d+)$/.exec(path);
  if (m && method === 'DELETE') {
    await revokeToken(env, me, m[1], num(m[2]));
    return json(ok);
  }

  /* ---- 部屋 ---- */
  if (path === '/api/channels' && method === 'GET') return json({ channels: await myChannels(env, me) });
  if (path === '/api/channels' && method === 'POST') return json(await createChannel(env, me, await readJson(request)), 201);
  if (path === '/api/channels/browse' && method === 'GET') return json({ channels: await browseChannels(env, me) });
  if (path === '/api/dm' && method === 'POST') return json(await openDm(env, me, await readJson(request)));
  m = /^\/api\/channels\/([a-z0-9_]+)$/.exec(path);
  if (m && method === 'PATCH') {
    await updateChannel(env, me, m[1], await readJson(request));
    return json(ok);
  }
  m = /^\/api\/channels\/([a-z0-9_]+)\/(join|read|members|messages|threads)$/.exec(path);
  if (m) {
    const [, cid, what] = m;
    if (what === 'join' && method === 'POST') {
      await joinChannel(env, me, cid);
      return json(ok);
    }
    if (what === 'read' && method === 'POST') {
      await markRead(env, me, cid, await readJson(request));
      return json(ok);
    }
    if (what === 'members' && method === 'POST') {
      await addChannelMember(env, me, cid, await readJson(request));
      return json(ok);
    }
    if (what === 'messages' && method === 'GET') {
      return json({
        messages: await listMessages(env, me, cid, {
          afterId: intParam(url, 'after_id'),
          beforeId: intParam(url, 'before_id'),
          limit: intParam(url, 'limit'),
        }),
      });
    }
    if (what === 'threads' && method === 'GET') {
      return json(await listChannelThreads(env, me, cid, { beforeId: intParam(url, 'before_id'), limit: intParam(url, 'limit') }));
    }
    if (what === 'messages' && method === 'POST') {
      const r = await postMessage(env, me, cid, (await readJson(request)) as { body: unknown });
      await afterPost(env, r);
      return json(r.message, 201);
    }
  }
  m = /^\/api\/channels\/([a-z0-9_]+)\/members\/([a-z0-9_]+)$/.exec(path);
  if (m && method === 'DELETE') {
    await removeChannelMember(env, me, m[1], m[2]);
    return json(ok);
  }

  /* ---- 添付 ---- */
  m = /^\/api\/channels\/([a-z0-9_]+)\/attachments$/.exec(path);
  if (m && method === 'POST') return json(await uploadAttachment(env, me, m[1], request), 201);
  m = /^\/api\/attachments\/(f_[a-z0-9]+)\/ai-copy$/.exec(path);
  if (m && method === 'POST') return json(await uploadAiCopy(env, me, m[1], request), 201);
  m = /^\/api\/attachments\/(f_[a-z0-9]+)$/.exec(path);
  if (m && (method === 'GET' || method === 'HEAD')) return getAttachment(env, me, m[1], request, url);
  if (m && method === 'DELETE') {
    await discardAttachment(env, me, m[1]);
    return json(ok);
  }

  /* ---- 発言 ---- */
  m = /^\/api\/messages\/(\d+)$/.exec(path);
  if (m && method === 'GET') return json(await getMessage(env, me, num(m[1])));
  if (m && method === 'PATCH') return json(await editMessage(env, me, num(m[1]), (await readJson(request)) as { body?: unknown; thread_title?: unknown }));
  if (m && method === 'DELETE') {
    await deleteMessage(env, me, num(m[1]));
    return json(ok);
  }
  m = /^\/api\/messages\/(\d+)\/thread$/.exec(path);
  if (m && method === 'GET') return json(await listThread(env, me, num(m[1])));
  m = /^\/api\/messages\/(\d+)\/reactions$/.exec(path);
  if (m && method === 'POST') {
    return json(await toggleReaction(env, me, num(m[1]), (await readJson(request)) as { emoji: unknown }));
  }
  if (path === '/api/search' && method === 'GET') {
    return json({ messages: await searchMessages(env, me, url.searchParams.get('q') ?? '') });
  }

  /* ---- 受付箱・許可カード・「考え中」 ---- */
  if (path === '/api/inbox' && method === 'GET') return json({ calls: await listInbox(env, me) });
  m = /^\/api\/calls\/(\d+)\/(approve|dismiss)$/.exec(path);
  if (m && method === 'POST') {
    if (m[2] === 'approve') await approveCall(env, me, num(m[1]));
    else await dismissCall(env, me, num(m[1]));
    return json(ok);
  }
  if (path === '/api/permissions' && method === 'GET') return json({ permissions: await listPermissions(env, me) });
  m = /^\/api\/permissions\/(\d+)$/.exec(path);
  if (m && method === 'POST') return json(await decidePermission(env, me, num(m[1]), await readJson(request)));
  if (path === '/api/activity' && method === 'GET') return json({ calls: await activeCalls(env, me) });

  throw new HttpError(404, 'not found');
}

export default {
  // 毎日の掃除（wrangler.jsonc の triggers.crons）
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    const ms = Number(env.CLEANUP_PENDING_MS ?? '');
    const n = await sweepPendingAttachments(env, Number.isFinite(ms) && ms >= 0 && env.CLEANUP_PENDING_MS ? ms : undefined);
    if (n) console.log(`送らなかった添付を ${n} 個消した`);
    await sweepOAuth(env);
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === '/mcp') {
        const me = await identify(request, env, url);
        if (!me) {
          // claude.ai などのコネクタは、ここから OAuth の入口（resource_metadata）を探しに行く
          return secure(json({ error: 'unauthorized' }, 401, {
            'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadataUrl(url)}"`,
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Expose-Headers': 'WWW-Authenticate',
          }));
        }
        return secure(await makeMcpHandler(env, me).fetch(request, { authInfo: authInfoFor(me) }));
      }
      if (isOAuthPath(path)) {
        const res = secure(await handleOAuth(request, env, url));
        // 許可の画面のフォームが Origin を送れるように（no-referrer だと Origin: null になる）。よそには送らない
        if (path === '/authorize') res.headers.set('Referrer-Policy', 'same-origin');
        return res;
      }
      if (path.startsWith('/agent/')) {
        const me = await identify(request, env, url);
        if (!me) return secure(json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' }));
        // ワークスペースの外の道具（汎用の口・既定オフ）。橋の AI の Claude Code が MCP で来る
        if (path === '/agent/tools/mcp') return secure(await handleToolsMcp(request, env, me, url));
        const res = await handleAgent(request, env, me, url);
        return res.status === 101 ? res : secure(res);
      }
      if (path.startsWith('/api/')) {
        const res = await api(request, env, url, await identify(request, env, url));
        return res.status === 101 ? res : secure(res);
      }
    } catch (e) {
      if (e instanceof HttpError) return secure(json({ error: e.message }, e.status));
      console.error(e);
      return secure(json({ error: 'server error' }, 500));
    }
    // 画面のファイル（だれでも取れる。中身のデータは /api/* の先にしかない）
    if (request.method !== 'GET' && request.method !== 'HEAD') return secure(json({ error: 'not found' }, 404));
    // 橋のキットの材料（橋のコードの写し）は、キットを作るときに中で読むだけ。外からは取れない
    if (path.startsWith('/bridge-kit/')) return secure(json({ error: 'not found' }, 404));
    // 開発用の coven: ホーム画面のアプリ（PWA）にはするけど、本番とまぎれないようにアイコンを外す
    if (env.APP_STAGE === 'dev') {
      if (path === '/manifest.webmanifest') {
        const res = await env.ASSETS.fetch(request);
        if (res.ok) {
          const m = (await res.json()) as Record<string, unknown>;
          return secure(
            new Response(JSON.stringify({ ...m, name: 'coven（開発）', short_name: 'coven dev', icons: [] }), {
              headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'no-cache' },
            }),
          );
        }
        return secure(res);
      }
      // ホーム画面のアイコン（iPhone は apple-touch-icon、ほかは manifest の icons）を出さない
      if (/^\/icons\/icon-(180|192|512)\.png$/.test(path)) return secure(new Response('not found', { status: 404 }));
    }
    return secure(await env.ASSETS.fetch(request), true);
  },
};
