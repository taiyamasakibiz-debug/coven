// 読むだけの Hermes 用の「読む道具だけ通す」フックの試し
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, statSync, existsSync, chmodSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { install, MATCHER, GUARD_MATCHER, ALLOW_TOOLS, GUARD_TOOLS, LEGACY_MATCHER, readHooks, yamlAvailable, checkToolNames, bakPath, hermesAgentDir } from '../hermes/install-deny-hook.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SH = join(here, '../hermes/deny-writes.sh');
// Hermes は matcher を fullmatch で見る
const stops = (t) => new RegExp(MATCHER).exec(t)?.[0] === t;
// PyYAML の入った python が無いと install は動かない（止まる側）。試しは、理由を出して飛ばす
const HAS_YAML = yamlAvailable();
const yamlTest = (name, fn) => HAS_YAML ? test(name, fn) : test(name, { skip: 'PyYAML の入った python3 が無い（PYTHON=/path/to/python3 を付けて動かして）' }, fn);
const tmp = () => mkdtempSync(join(tmpdir(), 'deny-'));

test('フックは、入力が何でも block を返す', () => {
  for (const input of ['{"tool_name":"terminal","tool_input":{"command":"ls"}}', '', 'こわれた{']) {
    const r = spawnSync('/bin/sh', [SH], { input, encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).action, 'block');
  }
});

test('matcher: 許す読む道具だけ止まらない', () => {
  for (const t of ALLOW_TOOLS) assert.ok(!stops(t), `${t} は通る`);
  assert.deepEqual([...ALLOW_TOOLS].sort(), ['clarify', 'read_file', 'search_files', 'session_search', 'skill_view', 'skills_list', 'todo_list', 'vision_analyze']);
});

test('matcher: web 系も止まる（隊は調べものをしない）', () => {
  for (const t of ['web_search', 'web_extract', 'todo']) assert.ok(stops(t), t);
});

test('matcher: 書く・動かす道具は止まる（前のパスの5つ＋抜けていた道具）', () => {
  for (const t of ['terminal', 'execute_code', 'process_manage', 'write_file', 'patch',
    'skill_manage', 'memory', 'cronjob_manage', 'delegate_task', 'browser_exec', 'browser_cdp',
    'computer_use', 'send_message', 'close_terminal', 'mcp__x__do_thing', 'connectors__gmail__send']) assert.ok(stops(t), t);
});

test('matcher: 知らない道具名・あとから増えた道具・似た名前も止まる', () => {
  for (const t of ['brand_new_tool_2027', 'read_file2', 'xread_file', 'read_file_write', 'READ_FILE', 'read_file ', 'web_search_and_post', 'todo', 'read_file\n', 'skill_view\n']) assert.ok(stops(t), JSON.stringify(t));
});

test('matcher: Hermes と同じ Python の re.fullmatch でも、同じ結果になる', () => {
  const names = [...ALLOW_TOOLS, 'terminal', 'memory', 'skill_manage', 'read_file\n', 'read_file2', 'xread_file', 'new_tool', 'mcp__a__b', 'todo', 'web_search'];
  const py = 'import re,sys,json\nm=sys.argv[1]\nprint(json.dumps([bool(re.fullmatch(m,n)) for n in json.loads(sys.stdin.read())]))';
  const r = spawnSync('python3', ['-c', py, MATCHER], { input: JSON.stringify(names), encoding: 'utf8', cwd: here });
  if (r.status !== 0) return; // PyYAML 無しの python3 でも re は動くので、ここに来るのは python3 が無いときだけ
  assert.deepEqual(JSON.parse(r.stdout), names.map(stops));
  assert.deepEqual(names.filter((n, i) => !JSON.parse(r.stdout)[i]), ALLOW_TOOLS);
});

yamlTest('install: hooks 登録（クォート）・fail_closed・同意・.bak が入り、2回目は何も変えない', () => {
  const d = tmp();
  writeFileSync(join(d, 'config.yaml'), 'agent:\n  x: 1');
  const script = install(d);
  const raw = readFileSync(join(d, 'config.yaml'), 'utf8');
  const hs = readHooks(raw).hooks.pre_tool_call;
  assert.equal(hs.length, 2);
  assert.equal(hs[0].matcher, MATCHER);
  assert.equal(hs[0].command, script);
  assert.equal(hs[1].matcher, GUARD_MATCHER);
  assert.equal(hs[1].command, join(d, 'hooks', 'guard-paths.sh'));
  assert.ok(hs.every((h) => h.fail_closed === true));
  const baks = readdirSync(d).filter((f) => f.startsWith('config.yaml.bak-'));
  assert.equal(baks.length, 1);
  assert.equal(readFileSync(join(d, baks[0]), 'utf8'), 'agent:\n  x: 1');
  assert.ok(statSync(script).mode & 0o100);
  const alPath = join(d, 'shell-hooks-allowlist.json');
  const al = JSON.parse(readFileSync(alPath, 'utf8'));
  assert.equal(al.approvals.length, 2);
  assert.equal(al.approvals[0].command, script);
  assert.equal(al.approvals[0].script_mtime_at_approval, statSync(script).mtime.toISOString());
  assert.equal(al.approvals[1].command, join(d, 'hooks', 'guard-paths.sh'));
  const m1 = statSync(script).mtimeMs, a1 = readFileSync(alPath, 'utf8');
  install(d);
  assert.equal(readFileSync(join(d, 'config.yaml'), 'utf8'), raw);
  assert.equal(readFileSync(alPath, 'utf8'), a1);
  assert.equal(statSync(script).mtimeMs, m1, '中身が同じなら写し直さない');
});

yamlTest('install: パスに空白や # があっても YAML として正しい', () => {
  const d = join(tmp(), 'a b #c');
  mkdirSync(d);
  writeFileSync(join(d, 'config.yaml'), 'x: 1\n');
  const script = install(d);
  assert.equal(readHooks(readFileSync(join(d, 'config.yaml'), 'utf8')).hooks.pre_tool_call[0].command, script);
});

yamlTest('install: 前のパスの matcher は、新しい matcher に直し、guard を足す', () => {
  const d = tmp();
  const script = join(d, 'hooks', 'deny-writes.sh');
  writeFileSync(join(d, 'config.yaml'), `a: 1\nhooks:\n  pre_tool_call:\n    - matcher: ${LEGACY_MATCHER}\n      command: ${script}\n      timeout: 10\n      fail_closed: true\n`);
  install(d);
  const { hooks } = readHooks(readFileSync(join(d, 'config.yaml'), 'utf8'));
  assert.equal(hooks.pre_tool_call.length, 2);
  assert.equal(hooks.pre_tool_call[0].matcher, MATCHER);
  assert.equal(hooks.pre_tool_call[1].matcher, GUARD_MATCHER);
});

yamlTest('install: 先読み前の版の matcher（$ 版）も、新しい matcher に直す', () => {
  const d = tmp();
  const script = join(d, 'hooks', 'deny-writes.sh');
  const prev = "(?!(?:read_file|search_files|web_search|web_extract|skill_view|skills_list|session_search|vision_analyze|clarify|todo)$).*";
  writeFileSync(join(d, 'config.yaml'), `a: 1\nhooks:\n  pre_tool_call:\n    - matcher: '${prev}'\n      command: ${script}\n      timeout: 10\n      fail_closed: true\nb: 2\n`);
  install(d);
  const raw = readFileSync(join(d, 'config.yaml'), 'utf8');
  assert.equal(readHooks(raw).hooks.pre_tool_call[0].matcher, MATCHER);
  assert.match(raw, /\nb: 2\n$/);
  assert.equal(readHooks(raw).hooks.pre_tool_call.length, 2);
});

yamlTest('install: 別のコマンドの hooks は、matcher が似ていても断る', () => {
  const d = tmp();
  const body = `hooks:\n  pre_tool_call:\n    - matcher: terminal\n      command: /x/other.sh\n      timeout: 10\n      fail_closed: true\n`;
  writeFileSync(join(d, 'config.yaml'), body);
  assert.throws(() => install(d), /hooks/);
  assert.equal(readFileSync(join(d, 'config.yaml'), 'utf8'), body);
});

yamlTest('install: クォートしたキーなど、別の hooks がすでにあるときは、壊さずに断る', () => {
  for (const body of ['hooks:\n  pre_tool_call: []\n', '"hooks":\n  pre_tool_call: []\n', "'hooks': {}\n"]) {
    const d = tmp();
    writeFileSync(join(d, 'config.yaml'), body);
    assert.throws(() => install(d), /hooks:/);
    assert.equal(readFileSync(join(d, 'config.yaml'), 'utf8'), body);
    assert.ok(!existsSync(join(d, 'shell-hooks-allowlist.json')), '断ったときは何も変えない');
  }
});

yamlTest('install: コメントの中のパスでは「入っている」と見なさない', () => {
  const d = tmp();
  const script = join(d, 'hooks', 'deny-writes.sh');
  writeFileSync(join(d, 'config.yaml'), `# ${script}\nx: 1\n`);
  install(d);
  assert.equal(readHooks(readFileSync(join(d, 'config.yaml'), 'utf8')).hooks.pre_tool_call[0].command, script);
});

yamlTest('install: config.yaml を書けないとき、config は元のまま', () => {
  if (process.getuid?.() === 0) return; // root は権限を無視する
  const d = tmp();
  writeFileSync(join(d, 'config.yaml'), 'x: 1\n');
  mkdirSync(join(d, 'hooks'));
  chmodSync(d, 0o500); // フォルダに書けない → 一時ファイルが作れない
  try { assert.throws(() => install(d)); } finally { chmodSync(d, 0o700); }
  assert.equal(readFileSync(join(d, 'config.yaml'), 'utf8'), 'x: 1\n');
});

yamlTest('install: config.yaml がなければ断る', () => {
  assert.throws(() => install(tmp()), /config.yaml/);
});

yamlTest('install: YAML として読めない config.yaml は断って、何も変えない', () => {
  const d = tmp();
  writeFileSync(join(d, 'config.yaml'), 'a: [unclosed\n');
  assert.throws(() => install(d), /YAML/);
  assert.equal(readFileSync(join(d, 'config.yaml'), 'utf8'), 'a: [unclosed\n');
});

yamlTest('install: 2回目の変更でも、前の .bak は上書きされない（日付つきの名前）', () => {
  const d = tmp();
  writeFileSync(join(d, 'config.yaml'), 'x: 1\n');
  const script = join(d, 'hooks', 'deny-writes.sh');
  install(d);
  // 前の版に戻して、もう一度入れる
  writeFileSync(join(d, 'config.yaml'), `x: 1\nhooks:\n  pre_tool_call:\n    - matcher: ${LEGACY_MATCHER}\n      command: ${script}\n      timeout: 10\n      fail_closed: true\n`);
  install(d);
  const baks = readdirSync(d).filter((f) => f.startsWith('config.yaml.bak-'));
  assert.equal(baks.length, 2);
  assert.equal(readFileSync(join(d, baks.find((f) => readFileSync(join(d, f), 'utf8') === 'x: 1\n')), 'utf8'), 'x: 1\n', '最初の .bak が残っている');
});

test('bakPath: 同じ秒でも連番で、上書きしない', () => {
  const d = tmp();
  const c = join(d, 'config.yaml');
  const now = new Date('2026-11-21T00:00:00Z');
  const a = bakPath(c, now);
  assert.match(a, /config\.yaml\.bak-20261121T000000Z$/);
  writeFileSync(a, 'x');
  assert.match(bakPath(c, now), /bak-20261121T000000Z-1$/);
});

test('checkToolNames: 実在しない名前を知らせる。Hermes のソースが無ければ checked:false', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-src-'));
  mkdirSync(join(dir, 'tools'));
  writeFileSync(join(dir, 'tools', 'a.py'), 'SCHEMA = {\n    "name": "read_file",\n}\nregistry.register(\n    name="todo_list", toolset="todo")\n');
  const r = checkToolNames(['read_file', 'todo_list', 'todo', 'web_search'], dir);
  assert.equal(r.checked, true);
  assert.deepEqual(r.missing, ['todo', 'web_search']);
  assert.equal(checkToolNames(ALLOW_TOOLS, null).checked, false);
});

test('checkToolNames: 手元の Hermes があれば、許す道具が全部実在する', { skip: hermesAgentDir() ? false : 'Hermes のソースが無い' }, () => {
  const r = checkToolNames();
  assert.deepEqual(r.missing, [], `Hermes に無い名前: ${r.missing}`);
});

// ---- guard-paths.sh（鍵まわりのパスを止める） ----
const GUARD = join(here, '../hermes/guard-paths.sh');
const guard = (tool_name, tool_input, extra = {}, env = {}) => {
  const r = spawnSync('/bin/sh', [GUARD], { input: JSON.stringify({ tool_name, tool_input, cwd: '/tmp', ...extra }), encoding: 'utf8', env: { ...process.env, ...env } });
  assert.equal(r.status, 0);
  return JSON.parse(r.stdout).action === 'block';
};

test('guard: 鍵まわりの名前は read_file で止まる', () => {
  for (const p of ['/x/.env', '/x/.env.local', '/x/.env.production', '/home/a/.ssh/id_ed25519', '/x/server.pem', '/x/a.key',
    '/x/token', '/x/token.txt', '/x/.token', '/x/api-token.json', '/x/tokens', '/x/accesstoken', '/x/apiToken.json', '/x/.envrc', '/x/prod.env', '/x/delegations.json', '/x/.coven-bridge/state.json', '/x/keys/a', '/x/.ENV', '/x/KEYS/a'])
    assert.ok(guard('read_file', { path: p }), p);
});

test('guard: ふつうのファイルは通る（似た名前も、鍵まわりでなければ通る）', () => {
  for (const p of ['/x/AGENTS.md', '/x/README.md', '/x/environment.md', '/x/monkey.txt', '/x/src/index.ts', '/x/keystone.md'])
    assert.ok(!guard('read_file', { path: p }), p);
});

test('guard: .. ・~ ・環境変数・相対パス・シンボリックリンクを正規化してから見る', () => {
  const d = mkdtempSync(join(tmpdir(), 'guard-'));
  mkdirSync(join(d, 'sub'));
  writeFileSync(join(d, '.env'), 'x');
  writeFileSync(join(d, 'plain.txt'), 'x');
  symlinkSync(join(d, '.env'), join(d, 'looks-fine.txt'));
  mkdirSync(join(d, '.ssh'));
  symlinkSync(join(d, '.ssh'), join(d, 'sshlink'));
  assert.ok(guard('read_file', { path: join(d, 'sub', '..', '.env') }));
  assert.ok(guard('read_file', { path: '../.env' }, { cwd: join(d, 'sub') }));
  assert.ok(guard('read_file', { path: '.env' }, { cwd: d }));
  assert.ok(guard('read_file', { path: join(d, 'looks-fine.txt') }), 'リンク先が .env');
  assert.ok(guard('read_file', { path: join(d, 'sshlink', 'id') }), 'リンク先が .ssh/');
  assert.ok(guard('read_file', { path: '~/.ssh/id_ed25519' }));
  assert.ok(guard('read_file', { path: '$HOME/.ssh/id_ed25519' }));
  assert.ok(guard('read_file', { path: '~/.env' }, {}, { HOME: d }));
  assert.ok(!guard('read_file', { path: join(d, 'plain.txt') }));
  assert.ok(!guard('read_file', { path: 'plain.txt' }, { cwd: d }));
});

test('guard: 判定できないときは止める側（引数なし・パスなし・型違い・壊れた JSON・python が動かない）', () => {
  assert.ok(guard('read_file', null));
  assert.ok(guard('read_file', {}));
  assert.ok(guard('read_file', { path: '' }));
  assert.ok(guard('read_file', { path: 42 }));
  assert.ok(guard('read_file', { path: 'a\u0000b' }));
  assert.ok(guard('mystery_tool', { path: '/x/a.txt' }), 'このガードが知らない道具');
  const bad = spawnSync('/bin/sh', [GUARD], { input: 'こわれた{', encoding: 'utf8' });
  assert.equal(JSON.parse(bad.stdout).action, 'block');
  assert.ok(guard('read_file', { path: '/x/a.txt' }, {}, { GUARD_PYTHON: '/nonexistent/python' }));
  const empty = spawnSync('/bin/sh', [GUARD], { input: '', encoding: 'utf8' });
  assert.equal(JSON.parse(empty.stdout).action, 'block');
});

test('guard: search_files は探す先と、その下・名前の検索も見る', () => {
  const d = mkdtempSync(join(tmpdir(), 'guard-'));
  mkdirSync(join(d, 'ok'));
  writeFileSync(join(d, 'ok', 'a.txt'), 'x');
  mkdirSync(join(d, 'bad'));
  writeFileSync(join(d, 'bad', '.env'), 'x');
  mkdirSync(join(d, 'bad2', 'keys'), { recursive: true });
  assert.ok(!guard('search_files', { pattern: 'x', path: join(d, 'ok') }));
  assert.ok(guard('search_files', { pattern: 'x', path: join(d, 'bad') }), '下に .env');
  assert.ok(guard('search_files', { pattern: 'x', path: d }), '下の下に .env');
  assert.ok(guard('search_files', { pattern: 'x', path: join(d, 'bad2') }), '下に keys/');
  assert.ok(guard('search_files', { pattern: 'x', path: join(d, '.ssh') }));
  assert.ok(guard('search_files', { pattern: 'x', path: join(d, 'ok'), file_glob: '.env*' }));
  assert.ok(guard('search_files', { pattern: '*.pem', target: 'files', path: join(d, 'ok') }));
  assert.ok(!guard('search_files', { pattern: 'token', path: join(d, 'ok') }), '中身の検索語に token が入るのはよい');
});

test('guard: skill_view・vision_analyze のパスも見る（URL の画像は通す）', () => {
  assert.ok(!guard('skill_view', { name: 'github' }));
  const h = mkdtempSync(join(tmpdir(), 'guard-'));
  mkdirSync(join(h, 'skills', 'github', 'references'), { recursive: true });
  writeFileSync(join(h, 'skills', 'github', 'SKILL.md'), 'x');
  writeFileSync(join(h, 'skills', 'github', 'references', 'api.md'), 'x');
  assert.ok(guard('skill_view', { name: 'github', file_path: '../../.env' }));
  assert.ok(guard('skill_view', { name: 'github', file_path: '/etc/passwd' }));
  assert.ok(guard('skill_view', { name: 'github', file_path: 'references/token.md' }));
  assert.ok(!guard('skill_view', { name: 'github', file_path: 'references/api.md' }, {}, { HERMES_HOME: h }));
  assert.ok(guard('vision_analyze', { image_url: '/x/.ssh/a.png' }));
  assert.ok(!guard('vision_analyze', { image_url: 'https://example.com/a.png' }));
  assert.ok(!guard('vision_analyze', { image_url: '/x/a.png' }));
});

test('guard: matcher は、パスを取る道具だけに当たる', () => {
  const m = (t) => new RegExp(`^(?:${GUARD_MATCHER})$`).test(t);
  for (const t of GUARD_TOOLS) assert.ok(m(t), t);
  assert.ok(!m('terminal') && !m('todo_list') && !m('read_file2'));
  for (const t of GUARD_TOOLS) assert.ok(ALLOW_TOOLS.includes(t), `${t} は許す道具の中にある（ガードは許す道具の絞り込み）`);
});

test('guard: skill_view のリンクは、スキルのフォルダを基準に realpath で見る', () => {
  const d = mkdtempSync(join(tmpdir(), 'guard-'));
  const sk = join(d, 'skills', 'foo');
  mkdirSync(join(sk, 'references'), { recursive: true });
  writeFileSync(join(sk, 'SKILL.md'), 'x');
  writeFileSync(join(sk, 'references', 'a.md'), 'x');
  writeFileSync(join(sk, 'references', '.env'), 'x');
  writeFileSync(join(d, 'outside.txt'), 'x');
  writeFileSync(join(d, 'secret.env'), 'x');
  symlinkSync(join(d, 'outside.txt'), join(sk, 'references', 'out.md'));
  symlinkSync(join(d, 'secret.env'), join(sk, 'references', 'link.md'));
  symlinkSync(join(sk, 'references', '.env'), join(sk, 'references', 'inner.md'));
  symlinkSync(d, join(sk, 'up'));
  const env = { HERMES_HOME: d };
  const sv = (file_path, name = 'foo') => guard('skill_view', { name, file_path }, {}, env);
  assert.ok(!sv('references/a.md'), 'ふつうのファイルは通る');
  assert.ok(sv('references/link.md'), '.env 系の実体へのリンク');
  assert.ok(sv('references/out.md'), 'スキルの外へのリンク');
  assert.ok(sv('references/inner.md'), 'スキルの中の .env へのリンク');
  assert.ok(sv('up/secret.env'), 'フォルダのリンク経由');
  assert.ok(sv('references/a.md', 'nosuch'), 'スキルが見つからなければ止める');
  assert.ok(!guard('skill_view', { name: 'foo' }, {}, env), 'file_path なしは通る');
});

test('guard: search の walk は .git の中へ入らないが、.git という名前は止める', () => {
  const d = mkdtempSync(join(tmpdir(), 'guard-'));
  mkdirSync(join(d, 'proj', '.git'), { recursive: true });
  writeFileSync(join(d, 'proj', 'a.txt'), 'x');
  assert.ok(guard('read_file', { path: join(d, 'proj', '.git', 'config') }));
  assert.ok(guard('search_files', { pattern: 'x', path: join(d, 'proj', '.git') }));
  assert.ok(!guard('search_files', { pattern: 'x', path: join(d, 'proj') }), 'walk は .git の中を見ない');
});

yamlTest('install: 許す道具の名前が Hermes に無ければ入れずに止まる', () => {
  const dir = hermesAgentDir();
  if (!dir) return;
  const fake = tmp();
  mkdirSync(join(fake, 'tools'));
  writeFileSync(join(fake, 'tools', 'x.py'), 'x = 1');
  const prof = tmp();
  writeFileSync(join(prof, 'config.yaml'), 'a: 1\n');
  const r = spawnSync('node', [join(here, '../hermes/install-deny-hook.mjs'), prof], { encoding: 'utf8', env: { ...process.env, HERMES_AGENT_DIR: fake } });
  assert.equal(r.status, 1);
  assert.ok(!existsSync(join(prof, 'hooks')), '何も入れていない');
});

test('trust-github-host.sh: 構文が通る・公式の指紋を持つ', () => {
  const f = join(here, '../scripts/trust-github-host.sh');
  assert.equal(spawnSync('/bin/sh', ['-n', f]).status, 0);
  assert.ok(readFileSync(f, 'utf8').includes('SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU'));
});
