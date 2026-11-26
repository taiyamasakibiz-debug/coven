// OAuth の口。claude.ai などのコネクタが、主の「許可」で、その AI の mcp トークンをもらう（2026-11-12）。
//   /.well-known/oauth-protected-resource(/mcp)  … /mcp はどの認可サーバーを使うか
//   /.well-known/oauth-authorization-server       … 認可サーバーの入口の一覧
//   POST /register   … コネクタの登録（動的クライアント登録）。だれでもできるが、登録だけでは何もできない
//   GET  /authorize  … 主が coven にログインしているブラウザで、どの AI として許すかを選ぶ画面
//   POST /authorize  … 「許可」「やめる」。許可なら1回だけのコードを付けて、登録どおりのリダイレクト先へ返す
//   POST /token      … コードと PKCE（S256）の合言葉で、その AI の mcp トークンを出す
// 出すトークンは、せってい で出す mcp トークンと同じもの（同じ Actor・同じ門）。人やほかの人の AI は選べない。
import { audit } from './audit';
import { identify, PREFIX, sameOrigin } from './auth';
import type { Actor, Env } from './types';
import { json, later, now, randomId, randomToken, sha256Hex } from './util';

const CODE_MS = 10 * 60 * 1000;
const MAX_TOKENS = 6; // members.ts と同じ（1体あたり）
const CODE_PREFIX = 'cvo_';

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type, authorization, mcp-protocol-version' };

export const resourceUrl = (url: URL) => `${url.origin}/mcp`;
export const resourceMetadataUrl = (url: URL) => `${url.origin}/.well-known/oauth-protected-resource/mcp`;

export function isOAuthPath(path: string): boolean {
  return (
    path === '/register' || path === '/authorize' || path === '/token' ||
    path === '/.well-known/oauth-authorization-server' ||
    path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp'
  );
}

export async function handleOAuth(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;
  const method = request.method;
  if (method === 'OPTIONS' && path !== '/authorize') {
    return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' } });
  }
  if (path.startsWith('/.well-known/oauth-protected-resource') && method === 'GET') {
    return json(
      { resource: resourceUrl(url), authorization_servers: [url.origin], bearer_methods_supported: ['header'], scopes_supported: ['mcp'] },
      200, cors,
    );
  }
  if (path === '/.well-known/oauth-authorization-server' && method === 'GET') {
    return json(
      {
        issuer: url.origin,
        authorization_endpoint: `${url.origin}/authorize`,
        token_endpoint: `${url.origin}/token`,
        registration_endpoint: `${url.origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        scopes_supported: ['mcp'],
      },
      200, cors,
    );
  }
  if (path === '/register' && method === 'POST') return register(request, env);
  if (path === '/token' && method === 'POST') return token(request, env, url);
  if (path === '/authorize' && method === 'GET') return authorizePage(request, env, url);
  if (path === '/authorize' && method === 'POST') return authorizeDecide(request, env, url);
  return json({ error: 'not found' }, 404, cors);
}

const oauthError = (error: string, description: string, status = 400) =>
  json({ error, error_description: description }, status, cors);

/* ---------------- 登録 ---------------- */

// リダイレクト先は https（手元の試しだけ http://localhost）。# は付けられない
function cleanRedirect(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 500) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  if (u.hash || u.username || u.password) return null;
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  return v;
}

const cleanLabel = (v: unknown, max: number) =>
  typeof v === 'string'
    ? v.replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩﻿]/g, '').trim().slice(0, max) || null
    : null;

async function register(request: Request, env: Env): Promise<Response> {
  const text = await request.text();
  if (text.length > 16 * 1024) return oauthError('invalid_client_metadata', 'too large');
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text);
  } catch {
    return oauthError('invalid_client_metadata', 'JSON が読めない');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return oauthError('invalid_client_metadata', 'JSON の形が違う');
  const raw = body.redirect_uris;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 5) return oauthError('invalid_redirect_uri', 'redirect_uris は 1〜5 個');
  const uris: string[] = [];
  for (const r of raw) {
    const u = cleanRedirect(r);
    if (!u) return oauthError('invalid_redirect_uri', 'redirect_uri は https で、# のないもの');
    uris.push(u);
  }
  const method = body.token_endpoint_auth_method;
  const confidential = method === 'client_secret_post' || method === 'client_secret_basic';
  const authMethod = confidential ? (method as string) : 'none';
  const id = randomId('oc_', 16);
  const secret = confidential ? 'cvs_' + randomToken() : null;
  const name = cleanLabel(body.client_name, 60);
  const t = now();
  await env.DB.prepare('INSERT INTO oauth_clients (id, name, redirect_uris, secret_hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(id, name, JSON.stringify(uris), secret ? await sha256Hex(secret) : null, t)
    .run();
  const out: Record<string, unknown> = {
    client_id: id,
    client_id_issued_at: Math.floor(Date.parse(t) / 1000),
    redirect_uris: uris,
    token_endpoint_auth_method: authMethod,
    grant_types: ['authorization_code'],
    response_types: ['code'],
  };
  if (name) out.client_name = name;
  if (secret) {
    out.client_secret = secret;
    out.client_secret_expires_at = 0;
  }
  return json(out, 201, cors);
}

interface ClientRow {
  id: string;
  name: string | null;
  redirect_uris: string;
  secret_hash: string | null;
}

async function findClient(env: Env, id: unknown): Promise<ClientRow | null> {
  if (typeof id !== 'string' || !/^oc_[a-z0-9]{16}$/.test(id)) return null;
  return env.DB.prepare('SELECT id, name, redirect_uris, secret_hash FROM oauth_clients WHERE id = ?1').bind(id).first<ClientRow>();
}

const redirectAllowed = (c: ClientRow, uri: unknown): uri is string =>
  typeof uri === 'string' && (JSON.parse(c.redirect_uris) as string[]).includes(uri);

/* ---------------- 許可の画面 ---------------- */

interface AuthParams {
  client: ClientRow;
  redirect_uri: string;
  state: string | null;
  code_challenge: string;
}

// クライアントとリダイレクト先が正しくないうちは、リダイレクトしない（画面にエラーを出す）。
// そこが正しければ、ほかの間違いはリダイレクト先に error を付けて返す
async function readAuthParams(env: Env, url: URL, p: URLSearchParams): Promise<AuthParams | Response> {
  const client = await findClient(env, p.get('client_id'));
  if (!client) return page('つなげない', [para('このコネクタは coven に登録されていない。コネクタの設定からつなぎ直してね。')], 400);
  const redirect_uri = p.get('redirect_uri');
  if (!redirectAllowed(client, redirect_uri)) {
    return page('つなげない', [para('戻り先（redirect_uri）が、登録されたものと合わない。')], 400);
  }
  const state = p.get('state');
  const back = (error: string, description: string) => redirectTo(redirect_uri, url, { error, error_description: description, state });
  if (p.get('response_type') !== 'code') return back('unsupported_response_type', 'response_type は code だけ');
  const challenge = p.get('code_challenge') ?? '';
  if (p.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
    return back('invalid_request', 'PKCE（S256）が要る');
  }
  const resource = p.get('resource');
  if (resource && resource !== resourceUrl(url) && resource !== url.origin && resource !== url.origin + '/') {
    return back('invalid_target', 'resource は この coven の /mcp');
  }
  return { client, redirect_uri, state, code_challenge: challenge };
}

function redirectTo(uri: string, url: URL, params: Record<string, string | null>): Response {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  u.searchParams.set('iss', url.origin);
  return new Response(null, { status: 302, headers: { Location: u.toString(), 'cache-control': 'no-store' } });
}

async function myLiveAgents(env: Env, me: Actor) {
  const { results } = await env.DB.prepare(
    "SELECT id, handle, name FROM members WHERE kind = 'ai' AND owner_id = ?1 AND disabled_at IS NULL ORDER BY created_at, rowid",
  )
    .bind(me.id)
    .all<{ id: string; handle: string; name: string }>();
  return results;
}

async function humanSession(request: Request, env: Env, url: URL): Promise<Actor | null> {
  const me = await identify(request, env, url);
  return me && me.via === 'session' && me.kind === 'human' ? me : null;
}

async function authorizePage(request: Request, env: Env, url: URL): Promise<Response> {
  const r = await readAuthParams(env, url, url.searchParams);
  if (r instanceof Response) return r;
  const who = r.client.name ? `「${r.client.name}」` : 'コネクタ';
  const host = new URL(r.redirect_uri).host;
  const me = await humanSession(request, env, url);
  if (!me) {
    return page('coven にログインしてね', [
      para(`${who}（${host}）が、coven の AI としてつなぎたがってる。許可するには、まずこのブラウザで coven にログインしてね。`),
      `<p class="row"><a class="btn" href="/" target="_blank" rel="noopener">coven を開いてログイン</a>` +
        `<a class="btn ghost" href="${esc(url.pathname + url.search)}">ログインしたら、もう一度</a></p>`,
    ]);
  }
  const agents = await myLiveAgents(env, me);
  if (!agents.length) {
    return page('つなげる AI がいない', [para('せってい →「自分の AI」で AI を作ってから、もう一度つないでね。')]);
  }
  const hidden = (k: string, v: string | null) => (v == null ? '' : `<input type="hidden" name="${k}" value="${esc(v)}">`);
  const fields = [
    hidden('client_id', r.client.id),
    hidden('redirect_uri', r.redirect_uri),
    hidden('state', r.state),
    hidden('code_challenge', r.code_challenge),
    hidden('code_challenge_method', 'S256'),
    hidden('response_type', 'code'),
    hidden('resource', url.searchParams.get('resource')),
  ].join('');
  const choices = agents
    .map(
      (a, i) =>
        `<label class="choice"><input type="radio" name="agent_id" value="${esc(a.id)}"${i === 0 ? ' checked' : ''}>` +
        `<span>${esc(a.name)} <small>@${esc(a.handle)}</small></span></label>`,
    )
    .join('');
  return page(
    'AI としてつなぐ',
    [
      para(`${who}が、あなた（${me.name}）の AI として coven に入りたがってる。`),
      `<p class="note">戻り先: <code>${esc(host)}</code></p>`,
      `<form method="post" action="/authorize">${fields}<fieldset><legend>どの AI としてつなぐ？</legend>${choices}</fieldset>` +
        para('許可すると、この AI の MCP トークンと同じことができる（部屋を読む・発言する・受付箱に答える）。せってい の「自分の AI」で、あとから止められる。') +
        `<p class="row"><button class="btn" type="submit" name="decision" value="allow">許可する</button>` +
        `<button class="btn ghost" type="submit" name="decision" value="deny">やめる</button></p></form>`,
    ],
    200,
    new URL(r.redirect_uri).origin,
  );
}

async function authorizeDecide(request: Request, env: Env, url: URL): Promise<Response> {
  // Referrer-Policy が no-referrer だと、ブラウザは同じオリジンのフォームでも Origin: null を送る。
  // そのときは Sec-Fetch-Site（ブラウザが付ける。ページからは書きかえられない）で同じオリジンかを見る
  const fromHere =
    request.headers.get('Origin') === 'null'
      ? request.headers.get('Sec-Fetch-Site') === 'same-origin'
      : sameOrigin(request, url);
  if (!fromHere) return page('つなげない', [para('この画面から送ってね。')], 403);
  const ct = (request.headers.get('content-type') ?? '').toLowerCase();
  if (!ct.startsWith('application/x-www-form-urlencoded')) return page('つなげない', [para('送り方が違う。')], 415);
  const text = await request.text();
  if (text.length > 8 * 1024) return page('つなげない', [para('大きすぎる。')], 413);
  const form = new URLSearchParams(text);
  const r = await readAuthParams(env, url, form);
  if (r instanceof Response) return r;
  const me = await humanSession(request, env, url);
  if (!me) return page('coven にログインしてね', [para('ログインが切れたみたい。ログインしてから、コネクタの設定でもう一度つないでね。')], 401);
  if (form.get('decision') !== 'allow') {
    await audit(env, me.id, 'oauth.deny', r.client.id);
    return redirectTo(r.redirect_uri, url, { error: 'access_denied', error_description: 'やめた', state: r.state });
  }
  // 選べるのは、自分の、おやすみでない AI だけ
  const agentId = form.get('agent_id') ?? '';
  const agent = (await myLiveAgents(env, me)).find((a) => a.id === agentId);
  if (!agent) return page('つなげない', [para('その AI は選べない。')], 403);
  const code = CODE_PREFIX + randomToken();
  const t = now();
  await env.DB.prepare(
    `INSERT INTO oauth_codes (code_hash, client_id, agent_id, owner_id, redirect_uri, code_challenge, created_at, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
  )
    .bind(await sha256Hex(code), r.client.id, agent.id, me.id, r.redirect_uri, r.code_challenge, t, later(CODE_MS))
    .run();
  await audit(env, me.id, 'oauth.allow', agent.id, `${r.client.id} ${new URL(r.redirect_uri).host}`);
  return redirectTo(r.redirect_uri, url, { code, state: r.state });
}

/* ---------------- トークン ---------------- */

const b64url = (buf: ArrayBuffer) => {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

async function s256(verifier: string): Promise<string> {
  return b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
}

// 長さの同じ文字列を、時間差の出ないように比べる
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function token(request: Request, env: Env, url: URL): Promise<Response> {
  const ct = (request.headers.get('content-type') ?? '').toLowerCase();
  const text = await request.text();
  if (text.length > 8 * 1024) return oauthError('invalid_request', 'too large');
  let form: URLSearchParams;
  if (ct.startsWith('application/json')) {
    try {
      form = new URLSearchParams(JSON.parse(text) as Record<string, string>);
    } catch {
      return oauthError('invalid_request', 'body が読めない');
    }
  } else {
    form = new URLSearchParams(text);
  }
  if (form.get('grant_type') !== 'authorization_code') return oauthError('unsupported_grant_type', 'authorization_code だけ');

  // クライアントの確かめ: Basic なら id と秘密、post なら client_id（と秘密）
  let clientId = form.get('client_id');
  let secret = form.get('client_secret');
  const basic = /^Basic\s+(\S+)$/i.exec(request.headers.get('Authorization') ?? '');
  if (basic) {
    try {
      const [id, sec] = atob(basic[1]).split(':');
      clientId = decodeURIComponent(id ?? '');
      secret = decodeURIComponent(sec ?? '');
    } catch {
      return oauthError('invalid_client', 'Basic が読めない', 401);
    }
  }
  const client = await findClient(env, clientId);
  if (!client) return oauthError('invalid_client', 'このクライアントは知らない', 401);
  if (client.secret_hash && (!secret || !same(await sha256Hex(secret), client.secret_hash))) {
    return oauthError('invalid_client', '秘密が合わない', 401);
  }

  const code = form.get('code') ?? '';
  const verifier = form.get('code_verifier') ?? '';
  if (!code.startsWith(CODE_PREFIX) || code.length > 200) return oauthError('invalid_grant', 'コードが違う');
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return oauthError('invalid_grant', 'code_verifier が要る');
  const t = now();
  // 1回だけ: 使った印をつけながら取り出す
  const row = await env.DB.prepare(
    `UPDATE oauth_codes SET used_at = ?2
      WHERE code_hash = ?1 AND used_at IS NULL AND expires_at > ?2
      RETURNING client_id, agent_id, owner_id, redirect_uri, code_challenge`,
  )
    .bind(await sha256Hex(code), t)
    .first<{ client_id: string; agent_id: string; owner_id: string; redirect_uri: string; code_challenge: string }>();
  if (!row) return oauthError('invalid_grant', 'コードが使えない（使用済みか期限切れ）');
  if (row.client_id !== client.id) return oauthError('invalid_grant', 'ほかのクライアントのコード');
  if (form.get('redirect_uri') !== row.redirect_uri) return oauthError('invalid_grant', 'redirect_uri が合わない');
  if (!same(await s256(verifier), row.code_challenge)) return oauthError('invalid_grant', 'PKCE が合わない');

  // いまも: 主の AI で、AI も主もおやすみでない
  const ok = await env.DB.prepare(
    `SELECT 1 FROM members a JOIN members o ON o.id = a.owner_id
      WHERE a.id = ?1 AND a.kind = 'ai' AND a.owner_id = ?2 AND a.disabled_at IS NULL AND o.disabled_at IS NULL`,
  )
    .bind(row.agent_id, row.owner_id)
    .first();
  if (!ok) return oauthError('invalid_grant', 'この AI は、いまは使えない');

  // 同じ AI・同じ戻り先に前に出したもの（つなぎ直す前のもの）は止める
  await env.DB.prepare(
    'UPDATE tokens SET revoked_at = ?1 WHERE member_id = ?2 AND oauth_redirect = ?3 AND revoked_at IS NULL',
  )
    .bind(t, row.agent_id, row.redirect_uri)
    .run();
  const n = await env.DB.prepare('SELECT COUNT(*) AS c FROM tokens WHERE member_id = ?1 AND revoked_at IS NULL')
    .bind(row.agent_id)
    .first<{ c: number }>();
  if ((n?.c ?? 0) >= MAX_TOKENS) {
    return oauthError('invalid_grant', `トークンは1体 ${MAX_TOKENS} 本まで。せってい で古いのを止めてね`);
  }
  const access = PREFIX.mcp + randomToken();
  const label = `${client.name ?? 'コネクタ'}（OAuth）`.slice(0, 40);
  const ins = await env.DB.prepare(
    `INSERT INTO tokens (member_id, kind, label, token_hash, token_prefix, created_by, created_at, oauth_client_id, oauth_redirect)
     VALUES (?1, 'mcp', ?2, ?3, ?4, ?5, ?6, ?7, ?8) RETURNING id`,
  )
    .bind(row.agent_id, label, await sha256Hex(access), access.slice(0, 8), row.owner_id, t, client.id, row.redirect_uri)
    .first<{ id: number }>();
  await env.DB.prepare('UPDATE oauth_clients SET last_used_at = ?1 WHERE id = ?2').bind(t, client.id).run();
  await audit(env, row.owner_id, 'token.issue', row.agent_id, `mcp#${ins!.id} oauth ${client.id}`);
  return json({ access_token: access, token_type: 'Bearer', scope: 'mcp' }, 200, { ...cors, Pragma: 'no-cache' });
}

/* ---------------- 掃除（毎日） ---------------- */

export async function sweepOAuth(env: Env): Promise<void> {
  const day = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_codes WHERE expires_at < ?1').bind(day),
    // 登録したまま一度もトークンをもらわなかったコネクタ
    env.DB.prepare(
      'DELETE FROM oauth_clients WHERE last_used_at IS NULL AND created_at < ?1 AND id NOT IN (SELECT client_id FROM oauth_codes)',
    ).bind(day),
  ]);
}

/* ---------------- 画面（素の HTML。スクリプトなし） ---------------- */

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const para = (s: string) => `<p>${esc(s)}</p>`;

function page(title: string, parts: string[], status = 200, formTarget?: string): Response {
  const html =
    `<!doctype html><html lang="ja"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="same-origin">` +
    `<title>${esc(title)} — coven</title><link rel="stylesheet" href="/oauth.css"></head>` +
    `<body><main class="card"><h1>${esc(title)}</h1>${parts.join('')}</main></body></html>`;
  // 許可を押したあとのリダイレクトも form-action に入るので、戻り先のオリジンも許す
  const csp = [
    "default-src 'none'",
    "style-src 'self'",
    "img-src 'self'",
    `form-action 'self'${formTarget ? ' ' + formTarget : ''}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; ');
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'Content-Security-Policy': csp,
    },
  });
}

