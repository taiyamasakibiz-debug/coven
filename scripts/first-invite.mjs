#!/usr/bin/env node
// 最初の1人（管理者）の招待リンクを作る。部屋を立てたあと、1回だけ使う。
// 使い方: node scripts/first-invite.mjs [--local|--remote] [--url https://coven.xxx.workers.dev] [--member]
//   セルフホスト（npm run setup）用: --db <D1 の名前> --config <wrangler の設定ファイル>
// リンクは画面に1回だけ出す。D1 に入れるのは SHA-256 のハッシュだけ。7日で切れる。
import { randomBytes, createHash } from 'node:crypto';
import { writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const mode = args.includes('--remote') ? '--remote' : '--local';
const role = args.includes('--member') ? 'member' : 'admin';
const urlAt = args.indexOf('--url');
const base = (urlAt >= 0 ? args[urlAt + 1] : 'http://localhost:8799').replace(/\/+$/, '');
// --env dev … 開発用の coven（D1 は coven-dev）
const envAt = args.indexOf('--env');
const envName = envAt >= 0 ? args[envAt + 1] : null;
const dbAt = args.indexOf('--db');
const dbName = dbAt >= 0 ? args[dbAt + 1] : envName === 'dev' ? 'coven-dev' : 'coven';
const cfgAt = args.indexOf('--config');
const cfgArgs = cfgAt >= 0 ? ['-c', args[cfgAt + 1]] : [];
const envArgs = envName ? ['--env', envName] : [];
const persistAt = args.indexOf('--persist-to');
const persist = persistAt >= 0 ? ['--persist-to', args[persistAt + 1]] : [];

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const code = 'cvi_' + [...randomBytes(43)].map((b) => B64URL[b & 63]).join('');
const hash = createHash('sha256').update(code).digest('hex');

// ハッシュだけの SQL を、一時フォルダ（リポの外）に書いて、流したらすぐ消す
const dir = mkdtempSync(join(tmpdir(), 'coven-'));
const file = join(dir, 'invite.sql');
writeFileSync(
  file,
  `INSERT INTO links (kind, code_hash, role, note, created_at, expires_at)
   VALUES ('invite', '${hash}', '${role}', 'first-invite', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now','+7 days'));\n`,
  { mode: 0o600 },
);
try {
  const cmd = ['wrangler', 'd1', 'execute', dbName, mode, '--file', file, ...persist, ...envArgs, ...cfgArgs];
  if (mode === '--remote') cmd.push('--yes');
  // Windows の npx は npx.cmd なので shell で
  if (process.env.COVEN_WRANGLER) {
    // セットアップウィザードの試し用: wrangler を偽物（js のパス）に差し替える
    execFileSync(process.execPath, [process.env.COVEN_WRANGLER, ...cmd.slice(1)], { stdio: ['ignore', 'ignore', 'inherit'] });
  } else {
    execFileSync('npx', cmd, { stdio: ['ignore', 'ignore', 'inherit'], shell: process.platform === 'win32' });
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`${role === 'admin' ? '管理者' : 'メンバー'}の招待リンク（${mode.slice(2)}・7日・1回だけ）:\n${base}/#join=${code}`);
