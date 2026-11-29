#!/usr/bin/env node
// 委任状（UCAN）を出す、主の手元のコマンド。橋（delegation.mjs）が読む ~/.coven-bridge/delegations.json を作る。
//
//   node bridge/scripts/issue-delegation.mjs keygen [--name owner] [--dir ~/.coven-bridge/keys]
//   node bridge/scripts/issue-delegation.mjs issue --caller-id a_kuro --aud did:key:… --channel c_… [--hours 24]
//                                                  [--key ~/.coven-bridge/keys/owner.pem] [--out ~/.coven-bridge/delegations.json]
//
// 設計方針（既定24時間・単一チャンネル限定）:
// - 秘密鍵は ~/.coven-bridge/keys/（フォルダ 700・鍵 600）にだけ置く。画面・ログ・委任状のファイルには出さない
//   Windows には 700・600 が無いので、ACL が本人（と SYSTEM・管理者）より広くないことを確かめる
// - 委任状は 主 → 呼んだ人 の根 1 枚。cmd=/coven/agent/run・部屋は 1 つだけ・許可は ask だけ・期限は 24 時間まで
// - aud は呼んだ人の did。欄の did と同じにして、橋の宛先チェック（#101）と合わせる
// - ワークスペースや部屋をまたぐ委任・再委任は、次の段
// - 書くときは一時ファイル（600・O_EXCL）に書いてから入れかえる。リンクは開かない

import { createPrivateKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, unlinkSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { didOfPrivateKey, publicKeyFromDid, signDelegation } from '../ucan.mjs';
import { DEFAULT_PATH, RUN_CMD, loadDelegations, windowsAclProblem } from '../delegation.mjs';

export const MAX_HOURS = 24;
export const DEFAULT_KEYS_DIR = join(homedir(), '.coven-bridge', 'keys');
const getuid = typeof process.getuid === 'function' ? () => process.getuid() : null;
const WIN = process.platform === 'win32';

// Windows は権限の数字のかわりに ACL を見る。ゆるい・確かめられないなら断る（勝手に直さない）
function checkAcl(path, what) {
  const loose = windowsAclProblem(path);
  if (loose) throw new Error(`${what}の権限がゆるい（${loose}）。本人だけが触れる場所にしてね: ${path}`);
}

// リンクを開かない印。POSIX で無いなら、黙ってリンクを通さずに断る（Windows はもともと無い）
function nofollow() {
  if (constants.O_NOFOLLOW !== undefined) return constants.O_NOFOLLOW;
  if (process.platform === 'win32') return 0;
  throw new Error('この環境には O_NOFOLLOW がない（リンクを断れないので、書かない・読まない）');
}

// ---------------------------------------------------------------- フォルダとファイル

// 秘密を置くフォルダの親。リンクでない・ふつうのフォルダ・自分のもの・ほかの人が書けない、を確かめる
// （親がゆるいと、ほかの人が鍵のフォルダや委任状のファイルごと入れかえられる）。勝手に直さない
function checkParentDir(dir, what) {
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${what}が、ふつうのフォルダじゃない（リンクなど）: ${dir}`);
  if (getuid && st.uid !== getuid()) throw new Error(`${what}が、自分のものじゃない: ${dir}`);
  if (WIN) return checkAcl(dir, what);
  if ((st.mode & 0o022) !== 0) throw new Error(`${what}の権限がゆるい（${(st.mode & 0o777).toString(8)}。ほかの人が書ける）。700 か 755 にしてね: ${dir}`);
}

// 鍵のフォルダ。なければ 700 で作る。あるなら、ふつうのフォルダ・自分のもの・700 か確かめる（勝手に直さない）
function ensurePrivateDir(dir) {
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  checkParentDir(dirname(dir), '鍵のフォルダの親');
  try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`鍵のフォルダが、ふつうのフォルダじゃない（リンクなど）: ${dir}`);
  if (getuid && st.uid !== getuid()) throw new Error(`鍵のフォルダが、自分のものじゃない: ${dir}`);
  // ゆるければ断る（勝手に直さない。直すのは主）
  if (WIN) return checkAcl(dir, '鍵のフォルダ');
  if ((st.mode & 0o077) !== 0) throw new Error(`鍵のフォルダの権限がゆるい（${(st.mode & 0o777).toString(8)}）。700 にしてね: ${dir}`);
  if ((st.mode & 0o700) !== 0o700) throw new Error(`鍵のフォルダの権限が足りない（${(st.mode & 0o777).toString(8)}）。700 にしてね: ${dir}`);
}

// 新しいファイルを 600 で作って書く（open の時点で 600。umask で広がることはない）。もうある・リンク → 断る
// 書いている途中で落ちたら、作りかけのファイルは消す（O_EXCL で作った、自分のファイルだけ）
function writeNewPrivate(path, text) {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | nofollow();
  let fd;
  try {
    fd = openSync(path, flags, 0o600);
  } catch (e) {
    if (e.code === 'EEXIST') throw new Error(`もうある（上書きしない）: ${path}`);
    throw new Error(`作れない（${e.code}）: ${path}`);
  }
  try {
    try {
      fchmodSync(fd, 0o600); // umask が 0 でも 600 にする
      const buf = Buffer.from(text, 'utf8');
      for (let off = 0; off < buf.length;) off += writeSync(fd, buf, off, buf.length - off);
      fsyncSync(fd);
    } finally { closeSync(fd); }
  } catch (e) {
    try { unlinkSync(path); } catch { /* 消せなくても、元のまちがいを返す */ }
    throw e;
  }
}

// 秘密のファイルを、fd で開いてから確かめて読む（delegation.mjs の loadDelegations と同じやり方）
function readPrivate(path, what) {
  let fd;
  const flags = constants.O_RDONLY | nofollow();
  try { fd = openSync(path, flags); } catch (e) {
    throw new Error(e?.code === 'ELOOP' ? `${what}が、ふつうのファイルじゃない（リンクなど）: ${path}` : `${what}が読めない（${e?.code}）: ${path}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${what}が、ふつうのファイルじゃない（リンクなど）: ${path}`);
    if (getuid && st.uid !== getuid()) throw new Error(`${what}が、自分のものじゃない: ${path}`);
    if (WIN) {
      if (lstatSync(path).isSymbolicLink()) throw new Error(`${what}が、ふつうのファイルじゃない（リンクなど）: ${path}`);
      checkAcl(path, what);
    } else if ((st.mode & 0o077) !== 0) throw new Error(`${what}の権限がゆるい（${(st.mode & 0o777).toString(8)}）。600 にしてね: ${path}`);
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

// 一時ファイル（600）に書いてから入れかえる。途中で落ちても、元のファイルは壊れない
function replacePrivate(path, text) {
  const tmp = `${path}.tmp-${randomBytes(6).toString('hex')}`;
  writeNewPrivate(tmp, text);
  try { renameSync(tmp, path); } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

// ---------------------------------------------------------------- keygen

const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

// 鍵を作って <dir>/<name>.pem（600）に置く。返すのは did と場所だけ（秘密鍵は返さない）
export function keygen({ dir = DEFAULT_KEYS_DIR, name = 'owner' } = {}) {
  if (typeof name !== 'string' || !NAME.test(name)) throw new Error('鍵の名前は 英小文字・数字・_・- だけ（32 字まで）');
  dir = resolve(dir);
  ensurePrivateDir(dir);
  const path = join(dir, `${name}.pem`);
  const { privateKey } = generateKeyPairSync('ed25519');
  const did = didOfPrivateKey(privateKey);
  writeNewPrivate(path, privateKey.export({ format: 'pem', type: 'pkcs8' }));
  return { did, path };
}

// ---------------------------------------------------------------- issue

const CHANNEL = /^c_[A-Za-z0-9]+$/;
const CALLER = /^[A-Za-z0-9_-]{1,64}$/;

// 主 → 呼んだ人 の委任状を作って、委任状のファイルに書く（同じ人の欄は差しかえ）。返すのは cid・exp など（秘密は返さない）
export function issue({ keyPath = join(DEFAULT_KEYS_DIR, 'owner.pem'), callerId, aud, channel, hours = MAX_HOURS, out = DEFAULT_PATH, now } = {}) {
  if (typeof callerId !== 'string' || !CALLER.test(callerId)) throw new Error('呼んだ人の id（--caller-id、例 a_kuro）が要る');
  if (typeof channel !== 'string' || !CHANNEL.test(channel)) throw new Error('部屋の id（--channel、c_ で始まる）が要る');
  try { publicKeyFromDid(aud); } catch (e) { throw new Error(`aud（--aud）は呼んだ人の Ed25519 の did:key: ${e.message}`); }
  if (!Number.isSafeInteger(hours) || hours < 1 || hours > MAX_HOURS) throw new Error(`期限（--hours）は 1〜${MAX_HOURS} 時間の整数`);
  now = now ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('now は秒の整数');

  let privateKey;
  keyPath = resolve(keyPath);
  checkParentDir(dirname(keyPath), '秘密鍵のフォルダ');
  const pem = readPrivate(keyPath, '秘密鍵のファイル');
  try { privateKey = createPrivateKey(pem); } catch { throw new Error(`秘密鍵のファイルが読めない形: ${keyPath}`); }
  const root = didOfPrivateKey(privateKey);
  if (aud === root) throw new Error('aud が主の鍵と同じ（主から主への委任は出さない）');

  out = resolve(out);
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  checkParentDir(dirname(out), '委任状のフォルダ');
  let store = { root, revoked: [], entries: [] };
  let exists = true;
  try { lstatSync(out); } catch (e) { if (e.code === 'ENOENT') exists = false; else throw e; }
  if (exists) {
    const loaded = loadDelegations(out);
    if (!loaded.ok) throw new Error(`いまの委任状のファイルに書き足せない: ${loaded.why.join('・')}`);
    if (loaded.store.root !== root) throw new Error('いまの委任状のファイルの root が、この主の鍵と違う（別の鍵で出したものは混ぜない）');
    store = loaded.store;
  }

  const d = signDelegation(privateKey, {
    aud,
    sub: root,
    cmd: RUN_CMD,
    pol: [['==', '.channel', channel], ['==', '.scope.execute', 'ask'], ['==', '.scope.edit', 'ask']],
    nbf: now,
    exp: now + hours * 3600,
  });
  const entry = { caller_id: callerId, did: aud, chain: [Buffer.from(d.bytes).toString('base64url')] };
  const next = {
    ...store,
    root,
    revoked: Array.isArray(store.revoked) ? store.revoked : [],
    entries: [...store.entries.filter((e) => e?.caller_id !== callerId), entry],
  };
  replacePrivate(out, JSON.stringify(next, null, 2) + '\n');
  return { cid: d.cid, root, aud, callerId, channel, nbf: d.payload.nbf, exp: d.payload.exp, out };
}

// ---------------------------------------------------------------- コマンド

const USAGE = `使い方:
  issue-delegation.mjs keygen [--name owner] [--dir ~/.coven-bridge/keys]
  issue-delegation.mjs issue --caller-id a_kuro --aud did:key:… --channel c_… [--hours ${MAX_HOURS}] [--key 鍵.pem] [--out delegations.json]`;

const FLAGS = {
  keygen: { '--name': 'name', '--dir': 'dir' },
  issue: { '--caller-id': 'callerId', '--aud': 'aud', '--channel': 'channel', '--hours': 'hours', '--key': 'keyPath', '--out': 'out' },
};

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const flags = FLAGS[cmd];
  if (!flags) throw new Error(`知らないコマンド: ${String(cmd ?? '')}\n${USAGE}`);
  const opts = {};
  for (let i = 0; i < rest.length; i += 2) {
    const k = flags[rest[i]];
    if (!k) throw new Error(`知らない引数: ${rest[i]}\n${USAGE}`);
    if (rest[i + 1] === undefined) throw new Error(`${rest[i]} の値がない`);
    if (k in opts) throw new Error(`${rest[i]} が 2 回ある`);
    opts[k] = rest[i + 1];
  }
  if (opts.hours !== undefined) {
    if (!/^\d+$/.test(opts.hours)) throw new Error(`期限（--hours）は 1〜${MAX_HOURS} 時間の整数`);
    opts.hours = Number(opts.hours);
  }
  return { cmd, opts };
}

export function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const { cmd, opts } = parseArgs(argv);
    if (cmd === 'keygen') {
      const r = keygen(opts);
      stdout.write(`鍵を作った（秘密鍵は 600 で置いた。中身は表示しない）\n  did:  ${r.did}\n  場所: ${r.path}\n`);
    } else {
      const r = issue(opts);
      stdout.write(
        `委任状を出した\n  ${r.callerId}（${r.aud}）に ${RUN_CMD}・部屋 ${r.channel} だけ\n` +
        `  期限: ${new Date(r.exp * 1000).toISOString()} まで\n  cid:  ${r.cid}\n  書いた先: ${r.out}（600）\n`,
      );
    }
    return 0;
  } catch (e) {
    // 理由だけを出す（スタックや、読んだファイルの中身は出さない）
    stderr.write(`できなかった: ${String(e?.message ?? e).replace(/-----BEGIN[\s\S]*?-----END[^\n]*/g, '[伏せた]')}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
