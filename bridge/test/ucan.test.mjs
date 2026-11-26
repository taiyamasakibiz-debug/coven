// bridge/ucan.mjs の試し。鍵は毎回ここで作る（リポにも AGENT_CWD にも置かない）
//   node --test bridge/test/ucan.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LIMITS, VARSIG_ED25519_DAGCBOR, base58btcDecode, base58btcEncode, checkPolicy, cidOf, cmdCovers,
  decodeDagCbor, didFromPublicKey, encodeDagCbor, evalPolicy, generateKeyPair, newNonce, openDelegation,
  publicKeyFromDid, signDelegation, signPayload, verifyChain,
} from '../ucan.mjs';

const NOW = 1_800_000_000;
const H = 3600;
const DAY = 24 * H;

const alice = generateKeyPair();
const kuro = generateKeyPair();
const rune = generateKeyPair();
const bot = generateKeyPair();
const mallory = generateKeyPair();

const CH = 'c_kft66budqx';
const ROOT_POL = [
  ['==', '.channel', CH],
  ['==', '.scope.execute', 'ask'],
  ['==', '.scope.edit', 'ask'],
];
const KURO_POL = [...ROOT_POL, ['all', '.scope.write_under', ['like', '.', '/Users/*/work/*']]];
const RUNE_POL = [...KURO_POL, ['all', '.scope.write_under', ['like', '.', '/Users/*/work/coven/public*']]];

// 主 → くろ → ルーン → 下のボット（3枚）
function goodChain(over = {}) {
  const d0 = signDelegation(alice.privateKey, {
    aud: kuro.did, sub: alice.did, cmd: '/coven/agent', pol: ROOT_POL, nbf: NOW - H, exp: NOW - H + 7 * DAY, ...over[0],
  });
  const d1 = signDelegation(kuro.privateKey, {
    aud: rune.did, sub: alice.did, cmd: '/coven/agent/run', pol: KURO_POL, nbf: NOW - H, exp: NOW + 20 * H, ...over[1],
  });
  const d2 = signDelegation(rune.privateKey, {
    aud: bot.did, sub: alice.did, cmd: '/coven/agent/run', pol: RUNE_POL, nbf: NOW - 30 * 60, exp: NOW + 2 * H, ...over[2],
  });
  return [d0, d1, d2];
}
const bytesOf = (ds) => ds.map((d) => d.bytes);
const opts = (o = {}) => ({ rootKey: alice.did, now: NOW, ...o });
const hasWhy = (r, re) => r.why.some((w) => re.test(w));

function expectFail(r, re) {
  assert.equal(r.ok, false, '通ってしまった');
  assert.equal(r.caps, null);
  assert.ok(hasWhy(r, re), `理由に ${re} がない: ${JSON.stringify(r.why)}`);
}

// ---------------------------------------------------------------- 形（互換の確かめ）

test('Varsig ヘッダーは仕様の例 "NAHtAe0BE3E" と同じバイト', () => {
  assert.deepEqual(VARSIG_ED25519_DAGCBOR, new Uint8Array(Buffer.from('NAHtAe0BE3E', 'base64')));
});

test('did:key: 仕様の例をほどいて作り直すと同じ文字列', () => {
  const did = 'did:key:z6MkiTBz1ymuepAQ4HEHYSF1H8quG5GLVVQR3djdX3mDooWp';
  const raw = publicKeyFromDid(did);
  assert.equal(raw.length, 32);
  assert.equal(didFromPublicKey(raw), did);
  assert.match(alice.did, /^did:key:z6Mk/);
});

test('base58btc: 先頭の 0 も行って戻る', () => {
  const b = Uint8Array.from([0, 0, 1, 2, 255, 0, 9]);
  assert.deepEqual(base58btcDecode(base58btcEncode(b)), b);
  assert.throws(() => base58btcDecode('0OIl'));
});

test('DAG-CBOR: キーは「短い順→辞書順」、決まっていない符号化は断る', () => {
  assert.equal(Buffer.from(encodeDagCbor({ b: [2, 3], a: 1 })).toString('hex'), 'a2616101616282' + '0203');
  assert.equal(Buffer.from(encodeDagCbor({ aa: 1, b: 2 })).toString('hex'), 'a261620262616101');
  assert.throws(() => decodeDagCbor(Uint8Array.from(Buffer.from('a2616202616101', 'hex'))), /並び/); // {b, a}
  assert.throws(() => decodeDagCbor(Uint8Array.from([0x18, 0x05])), /最短/); // 5 を 2 バイトで
  assert.throws(() => decodeDagCbor(Uint8Array.from([0xfb, 0x3f, 0xf0, 0, 0, 0, 0, 0, 0])), /canonical/); // 1.0
  assert.throws(() => decodeDagCbor(Uint8Array.from([0x01, 0x02])), /余計/);
  const v = { s: 'ほげ', n: -5, f: 1.5, b: Uint8Array.of(1, 2), a: [null, true, false], m: { x: 1 } };
  const back = decodeDagCbor(encodeDagCbor(v));
  assert.deepEqual({ ...back, m: { ...back.m } }, v);
});

test('CID は CIDv1・DAG-CBOR・SHA-256・base58btc（"zdpu" で始まる）', () => {
  const [d0] = goodChain();
  assert.match(d0.cid, /^zdpu/);
  assert.equal(cidOf(d0.bytes), d0.cid);
  assert.equal(openDelegation(d0.bytes).cid, d0.cid);
});

test('cmd の含む・含まない', () => {
  assert.ok(cmdCovers('/coven', '/coven/agent/run'));
  assert.ok(cmdCovers('/coven/agent/run', '/coven/agent/run'));
  assert.ok(!cmdCovers('/coven/agent', '/coven/agentx'));
  assert.ok(!cmdCovers('/coven/agent/run', '/coven/agent'));
});

// ---------------------------------------------------------------- 通るもの

test('主 → くろ → ルーン → 下のボット の3段が通る', () => {
  const ds = goodChain();
  const r = verifyChain(bytesOf(ds), opts());
  assert.deepEqual(r.why, []);
  assert.equal(r.ok, true);
  assert.equal(r.caps.sub, alice.did);
  assert.equal(r.caps.aud, bot.did);
  assert.equal(r.caps.cmd, '/coven/agent/run');
  assert.equal(r.caps.nbf, NOW - 30 * 60); // いちばん遅い nbf
  assert.equal(r.caps.exp, NOW + 2 * H); // いちばん早い exp
  assert.deepEqual(r.caps.cids, ds.map((d) => d.cid));
  assert.equal(r.caps.pol.length, ROOT_POL.length + KURO_POL.length + RUNE_POL.length);

  const args = { channel: CH, scope: { execute: 'ask', edit: 'ask', write_under: ['/Users/alice/work/coven/public'] } };
  assert.equal(evalPolicy(r.caps.pol, args), true);
  // ボットに渡したフォルダの外は、鎖の pol で落ちる
  assert.equal(evalPolicy(r.caps.pol, { ...args, scope: { ...args.scope, write_under: ['/Users/alice/work/coven/src'] } }), false);
  // 部屋がちがう・カードなし（allow）も落ちる
  assert.equal(evalPolicy(r.caps.pol, { ...args, channel: 'c_other' }), false);
  assert.equal(evalPolicy(r.caps.pol, { ...args, scope: { ...args.scope, edit: 'allow' } }), false);
});

test('1枚・2枚の鎖も通る', () => {
  const ds = goodChain();
  assert.equal(verifyChain(bytesOf(ds.slice(0, 1)), opts()).ok, true);
  assert.equal(verifyChain(bytesOf(ds.slice(0, 2)), opts()).ok, true);
});

test('時計のずれ ±60 秒までは通る', () => {
  const ds = goodChain();
  assert.equal(verifyChain(bytesOf(ds), opts({ now: NOW + 2 * H + LIMITS.skew })).ok, true);
  assert.equal(verifyChain(bytesOf(ds), opts({ now: NOW - H - LIMITS.skew })).ok, false); // #2 の nbf はもっと遅い
});

// ---------------------------------------------------------------- 落ちるもの: 権限を広げる

test('cmd を親より広くすると落ちる', () => {
  expectFail(verifyChain(bytesOf(goodChain({ 2: { cmd: '/coven/agent' } })), opts()), /#2: cmd が親より広い/);
  expectFail(verifyChain(bytesOf(goodChain({ 1: { cmd: '/coven' } })), opts()), /#1: cmd が親より広い/);
  expectFail(verifyChain(bytesOf(goodChain({ 1: { cmd: '/coven/agentx' } })), opts()), /#1: cmd が親より広い/);
});

test('pol を親より減らすと落ちる', () => {
  expectFail(verifyChain(bytesOf(goodChain({ 1: { pol: ROOT_POL.slice(1) } })), opts()), /#1: pol が親より減っている/);
  // 文の中身を変える（ask → allow）のも「減った」として落ちる
  const loose = KURO_POL.map((s) => (s[1] === '.scope.edit' ? ['==', '.scope.edit', 'allow'] : s));
  expectFail(verifyChain(bytesOf(goodChain({ 1: { pol: loose } })), opts()), /#1: pol が親より減っている/);
});

// ---------------------------------------------------------------- 落ちるもの: 期限

test('期限をのばすと落ちる（exp が親より遅い）', () => {
  expectFail(verifyChain(bytesOf(goodChain({ 2: { exp: NOW + 21 * H } })), opts()), /#2: exp が親より遅い/);
});

test('nbf を親より早くすると落ちる', () => {
  expectFail(verifyChain(bytesOf(goodChain({ 2: { nbf: NOW - 2 * H } })), opts()), /#2: nbf が親より早い/);
});

test('期限の長さ: 根は 7日・再委任は 24時間まで', () => {
  expectFail(verifyChain(bytesOf(goodChain({ 0: { exp: NOW - H + 7 * DAY + 1 } })), opts()), /#0: 期限が長すぎる/);
  expectFail(verifyChain(bytesOf(goodChain({ 1: { nbf: NOW - 5 * H, exp: NOW + 20 * H } })), opts()), /#1: 期限が長すぎる/);
});

test('期限切れ・まだ始まっていない', () => {
  const ds = bytesOf(goodChain());
  expectFail(verifyChain(ds, opts({ now: NOW + 2 * H + LIMITS.skew + 1 })), /#2: 期限切れ/);
  expectFail(verifyChain(ds, opts({ now: NOW - 30 * 60 - LIMITS.skew - 1 })), /#2: まだ始まっていない/);
});

// ---------------------------------------------------------------- 落ちるもの: 別人・署名

test('根の iss が主じゃない（別人が根を出した）', () => {
  const ds = goodChain();
  const fake = signDelegation(mallory.privateKey, {
    aud: kuro.did, sub: mallory.did, cmd: '/coven/agent', pol: ROOT_POL, nbf: NOW - H, exp: NOW + DAY,
  });
  const r = verifyChain([fake.bytes, ds[1].bytes, ds[2].bytes], opts());
  expectFail(r, /#0: 根の iss が主の鍵じゃない/);
  assert.ok(hasWhy(r, /#1: sub が親とちがう/));
  // 主の鍵を言いかえても、鎖の sub と合わない
  expectFail(verifyChain(bytesOf(ds), opts({ rootKey: mallory.did })), /#0: 根の iss が主の鍵じゃない/);
});

test('途中を別人が出す（iss が親の aud とつながらない）', () => {
  const ds = goodChain();
  const fake = signDelegation(mallory.privateKey, {
    aud: bot.did, sub: alice.did, cmd: '/coven/agent/run', pol: RUNE_POL, nbf: NOW - 30 * 60, exp: NOW + 2 * H,
  });
  expectFail(verifyChain([ds[0].bytes, ds[1].bytes, fake.bytes], opts()), /#2: iss が親の aud とつながらない/);
});

test('別人の鍵で、くろの名前のまま署名する', () => {
  const ds = goodChain();
  const { payload } = openDelegation(ds[1].bytes); // iss = くろ
  const forged = signPayload(mallory.privateKey, { ...payload });
  expectFail(verifyChain([ds[0].bytes, forged, ds[2].bytes], opts()), /#1: 署名が iss の鍵と合わない/);
});

test('1文字の改ざん（部屋の ID・署名）で落ちる', () => {
  const ds = goodChain();
  const b = Uint8Array.from(ds[1].bytes);
  const at = Buffer.from(b).indexOf(Buffer.from(CH));
  assert.ok(at > 0);
  b[at + CH.length - 1] ^= 0x01; // c_kft66budqx → c_kft66budqy
  expectFail(verifyChain([ds[0].bytes, b, ds[2].bytes], opts()), /#1: 署名が iss の鍵と合わない/);

  const s = Uint8Array.from(ds[0].bytes);
  s[5] ^= 0x80; // 署名のバイト
  expectFail(verifyChain([s, ds[1].bytes, ds[2].bytes], opts()), /#0: 署名が iss の鍵と合わない/);
});

// ---------------------------------------------------------------- 落ちるもの: 失効

test('途中の1枚を失効させると、その下も全部だめ', () => {
  const ds = goodChain();
  expectFail(verifyChain(bytesOf(ds), opts({ revoked: [ds[1].cid] })), /#1: 失効している/);
  expectFail(verifyChain(bytesOf(ds), opts({ revoked: new Set([ds[0].cid]) })), /#0: 失効している/);
  // 失効したものより上だけなら通る
  assert.equal(verifyChain(bytesOf(ds.slice(0, 1)), opts({ revoked: [ds[1].cid] })).ok, true);
});

// ---------------------------------------------------------------- 落ちるもの: 強すぎる形・鎖の長さ

test('sub: null・cmd: "/"・cmd に "*"・pol: []・知らない演算子・exp: null は作れないし、通らない', () => {
  const base = { iss: alice.did, aud: kuro.did, sub: alice.did, cmd: '/coven/agent', pol: ROOT_POL, nonce: newNonce(), nbf: NOW - H, exp: NOW + DAY };
  const cases = [
    [{ sub: null }, /sub: null/],
    [{ cmd: '/' }, /cmd: "\/"/],
    [{ cmd: '/coven/*' }, /"\*"/],
    [{ cmd: '/Coven' }, /小文字/],
    [{ pol: [] }, /pol: \[\]/],
    [{ pol: [['regex', '.channel', '.*']] }, /知らない演算子/],
    [{ pol: [['==', '..channel', CH]] }, /セレクタ/],
    [{ exp: null }, /exp: null/],
    [{ nonce: Uint8Array.of(1, 2, 3) }, /nonce/],
    [{ extra: 1 }, /知らない項目/, 'signDelegation は知らない項目を拾わないので、確かめる側だけ'],
  ];
  for (const [over, re, verifyOnly] of cases) {
    const p = { ...base, ...over };
    if (!verifyOnly) assert.throws(() => signDelegation(alice.privateKey, p), re, JSON.stringify(Object.keys(over)));
    expectFail(verifyChain([signPayload(alice.privateKey, p)], opts()), re);
  }
});

test('鎖が4枚以上は落ちる', () => {
  const ds = goodChain();
  const d3 = signDelegation(bot.privateKey, {
    aud: mallory.did, sub: alice.did, cmd: '/coven/agent/run', pol: RUNE_POL, nbf: NOW - 30 * 60, exp: NOW + H,
  });
  expectFail(verifyChain([...bytesOf(ds), d3.bytes], opts()), /鎖が長すぎる/);
});

test('並びがちがう・空・バイト列じゃないものは落ちる', () => {
  const ds = goodChain();
  expectFail(verifyChain([ds[1].bytes, ds[0].bytes], opts()), /根の iss/);
  expectFail(verifyChain([], opts()), /鎖が空/);
  expectFail(verifyChain(['abc'], opts()), /バイト列じゃない/);
  expectFail(verifyChain(bytesOf(ds), { now: NOW }), /rootKey/);
});

// ---------------------------------------------------------------- pol の評価（仕様の例）

test('pol: 仕様の例どおりに評価する', () => {
  const args = {
    from: 'alice@example.com',
    to: ['bob@example.com', 'carol@not.example.com', 'dan@example.com'],
    cc: ['fraud@example.com'],
    n: 5,
    m: { a: 1, b: 2 },
  };
  assert.equal(evalPolicy([['==', '.from', 'alice@example.com']], args), true);
  assert.equal(evalPolicy([['==', '.to[1]', 'carol@not.example.com']], args), true);
  assert.equal(evalPolicy([['==', '.to[-1]', 'dan@example.com']], args), true);
  assert.equal(evalPolicy([['==', '.to[99]?', null]], args), true);
  assert.equal(evalPolicy([['==', '.to[99]', null]], args), false);
  assert.equal(evalPolicy([['==', '.nope', null]], args), true); // ない key は null
  assert.equal(evalPolicy([['==', '.nope.deeper', null]], args), false); // その先は解けない
  assert.equal(evalPolicy([['==', '.nope?.deeper?', null]], args), true);
  assert.equal(evalPolicy([['==', '.to[0:1]', ['bob@example.com']]], args), true);
  assert.equal(evalPolicy([['==', '.["from"]', 'alice@example.com']], args), true);
  assert.equal(evalPolicy([['==', '.m[]', [1, 2]]], args), true);
  assert.equal(evalPolicy([['any', '.to', ['like', '.', '*@example.com']]], args), true);
  assert.equal(evalPolicy([['all', '.to', ['like', '.', '*@example.com']]], args), false);
  assert.equal(evalPolicy([['all', '.m', ['>', '.', 0]]], args), true);
  assert.equal(evalPolicy([['all', '.from', ['>', '.', 0]]], args), false); // 集まりじゃない
  assert.equal(evalPolicy([['>=', '.n', 5], ['<', '.n', 5.5]], args), true);
  assert.equal(evalPolicy([['>', '.from', 1]], args), false); // 数じゃない
  assert.equal(evalPolicy([['!=', '.from', 'x']], args), true);
  assert.equal(evalPolicy([['not', ['==', '.from', 'x']]], args), true);
  assert.equal(evalPolicy([['and', []]], args), true);
  assert.equal(evalPolicy([['or', []]], args), true);
  assert.equal(evalPolicy([['or', [['==', '.n', 1], ['==', '.n', 5]]]], args), true);
  assert.equal(evalPolicy([['all', '.newsletters', ['any', '.recipients', ['==', '.email', 'x']]]], args), false);
});

test('pol: like のエスケープ（仕様の例）', () => {
  const pat = 'Alice\\*, Bob*, Carol.';
  for (const s of ['Alice*, Bob, Carol.', 'Alice*, Bob, Dan, Erin, Carol.', 'Alice*, Bob  , Carol.', 'Alice*, Bob*, Carol.']) {
    assert.equal(evalPolicy([['like', '.', pat]], s), true, s);
  }
  for (const s of ['Alice*, Bob, Carol', 'Alice*, Bob*, Carol!', 'Alice, Bob, Carol.', 'Alice Cooper, Bob, Carol.', ' Alice*, Bob, Carol. ']) {
    assert.equal(evalPolicy([['like', '.', pat]], s), false, s);
  }
  assert.equal(evalPolicy([['like', '.', '*']], 5), false); // 文字列じゃない
});

test('pol: 形がおかしいものは通さない', () => {
  assert.match(checkPolicy([['xor', '.a', 1]]), /知らない演算子/);
  assert.match(checkPolicy([['==', 'a', 1]]), /セレクタ/);
  assert.match(checkPolicy([['==', '.a[]b', 1]]), /セレクタ/);
  assert.match(checkPolicy([['==', '.a[].b', 1]]), /最後だけ/);
  assert.match(checkPolicy([['<', '.a', '1']]), /数だけ/);
  assert.match(checkPolicy([['not', ['==', '.a']]]), /\[op, セレクタ, 値\]/);
  assert.equal(evalPolicy([['xor', '.a', 1]], { a: 1 }), false);
  assert.equal(evalPolicy('nope', {}), false);
});
