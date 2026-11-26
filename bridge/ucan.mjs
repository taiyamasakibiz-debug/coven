// UCAN 1.0 の委任（Delegation）を作る・確かめる、純粋な関数だけの小さな実装。
// 外のライブラリは使わない（署名は node:crypto の Ed25519、DAG-CBOR・base58btc・CID はここで最小限だけ作る）。
//
// 一次資料: https://github.com/ucan-wg/spec （Envelope・Canonicalization）
//           https://github.com/ucan-wg/delegation （payload・Policy・Validation）  ucan/dlg@1.0.0-rc.1
//
// coven で足している決まり（仕様より厳しくしているところ）:
// - sub: null（パワーライン）・cmd: "/"・cmd に "*"・pol: [] は受けつけない
// - 知らない演算子・知らないセレクタは受けつけない（通さない）
// - exp: null（期限なし）は受けつけない。nbf も必ず入れる（期限の長さを測るため）
// - 子の cmd は親の cmd と同じか内側。子の pol は親の pol の文を全部ふくむ（足すだけ）
// - 子の exp ≦ 親の exp、子の nbf ≧ 親の nbf。期限の長さは 根 7日・再委任 24時間まで
// - 鎖は 3 枚まで。署名は Ed25519 だけ。DAG-CBOR は決まった並び（ちがえば CID が変わるので断る）
// 実行（Invocation）の確かめと judgeCall へのつなぎは、次の段でやる。

import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify,
} from 'node:crypto';

export const DELEGATION_TAG = 'ucan/dlg@1.0.0-rc.1';
// Varsig v1 ヘッダー: Ed25519 で署名・DAG-CBOR で符号化（仕様の例 "NAHtAe0BE3E" と同じ）
export const VARSIG_ED25519_DAGCBOR = Uint8Array.from([0x34, 0x01, 0xed, 0x01, 0xed, 0x01, 0x13, 0x71]);

export const LIMITS = Object.freeze({
  maxDepth: 3,
  maxRootTtl: 7 * 24 * 3600, // 根（主 → くろ）
  maxDelegateTtl: 24 * 3600, // 再委任
  maxInvocationTtl: 10 * 60, // 実行（次の段で使う）
  skew: 60, // 時計のずれ（秒）
  minNonceBytes: 12,
});

// ---------------------------------------------------------------- bytes

const te = new TextEncoder();
const td = new TextDecoder('utf-8', { fatal: true });

function concat(chunks) {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function compareBytes(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

const isBytes = (v) => v instanceof Uint8Array;
function isMap(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v) || isBytes(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

// ---------------------------------------------------------------- base58btc

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function base58btcEncode(bytes) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let s = '1'.repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) s += B58[digits[i]];
  return s;
}

export function base58btcDecode(str) {
  if (typeof str !== 'string') throw new Error('base58btc: 文字列じゃない');
  let zeros = 0;
  while (zeros < str.length && str[zeros] === '1') zeros++;
  const bytes = [];
  for (let i = zeros; i < str.length; i++) {
    const v = B58.indexOf(str[i]);
    if (v < 0) throw new Error('base58btc: 使えない文字');
    let carry = v;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) { bytes.push(carry & 0xff); carry >>= 8; }
  }
  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[out.length - 1 - i] = bytes[i];
  return out;
}

// ---------------------------------------------------------------- DAG-CBOR（使う分だけ）
// 使える型: null・true/false・整数（53ビットまで）・小数（float64）・文字列・バイト列・配列・文字列キーの map
// タグ（CID など）・不定長・undefined・NaN/Infinity は扱わない（来たら断る）

function head(major, n) {
  const m = major << 5;
  if (n < 24) return Uint8Array.of(m | n);
  if (n < 0x100) return Uint8Array.of(m | 24, n);
  if (n < 0x10000) return Uint8Array.of(m | 25, n >> 8, n & 0xff);
  if (n < 0x100000000) return Uint8Array.of(m | 26, n >>> 24, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff);
  const b = new Uint8Array(9);
  b[0] = m | 27;
  new DataView(b.buffer).setBigUint64(1, BigInt(n));
  return b;
}

function sortedKeys(obj) {
  const keys = Object.keys(obj).map((k) => [k, te.encode(k)]);
  // DAG-CBOR の並び: 長さが短い順、同じ長さならバイトの辞書順
  keys.sort((a, b) => (a[1].length - b[1].length) || compareBytes(a[1], b[1]));
  return keys;
}

function encodeInto(v, out, depth) {
  if (depth > 64) throw new Error('DAG-CBOR: 入れ子が深すぎる');
  if (v === null) { out.push(Uint8Array.of(0xf6)); return; }
  if (v === true) { out.push(Uint8Array.of(0xf5)); return; }
  if (v === false) { out.push(Uint8Array.of(0xf4)); return; }
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('DAG-CBOR: NaN・Infinity は使えない');
    if (Number.isInteger(v)) {
      if (!Number.isSafeInteger(v)) throw new Error('DAG-CBOR: 53ビットを超える整数は使えない');
      out.push(v >= 0 ? head(0, v) : head(1, -1 - v));
      return;
    }
    const b = new Uint8Array(9);
    b[0] = 0xfb;
    new DataView(b.buffer).setFloat64(1, v);
    out.push(b);
    return;
  }
  if (typeof v === 'string') { const b = te.encode(v); out.push(head(3, b.length), b); return; }
  if (isBytes(v)) { out.push(head(2, v.length), v); return; }
  if (Array.isArray(v)) {
    out.push(head(4, v.length));
    for (const x of v) encodeInto(x, out, depth + 1);
    return;
  }
  if (isMap(v)) {
    const keys = sortedKeys(v);
    out.push(head(5, keys.length));
    for (const [k, kb] of keys) {
      if (v[k] === undefined) throw new Error(`DAG-CBOR: ${k} が undefined`);
      out.push(head(3, kb.length), kb);
      encodeInto(v[k], out, depth + 1);
    }
    return;
  }
  throw new Error(`DAG-CBOR: この型は使えない (${typeof v})`);
}

export function encodeDagCbor(v) {
  const out = [];
  encodeInto(v, out, 0);
  return concat(out);
}

export function decodeDagCbor(bytes) {
  if (!isBytes(bytes)) throw new Error('DAG-CBOR: バイト列じゃない');
  let p = 0;
  const need = (n) => { if (p + n > bytes.length) throw new Error('DAG-CBOR: 途中で切れている'); };
  const readArg = (ai) => {
    if (ai < 24) return ai;
    let n;
    if (ai === 24) { need(1); n = bytes[p]; p += 1; if (n < 24) throw new Error('DAG-CBOR: 長さの書き方が最短じゃない'); return n; }
    if (ai === 25) { need(2); n = (bytes[p] << 8) | bytes[p + 1]; p += 2; if (n < 0x100) throw new Error('DAG-CBOR: 長さの書き方が最短じゃない'); return n; }
    if (ai === 26) { need(4); n = new DataView(bytes.buffer, bytes.byteOffset + p, 4).getUint32(0); p += 4; if (n < 0x10000) throw new Error('DAG-CBOR: 長さの書き方が最短じゃない'); return n; }
    if (ai === 27) {
      need(8);
      const big = new DataView(bytes.buffer, bytes.byteOffset + p, 8).getBigUint64(0); p += 8;
      if (big < 0x100000000n) throw new Error('DAG-CBOR: 長さの書き方が最短じゃない');
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('DAG-CBOR: 53ビットを超える整数は使えない');
      return Number(big);
    }
    throw new Error('DAG-CBOR: 不定長・予約の書き方は使えない');
  };
  const item = (depth) => {
    if (depth > 64) throw new Error('DAG-CBOR: 入れ子が深すぎる');
    need(1);
    const ib = bytes[p++];
    const major = ib >> 5;
    const ai = ib & 0x1f;
    switch (major) {
      case 0: return readArg(ai);
      case 1: { const n = readArg(ai); return -1 - n; }
      case 2: { const n = readArg(ai); need(n); const b = bytes.slice(p, p + n); p += n; return b; }
      case 3: { const n = readArg(ai); need(n); const s = td.decode(bytes.subarray(p, p + n)); p += n; return s; }
      case 4: { const n = readArg(ai); const a = []; for (let i = 0; i < n; i++) a.push(item(depth + 1)); return a; }
      case 5: {
        const n = readArg(ai);
        const m = Object.create(null);
        let prev = null;
        for (let i = 0; i < n; i++) {
          need(1);
          if (bytes[p] >> 5 !== 3) throw new Error('DAG-CBOR: map のキーが文字列じゃない');
          const k = item(depth + 1);
          const kb = te.encode(k);
          if (prev && ((prev.length - kb.length) || compareBytes(prev, kb)) >= 0) {
            throw new Error('DAG-CBOR: map のキーの並びが決まった順じゃない（か重なっている）');
          }
          prev = kb;
          m[k] = item(depth + 1);
        }
        return m;
      }
      case 6: throw new Error('DAG-CBOR: タグは使えない');
      default:
        if (ib === 0xf4) return false;
        if (ib === 0xf5) return true;
        if (ib === 0xf6) return null;
        if (ib === 0xfb) {
          need(8);
          const f = new DataView(bytes.buffer, bytes.byteOffset + p, 8).getFloat64(0); p += 8;
          if (!Number.isFinite(f)) throw new Error('DAG-CBOR: NaN・Infinity は使えない');
          return f;
        }
        throw new Error('DAG-CBOR: この単純値は使えない');
    }
  };
  const v = item(0);
  if (p !== bytes.length) throw new Error('DAG-CBOR: 後ろに余計なバイトがある');
  // 決まった符号化か（整数で書ける小数を float で書いた、なども含めて）。ちがえば CID が2つになるので断る
  if (!bytesEqual(encodeDagCbor(v), bytes)) throw new Error('DAG-CBOR: 決まった符号化（canonical）になっていない');
  return v;
}

// ---------------------------------------------------------------- CID・did:key・鍵

// CIDv1・DAG-CBOR(0x71)・SHA-256(0x12, 32)・base58btc（"z"）→ いつも "zdpu" で始まる
export function cidOf(bytes) {
  const digest = createHash('sha256').update(bytes).digest();
  return 'z' + base58btcEncode(concat([Uint8Array.of(0x01, 0x71, 0x12, 0x20), digest]));
}

const ED25519_PUB = [0xed, 0x01];

export function didFromPublicKey(raw) {
  if (!isBytes(raw) || raw.length !== 32) throw new Error('Ed25519 の公開鍵は 32 バイト');
  return 'did:key:z' + base58btcEncode(concat([Uint8Array.from(ED25519_PUB), raw]));
}

export function publicKeyFromDid(did) {
  if (typeof did !== 'string' || !did.startsWith('did:key:z')) throw new Error('did:key（base58btc）じゃない');
  const b = base58btcDecode(did.slice('did:key:z'.length));
  if (b.length !== 34 || b[0] !== ED25519_PUB[0] || b[1] !== ED25519_PUB[1]) throw new Error('Ed25519 の did:key じゃない');
  return b.slice(2);
}

function keyObjectFromDid(did) {
  const raw = publicKeyFromDid(did);
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(raw).toString('base64url') }, format: 'jwk' });
}

export function didOfPrivateKey(privateKey) {
  const key = privateKey?.asymmetricKeyType ? privateKey : createPrivateKey(privateKey);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Ed25519 の鍵じゃない');
  const { x } = createPublicKey(key).export({ format: 'jwk' });
  return didFromPublicKey(new Uint8Array(Buffer.from(x, 'base64url')));
}

// テストや、主の手元のコマンドで使う。秘密の鍵はここで保存しない（呼んだ側が持つ）
export function generateKeyPair() {
  const { privateKey } = generateKeyPairSync('ed25519');
  return { privateKey, did: didOfPrivateKey(privateKey) };
}

export function newNonce(n = LIMITS.minNonceBytes) {
  return new Uint8Array(randomBytes(n));
}

// ---------------------------------------------------------------- command

export function checkCommand(cmd) {
  if (typeof cmd !== 'string') return 'cmd が文字列じゃない';
  if (cmd === '/') return 'cmd: "/"（なんでもできる）は受けつけない';
  if (cmd.includes('*')) return 'cmd に "*" は使えない';
  if (!/^(\/[^/]+)+$/.test(cmd)) return `cmd の形がおかしい（"/" で始まり、"/" で区切り、最後に "/" をつけない）: ${cmd}`;
  if (cmd !== cmd.toLowerCase()) return `cmd は小文字だけ: ${cmd}`;
  return null;
}

// parent が child を含むか（"/coven" は "/coven/agent/run" を含む。"/coven2" は含まない）
export function cmdCovers(parent, child) {
  return child === parent || child.startsWith(parent + '/');
}

// ---------------------------------------------------------------- policy

const SEL_IDENT = /^[A-Za-z_][A-Za-z0-9_]*/;

// セレクタを分解する。知らない書き方は例外
export function parseSelector(sel) {
  if (typeof sel !== 'string' || sel[0] !== '.') throw new Error(`セレクタは "." で始める: ${String(sel)}`);
  const segs = [];
  let i = 1;
  const field = () => {
    const m = SEL_IDENT.exec(sel.slice(i));
    if (!m) throw new Error(`セレクタの形がおかしい: ${sel}`);
    segs.push({ t: 'key', k: m[0], opt: false });
    i += m[0].length;
  };
  if (i < sel.length && sel[i] !== '[' && sel[i] !== '?') field();
  while (i < sel.length) {
    const c = sel[i];
    if (c === '.') { i++; field(); continue; }
    if (c === '?') {
      if (!segs.length) throw new Error(`セレクタの形がおかしい: ${sel}`);
      segs[segs.length - 1].opt = true;
      i++;
      continue;
    }
    if (c !== '[') throw new Error(`セレクタの形がおかしい: ${sel}`);
    const end = sel[i + 1] === '"' ? closeQuote(sel, i + 1) + 1 : sel.indexOf(']', i);
    if (end < 0 || sel[end] !== ']') throw new Error(`セレクタの "[" が閉じていない: ${sel}`);
    const inner = sel.slice(i + 1, end);
    i = end + 1;
    if (inner === '') { segs.push({ t: 'values', opt: false }); continue; }
    if (inner[0] === '"') { segs.push({ t: 'key', k: JSON.parse(inner), opt: false }); continue; }
    if (/^-?\d+$/.test(inner)) { segs.push({ t: 'index', n: Number(inner), opt: false }); continue; }
    const sm = /^(-?\d+)?:(-?\d+)?$/.exec(inner);
    if (sm) {
      segs.push({ t: 'slice', a: sm[1] === undefined ? null : Number(sm[1]), b: sm[2] === undefined ? null : Number(sm[2]), opt: false });
      continue;
    }
    throw new Error(`セレクタの "[...]" が読めない: ${sel}`);
  }
  // "[]" のあとに続く道は、仕様の意味がはっきりしないので受けつけない（知らないものは通さない）
  const vi = segs.findIndex((s) => s.t === 'values');
  if (vi >= 0 && vi !== segs.length - 1) throw new Error(`"[]" はセレクタの最後だけ: ${sel}`);
  return segs;
}

function closeQuote(s, start) {
  for (let i = start + 1; i < s.length; i++) {
    if (s[i] === '\\') { i++; continue; }
    if (s[i] === '"') return i;
  }
  return -1;
}

const FAIL = Symbol('fail');

function resolveSelector(segs, data) {
  let cur = data;
  for (const s of segs) {
    let next = FAIL;
    if (s.t === 'key') {
      if (isMap(cur)) next = Object.hasOwn(cur, s.k) ? cur[s.k] : null;
    } else if (s.t === 'index') {
      if (Array.isArray(cur) || isBytes(cur)) {
        const idx = s.n < 0 ? cur.length + s.n : s.n;
        if (idx >= 0 && idx < cur.length) next = cur[idx];
      }
    } else if (s.t === 'slice') {
      if (Array.isArray(cur) || isBytes(cur)) next = cur.slice(s.a ?? 0, s.b ?? cur.length);
    } else if (s.t === 'values') {
      if (Array.isArray(cur)) next = cur;
      else if (isMap(cur)) next = Object.values(cur);
    }
    if (next === FAIL) {
      if (!s.opt) return FAIL;
      next = null;
    }
    cur = next;
  }
  return cur;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  if (isBytes(a) && isBytes(b)) return bytesEqual(a, b);
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (isMap(a) && isMap(b)) {
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    return ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function globMatch(pattern, s) {
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\' && pattern[i + 1] === '*') { re += '\\*'; i++; continue; }
    if (c === '*') { re += '[\\s\\S]*'; continue; }
    re += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  return new RegExp(re + '$', 'u').test(s);
}

const CMP = new Set(['<', '<=', '>', '>=']);

// 文1つの形を確かめる。問題があれば理由の文字列、なければ null
export function checkStatement(st) {
  if (!Array.isArray(st) || typeof st[0] !== 'string') return `pol の文の形がおかしい: ${safeJson(st)}`;
  const [op] = st;
  const sel = (s) => { try { parseSelector(s); return null; } catch (e) { return e.message; } };
  switch (op) {
    case '==': case '!=':
      if (st.length !== 3) return `${op} は [op, セレクタ, 値]`;
      return sel(st[1]) ?? checkIpld(st[2]);
    case '<': case '<=': case '>': case '>=':
      if (st.length !== 3) return `${op} は [op, セレクタ, 数]`;
      return sel(st[1]) ?? (typeof st[2] === 'number' && Number.isFinite(st[2]) ? null : `${op} の比べる相手は数だけ`);
    case 'like':
      if (st.length !== 3) return 'like は [op, セレクタ, パターン]';
      return sel(st[1]) ?? (typeof st[2] === 'string' ? null : 'like のパターンは文字列だけ');
    case 'and': case 'or':
      if (st.length !== 2 || !Array.isArray(st[1])) return `${op} は [op, [文…]]`;
      for (const x of st[1]) { const e = checkStatement(x); if (e) return e; }
      return null;
    case 'not':
      if (st.length !== 2) return 'not は [op, 文]';
      return checkStatement(st[1]);
    case 'all': case 'any':
      if (st.length !== 3) return `${op} は [op, セレクタ, 文]`;
      return sel(st[1]) ?? checkStatement(st[2]);
    default:
      return `知らない演算子: ${safeJson(op)}`;
  }
}

function checkIpld(v) {
  try { encodeDagCbor(v); return null; } catch (e) { return e.message; }
}

function safeJson(v) {
  try { return JSON.stringify(v); } catch { return String(v); }
}

export function checkPolicy(pol) {
  if (!Array.isArray(pol)) return 'pol が配列じゃない';
  if (pol.length === 0) return 'pol: []（条件なし）は受けつけない';
  for (const st of pol) { const e = checkStatement(st); if (e) return e; }
  return null;
}

function evalStatement(st, data) {
  const [op] = st;
  switch (op) {
    case '==': case '!=': {
      const v = resolveSelector(parseSelector(st[1]), data);
      const eq = v !== FAIL && deepEqual(v, st[2]);
      return op === '==' ? eq : !eq; // != は ["not", ["==", …]] と同じ（仕様どおり）
    }
    case '<': case '<=': case '>': case '>=': {
      const v = resolveSelector(parseSelector(st[1]), data);
      if (typeof v !== 'number') return false;
      return op === '<' ? v < st[2] : op === '<=' ? v <= st[2] : op === '>' ? v > st[2] : v >= st[2];
    }
    case 'like': {
      const v = resolveSelector(parseSelector(st[1]), data);
      return typeof v === 'string' && globMatch(st[2], v);
    }
    case 'and': return st[1].every((x) => evalStatement(x, data));
    case 'or': return st[1].length === 0 || st[1].some((x) => evalStatement(x, data));
    case 'not': return !evalStatement(st[1], data);
    case 'all': case 'any': {
      const v = resolveSelector(parseSelector(st[1]), data);
      let items;
      if (Array.isArray(v)) items = v;
      else if (isMap(v)) items = Object.values(v);
      else return false;
      return op === 'all' ? items.every((x) => evalStatement(st[2], x)) : items.some((x) => evalStatement(st[2], x));
    }
    default: return false;
  }
}

// args が pol を全部満たすか。形がおかしい pol は、いつも false（通さない）
export function evalPolicy(pol, args) {
  if (!Array.isArray(pol)) return false;
  for (const st of pol) if (checkStatement(st)) return false;
  try {
    return pol.every((st) => evalStatement(st, args));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 封筒（Envelope）

const PAYLOAD_KEYS = new Set(['iss', 'aud', 'sub', 'cmd', 'pol', 'nonce', 'meta', 'nbf', 'exp']);

// payload の形を coven の決まりで確かめる。理由の配列を返す（空ならOK）
export function checkDelegationPayload(p) {
  const why = [];
  if (!isMap(p)) return ['payload が map じゃない'];
  for (const k of Object.keys(p)) if (!PAYLOAD_KEYS.has(k)) why.push(`知らない項目: ${k}`);
  for (const k of ['iss', 'aud']) {
    try { publicKeyFromDid(p[k]); } catch (e) { why.push(`${k}: ${e.message}`); }
  }
  if (p.sub === null) why.push('sub: null（パワーライン）は受けつけない');
  else { try { publicKeyFromDid(p.sub); } catch (e) { why.push(`sub: ${e.message}`); } }
  const ce = checkCommand(p.cmd);
  if (ce) why.push(ce);
  const pe = checkPolicy(p.pol);
  if (pe) why.push(pe);
  if (!isBytes(p.nonce) || p.nonce.length < LIMITS.minNonceBytes) why.push(`nonce は ${LIMITS.minNonceBytes} バイト以上のバイト列`);
  if (p.meta !== undefined && !isMap(p.meta)) why.push('meta は map だけ');
  if (p.exp === null) why.push('exp: null（期限なし）は受けつけない');
  else if (!Number.isSafeInteger(p.exp) || p.exp < 0) why.push('exp は秒の整数');
  if (!Number.isSafeInteger(p.nbf) || p.nbf < 0) why.push('nbf は秒の整数（coven では必ず入れる）');
  if (Number.isSafeInteger(p.exp) && Number.isSafeInteger(p.nbf) && p.exp <= p.nbf) why.push('exp が nbf より前');
  return why;
}

// 形は確かめずに、payload に署名して封筒（DAG-CBOR のバイト列）にする。ふつうは signDelegation を使う
export function signPayload(privateKey, payload) {
  const sigPayload = { h: VARSIG_ED25519_DAGCBOR, [DELEGATION_TAG]: payload };
  const sig = new Uint8Array(sign(null, encodeDagCbor(sigPayload), privateKey));
  return encodeDagCbor([sig, sigPayload]);
}

// 委任状を1枚作る。iss は鍵から決める。nonce を省いたら 12 バイトの乱数
export function signDelegation(privateKey, { aud, sub, cmd, pol, nbf, exp, meta, nonce } = {}) {
  const payload = { iss: didOfPrivateKey(privateKey), aud, sub, cmd, pol, nonce: nonce ?? newNonce(), nbf, exp };
  if (meta !== undefined) payload.meta = meta;
  const why = checkDelegationPayload(payload);
  if (why.length) throw new Error('委任状の形がおかしい: ' + why.join(' / '));
  const bytes = signPayload(privateKey, payload);
  return { bytes, cid: cidOf(bytes), payload };
}

// 封筒をほどいて、署名まで確かめる。だめなら例外
export function openDelegation(bytes) {
  const env = decodeDagCbor(bytes);
  if (!Array.isArray(env) || env.length !== 2 || !isBytes(env[0]) || !isMap(env[1])) throw new Error('封筒の形がおかしい');
  const [sig, sp] = env;
  const keys = Object.keys(sp);
  if (keys.length !== 2 || !isBytes(sp.h) || !Object.hasOwn(sp, DELEGATION_TAG)) throw new Error(`封筒の中が ${DELEGATION_TAG} じゃない`);
  if (!bytesEqual(sp.h, VARSIG_ED25519_DAGCBOR)) throw new Error('Varsig ヘッダーが Ed25519＋DAG-CBOR じゃない');
  const payload = sp[DELEGATION_TAG];
  if (!isMap(payload)) throw new Error('payload が map じゃない');
  let key;
  try { key = keyObjectFromDid(payload.iss); } catch (e) { throw new Error(`iss: ${e.message}`); }
  if (sig.length !== 64 || !verify(null, encodeDagCbor(sp), key, sig)) throw new Error('署名が iss の鍵と合わない');
  return { payload, cid: cidOf(bytes) };
}

// ---------------------------------------------------------------- 鎖を確かめる

// chain: 委任状（バイト列）の配列。根（主が出したもの）から順に。
// opts: { rootKey: 主の did:key, now: 秒, revoked: 失効した CID の配列か Set, ...LIMITS の上書き }
// 返す: { ok, caps, why[] }。caps は ok のときだけ { sub, aud, cmd, pol, nbf, exp, cids }
export function verifyChain(chain, opts = {}) {
  const lim = { ...LIMITS, ...opts };
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const revoked = opts.revoked instanceof Set ? opts.revoked : new Set(opts.revoked ?? []);
  const why = [];
  const fail = () => ({ ok: false, caps: null, why });

  if (!Array.isArray(chain) || chain.length === 0) { why.push('鎖が空'); return fail(); }
  if (chain.length > lim.maxDepth) { why.push(`鎖が長すぎる（${chain.length} 枚・${lim.maxDepth} 枚まで）`); return fail(); }
  try { publicKeyFromDid(opts.rootKey); } catch (e) { why.push(`rootKey: ${e.message}`); return fail(); }
  if (!Number.isSafeInteger(now)) { why.push('now は秒の整数'); return fail(); }

  const items = [];
  for (let i = 0; i < chain.length; i++) {
    const tag = `#${i}`;
    if (!isBytes(chain[i])) { why.push(`${tag}: バイト列じゃない`); items.push(null); continue; }
    let opened;
    try { opened = openDelegation(chain[i]); } catch (e) { why.push(`${tag}: ${e.message}`); items.push(null); continue; }
    const { payload: p, cid } = opened;
    for (const w of checkDelegationPayload(p)) why.push(`${tag}: ${w}`);
    if (revoked.has(cid)) why.push(`${tag}: 失効している（${cid}）。これより下は全部無効`);
    if (Number.isSafeInteger(p.exp) && Number.isSafeInteger(p.nbf)) {
      const maxTtl = i === 0 ? lim.maxRootTtl : lim.maxDelegateTtl;
      if (p.exp - p.nbf > maxTtl) why.push(`${tag}: 期限が長すぎる（${p.exp - p.nbf} 秒・${maxTtl} 秒まで）`);
      if (now < p.nbf - lim.skew) why.push(`${tag}: まだ始まっていない（nbf ${p.nbf}）`);
      if (now > p.exp + lim.skew) why.push(`${tag}: 期限切れ（exp ${p.exp}）`);
    }
    items.push({ p, cid });
  }

  // 根: 主が、主について出したもの
  const root = items[0];
  if (root) {
    if (root.p.iss !== opts.rootKey) why.push('#0: 根の iss が主の鍵じゃない');
    if (root.p.sub !== opts.rootKey) why.push('#0: 根の sub が主の鍵じゃない');
  }

  // 親と子のつながりと減衰
  for (let i = 1; i < items.length; i++) {
    const par = items[i - 1]?.p;
    const ch = items[i]?.p;
    if (!par || !ch) continue;
    const tag = `#${i}`;
    if (ch.iss !== par.aud) why.push(`${tag}: iss が親の aud とつながらない`);
    if (ch.sub !== par.sub) why.push(`${tag}: sub が親とちがう`);
    if (typeof ch.cmd === 'string' && typeof par.cmd === 'string' && !cmdCovers(par.cmd, ch.cmd)) {
      why.push(`${tag}: cmd が親より広い（親 ${par.cmd} ・子 ${ch.cmd}）`);
    }
    if (Array.isArray(ch.pol) && Array.isArray(par.pol)) {
      const missing = par.pol.filter((ps) => !ch.pol.some((cs) => deepEqual(ps, cs)));
      if (missing.length) why.push(`${tag}: pol が親より減っている（${missing.map(safeJson).join(', ')}）`);
    }
    if (Number.isSafeInteger(ch.exp) && Number.isSafeInteger(par.exp) && ch.exp > par.exp) why.push(`${tag}: exp が親より遅い（期限をのばしている）`);
    if (Number.isSafeInteger(ch.nbf) && Number.isSafeInteger(par.nbf) && ch.nbf < par.nbf) why.push(`${tag}: nbf が親より早い`);
  }

  if (why.length) return fail();

  const ps = items.map((x) => x.p);
  const leaf = ps[ps.length - 1];
  return {
    ok: true,
    why,
    caps: {
      sub: root.p.sub,
      aud: leaf.aud,
      cmd: leaf.cmd,
      pol: ps.flatMap((p) => p.pol), // 鎖の全部の pol（実行の args は、これを全部満たす）
      nbf: Math.max(...ps.map((p) => p.nbf)),
      exp: Math.min(...ps.map((p) => p.exp)),
      cids: items.map((x) => x.cid),
    },
  };
}
