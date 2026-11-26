// bridge/scripts/issue-delegation.mjs の試し（鍵と委任状のことなので、作る前に先に書いた）。
// 本物の ~/.coven-bridge には触らない。毎回、一時フォルダを HOME のかわりに使う
//   node --test bridge/test/issue-delegation.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPair, openDelegation } from '../ucan.mjs';
import { RUN_CMD, judgeDelegation, loadDelegations } from '../delegation.mjs';
import { issue, keygen, MAX_HOURS } from '../scripts/issue-delegation.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'issue-delegation.mjs');
const NOW = 1_800_000_000;
const H = 3600;
const CH = 'c_kft66budqx';
const POSIX = process.platform !== 'win32';
const kuro = generateKeyPair();
const me = { id: 'a_rune', owner: { id: 'u_alice' } };
const mode = (p) => statSync(p).mode & 0o777;

function home() {
  const h = mkdtempSync(join(tmpdir(), 'coven-issue-'));
  return { h, keys: join(h, '.coven-bridge', 'keys'), out: join(h, '.coven-bridge', 'delegations.json'), done: () => rmSync(h, { recursive: true, force: true }) };
}
function claim(over = {}) {
  return {
    // 本物の claim と同じ形（部屋は call.channel_id と channel.id。message には無い）
    call: { id: 1, mode: 'inbox', from_owner: false, can_act: false, caller_id: 'a_kuro', agent_id: 'a_rune', channel_id: CH },
    message: { id: 9, author_id: 'a_kuro', thread_root: null, body: 'やって' },
    channel: { id: CH },
    owner_id: 'u_alice',
    ...over,
  };
}
function run(t, ...args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, HOME: t.h, USERPROFILE: t.h }, encoding: 'utf8' });
}
const base = (t, k, over = {}) => ({ keyPath: k.path, callerId: 'a_kuro', aud: kuro.did, channel: CH, out: t.out, now: NOW, ...over });

test('keygen: 鍵のフォルダは 700・秘密鍵は 600。返すのは did と場所だけ（秘密鍵は返さない）', { skip: !POSIX }, () => {
  const t = home();
  try {
    const k = keygen({ dir: t.keys });
    assert.match(k.did, /^did:key:z6Mk/);
    assert.equal(k.path, join(t.keys, 'owner.pem'));
    assert.equal(mode(t.keys), 0o700);
    assert.equal(mode(k.path), 0o600);
    assert.deepEqual(Object.keys(k).sort(), ['did', 'path']);
    assert.match(readFileSync(k.path, 'utf8'), /^-----BEGIN PRIVATE KEY-----/);
  } finally { t.done(); }
});

test('keygen: umask がゆるくても 600 になる', { skip: !POSIX }, () => {
  const t = home();
  const old = process.umask(0);
  try {
    const k = keygen({ dir: t.keys });
    assert.equal(mode(k.path), 0o600);
    assert.equal(mode(t.keys), 0o700);
  } finally { process.umask(old); t.done(); }
});

test('keygen: もうある鍵は上書きしない・リンクの先には書かない・名前に / や .. は使えない', { skip: !POSIX }, () => {
  const t = home();
  try {
    const k = keygen({ dir: t.keys });
    const before = readFileSync(k.path, 'utf8');
    assert.throws(() => keygen({ dir: t.keys }), /もうある/);
    assert.equal(readFileSync(k.path, 'utf8'), before);
    const target = join(t.h, 'elsewhere.pem');
    symlinkSync(target, join(t.keys, 'kuro.pem'));
    assert.throws(() => keygen({ dir: t.keys, name: 'kuro' }));
    assert.equal(existsSync(target), false);
    for (const name of ['../x', 'a/b', '', '.hidden']) assert.throws(() => keygen({ dir: t.keys, name }), /名前/);
  } finally { t.done(); }
});

test('keygen: 鍵のフォルダがリンク・ゆるい権限なら断る（勝手に直さない）', { skip: !POSIX }, () => {
  const t = home();
  try {
    const real = join(t.h, 'real');
    mkdirSync(real, { mode: 0o700 });
    mkdirSync(join(t.h, '.coven-bridge'), { mode: 0o700 });
    symlinkSync(real, t.keys);
    assert.throws(() => keygen({ dir: t.keys }), /リンク|ふつうのフォルダ/);
    rmSync(t.keys);
    mkdirSync(t.keys, { mode: 0o755 });
    chmodSync(t.keys, 0o755);
    assert.throws(() => keygen({ dir: t.keys }), /権限/);
  } finally { t.done(); }
});

test('keygen: 鍵のフォルダの親（~/.coven-bridge）がリンク・ほかの人が書けるなら断る', { skip: !POSIX }, () => {
  const t = home();
  try {
    const parent = join(t.h, '.coven-bridge');
    const real = join(t.h, 'real');
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, parent);
    assert.throws(() => keygen({ dir: t.keys }), /親.*(リンク|ふつうのフォルダ)/);
    assert.equal(existsSync(join(real, 'keys')), false);
    rmSync(parent);
    mkdirSync(parent, { mode: 0o700 });
    chmodSync(parent, 0o777);
    assert.throws(() => keygen({ dir: t.keys }), /親.*権限/);
    assert.equal(existsSync(t.keys), false);
    chmodSync(parent, 0o755); // ほかの人が書けなければいい
    assert.match(keygen({ dir: t.keys }).did, /^did:key:/);
  } finally { t.done(); }
});

test('issue: 委任状のフォルダ・秘密鍵のフォルダがリンク・ほかの人が書けるなら書かない', { skip: !POSIX }, () => {
  const t = home();
  try {
    const k = keygen({ dir: t.keys });
    // 委任状のフォルダ
    const real = join(t.h, 'real');
    mkdirSync(real, { mode: 0o700 });
    const linkDir = join(t.h, 'linked');
    symlinkSync(real, linkDir);
    assert.throws(() => issue(base(t, k, { out: join(linkDir, 'delegations.json') })), /委任状のフォルダ.*(リンク|ふつうのフォルダ)/);
    assert.deepEqual(readdirSync(real), []);
    const loose = join(t.h, 'loose');
    mkdirSync(loose, { mode: 0o700 });
    chmodSync(loose, 0o777);
    assert.throws(() => issue(base(t, k, { out: join(loose, 'delegations.json') })), /委任状のフォルダ.*権限/);
    assert.deepEqual(readdirSync(loose), []);
    // 秘密鍵のフォルダ
    chmodSync(t.keys, 0o777);
    assert.throws(() => issue(base(t, k)), /秘密鍵のフォルダ.*権限/);
    chmodSync(t.keys, 0o700);
    assert.equal(existsSync(t.out), false);
  } finally { t.done(); }
});

test('issue: 委任状のファイルがリンク（先がない・先がある）なら書かない', { skip: !POSIX }, () => {
  const t = home();
  try {
    const k = keygen({ dir: t.keys });
    const target = join(t.h, 'target.json');
    symlinkSync(target, t.out); // 先がないリンク
    assert.throws(() => issue(base(t, k)), /書き足せない/);
    assert.equal(existsSync(target), false);
    writeFileSync(target, '{}', { mode: 0o600 }); // 先があるリンク
    assert.throws(() => issue(base(t, k)), /書き足せない/);
    assert.equal(readFileSync(target, 'utf8'), '{}');
  } finally { t.done(); }
});

test('issue: 委任状は 600 で書かれ、橋の judgeDelegation でそのまま通る', { skip: !POSIX }, () => {
  const t = home();
  try {
    const k = keygen({ dir: t.keys });
    const r = issue(base(t, k));
    assert.equal(mode(t.out), 0o600);
    const loaded = loadDelegations(t.out);
    assert.equal(loaded.ok, true, loaded.why.join());
    assert.equal(loaded.store.root, k.did);
    const v = judgeDelegation(claim(), me, loaded.store, { now: NOW + 60, permissions: 'ask' });
    assert.deepEqual(v, { delegated: true, canAct: true, why: [] });
    assert.match(r.cid, /^zdpu/);
    assert.equal(r.exp, NOW + 24 * H);
  } finally { t.done(); }
});

test('issue: 中身は cmd=/coven/agent/run・ひろばだけ・ask だけ・期限 24 時間・iss=sub=主・aud=呼んだ人の did', { skip: !POSIX }, () => {
  const t = home();
  try {
    const k = keygen({ dir: t.keys });
    issue(base(t, k));
    const store = JSON.parse(readFileSync(t.out, 'utf8'));
    assert.equal(store.entries.length, 1);
    const e = store.entries[0];
    assert.equal(e.caller_id, 'a_kuro');
    assert.equal(e.did, kuro.did);
    assert.equal(e.chain.length, 1);
    const { payload: p } = openDelegation(new Uint8Array(Buffer.from(e.chain[0], 'base64url')));
    assert.equal(p.iss, k.did);
    assert.equal(p.sub, k.did);
    assert.equal(p.aud, kuro.did);
    assert.equal(p.cmd, RUN_CMD);
    assert.deepEqual(p.pol, [['==', '.channel', CH], ['==', '.scope.execute', 'ask'], ['==', '.scope.edit', 'ask']]);
    assert.equal(p.nbf, NOW);
    assert.equal(p.exp - p.nbf, 24 * H);
  } finally { t.done(); }
});

test('issue: 期限が切れたら通らない・別の部屋・別の宛先・deny の橋も通らない', { skip: !POSIX }, () => {
  const t = home();
  try {
    const k = keygen({ dir: t.keys });
    issue(base(t, k));
    const { store } = loadDelegations(t.out);
    const j = (c, o = {}) => judgeDelegation(c, me, store, { now: NOW + 60, permissions: 'ask', ...o });
    assert.equal(j(claim(), { now: NOW + 24 * H + 3600 }).delegated, false);
    const other = claim();
    other.call.channel_id = 'c_other';
    other.channel.id = 'c_other';
    assert.equal(j(other).delegated, false);
    assert.equal(j(claim(), { permissions: 'deny' }).delegated, false);
    // 宛先（aud）は、欄の did と合わせてある。欄の did を別の人に差しかえたら通らない（#101）
    const swapped = { ...store, entries: [{ ...store.entries[0], did: generateKeyPair().did }] };
    assert.match(judgeDelegation(claim(), me, swapped, { now: NOW + 60 }).why.join(), /aud/);
  } finally { t.done(); }
});

test('issue: 期限は 1〜24 時間の整数だけ', { skip: !POSIX }, () => {
  const t = home();
  try {
    const k = keygen({ dir: t.keys });
    assert.equal(MAX_HOURS, 24);
    for (const hours of [0, 25, 1.5, -1, 24 * 7]) assert.throws(() => issue(base(t, k, { hours })), /期限/);
    assert.equal(existsSync(t.out), false);
    assert.equal(issue(base(t, k, { hours: 2 })).exp, NOW + 2 * H);
  } finally { t.done(); }
});

test('issue: 宛先は did:key・部屋は c_… ・呼んだ人の id は必須', { skip: !POSIX }, () => {
  const t = home();
  try {
    const k = keygen({ dir: t.keys });
    assert.throws(() => issue(base(t, k, { aud: 'did:web:example.com' })), /aud|did:key/);
    assert.throws(() => issue(base(t, k, { aud: k.did })), /主/);
    assert.throws(() => issue(base(t, k, { channel: 'ひろば' })), /部屋/);
    assert.throws(() => issue(base(t, k, { callerId: '' })), /呼んだ人/);
    assert.equal(existsSync(t.out), false);
  } finally { t.done(); }
});

test('issue: 秘密鍵の権限がゆるい・リンクなら読まない', { skip: !POSIX }, () => {
  const t = home();
  try {
    const k = keygen({ dir: t.keys });
    chmodSync(k.path, 0o644);
    assert.throws(() => issue(base(t, k)), /権限/);
    chmodSync(k.path, 0o600);
    const link = join(t.h, 'link.pem');
    symlinkSync(k.path, link);
    assert.throws(() => issue(base(t, k, { keyPath: link })), /リンク|ふつうのファイル/);
    assert.equal(existsSync(t.out), false);
  } finally { t.done(); }
});

test('issue: 同じ人の欄は差しかえ・ほかの人の欄と revoked は残す・主の鍵が違うファイルには書かない', { skip: !POSIX }, () => {
  const t = home();
  try {
    const k = keygen({ dir: t.keys });
    const rune = generateKeyPair();
    issue(base(t, k));
    const s0 = JSON.parse(readFileSync(t.out, 'utf8'));
    s0.revoked = ['zdpuOLD'];
    writeFileSync(t.out, JSON.stringify(s0));
    chmodSync(t.out, 0o600);
    issue(base(t, k, { callerId: 'a_rune2', aud: rune.did }));
    issue(base(t, k, { now: NOW + 100 }));
    const s = JSON.parse(readFileSync(t.out, 'utf8'));
    assert.deepEqual(s.revoked, ['zdpuOLD']);
    assert.deepEqual(s.entries.map((e) => e.caller_id).sort(), ['a_kuro', 'a_rune2']);
    assert.equal(mode(t.out), 0o600);
    // 一時ファイルが残っていない
    assert.deepEqual(readdirSync(dirname(t.out)).filter((f) => f.includes('.tmp')), []);
    // 別の主の鍵
    const k2 = keygen({ dir: t.keys, name: 'other' });
    const before = readFileSync(t.out, 'utf8');
    assert.throws(() => issue(base(t, k2)), /root|主の鍵/);
    assert.equal(readFileSync(t.out, 'utf8'), before);
    // 権限がゆるい委任状のファイルには書き足さない
    chmodSync(t.out, 0o644);
    assert.throws(() => issue(base(t, k)), /権限/);
  } finally { t.done(); }
});

test('コマンド: keygen → issue。秘密鍵は画面（stdout・stderr）に一度も出ない', { skip: !POSIX }, () => {
  const t = home();
  try {
    const g = run(t, 'keygen');
    assert.equal(g.status, 0, g.stderr);
    const keyPath = join(t.keys, 'owner.pem');
    const pem = readFileSync(keyPath, 'utf8');
    const body = pem.split('\n').filter((l) => l && !l.startsWith('-----')).join('');
    const i = run(t, 'issue', '--caller-id', 'a_kuro', '--aud', kuro.did, '--channel', CH);
    assert.equal(i.status, 0, i.stderr);
    const bad = run(t, 'issue', '--caller-id', 'a_kuro', '--aud', 'nope', '--channel', CH);
    assert.notEqual(bad.status, 0);
    const again = run(t, 'keygen');
    assert.notEqual(again.status, 0);
    for (const o of [g, i, bad, again]) {
      const all = o.stdout + o.stderr;
      assert.ok(!all.includes(body.slice(0, 40)), '秘密鍵の中身が画面に出た');
      assert.ok(!all.includes('PRIVATE KEY'), '秘密鍵が画面に出た');
    }
    assert.match(g.stdout, /did:key:z6Mk/);
    assert.match(i.stdout, /zdpu/);
    // 委任状のファイルにも秘密鍵は入らない
    assert.ok(!readFileSync(join(t.h, '.coven-bridge', 'delegations.json'), 'utf8').includes(body.slice(0, 40)));
    assert.equal(mode(join(t.h, '.coven-bridge', 'delegations.json')), 0o600);
    // 知らないコマンド・知らない引数は断る
    assert.notEqual(run(t, 'nope').status, 0);
    for (const h of ['48', '0', '-1', '1.5', 'abc', '99999999999999999999', '']) {
      const r = run(t, 'issue', '--caller-id', 'a_kuro', '--aud', kuro.did, '--channel', CH, '--hours', h);
      assert.notEqual(r.status, 0, `--hours ${h} が通った`);
      assert.match(r.stderr, /期限/);
    }
    assert.notEqual(run(t, 'issue', '--caller-id', 'a_kuro', '--aud', kuro.did, '--channel', CH, '--room', 'x').status, 0);
  } finally { t.done(); }
});

const HAS_GIT = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: dirname(SCRIPT), encoding: 'utf8' }).status === 0;

test('リポジトリに秘密鍵が入っていない', { skip: !HAS_GIT && 'git がない・リポジトリの外' }, () => {
  const root = join(dirname(SCRIPT), '..', '..');
  // 追跡しているファイルと、まだ追跡していない（ignore されていない）ファイルの両方を見る。見つからなければ git grep は 1 で終わる
  // PKCS8・EC・RSA・OPENSSH など、どの形の秘密鍵も（BEGIN … PRIVATE KEY）
  const r = spawnSync('git', ['grep', '-l', '-I', '-E', '--untracked', 'BEGIN ([A-Z]+ )?PRIVATE KEY', '--', '.', ':!bridge/test/issue-delegation.test.mjs', ':!bridge/scripts/issue-delegation.mjs'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 1, `秘密鍵らしいものがある: ${r.stdout}${r.stderr}`);
});
