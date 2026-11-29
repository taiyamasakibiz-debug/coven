// セットアップウィザード（packages/create-coven）の試し。Cloudflare には接続しない（偽の wrangler）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { runWizard, nodeAtLeast, renderConfig, makeVapid, findRoot } from '../packages/create-coven/lib/wizard.mjs';
import { MESSAGES } from '../packages/create-coven/lib/messages.mjs';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = join(repo, 'test', 'fixtures', 'fake-wrangler.mjs');

// 作業用のにせリポ（見本・first-invite・ウィザードの置き場だけ）。本物の wrangler.jsonc には近づかない
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'coven-wiz-'));
  cpSync(join(repo, 'wrangler.example.jsonc'), join(root, 'wrangler.example.jsonc'));
  mkdirSync(join(root, 'scripts'));
  cpSync(join(repo, 'scripts', 'first-invite.mjs'), join(root, 'scripts', 'first-invite.mjs'));
  writeFileSync(join(root, 'wrangler.jsonc'), '// 作者の設定（さわられないこと）\n{ "name": "coven" }\n');
  return { root, fake: join(root, '.fake'), done: () => rmSync(root, { recursive: true, force: true }) };
}
async function run(sb, argv, answers = '', extraEnv = {}) {
  let out = '';
  const code = await runWizard({
    argv, cwd: sb.root, input: Readable.from([answers]), stdout: (s) => (out += s),
    env: { ...process.env, COVEN_WRANGLER: FAKE, FAKE_DIR: sb.fake, FAKE_NAME: 'mycoven', ...extraEnv },
  });
  return { code, out };
}
const calls = (sb) => (existsSync(join(sb.fake, 'calls.log')) ? readFileSync(join(sb.fake, 'calls.log'), 'utf8').trim().split('\n') : []);
const listAll = (dir) => readdirSync(dir, { recursive: true }).map(String);

test('wizard: Node のバージョン比較', () => {
  assert.ok(nodeAtLeast('24.1.0') && nodeAtLeast('v22.12.0') && nodeAtLeast('22.13.0'));
  assert.ok(!nodeAtLeast('22.11.9') && !nodeAtLeast('20.19.0'));
});

test('wizard: 日英の文言の鍵がそろっている・{n} の穴も同じ', () => {
  const walk = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' && !Array.isArray(v) ? walk(v, p + k + '.') : [[p + k, v]]));
  const ja = Object.fromEntries(walk(MESSAGES.ja));
  const en = Object.fromEntries(walk(MESSAGES.en));
  assert.deepEqual(Object.keys(ja).sort(), Object.keys(en).sort());
  const holes = (v) => JSON.stringify(v).match(/\{\d\}/g)?.sort().join();
  for (const k of Object.keys(ja)) assert.equal(holes(ja[k]), holes(en[k]), k);
});

for (const lang of ['ja', 'en']) {
  test(`wizard --dry-run (${lang}): 10 段ぜんぶ出る・何も作らない・wrangler を呼ばない`, async () => {
    const sb = sandbox();
    try {
      const { code, out } = await run(sb, ['--dry-run', '--lang', lang]);
      assert.equal(code, 0);
      for (let i = 1; i <= 10; i++) assert.ok(out.includes(`[${i}/10]`), `step ${i}`);
      assert.match(out, lang === 'ja' ? /いまここ/ : /You are here/);
      assert.match(out, lang === 'ja' ? /次にやること/ : /What to do next/);
      assert.match(out, /wrangler d1 migrations apply coven --remote/);
      assert.ok(!existsSync(join(sb.root, 'wrangler.selfhost.jsonc')));
      assert.ok(!existsSync(join(sb.root, '.coven-setup.json')));
      assert.equal(calls(sb).length, 0);
    } finally { sb.done(); }
  });
}

test('wizard: 最初に言語を聞く（2 → English）', async () => {
  const sb = sandbox();
  try {
    const { code, out } = await run(sb, ['--dry-run'], '2\n');
    assert.equal(code, 0);
    assert.match(out, /coven setup wizard/);
  } finally { sb.done(); }
});

test('wizard: 通しで動く（偽 wrangler）・秘密は画面にもファイルにも出ない・本物の設定は無傷', async () => {
  const sb = sandbox();
  try {
    const before = readFileSync(join(sb.root, 'wrangler.jsonc'), 'utf8');
    // 言語 en／アカウントあり／名前 mycoven／メール
    const { code, out } = await run(sb, [], '2\ny\nmycoven\nme@example.com\n');
    assert.equal(code, 0, out);
    assert.match(out, /#join=cvi_/);
    assert.match(out, /https:\/\/mycoven\.fake-sub\.workers\.dev/);
    // 設定
    const cfg = readFileSync(join(sb.root, 'wrangler.selfhost.jsonc'), 'utf8');
    assert.match(cfg, /"name": "mycoven"/);
    assert.match(cfg, /"database_name": "mycoven"/);
    assert.match(cfg, /"bucket_name": "mycoven-files"/);
    assert.match(cfg, /"VAPID_SUBJECT": "mailto:me@example.com"/);
    assert.ok(!/__[A-Z0-9_]+__/.test(cfg), '埋め残しがない');
    // 秘密
    const secret = readFileSync(join(sb.fake, 'secret-VAPID_PRIVATE_JWK'), 'utf8');
    const d = JSON.parse(secret).d;
    assert.ok(d && d.length > 20);
    assert.ok(!out.includes(d));
    for (const f of listAll(sb.root).filter((f) => !f.startsWith('.fake'))) {
      const p = join(sb.root, f);
      try { assert.ok(!readFileSync(p, 'utf8').includes(d), `秘密が ${f} にある`); } catch (e) { if (e.code !== 'EISDIR') throw e; }
    }
    assert.ok(!readFileSync(join(sb.root, '.coven-setup.json'), 'utf8').includes('#join='), '招待リンクを状態に残さない');
    // 順番
    const c = calls(sb).map((l) => l.split(' ').slice(0, 3).join(' '));
    const idx = (p) => c.findIndex((l) => l.startsWith(p));
    assert.ok(idx('login') < idx('d1 create') && idx('d1 create') < idx('secret put') && idx('secret put') < idx('d1 migrations') && idx('d1 migrations') < idx('deploy') && idx('deploy') < idx('d1 execute'));
    assert.ok(calls(sb).some((l) => l === 'd1 migrations apply mycoven --remote -c wrangler.selfhost.jsonc'));
    assert.equal(readFileSync(join(sb.root, 'wrangler.jsonc'), 'utf8'), before);
  } finally { sb.done(); }
});

test('wizard: R2 で止まっても、続きから進む（D1 は作り直さない・消さない）', async () => {
  const sb = sandbox();
  try {
    const r1 = await run(sb, ['--lang', 'ja'], 'y\nmycoven\n\n', { FAKE_R2_FAIL: 'enable' });
    assert.equal(r1.code, 1);
    assert.match(r1.out, /R2 を使うには/);
    assert.equal(calls(sb).filter((l) => l.startsWith('d1 create')).length, 1);
    const r2 = await run(sb, ['--lang', 'ja'], '\n\n');
    assert.equal(r2.code, 0, r2.out);
    assert.match(r2.out, /前の続きから/);
    assert.equal(calls(sb).filter((l) => l.startsWith('d1 create')).length, 1, 'D1 を作り直していない');
    assert.equal(calls(sb).filter((l) => l.startsWith('r2 bucket create')).length, 2); // 1回目は失敗・2回目で成功
    assert.ok(!calls(sb).some((l) => /delete/.test(l)), '消す系を呼ばない');
    // 全部すんだあとにもう一度: 何も作らない・招待リンクも出し直さない
    const before = calls(sb).length;
    const r3 = await run(sb, ['--lang', 'ja'], '');
    assert.equal(r3.code, 0);
    assert.ok(!/#join=cvi_/.test(r3.out));
    assert.ok(!calls(sb).slice(before).some((l) => /create|secret put|execute/.test(l)));
  } finally { sb.done(); }
});

test('wizard: 前からある同名の D1 は、使い回さず・さわらず止まる', async () => {
  const sb = sandbox();
  try {
    mkdirSync(sb.fake, { recursive: true });
    writeFileSync(join(sb.fake, 'd1.json'), JSON.stringify([{ name: 'mycoven', uuid: 'aaaaaaaa-0000-0000-0000-000000000000' }]));
    writeFileSync(join(sb.fake, 'loggedin'), '1');
    const { code, out } = await run(sb, ['--lang', 'en', '--name', 'mycoven'], 'y\n');
    assert.equal(code, 1);
    assert.match(out, /did not create it/);
    assert.ok(!calls(sb).some((l) => /create|secret|migrations|deploy|execute/.test(l)));
  } finally { sb.done(); }
});

test('wizard: 名前の形が悪い・Node が古い・リポの外', async () => {
  const sb = sandbox();
  try {
    const bad = await run(sb, ['--lang', 'ja', '--dry-run', '--name', 'Bad Name']);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /その名前は使えない/);
    let out = '';
    const old = await runWizard({ argv: ['--lang', 'en', '--dry-run'], cwd: sb.root, nodeVersion: '20.1.0', input: Readable.from(['']), stdout: (s) => (out += s) });
    assert.equal(old, 1);
    assert.match(out, /Node is too old/);
    out = '';
    const outside = await runWizard({ argv: ['--lang', 'en'], cwd: tmpdir(), input: Readable.from(['']), stdout: (s) => (out += s) });
    assert.equal(outside, 1);
  } finally { sb.done(); }
});

test('見本と鍵: 見本から書いた設定は JSONC として読める・VAPID 公開鍵は 65 バイトの P-256', () => {
  const tpl = readFileSync(join(repo, 'wrangler.example.jsonc'), 'utf8');
  const k = makeVapid();
  for (const subject of [null, 'mailto:a@b.c']) {
    const cfg = renderConfig(tpl, { workerName: 'w', d1Name: 'd', d1Id: 'id', r2Name: 'r', vapidPublic: k.publicKey, vapidSubject: subject });
    const json = JSON.parse(cfg.replace(/^\s*\/\/.*$/gm, ''));
    assert.equal(json.vars.VAPID_PUBLIC_KEY, k.publicKey);
    assert.equal(json.vars.VAPID_SUBJECT, subject ?? undefined);
    assert.equal(json.d1_databases[0].migrations_dir, 'migrations');
  }
  const raw = Buffer.from(k.publicKey, 'base64url');
  assert.equal(raw.length, 65);
  assert.equal(raw[0], 4);
  assert.equal(JSON.parse(k.privateJwk).crv, 'P-256');
  assert.ok(findRoot(repo));
});

test('リポ直下の wrangler.jsonc は、見本とは別のまま（プレースホルダや個人 ID が残っていない）', () => {
  const w = readFileSync(join(repo, 'wrangler.jsonc'), 'utf8');
  assert.ok(!/__[A-Z0-9_]+__/.test(w));
  assert.ok(!/"database_id"/.test(w));
  assert.ok(!/wrangler\.selfhost/.test(w));
});

test('npm run vapid: 公開鍵（65 バイト）と秘密の JWK を1回だけ出す・ファイルは作らない', async () => {
  const { execFileSync } = await import('node:child_process');
  const cwd = mkdtempSync(join(tmpdir(), 'coven-vapid-'));
  try {
    const out = execFileSync(process.execPath, [join(repo, 'scripts', 'vapid.mjs')], { cwd, encoding: 'utf8' });
    const lines = out.split('\n');
    const pub = lines[lines.findIndex((l) => l.startsWith('VAPID_PUBLIC_KEY')) + 1];
    const jwk = JSON.parse(lines[lines.findIndex((l) => l.startsWith('VAPID_PRIVATE_JWK')) + 1]);
    assert.equal(Buffer.from(pub, 'base64url').length, 65);
    assert.equal(jwk.kty, 'EC');
    assert.equal(jwk.crv, 'P-256');
    assert.ok(jwk.d);
    assert.deepEqual(readdirSync(cwd), []);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
