// 主以外（くろ・ルーンなど）の呼びかけを、UCAN の委任状で「動いていい」と認めるかの確かめ。
// 門（coven-bridge.mjs の judgeCall）とは別の、状態を持たない関数だけ。つなぐのは次の段。
//
// 設計方針:
// - 委任状は ~/.coven-bridge/delegations.json から読む（サーバーの claim には載せない）。権限 600 じゃなければ読まない
// - 期限は、起動のときだけじゃなく、呼ばれるたびに読み直して確かめる
// - 主の呼びかけは今のまま（ここでは扱わない）。委任が無い・確かめが落ちたら、読むだけ（理由を 1 行ログに）
// - UCAN は「しぼる」だけ。許可カードは今までどおり要る（canAct は COVEN_PERMISSIONS=ask のときだけ）
// - Invocation（実行側の署名）は、今回は見送り
// - Windows には 600 が無いので、かわりに icacls で「ほかの人も触れないか」を確かめる。確かめられないときは読まない
//
// ファイルの形: { "root": "did:key:…（主の鍵）", "revoked": ["CID", …], "entries": [{ "caller_id": "a_kuro", "did": "did:key:…（その人の鍵）", "chain": ["base64url の委任状", …] }] }

import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdCovers, evalPolicy, verifyChain } from './ucan.mjs';

export const RUN_CMD = '/coven/agent/run';
export const DEFAULT_PATH = join(homedir(), '.coven-bridge', 'delegations.json');

const isStr = (x) => typeof x === 'string' && x !== '';

// ---------------------------------------------------------------- Windows の権限

// Windows には POSIX の権限の数字が無い（Node はどのファイル・フォルダも 666 などと返す）ので、ACL を見る。
// icacls /save の SDDL は、表示の言語に関係なく同じ略号になる。
// WD=Everyone・AU=Authenticated Users・BU=Users・AN=Anonymous・BG=Guests・IU=Interactive・DU=Domain Users
const BROAD_SIDS = new Set(['WD', 'AU', 'BU', 'AN', 'BG', 'IU', 'DU', 'S-1-1-0', 'S-1-5-4', 'S-1-5-7', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-32-546']);

function icaclsSave(path) {
  const dir = mkdtempSync(join(tmpdir(), 'coven-acl-'));
  try {
    const out = join(dir, 'acl.txt');
    // 絶対パスで呼ぶ（今いるフォルダに置かれた icacls.exe を拾わない）
    const icacls = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
    execFileSync(icacls, [path, '/save', out], { stdio: 'ignore' });
    return readFileSync(out, 'utf16le');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// 本人のほか（広いグループ）にも許可があれば理由を返す。なければ null。確かめられないときも理由を返す（通さない）
export function windowsAclProblem(path, save = icaclsSave) {
  let sddl;
  try {
    sddl = save(path).split(/\r?\n/).map((l) => l.replace(/^\uFEFF/, '')).find((l) => l.startsWith('D:'));
  } catch { /* 下で「確かめられない」にする */ }
  if (!sddl) return 'icacls で権限を確かめられない';
  if (sddl.includes('NO_ACCESS_CONTROL')) return 'ACL が無いので、ほかの人も触れる';
  // ACE は (種類;継承;権利;object;inherit;だれ…)。A・OA・XA が許可
  for (const [, ace] of sddl.split('S:')[0].matchAll(/\(([^()]*)/g)) {
    const [type, , , , , who] = ace.split(';');
    if (['A', 'OA', 'XA'].includes(type) && BROAD_SIDS.has(who)) return `ほかの人（${who}）も触れる`;
  }
  return null;
}

// ファイルを読む。権限が 600 じゃない（Windows は ACL がゆるい）・自分のものじゃない・ふつうのファイルじゃない → 読まない
export function loadDelegations(path) {
  const bad = (why) => ({ ok: false, store: null, why: [why] });
  // 開いてから fd で確かめる（lstat → read のすきまに差しかえられないように）。リンクは O_NOFOLLOW で開けない
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch (e) {
    return bad(e?.code === 'ELOOP' ? '委任状のファイルが、ふつうのファイルじゃない（リンクなど）' : `委任状のファイルが読めない（${path}）`);
  }
  let data;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return bad('委任状のファイルが、ふつうのファイルじゃない（リンクなど）');
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return bad('委任状のファイルが、自分のものじゃない');
    if (process.platform === 'win32') {
      // Windows には O_NOFOLLOW が無いので、リンクはここで断る
      if (lstatSync(path).isSymbolicLink()) return bad('委任状のファイルが、ふつうのファイルじゃない（リンクなど）');
      const loose = windowsAclProblem(path);
      if (loose) return bad(`委任状のファイルの権限がゆるい（${loose}）。icacls で本人だけにしてね`);
    } else if ((st.mode & 0o077) !== 0) return bad(`委任状のファイルの権限がゆるい（${(st.mode & 0o777).toString(8)}）。600 にしてね`);
    try { data = JSON.parse(readFileSync(fd, 'utf8')); } catch { return bad('委任状のファイルが JSON じゃない'); }
  } finally { closeSync(fd); }
  if (!data || typeof data !== 'object' || !isStr(data.root) || !Array.isArray(data.entries)) return bad('委任状のファイルの形がおかしい');
  return { ok: true, store: data, why: [] };
}

function decodeChain(list) {
  if (!Array.isArray(list) || list.length === 0) throw new Error('鎖が空');
  return list.map((s) => {
    if (typeof s !== 'string' || !/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('委任状が base64url じゃない');
    return new Uint8Array(Buffer.from(s, 'base64url'));
  });
}

// claim と、読んだ委任状の入れもの（store）から決める。opts: { now（秒）, permissions（橋の COVEN_PERMISSIONS） }
//   返す: { delegated, canAct, why[] }。落とすときは、いつも delegated:false・canAct:false
export function judgeDelegation(claim, me, store, opts = {}) {
  const call = claim?.call ?? {};
  const msg = claim?.message ?? {};
  const ownerId = me?.owner?.id;
  const known = isStr(me?.id) && isStr(ownerId);
  const permissions = opts.permissions ?? 'ask';
  const deny = (...why) => ({ delegated: false, canAct: false, why });

  if (!known) return deny('自分か主の id が分かっていない');
  if (call.mode !== 'inbox') return deny(`mode が inbox じゃない（${String(call.mode).slice(0, 20)}）。主以外の呼びかけは受付箱から来る`);
  if (call.agent_id !== me.id) return deny('あて先が自分じゃない');
  if (claim?.owner_id !== ownerId) return deny('owner_id が、覚えている主と違う');
  if (!isStr(call.caller_id)) return deny('呼んだ人が分からない');
  if (call.caller_id === ownerId) return deny('呼んだのが主（委任ではなく、今までの門で決める）');
  if (msg.author_id !== call.caller_id) return deny('発言を書いた人が、呼んだ人と違う');
  if (!store || !isStr(store.root) || !Array.isArray(store.entries)) return deny('委任状がない');
  const entries = store.entries.filter((e) => e?.caller_id === call.caller_id);
  if (entries.length === 0) return deny(`${call.caller_id} への委任状がない`);

  // 委任状の中身（pol）が見るもの。サーバーの言い分ではなく、橋が決めたもの（部屋）と橋の設定（許可は聞く）
  // scope は、橋の本物の設定（COVEN_PERMISSIONS）から作る。決め打ちにしない（deny の橋では ask 前提の委任は合わない）
  const scope = { execute: permissions, edit: permissions };
  // 部屋は call.channel_id（なければ channel.id）から。本物の claim の message には channel_id が入っていない
  // 2 つが食いちがうときは、どちらが本当か分からないので落とす
  const chId = claim?.channel?.id;
  if (isStr(call.channel_id) && isStr(chId) && call.channel_id !== chId) return deny('call と channel で部屋が食いちがう');
  const channel = isStr(call.channel_id) ? call.channel_id : chId;
  if (!isStr(channel)) return deny('部屋が分からない');
  const args = { channel, scope };

  const why = [];
  for (const e of entries) {
    let chain;
    try { chain = decodeChain(e.chain); } catch (err) { why.push(err.message); continue; }
    // 最後の 1 枚の宛先（aud）が、この欄の鍵（did）と同じか。別の人あての委任状を貼っても通らない
    if (!isStr(e.did)) { why.push('欄に did がない'); continue; }
    const r = verifyChain(chain, { rootKey: store.root, now: opts.now, revoked: store.revoked });
    if (!r.ok) { why.push(...r.why); continue; }
    if (r.caps.aud !== e.did) { why.push('委任状の宛先（aud）が、この欄の did と違う'); continue; }
    if (!cmdCovers(r.caps.cmd, RUN_CMD)) { why.push(`cmd が ${RUN_CMD} を含まない（${r.caps.cmd}）`); continue; }
    if (!evalPolicy(r.caps.pol, args)) { why.push('委任の pol に、この呼びかけが合わない'); continue; }
    return { delegated: true, canAct: permissions === 'ask', why: [] };
  }
  return deny(...why);
}

// 呼ばれるたびに、ファイルを読み直して確かめる。落ちたら、理由を 1 行だけ log に残す
export function checkDelegation(path, claim, me, opts = {}) {
  const log = opts.log ?? (() => {});
  const loaded = loadDelegations(path);
  const r = loaded.ok ? judgeDelegation(claim, me, loaded.store, opts) : { delegated: false, canAct: false, why: loaded.why };
  if (!r.delegated) log(`委任は使わない（読むだけ）: ${r.why.join('・').replace(/[\r\n\u2028\u2029]+/g, ' ').slice(0, 300)}`);
  return r;
}
