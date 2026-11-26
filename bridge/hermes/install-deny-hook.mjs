#!/usr/bin/env node
// 使い方: node install-deny-hook.mjs <プロファイルのフォルダ>   例: ~/.hermes/profiles/mochi
// 「読む道具だけ通す」allowlist 方式のフック（deny-writes.sh）と、鍵まわりのパスを止めるフック（guard-paths.sh）を、そのプロファイルに入れる。
//  1. 2つのスクリプトを hooks/ に写す（中身が同じなら写さない＝mtime が変わらない）
//  2. shell-hooks-allowlist.json に同意を（2つ分）残す（config より先。同意がないと登録しても黙って飛ばされるため）
//  3. config.yaml に pre_tool_call を2つ fail_closed: true で登録する（日付つきの config.yaml.bak-<日時> を残す＝上書きしない、一時ファイル→rename）
//     3 が失敗したら config.yaml を元に戻す。
// 何度動かしても同じ。config.yaml に別の hooks: があるときは、壊さないために断る。
// 「入っているか」は YAML の中身で見る（python3 + PyYAML を使う。無ければ断る）。
// 入れたあと、かならず `hermes hooks doctor` で ✓ allowlisted を確かめること（同意が無いと黙って通る）。
import { copyFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync, statSync, existsSync, renameSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// 通す（止めない）読む道具。Hermes は matcher を fullmatch で見るので、先読みで「これ以外は全部止める」にする。
// web_search・web_extract は外した（調べものはルーンがやる）。todo の登録名は Hermes では todo_list。
export const ALLOW_TOOLS = [
  'read_file', 'search_files', 'skill_view', 'skills_list',
  'session_search', 'vision_analyze', 'clarify', 'todo_list',
];
// 通す道具のうち、引数に「パス」を取るもの。guard-paths.sh が鍵まわりを止める。
export const GUARD_TOOLS = ['read_file', 'search_files', 'skill_view', 'vision_analyze'];
// 末尾は $ ではなく (?![\s\S])（Python の $ は末尾の改行の手前にも合うので、"read_file\n" が通ってしまう）
export const MATCHER = `(?!(?:${ALLOW_TOOLS.join('|')})(?![\\s\\S]))[\\s\\S]*`;
export const GUARD_MATCHER = GUARD_TOOLS.join('|');
// 前のパスの matcher。入れ直しのときだけ見分ける（hooks 全体を新しい形に置き換える）。
export const LEGACY_MATCHER = 'terminal|execute_code|process_manage|write_file|patch';

const q = (s) => `'${String(s).replace(/'/g, "''")}'`; // YAML の単引用符

const entry = (m, c, quote) => `    - matcher: ${quote ? q(m) : m}\n      command: ${quote ? q(c) : c}\n      timeout: 10\n      fail_closed: true\n`;
// script = deny-writes.sh のパス。guard は同じフォルダの guard-paths.sh
export const guardOf = (script) => join(dirname(script), 'guard-paths.sh');
export function hookBlock(script, matcher = MATCHER, quote = true) {
  return `hooks:\n  pre_tool_call:\n${entry(matcher, script, quote)}${entry(GUARD_MATCHER, guardOf(script), quote)}`;
}

// config.yaml の中身を YAML として読み、hooks の有る/無しと中身を返す
export function pythonCandidates() {
  return [process.env.PYTHON, 'python3', '/usr/bin/python3', '/bin/python3'].filter(Boolean);
}
export function readHooks(text) {
  const py = 'import sys,json,yaml\nd=yaml.safe_load(sys.stdin.read())\nif d is None: d={}\nif not isinstance(d,dict): print(json.dumps({"error":"top-level is not a mapping"})); sys.exit(0)\nprint(json.dumps({"has":"hooks" in d,"hooks":d.get("hooks")}))';
  // PATH の python3 に PyYAML が無いことがあるので、入っているものが見つかるまで順に試す
  let r, last = '';
  for (const py3 of pythonCandidates()) {
    r = spawnSync(py3, ['-c', py], { input: text, encoding: 'utf8', cwd: dirname(fileURLToPath(import.meta.url)) });
    if (!r.error && r.status === 0) break;
    last = (r.stderr || r.error?.message || '').trim().split('\n').pop();
    r = null;
  }
  if (!r) throw new Error(`config.yaml を YAML として読めない（PyYAML の入った python3 が要る。PYTHON=/path/to/python3 を付けて動かして）: ${last}`);
  const out = JSON.parse(r.stdout);
  if (out.error) throw new Error(`config.yaml の形が読めない: ${out.error}`);
  return out;
}
// PyYAML の入った python が見つかるか（試しが、無いときに理由を出して飛ばすのに使う）
export function yamlAvailable() {
  return pythonCandidates().some((p) => { const r = spawnSync(p, ['-c', 'import yaml'], { encoding: 'utf8' }); return !r.error && r.status === 0; });
}

const entryIs = (e, matcher, command) => !!e && e.matcher === matcher && e.command === command && e.timeout === 10
  && e.fail_closed === true && Object.keys(e).length === 4;
const sameHooks = (hooks, script) => {
  const e = hooks?.pre_tool_call;
  return !!hooks && Object.keys(hooks).length === 1 && Array.isArray(e) && e.length === 2
    && entryIs(e[0], MATCHER, script) && entryIs(e[1], GUARD_MATCHER, guardOf(script));
};
// このスクリプトたちだけの pre_tool_call 登録か（matcher・個数は問わない＝前の版も含む）
const isOurs = (hooks, script) => {
  const e = hooks?.pre_tool_call;
  const mine = new Set([script, guardOf(script)]);
  return !!hooks && Object.keys(hooks).length === 1 && Array.isArray(e) && e.length >= 1 && e.length <= 2
    && e.every((x) => x && mine.has(x.command) && x.timeout === 10 && x.fail_closed === true && Object.keys(x).length === 4);
};

// 許す道具の名前が Hermes に実在するか。Hermes のソース（tools/ の下）に登録名があるかを見る。
// 返り値: { checked: bool, missing: [名前], note }。Hermes のソースが見つからないときは checked:false（止めない）
export function hermesAgentDir() {
  const cands = [process.env.HERMES_AGENT_DIR, join(homedir(), '.hermes', 'hermes-agent')].filter(Boolean);
  return cands.find((d) => existsSync(join(d, 'tools'))) ?? null;
}
export function checkToolNames(names = ALLOW_TOOLS, dir = hermesAgentDir()) {
  if (!dir) return { checked: false, missing: [], note: 'Hermes のソースが見つからず、道具の名前を確かめられなかった（HERMES_AGENT_DIR= で指定できる）' };
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((x) => x.isDirectory() ? (x.name === '__pycache__' ? [] : walk(join(d, x.name))) : x.name.endsWith('.py') ? [join(d, x.name)] : []);
  const src = walk(join(dir, 'tools')).map((f) => readFileSync(f, 'utf8')).join('\n');
  const has = (n) => new RegExp(`["']name["']\\s*:\\s*["']${n}["']|\\bname\\s*=\\s*["']${n}["']`).test(src);
  return { checked: true, missing: names.filter((n) => !has(n)), note: '' };
}

function atomicWrite(path, data, mode) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data, mode ? { mode } : undefined);
  renameSync(tmp, path);
}

// 日付つきの .bak の名前（上書きしない。同じ秒に2回なら連番を付ける）
export function bakPath(cfgPath, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  let p = `${cfgPath}.bak-${stamp}`;
  for (let i = 1; existsSync(p); i++) p = `${cfgPath}.bak-${stamp}-${i}`;
  return p;
}

const SCRIPTS = ['deny-writes.sh', 'guard-paths.sh'];

export function install(profileDir) {
  const dir = resolve(profileDir);
  const cfgPath = join(dir, 'config.yaml');
  if (!existsSync(cfgPath)) throw new Error(`config.yaml がない: ${cfgPath}`);
  const hooksDir = join(dir, 'hooks');
  const script = join(hooksDir, 'deny-writes.sh');
  const here = dirname(fileURLToPath(import.meta.url));

  // 先に config.yaml を読んで、どうするかを決める（ここで断るなら、何も変えていない）
  const cfg = readFileSync(cfgPath, 'utf8');
  const { has, hooks } = readHooks(cfg);
  let newCfg = null; // null = 変えない
  if (!has) {
    newCfg = (cfg.endsWith('\n') || cfg === '' ? cfg : cfg + '\n') + hookBlock(script);
  } else if (sameHooks(hooks, script)) {
    // 登録済み
  } else if (isOurs(hooks, script)) {
    // 自分たち（このスクリプト）だけの登録で、前の版（matcher が古い・guard が無い）→ hooks のブロックを新しい形に置き換える
    const lines = cfg.split('\n');
    const at = lines.findIndex((l) => /^["']?hooks["']?\s*:/.test(l));
    if (at < 0) throw new Error('前の版のフックの書き方が、想定の形と違う。手で直して');
    let end = lines.findIndex((l, i) => i > at && /^\S/.test(l) && !/^#/.test(l)); // hooks: の次のトップレベルの行
    if (end < 0) end = lines.length;
    // ブロックの末尾の空行・コメントは残す
    while (end > at + 1 && (lines[end - 1].trim() === '' || /^\s*#/.test(lines[end - 1]))) end--;
    const block = hookBlock(script).replace(/\n$/, '').split('\n');
    lines.splice(at, end - at, ...block);
    newCfg = lines.join('\n');
  } else {
    throw new Error('config.yaml にすでに別の hooks: がある。手で足して（壊さないため自動では触らない）');
  }

  // 1. スクリプト（中身が同じなら写さない）
  mkdirSync(hooksDir, { recursive: true });
  for (const f of SCRIPTS) {
    const dst = join(hooksDir, f), src = join(here, f);
    if (!(existsSync(dst) && readFileSync(dst).equals(readFileSync(src)))) copyFileSync(src, dst);
    chmodSync(dst, 0o750);
  }

  // 2. allowlist（config より先）。スクリプトごとに1件
  const alPath = join(dir, 'shell-hooks-allowlist.json');
  let al = { approvals: [] };
  if (existsSync(alPath)) {
    al = JSON.parse(readFileSync(alPath, 'utf8'));
    if (!Array.isArray(al.approvals)) throw new Error('allowlist が読めない形');
  }
  let alChanged = false;
  for (const f of SCRIPTS) {
    const cmd = join(hooksDir, f);
    const mtime = statSync(cmd).mtime.toISOString();
    const cur = al.approvals.find((e) => e?.event === 'pre_tool_call' && e?.command === cmd);
    if (!cur || cur.script_mtime_at_approval !== mtime) {
      al.approvals = al.approvals.filter((e) => e !== cur);
      al.approvals.push({ approved_at: new Date().toISOString(), command: cmd, event: 'pre_tool_call', script_mtime_at_approval: mtime });
      alChanged = true;
    }
  }
  if (alChanged) atomicWrite(alPath, JSON.stringify(al, null, 2) + '\n', 0o600);

  // 3. config.yaml（日付つきの .bak を残し＝前の .bak は上書きしない、一時ファイル→rename。失敗したら戻す）
  if (newCfg !== null) {
    atomicWrite(bakPath(cfgPath), cfg, 0o600); // 秘密を含みうるので 0600
    try {
      atomicWrite(cfgPath, newCfg);
      if (!sameHooks(readHooks(readFileSync(cfgPath, 'utf8')).hooks, script)) throw new Error('書いたあとの config.yaml の hooks が想定と違う');
    } catch (e) {
      atomicWrite(cfgPath, cfg);
      throw e;
    }
  }
  return script;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) { console.error('使い方: node install-deny-hook.mjs <プロファイルのフォルダ>'); process.exit(2); }
  try {
    const chk = checkToolNames();
    if (!chk.checked) console.error('注意:', chk.note);
    else if (chk.missing.length) {
      // 名前が無いと、許すつもりの道具が止まったまま（または別の名前が通る）。入れずに止める
      console.error(`許す道具の名前が Hermes に見つからない: ${chk.missing.join(', ')}（名前が変わっているかも。ALLOW_TOOLS を直して）。入れずに止めた`);
      process.exit(1);
    }
    console.log('入れた:', install(process.argv[2]));
    console.log('つぎに: hermes -p <プロファイル> hooks doctor で、deny-writes.sh と guard-paths.sh の両方に「✓ allowlisted」が出るか確かめて（出ないと、フックは黙って飛ばされる）');
  } catch (e) { console.error(e.message); process.exit(1); }
}
