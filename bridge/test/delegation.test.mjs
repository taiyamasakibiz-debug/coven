// bridge/delegation.mjs の試し（門のことなので、つなぐ前に先に書いた）。鍵は毎回ここで作る
//   node --test bridge/test/delegation.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair, signDelegation } from '../ucan.mjs';
import { RUN_CMD, checkDelegation, judgeDelegation, loadDelegations, windowsAclProblem } from '../delegation.mjs';

const NOW = 1_800_000_000;
const H = 3600;
const CH = 'c_kft66budqx';
const CWD = '/Users/x/rune-work/coven';

const alice = generateKeyPair();
const kuro = generateKeyPair();
const rune = generateKeyPair();
const mallory = generateKeyPair();

const me = { id: 'a_rune', owner: { id: 'u_alice' } };
const b64 = (d) => Buffer.from(d.bytes).toString('base64url');

// 主 → くろ（根）。ルーンはくろのあて先で、くろが呼ぶ
function chain(over = {}) {
  const d0 = signDelegation(alice.privateKey, {
    aud: kuro.did, sub: alice.did, cmd: '/coven/agent', pol: [['==', '.channel', CH], ['==', '.scope.execute', 'ask'], ['==', '.scope.edit', 'ask']],
    nbf: NOW - H, exp: NOW + 2 * H, ...over[0],
  });
  return [d0];
}
const store = (over = {}) => ({ root: alice.did, entries: [{ caller_id: 'a_kuro', did: kuro.did, chain: chain(over).map(b64) }] });
function claim(over = {}) {
  return {
    // 本物の claim（src/calls.ts）と同じ形: 部屋は call.channel_id と channel.id にあり、message には無い
    call: { id: 1, mode: 'inbox', from_owner: false, can_act: false, caller_id: 'a_kuro', agent_id: 'a_rune', channel_id: CH },
    message: { id: 9, author_id: 'a_kuro', thread_root: null, reply_to: null, body: 'やって', created_at: '2026-11-20T13:15:00Z', attachments: [] },
    channel: { id: CH, kind: 'channel', name: 'ひろば', workspace_id: 'w_dev' },
    owner_id: 'u_alice',
    ...over,
  };
}
const j = (c = claim(), s = store(), o = {}) => judgeDelegation(c, me, s, { now: NOW, cwd: CWD, ...o });
const hasWhy = (r, re) => r.why.some((w) => re.test(w));
function denied(r, re) {
  assert.equal(r.delegated, false);
  assert.equal(r.canAct, false);
  assert.ok(r.why.length > 0);
  if (re) assert.ok(hasWhy(r, re), `理由に ${re} がない: ${JSON.stringify(r.why)}`);
}

test('正しい委任: くろの呼びかけが、委任の範囲で通る', () => {
  const r = j();
  assert.equal(r.delegated, true);
  assert.equal(r.canAct, true);
  assert.deepEqual(r.why, []);
  assert.equal(RUN_CMD, '/coven/agent/run');
});

test('COVEN_PERMISSIONS=deny: ask 前提の委任は合わない（読むだけ）', () => {
  denied(j(claim(), store(), { permissions: 'deny' }), /pol/);
  // deny の橋を前提にした委任なら通るが、許可は聞かない
  const s = store({ 0: { pol: [['==', '.channel', CH]] } });
  const r = j(claim(), s, { permissions: 'deny' });
  assert.equal(r.delegated, true);
  assert.equal(r.canAct, false);
});

test('主が呼んだものは、ここでは扱わない（今の judgeCall のまま）', () => {
  const c = claim();
  c.call.caller_id = 'u_alice';
  c.message.author_id = 'u_alice';
  denied(j(c), /主/);
});

test('委任状の入れものが無い・空・知らない人: 落とす', () => {
  denied(j(claim(), null), /委任状/);
  denied(j(claim(), { root: alice.did, entries: [] }), /委任状/);
  const c = claim();
  c.call.caller_id = 'a_poko';
  c.message.author_id = 'a_poko';
  denied(j(c), /委任状/);
});

test('呼んだ人と発言を書いた人が違う: 落とす', () => {
  const c = claim();
  c.message.author_id = 'a_poko';
  denied(j(c), /発言を書いた/);
});

test('あて先が自分じゃない・自分が分からない: 落とす', () => {
  const c = claim();
  c.call.agent_id = 'a_other';
  denied(j(c), /あて先/);
  denied(judgeDelegation(claim(), { id: 'a_rune', owner: {} }, store(), { now: NOW, cwd: CWD }), /id/);
  denied(judgeDelegation(claim(), null, store(), { now: NOW, cwd: CWD }), /id/);
});

test('宛先（aud）: くろ宛ての委任状を、ルーンの欄に貼っても通らない', () => {
  const s = store();
  s.entries[0].did = rune.did;
  denied(j(claim(), s), /宛先/);
  s.entries[0].did = undefined;
  denied(j(claim(), s), /did/);
});

test('mode が inbox じゃない・owner_id が違う: 落とす', () => {
  const c = claim();
  c.call.mode = 'run';
  denied(j(c), /mode/);
  const c2 = claim();
  c2.call.mode = undefined;
  denied(j(c2), /mode/);
  denied(j(claim({ owner_id: 'u_other' })), /owner_id/);
  denied(j(claim({ owner_id: undefined })), /owner_id/);
});

test('期限: 切れたら呼ばれるたびに落ちる（60 秒の時計のずれまでは許す）', () => {
  const s = store();
  const exp = NOW + 2 * H;
  assert.equal(j(claim(), s, { now: exp + 30 }).delegated, true);
  denied(j(claim(), s, { now: exp + 3600 }), /期限切れ/);
  denied(j(claim(), s, { now: NOW - 5 * H }), /まだ始まっていない/);
});

test('別人（主じゃない鍵）が根を作った: 落とす', () => {
  const d = signDelegation(mallory.privateKey, { aud: kuro.did, sub: mallory.did, cmd: '/coven/agent', pol: [['==', '.channel', CH]], nbf: NOW - H, exp: NOW + H });
  denied(j(claim(), { root: alice.did, entries: [{ caller_id: 'a_kuro', did: kuro.did, chain: [b64(d)] }] }), /主の鍵/);
});

test('失効した 1 枚: 落とす', () => {
  const [d] = chain();
  const s = { root: alice.did, entries: [{ caller_id: 'a_kuro', did: kuro.did, chain: [b64(d)] }] };
  assert.equal(j(claim(), s).delegated, true);
  denied(j(claim(), { ...s, revoked: [d.cid] }), /失効/);
});

test('cmd が run を含まない（読む用の委任など）: 落とす', () => {
  denied(j(claim(), store({ 0: { cmd: '/coven/agent/read' } })), /cmd/);
});

test('pol: 部屋がちがう・書く範囲を広げる許可（execute が ask じゃない）は合わない', () => {
  const c = claim();
  c.call.channel_id = 'c_other';
  c.channel.id = 'c_other';
  denied(j(c), /pol/);
  denied(j(claim(), store(), { permissions: 'allow' }), /pol/);
});

test('部屋は call.channel_id から読む（message に channel_id が無い本物の形で通る）', () => {
  const c = claim();
  assert.equal('channel_id' in c.message, false);
  assert.equal(j(c).delegated, true);
  // message にうその部屋を書いても、見ない
  c.message.channel_id = 'c_other';
  assert.equal(j(c).delegated, true);
  // call に無ければ channel.id で読む
  const d = claim();
  delete d.call.channel_id;
  assert.equal(j(d).delegated, true);
});

test('部屋: call と channel が食いちがう・どちらも無い → 落とす', () => {
  const c = claim();
  c.channel.id = 'c_other';
  denied(j(c), /食いちがう/);
  const d = claim();
  delete d.call.channel_id;
  delete d.channel;
  denied(j(d), /部屋が分からない/);
});

test('鎖が壊れている（base64 じゃない・1 文字改ざん）: 落とす', () => {
  const s = store();
  s.entries[0].chain = ['!!!'];
  denied(j(claim(), s));
  const s2 = store();
  const raw = Buffer.from(s2.entries[0].chain[0], 'base64url');
  raw[raw.length - 5] ^= 1;
  s2.entries[0].chain = [raw.toString('base64url')];
  denied(j(claim(), s2));
});

test('サーバーが can_act:true と言い張っても、委任が無ければ落ちる', () => {
  const c = claim();
  c.call.can_act = true;
  c.call.from_owner = true;
  denied(j(c, null));
});

// ---------------------------------------------------------------- ファイル

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dlg-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const put = (dir, obj, mode = 0o600, name = 'delegations.json') => {
  const p = join(dir, name);
  writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj));
  chmodSync(p, mode);
  return p;
};

test('ファイル: 600 なら読む。ゆるい（640・644・604）なら読まない', () => withDir((dir) => {
  assert.equal(loadDelegations(put(dir, store())).ok, true);
  for (const m of [0o640, 0o644, 0o604, 0o660, 0o666]) {
    const r = loadDelegations(put(dir, store(), m));
    assert.equal(r.ok, false, `${m.toString(8)} が通った`);
    assert.ok(/権限/.test(r.why[0]), r.why[0]);
  }
}));

test('ファイル: 無い・JSON じゃない・形がおかしい・シンボリックリンク → 読まない', () => withDir((dir) => {
  assert.equal(loadDelegations(join(dir, 'nothing.json')).ok, false);
  assert.equal(loadDelegations(put(dir, '{ bad')).ok, false);
  assert.equal(loadDelegations(put(dir, { root: 1, entries: 'x' })).ok, false);
  const real = put(dir, store(), 0o600, 'real.json');
  symlinkSync(real, join(dir, 'link.json'));
  const r = loadDelegations(join(dir, 'link.json'));
  assert.equal(r.ok, false);
  assert.ok(/リンク|ふつうのファイル/.test(r.why[0]), r.why[0]);
  assert.equal(loadDelegations(dir).ok, false); // ディレクトリ
}));

test('checkDelegation: 呼ばれるたびに読み直す（途中で書きかえても、権限をゆるめても効く）', () => withDir((dir) => {
  const p = put(dir, store());
  const logs = [];
  const log = (m) => logs.push(m);
  assert.equal(checkDelegation(p, claim(), me, { now: NOW, cwd: CWD, log }).delegated, true);
  // 途中で期限切れになる（橋を動かしっぱなしにしていても）
  const r = checkDelegation(p, claim(), me, { now: NOW + 5 * H, cwd: CWD, log });
  assert.equal(r.delegated, false);
  assert.ok(logs.some((l) => /期限切れ/.test(l)), '理由がログに出ていない');
  // 権限をゆるめたら、次の呼びかけから効かない
  chmodSync(p, 0o644);
  assert.equal(checkDelegation(p, claim(), me, { now: NOW, cwd: CWD, log }).delegated, false);
  assert.equal(logs.length, 2, '落とした理由は 1 回に 1 行');
}));

test('checkDelegation: ファイルが無いときも、読むだけに落ちて、理由を 1 行ログに残す', () => withDir((dir) => {
  const logs = [];
  const r = checkDelegation(join(dir, 'none.json'), claim(), me, { now: NOW, cwd: CWD, log: (m) => logs.push(m) });
  assert.equal(r.delegated, false);
  assert.equal(r.canAct, false);
  assert.equal(logs.length, 1);
  assert.ok(!/\n/.test(logs[0]));
}));

// ---------------------------------------------------------------- Windows の権限（icacls /save の SDDL。どの OS でも動かせる）

// icacls /save の中身は「名前の行」と「SDDL の行」
const saved = (sddl) => () => `delegations.json\r\n${sddl}\r\n`;
const MINE = 'D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;S-1-5-21-111-222-333-1001)';

test('Windows の権限: 本人・SYSTEM・Administrators だけなら通る', () => {
  assert.equal(windowsAclProblem('x', saved(MINE)), null);
});

test('Windows の権限: Everyone・Users・Authenticated Users などに許可があれば断る（表示の言語に頼らない）', () => {
  for (const who of ['WD', 'BU', 'AU', 'AN', 'BG', 'IU', 'DU', 'S-1-1-0', 'S-1-5-11', 'S-1-5-32-545']) {
    assert.match(String(windowsAclProblem('x', saved(`${MINE}(A;;0x1200a9;;;${who})`))), /ほかの人/, `${who} が通った`);
  }
  assert.match(String(windowsAclProblem('x', saved('D:NO_ACCESS_CONTROL'))), /ほかの人/);
});

test('Windows の権限: 拒否の行は許可と数えない', () => {
  assert.equal(windowsAclProblem('x', saved(`${MINE}(D;;FA;;;WD)`)), null);
});

test('Windows の権限: 確かめられないときは通さない', () => {
  assert.match(String(windowsAclProblem('x', () => { throw new Error('no icacls'); })), /確かめられない/);
  assert.match(String(windowsAclProblem('x', () => '')), /確かめられない/);
});
