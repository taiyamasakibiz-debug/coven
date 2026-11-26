// 橋のキットを、いまの OS で本当に動かして確かめる（サーバーは使わない。src/kitbuild.ts で組み立てる）。
//   Mac・Linux: .sh を一時フォルダの HOME で動かす（常駐は「試し」で、launchctl / systemctl は動かさない）
//   Windows:    .ps1 を一時フォルダの USERPROFILE で、Windows PowerShell 5.1 で動かす。
//               -Resident でタスクスケジューラに本当に登録して、起きた橋を stop.ps1 で止め、uninstall.ps1 で外す
// 動かし方: node test/kit-local.mjs（GitHub Actions の windows-latest / ubuntu-latest / macos-latest でも回す）
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildKit } from '../src/kitbuild.ts';
import { windowsAclLoose } from '../bridge/coven-bridge.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WIN = process.platform === 'win32';
// Windows の runner は checkout で改行が CRLF になることがあるので、LF にそろえて読む
const read = (f) => readFileSync(join(ROOT, 'public', 'bridge-kit', f), 'utf8').replace(/\r\n/g, '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const token = 'cvb_kittest' + Math.random().toString(36).slice(2);
const handle = 'kittest' + Math.floor(Math.random() * 1e6);
const kit = buildKit({
  os: WIN ? 'windows' : 'unix',
  agent: 'codex',
  template: read(WIN ? 'kit.ps1' : 'kit.sh'),
  sources: ['coven-bridge.mjs', 'ucan.mjs', 'delegation.mjs', 'package.json', 'package-lock.json'].map(read),
  handle,
  origin: 'http://localhost:9',
  host: 'localhost:9',
  site: 'localhost',
  day: new Date().toISOString().slice(0, 10),
  token,
});

const home = mkdtempSync(join(tmpdir(), 'coven-kit-home-'));
const work = mkdtempSync(join(tmpdir(), 'coven-kit-work-'));
const dir = join(home, '.coven-bridge', `localhost-${handle}`);
const file = join(home, kit.filename);
let ok = 0;
const check = (name, cond, more = '') => {
  assert.ok(cond, `${name} ${more}`);
  ok++;
  console.log('  ✓', name);
};

try {
  writeFileSync(file, kit.script);
  if (WIN) {
    const ps = (args, env = {}) =>
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], {
        env: { ...process.env, USERPROFILE: home, ...env },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    const psc = (cmd) => ps(['-Command', cmd]);
    // この橋のプロセス（node と、start.ps1 を動かす powershell）の数。数える powershell 自身は除く
    const bridgeProcs = (what = '\\') =>
      psc(`@(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains('${dir}${what}') }).Count`).trim();

    const out = ps(['-File', file, '-AgentCwd', work, '-Resident']);
    console.log(out);
    check('キットは消える', !existsSync(file));
    check('トークンが置かれる', readFileSync(join(dir, 'token'), 'utf8').trim() === token);
    check('トークンは自分だけ（icacls にみんなが無い）', windowsAclLoose(join(dir, 'token')) === null, execFileSync('icacls', [join(dir, 'token')], { encoding: 'utf8' }));
    check('フォルダも自分だけ', windowsAclLoose(dir) === null);
    check('橋のコードが同じ', readFileSync(join(dir, 'app', 'coven-bridge.mjs'), 'utf8').replace(/\r\n/g, '\n').trimEnd() === read('coven-bridge.mjs').trimEnd());
    check('npm ci で ws が入る', existsSync(join(dir, 'app', 'node_modules', 'ws')));
    const start = readFileSync(join(dir, 'start.ps1'), 'utf8');
    check('start.ps1 に Codex の設定', start.includes("$env:AGENT_MODE = 'read-only'") && start.includes("$env:COVEN_INBOX = 'off'"));
    check('start.ps1 にトークンが入らない', !start.includes('cvb_'));
    check('作った .ps1 は BOM つき（PowerShell 5.1 用）', ['start.ps1', 'stop.ps1', 'uninstall.ps1'].every((f) => readFileSync(join(dir, f)).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))));
    const task = `coven-bridge-localhost-${handle}`;
    check('タスクが登録される', psc(`(Get-ScheduledTask -TaskName '${task}').TaskName`).trim() === task);
    // 起きた橋（にせの URL なので、つながらずに10秒ごとに起こしなおしている）が見えるまで待つ
    let n = '0';
    for (let i = 0; i < 40 && n === '0'; i++) {
      await sleep(500);
      n = bridgeProcs('\\app\\coven-bridge.mjs');
    }
    check('タスクで橋（node）が起きる', n !== '0', `（${n}）`);
    ps(['-File', join(dir, 'stop.ps1')]);
    await sleep(1500);
    check('stop.ps1 で、橋と子が残らない', bridgeProcs() === '0');
    // 入れ直し: 前の常駐を止めてから入れ替える
    writeFileSync(file, kit.script);
    const out2 = ps(['-File', file, '-AgentCwd', work, '-Resident'], { COVEN_KIT_SKIP_NPM: '1', COVEN_KIT_NO_START: '1' });
    check('入れ直すと、前の常駐を止める', out2.includes('前の常駐を止めるよ'), out2);
    ps(['-File', join(dir, 'uninstall.ps1')]);
    check('uninstall.ps1 でタスクが消える', psc(`@(Get-ScheduledTask -TaskName '${task}' -ErrorAction SilentlyContinue).Count`).trim() === '0');
  } else {
    const env = { ...process.env, HOME: home, COVEN_KIT_DRY_SERVICE: '1' };
    const out = execFileSync('sh', [file, work, '--resident'], { env, encoding: 'utf8' });
    console.log(out);
    check('キットは消える', !existsSync(file));
    check('トークンが置かれる（600）', readFileSync(join(dir, 'token'), 'utf8').trim() === token);
    check('npm ci で ws が入る', existsSync(join(dir, 'app', 'node_modules', 'ws')));
    const start = readFileSync(join(dir, 'start.sh'), 'utf8');
    check('start.sh に Codex の設定', start.includes("export AGENT_MODE='read-only'"));
    check('常駐の設定が置かれる', out.includes('（試し）'));
  }
  console.log(`\nキットの試し: ${ok} 個とも通った（${process.platform}）`);
} catch (e) {
  console.error('\n✗ 落ちた:', e.message);
  process.exitCode = 1;
} finally {
  if (WIN) {
    // 途中で落ちても、タスクと橋を残さない（動いている橋がファイルをつかんでいると、フォルダを消せない）
    const un = join(dir, 'uninstall.ps1');
    try {
      if (existsSync(un)) execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', un], { stdio: 'ignore' });
      execFileSync('powershell.exe', ['-NoProfile', '-Command', `Unregister-ScheduledTask -TaskName 'coven-bridge-localhost-${handle}' -Confirm:$false -ErrorAction SilentlyContinue`], { stdio: 'ignore' });
    } catch {
      /* もう無い */
    }
    await sleep(1500);
  }
  for (const d of [home, work]) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch (e) {
      console.log('（一時フォルダを消せなかった:', e.code, '）');
    }
  }
}
