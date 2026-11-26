// 試しの道具: 手元のサーバー（wrangler dev）を一時フォルダの D1 で起こして、HTTP でたたく。
import { spawn, execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const PORT = Number(process.env.COVEN_TEST_PORT || 8801);
export const BASE = `http://localhost:${PORT}`;
export const PUSH_PORT = Number(process.env.COVEN_TEST_PUSH_PORT || 8811);

// 試し用の VAPID の鍵（毎回つくる）
export const VAPID = (() => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-65);
  return { publicKey: Buffer.from(raw).toString('base64url'), privateJwk: JSON.stringify(jwk), publicJwk: publicKey.export({ format: 'jwk' }) };
})();

let proc = null;
let dir = null;

// extraVars: ['NAME:value', …]（試しごとに足す変数）
export async function startServer(extraVars = []) {
  dir = mkdtempSync(join(tmpdir(), 'coven-test-'));
  execFileSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'coven', '--local', '--persist-to', dir], {
    cwd: root,
    stdio: 'ignore',
  });
  proc = spawn('npx', [
    'wrangler', 'dev', '--port', String(PORT), '--persist-to', dir, '--inspector-port', '0', '--test-scheduled',
    '--var', 'CLEANUP_PENDING_MS:0',
    '--var', `PUSH_TEST_HOSTS:localhost:${PUSH_PORT}`,
    '--var', `VAPID_PUBLIC_KEY:${VAPID.publicKey}`,
    '--var', `VAPID_PRIVATE_JWK:${VAPID.privateJwk}`,
    '--var', 'VAPID_SUBJECT:https://coven.test',
    ...extraVars.flatMap((v) => ['--var', v]),
  ], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let out = '';
  proc.stdout.on('data', (d) => (out += d));
  proc.stderr.on('data', (d) => (out += d));
  const started = Date.now();
  for (;;) {
    try {
      const r = await fetch(BASE + '/api/bootstrap');
      if (r.status === 401) return;
    } catch {
      /* まだ起きてない */
    }
    if (Date.now() - started > 60000) throw new Error('サーバーが起きなかった:\n' + out.slice(-2000));
    await sleep(300);
  }
}

export const persistDir = () => dir;

export async function stopServer() {
  if (proc) {
    try {
      process.kill(-proc.pid, 'SIGTERM');
    } catch {
      /* もう止まっている */
    }
    proc = null;
  }
  await sleep(500);
  if (dir) rmSync(dir, { recursive: true, force: true });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 最初の招待（スクリプトで D1 に直接入れる）
export function firstInvite(role = 'admin') {
  const args = ['scripts/first-invite.mjs', '--local', '--persist-to', dir, '--url', BASE];
  if (role === 'member') args.push('--member');
  const out = execFileSync('node', args, { cwd: root, encoding: 'utf8' });
  return out.trim().split('#join=').at(-1);
}

// 人（Cookie つき）・橋（Bearer）・だれでもない、の3つの顔で API をたたく
export function client({ cookie, bearer, origin = BASE } = {}) {
  const call = async (method, path, body, extra = {}) => {
    const headers = { ...extra };
    if (cookie) headers.Cookie = cookie;
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (origin && method !== 'GET') headers.Origin = origin;
    let payload;
    if (body !== undefined && !(body instanceof Uint8Array)) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    } else if (body instanceof Uint8Array) {
      payload = body;
    }
    const res = await fetch(BASE + path, { method, headers, body: payload });
    let data = null;
    const text = await res.text();
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, data, headers: res.headers };
  };
  return {
    cookie,
    bearer,
    get: (p, h) => call('GET', p, undefined, h),
    post: (p, b = {}, h) => call('POST', p, b, h),
    patch: (p, b, h) => call('PATCH', p, b, h),
    put: (p, b, h) => call('PUT', p, b, h),
    del: (p, h) => call('DELETE', p, undefined, h),
  };
}

const cookieOf = (res) => (res.headers.get('set-cookie') || '').split(';')[0];

// 招待コードで入って、その人の client を返す
export async function joinAs(code, handle, name) {
  const r = await client().post('/api/auth/join', { code, handle, name });
  if (r.status !== 201) throw new Error(`join ${handle}: ${r.status} ${JSON.stringify(r.data)}`);
  const c = client({ cookie: cookieOf(r) });
  c.id = r.data.id;
  return c;
}

export async function invite(admin, role = 'member') {
  const ws = (await admin.get('/api/bootstrap')).data.workspaces[0].id;
  const r = await admin.post('/api/invites', { role, workspace_id: ws });
  if (r.status !== 201) throw new Error(`invite: ${r.status} ${JSON.stringify(r.data)}`);
  return r.data.code;
}

// AI を作って、橋用・MCP 用のトークンを出す
export async function makeAgent(owner, handle, name) {
  const a = await owner.post('/api/agents', { handle, name });
  if (a.status !== 201) throw new Error(`agent ${handle}: ${a.status} ${JSON.stringify(a.data)}`);
  const id = a.data.id;
  const b = await owner.post(`/api/agents/${id}/tokens`, { kind: 'bridge' });
  const m = await owner.post(`/api/agents/${id}/tokens`, { kind: 'mcp' });
  return { id, bridge: client({ bearer: b.data.token }), mcp: client({ bearer: m.data.token }), bridgeToken: b.data.token, mcpToken: m.data.token, bridgeTokenId: b.data.id };
}

export async function wsOf(c) {
  return (await c.get('/api/bootstrap')).data.workspaces[0].id;
}

export async function lobbyOf(c) {
  const r = await c.get('/api/bootstrap');
  return r.data.channels.find((x) => x.kind === 'public').id;
}

export function openWs(path, { cookie, bearer, origin = BASE } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (origin) headers.Origin = origin;
  const ws = new WebSocket(BASE.replace('http', 'ws') + path, { headers });
  const events = [];
  const waiters = [];
  ws.on('message', (d) => {
    const t = d.toString();
    if (t === 'pong') return;
    const ev = JSON.parse(t);
    events.push(ev);
    for (const w of [...waiters]) w();
  });
  const ready = new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('unexpected-response', (_req, res) => reject(new Error('ws ' + res.statusCode)));
    ws.on('error', reject);
  });
  // 条件に合う合図が来るまで待つ
  const waitFor = (pred, ms = 5000) =>
    new Promise((resolve, reject) => {
      const check = () => {
        const hit = events.find(pred);
        if (hit) {
          clearTimeout(timer);
          waiters.splice(waiters.indexOf(check), 1);
          resolve(hit);
        }
      };
      const timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(check), 1);
        reject(new Error('合図が来なかった: ' + JSON.stringify(events)));
      }, ms);
      waiters.push(check);
      check();
    });
  return { ws, events, ready, waitFor, close: () => ws.close() };
}

// MCP（Streamable HTTP）を1回たたく。答えは JSON か SSE のどちらか
export async function mcpCall(token, method, params, id = 1) {
  const res = await fetch(BASE + '/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await res.text();
  if (res.status !== 200) return { status: res.status, text };
  let msg;
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    const line = text.split('\n').filter((l) => l.startsWith('data:')).at(-1);
    msg = JSON.parse(line.slice(5));
  } else {
    msg = JSON.parse(text);
  }
  return { status: 200, msg };
}

export async function mcpTool(token, name, args = {}) {
  const r = await mcpCall(token, 'tools/call', { name, arguments: args });
  if (r.status !== 200) return r;
  const result = r.msg.result;
  const textPart = result?.content?.[0]?.text;
  let data = textPart;
  try {
    data = JSON.parse(textPart);
  } catch {
    /* エラーの一言はそのまま */
  }
  return { status: 200, isError: !!result?.isError, data, raw: r.msg };
}
