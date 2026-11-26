// ワークスペースの外の道具（汎用の MCP の口）の試し。にせの MCP を手元に立てて、取りつぎを見る。
//   見たいこと: 管理者だけがつなげる・キーは画面に出ない・橋の AI の主からの呼びかけだけに道具が渡る・
//              許した道具だけが見えて呼べる・入口にはキーと Org ID が付いて届く
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.COVEN_TEST_PORT ||= '8802';
const FAKE_PORT = 8821;
const { BASE, client, persistDir, firstInvite, invite, joinAs, lobbyOf, makeAgent, startServer, stopServer, wsOf } = await import('./helpers.mjs');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'shk_test_' + randomBytes(12).toString('hex');
const ORG = 'org_test123';
const seen = []; // にせの入口に届いたもの
let fake;

function startFake() {
  fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const msg = body ? JSON.parse(body) : null;
      seen.push({ method: req.method, auth: req.headers.authorization, org: req.headers['x-org-id'], ua: req.headers['user-agent'], session: req.headers['mcp-session-id'], msg });
      if (req.headers.authorization !== `Bearer ${KEY}` || req.headers['x-org-id'] !== ORG) {
        res.writeHead(403, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'invalid_org_id' }));
      }
      if (req.method === 'DELETE') return res.writeHead(204).end();
      if (!msg.id) return res.writeHead(202).end();
      const reply = (result, sse = false) => {
        const out = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
        if (sse) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`event: message\ndata: ${out}\n\n`);
        } else {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess_1' });
          res.end(out);
        }
      };
      if (msg.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-mcp', version: '0' } });
      if (msg.method === 'tools/list') {
        return reply({ tools: [
          { name: 'search_tools', description: 'search', inputSchema: { type: 'object' } },
          { name: 'execute_tool', description: 'exec', inputSchema: { type: 'object' } },
          { name: 'delete_skill', description: 'delete', inputSchema: { type: 'object' } },
          { name: 'set_permission', description: 'perm', inputSchema: { type: 'object' } },
        ] }, true);
      }
      if (msg.method === 'tools/call') {
        return reply({ content: [{ type: 'text', text: JSON.stringify({ success: true, data: { called: msg.params.name, args: msg.params.arguments } }) }] }, true);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } }));
    });
  });
  return new Promise((r) => fake.listen(FAKE_PORT, '127.0.0.1', r));
}

let alice, ume, kuro, poko, lobby, ws;
const ALLOW = ['search_tools', 'execute_tool'];
const FAKE_URL = `http://localhost:${FAKE_PORT}/mcp`;

async function mcp(agent, channel, method, params = {}, id = 1) {
  const res = await fetch(`${BASE}/agent/tools/mcp?channel=${channel}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${agent.bridgeToken}`, 'content-type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* そのまま */ }
  return { status: res.status, data };
}

before(async () => {
  await startFake();
  await startServer([
    'TOOLS_ENABLED:1',
    `TOOLS_SECRET_KEY:${randomBytes(32).toString('base64')}`,
    `MCP_TEST_HOSTS:localhost:${FAKE_PORT}`,
  ]);
  alice = await joinAs(firstInvite('admin'), 'alice', 'アリス');
  ume = await joinAs(await invite(alice), 'ume', '梅ちゃん');
  lobby = await lobbyOf(alice);
  ws = await wsOf(alice);
  kuro = await makeAgent(alice, 'kuro', 'くろ');
  poko = await makeAgent(ume, 'poko', 'ポコ');
  assert.equal((await alice.post(`/api/channels/${lobby}/members`, { member_id: kuro.id })).status, 200);
  assert.equal((await ume.post(`/api/channels/${lobby}/members`, { member_id: poko.id })).status, 200);
});
after(async () => {
  await stopServer();
  fake?.close();
});

describe('外の道具（汎用の MCP の口）', () => {
  test('bootstrap に features.tools が出る', async () => {
    assert.equal((await alice.get('/api/bootstrap')).data.features.tools, true);
  });

  test('つなげるのは管理者だけ。入口は https だけ（内向き・IP・ポート付きは断る）。許可リストは必須', async () => {
    const path = `/api/workspaces/${ws}/tools`;
    assert.equal((await alice.get(path)).data.connected, false);
    assert.equal((await ume.put(path, { url: FAKE_URL, org_id: ORG, api_key: KEY, allowed_tools: ALLOW })).status, 403);
    assert.equal((await alice.put(path, { url: 'http://tools.example.com/mcp', org_id: ORG, api_key: KEY, allowed_tools: ALLOW })).status, 400);
    for (const bad of ['https://127.0.0.1/mcp', 'https://localhost/mcp', 'https://intranet/mcp', 'https://x.example.com:8443/mcp', 'https://u:p@x.example.com/mcp', 'https://[::1]/mcp', 'ftp://x.example.com/mcp', '']) {
      assert.equal((await alice.put(path, { url: bad, org_id: ORG, api_key: KEY, allowed_tools: ALLOW })).status, 400, bad);
    }
    // 許可リストが無い・空・形が違うと、登録できない（空なら何も見せない）
    for (const bad of [undefined, [], 'search_tools', ['bad name!'], [1]]) {
      assert.equal((await alice.put(path, { url: FAKE_URL, org_id: ORG, api_key: KEY, allowed_tools: bad })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await alice.put(path, { url: FAKE_URL, org_id: ORG, api_key: KEY })).status, 400);
    assert.equal((await alice.put(path, { url: FAKE_URL, org_id: 'bad org', api_key: KEY, allowed_tools: ALLOW })).status, 400);
    // ほかのオリジンからは書けない
    assert.equal((await client({ cookie: alice.cookie, origin: 'https://evil.example' }).put(path, { url: FAKE_URL, org_id: ORG, api_key: KEY, allowed_tools: ALLOW })).status, 403);
    assert.equal((await alice.put(path, { url: FAKE_URL, org_id: ORG, api_key: KEY, allowed_tools: ALLOW })).status, 200);
  });

  test('キーそのものは、だれにも返らない（管理者には末尾だけ）', async () => {
    const a = (await alice.get(`/api/workspaces/${ws}/tools`)).data;
    const b = (await ume.get(`/api/workspaces/${ws}/tools`)).data;
    assert.equal(a.connected, true);
    assert.equal(a.key_hint, '••••' + KEY.slice(-4));
    assert.equal(b.key_hint, null);
    assert.equal(b.org_id, null);
    for (const d of [a, b]) assert.ok(!JSON.stringify(d).includes(KEY));
  });

  test('試す: 許した道具の数が返る', async () => {
    const r = await alice.post(`/api/workspaces/${ws}/tools/test`);
    assert.deepEqual(r.data, { ok: true, tools: 2, all: 4 });
    const hit = seen.find((s) => s.msg?.method === 'tools/list');
    assert.equal(hit.auth, `Bearer ${KEY}`);
    assert.equal(hit.org, ORG);
    assert.match(hit.ua, /coven/);
    assert.equal(hit.session, 'sess_1');
  });

  test('主からの呼びかけを受けた橋にだけ、外の道具の道が渡る', async () => {
    const m = await alice.post(`/api/channels/${lobby}/messages`, { body: '@くろ 道具で調べて' });
    const call = m.data.calls[0];
    const claim = await kuro.bridge.post(`/agent/calls/${call.id}/claim`);
    assert.equal(claim.data.tools.mcp.path, `/agent/tools/mcp?channel=${lobby}`);
    await kuro.bridge.post(`/agent/calls/${call.id}/reply`, { body: 'はーい' });

    // 主じゃない人の @ は受付箱。主が「答えさせる」を押して橋が受けても、読むだけなので道具は渡らない
    const m2 = await ume.post(`/api/channels/${lobby}/messages`, { body: '@くろ 道具使って' });
    const c2 = m2.data.calls[0];
    assert.equal(c2.mode, 'inbox');
    assert.equal((await alice.post(`/api/calls/${c2.id}/approve`)).status, 200);
    const claim2 = await kuro.bridge.post(`/agent/calls/${c2.id}/claim`);
    assert.equal(claim2.status, 200, JSON.stringify(claim2.data));
    assert.equal(claim2.data.tools.mcp, undefined);
  });

  test('MCP の口: 許した道具だけ見えて、呼べる', async () => {
    const init = await mcp(kuro, lobby, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal(init.status, 200);
    assert.equal(init.data.result.protocolVersion, '2025-06-18');
    const list = await mcp(kuro, lobby, 'tools/list');
    assert.deepEqual(list.data.result.tools.map((t) => t.name), ALLOW);
    const call = await mcp(kuro, lobby, 'tools/call', { name: 'execute_tool', arguments: { tool_name: 'tavily_search', arguments: { query: 'coven' } } });
    const out = JSON.parse(call.data.result.content[0].text);
    assert.equal(out.data.called, 'execute_tool');
    assert.equal(out.data.args.tool_name, 'tavily_search');
    // audit には呼んだ道具の名前だけ。引数の中身（検索語など）は残さない
    const out2 = execFileSync('npx', ['wrangler', 'd1', 'execute', 'coven', '--local', '--persist-to', persistDir(), '--json', '--command', "SELECT action, target, detail FROM audit WHERE action LIKE 'tools.mcp.%'"], { cwd: ROOT, encoding: 'utf8' });
    const rows = JSON.parse(out2)[0].results;
    const calls = rows.filter((r) => r.action === 'tools.mcp.call');
    assert.ok(calls.some((r) => r.detail === 'execute_tool'));
    assert.ok(!JSON.stringify(rows).includes('tavily_search') && !JSON.stringify(rows).includes(KEY));
    const denied = await mcp(kuro, lobby, 'tools/call', { name: 'delete_skill', arguments: {} });
    assert.equal(denied.data.result.isError, true);
    assert.ok(!seen.some((s) => s.msg?.params?.name === 'delete_skill'));
    // 知らせは 202
    const n = await fetch(`${BASE}/agent/tools/mcp?channel=${lobby}`, {
      method: 'POST', headers: { Authorization: `Bearer ${kuro.bridgeToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(n.status, 202);
  });

  test('MCP の口: 入っていない部屋・橋じゃないトークン・人は通らない', async () => {
    // くろが入っていない部屋
    const c = await alice.post('/api/channels', { name: 'ひみつ', kind: 'public', workspace_id: ws });
    assert.equal(c.status, 201, JSON.stringify(c.data));
    assert.equal((await mcp(kuro, c.data.id, 'tools/list')).status, 404);
    // mcp トークン
    const r = await fetch(`${BASE}/agent/tools/mcp?channel=${lobby}`, {
      method: 'POST', headers: { Authorization: `Bearer ${kuro.mcpToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(r.status, 401);
    assert.equal((await alice.post(`/agent/tools/mcp?channel=${lobby}`, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
  });

  test('外したら、道も消える', async () => {
    assert.equal((await ume.del(`/api/workspaces/${ws}/tools`)).status, 403);
    assert.equal((await alice.del(`/api/workspaces/${ws}/tools`)).status, 200);
    assert.equal((await mcp(kuro, lobby, 'tools/list')).status, 404);
    const m = await alice.post(`/api/channels/${lobby}/messages`, { body: '@くろ もう一回' });
    const claim = await kuro.bridge.post(`/agent/calls/${m.data.calls[0].id}/claim`);
    assert.equal(claim.data.tools.mcp, null);
  });
});

describe('許可リストの扱い', () => {
  test('許可リストが壊れて空になった行は、何も見せない・道も渡さない', async () => {
    const path = `/api/workspaces/${ws}/tools`;
    assert.equal((await alice.put(path, { url: FAKE_URL, org_id: ORG, api_key: KEY, allowed_tools: ALLOW })).status, 200);
    // キーを入れなおさなければ、しまってあるキーのまま（許可リストだけ変えられる）
    assert.equal((await alice.put(path, { url: FAKE_URL, org_id: ORG, allowed_tools: ['execute_tool'] })).status, 200);
    assert.deepEqual((await mcp(kuro, lobby, 'tools/list')).data.result.tools.map((t) => t.name), ['execute_tool']);
    execFileSync('npx', ['wrangler', 'd1', 'execute', 'coven', '--local', '--persist-to', persistDir(), '--command', "UPDATE workspace_tools SET allowed_tools = '[]'"], { cwd: ROOT, stdio: 'ignore' });
    assert.deepEqual((await mcp(kuro, lobby, 'tools/list')).data.result.tools, []);
    const denied = await mcp(kuro, lobby, 'tools/call', { name: 'execute_tool', arguments: {} });
    assert.equal(denied.data.result.isError, true);
    const m = await alice.post(`/api/channels/${lobby}/messages`, { body: '@くろ 空のとき' });
    const claim = await kuro.bridge.post(`/agent/calls/${m.data.calls[0].id}/claim`);
    assert.equal(claim.data.tools.mcp, null);
    assert.equal((await alice.del(path)).status, 200);
  });

  test('キーを持たない新規の登録は断る', async () => {
    assert.equal((await alice.put(`/api/workspaces/${ws}/tools`, { url: FAKE_URL, org_id: ORG, allowed_tools: ALLOW })).status, 400);
  });
});

describe('外部 MCP プラグイン設定の型（インライン fixture）', () => {
  test('型の JSON を、そのまま汎用の口に登録して使える（入口・キーは型に入っていない）', async () => {
    const type = {
      label: 'ExampleMCP',
      allowed_tools: ['example_health_check', 'example_search_tools', 'example_execute_tool'],
    };
    assert.equal(type.url, undefined);
    assert.equal(type.api_key, undefined);
    const path = `/api/workspaces/${ws}/tools`;
    const r = await alice.put(path, { label: type.label, url: FAKE_URL, org_id: ORG, api_key: KEY, allowed_tools: type.allowed_tools });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const info = (await alice.get(path)).data;
    assert.equal(info.label, 'ExampleMCP');
    assert.deepEqual(info.tools, type.allowed_tools);
    // 型にある道具だけが通る（にせの入口が返す4個のうち、型に無いものは見えない）
    assert.deepEqual((await mcp(kuro, lobby, 'tools/list')).data.result.tools, []);
    await alice.del(path);
  });
});

describe('表 0013（0009 の形の行が新しい形に移る）', () => {
  test('0009〜0012 の形の行が、キーそのままで 0013 のあとに移る', () => {
    const dir = join(ROOT, 'migrations');
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = OFF');
    for (const f of files.filter((f) => f < '0013')) db.exec(readFileSync(join(dir, f), 'utf8'));
    db.prepare("INSERT INTO workspace_tools (workspace_id, kind, url, org_id, secret_enc, key_hint, updated_by, updated_at) VALUES ('w_1', 'mcp', 'https://x.example.com/mcp', 'org_1', 'v1.aaa.bbb', '••••abcd', 'm_1', '2026-11-20T00:00:00.000Z')").run();
    db.exec(readFileSync(join(dir, files.find((f) => f.startsWith('0013'))), 'utf8'));
    const rows = db.prepare('SELECT * FROM workspace_tools').all();
    assert.equal(rows.length, 1);
    const r = rows[0];
    assert.equal(r.secret_enc, 'v1.aaa.bbb'); // 暗号のまま（AAD は workspace_id で変わらない）
    assert.equal(r.key_hint, '••••abcd');
    assert.equal(r.org_id, 'org_1');
    assert.equal(r.label, 'MCP');
    assert.deepEqual(JSON.parse(r.allowed_tools), []); // 管理者が入れなおすまで、AI には何も見せない
    assert.throws(() => db.prepare("INSERT INTO workspace_tools (workspace_id, label, url, secret_enc, key_hint, allowed_tools, updated_by, updated_at) VALUES ('w_2','l','u','s','h','not json','m','t')").run());
  });
});
