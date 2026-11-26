// coven セルフホストのセットアップウィザード本体。
// - 一本道の 10 段。どの段も「いまここ・次にやること」を出す
// - 途中で止まっても、もう一度動かすと続きから（.coven-setup.json に「すんだこと」だけ置く。秘密は置かない）
// - --dry-run は Cloudflare にもファイルにも何もしない
// - 作者の wrangler.jsonc（本番・開発用）には一切さわらない。書くのは wrangler.selfhost.jsonc だけ
import { createInterface } from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { MESSAGES, makeT } from './messages.mjs';

export const MIN_NODE = [22, 12, 0]; // wrangler の engines に合わせる
export const STATE_FILE = '.coven-setup.json';
export const CONFIG_FILE = 'wrangler.selfhost.jsonc';
export const TEMPLATE_FILE = 'wrangler.example.jsonc';
const SIGNUP_URL = 'https://dash.cloudflare.com/sign-up';
const SUBDOMAIN_URL = 'https://dash.cloudflare.com/?to=/:account/workers-and-pages';
const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const STEPS = ['node', 'account', 'login', 'name', 'resources', 'config', 'vapid', 'migrate', 'deploy', 'invite'];

export function parseArgs(argv) {
  const o = { dryRun: false, lang: null, name: null, email: null, noOpen: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--no-open') o.noOpen = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--lang') o.lang = argv[++i];
    else if (a === '--name') o.name = argv[++i];
    else if (a === '--email') o.email = argv[++i];
  }
  return o;
}

export const nodeAtLeast = (v, min = MIN_NODE) => {
  const p = String(v).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((p[i] ?? 0) !== min[i]) return (p[i] ?? 0) > min[i];
  return true;
};

export function findRoot(from) {
  let d = resolve(from);
  for (;;) {
    if (existsSync(join(d, TEMPLATE_FILE))) return d;
    const up = dirname(d);
    if (up === d) return null;
    d = up;
  }
}

// 見本から設定を書く（秘密は入らない。入るのは名前・D1 の ID・公開鍵・連絡先）
export function renderConfig(template, v) {
  const subject = v.vapidSubject ? `,\n    "VAPID_SUBJECT": ${JSON.stringify(v.vapidSubject)}` : '';
  return template
    .replace('__WORKER_NAME__', v.workerName)
    .replace('__D1_NAME__', v.d1Name)
    .replace('__D1_ID__', v.d1Id)
    .replace('__R2_NAME__', v.r2Name)
    .replace('__VAPID_PUBLIC_KEY__', v.vapidPublic ?? '')
    .replace('__VAPID_SUBJECT__', subject);
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');
export function makeVapid() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const pub = b64u(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]));
  return { publicKey: pub, privateJwk: JSON.stringify(jwk) };
}

// 行ごとの入力。EOF（入力が尽きた）なら既定値を返す
function makeAsker(input, out) {
  const rl = createInterface({ input, terminal: false });
  const queue = [];
  const waiters = [];
  let closed = false;
  rl.on('line', (l) => (waiters.length ? waiters.shift()(l) : queue.push(l)));
  rl.on('close', () => {
    closed = true;
    while (waiters.length) waiters.shift()(null);
  });
  const ask = (q, def = '') =>
    new Promise((res) => {
      out(`${q} > `, false);
      const done = (l) => {
        if (l === null) out('', true);
        res(l === null ? def : l.trim() || def);
      };
      if (queue.length) done(queue.shift());
      else if (closed) done(null);
      else waiters.push(done);
    });
  return { ask, close: () => rl.close() };
}

export async function runWizard({
  argv = [],
  cwd = process.cwd(),
  env = process.env,
  input = process.stdin,
  stdout = (s) => process.stdout.write(s),
  nodeVersion = process.versions.node,
} = {}) {
  const opts = parseArgs(argv);
  const outRaw = (s, nl = true) => stdout(s + (nl ? '\n' : ''));
  const out = (s = '') => outRaw(s);
  const { ask, close } = makeAsker(input, (s, nl) => outRaw(s, nl));
  try {
    return await body();
  } finally {
    close();
  }

  async function body() {
    if (opts.help) {
      out('npm run setup [-- --dry-run] [--lang ja|en] [--name <worker-name>] [--email <addr>] [--no-open]');
      return 0;
    }
    const root = findRoot(cwd);
    const dry = opts.dryRun;

    // 言語
    let lang = opts.lang;
    if (lang !== 'ja' && lang !== 'en') {
      out(makeT('ja')('langPrompt'));
      const a = await ask(makeT('ja')('langAsk'), '1');
      lang = a === '2' || /^en/i.test(a) ? 'en' : 'ja';
    }
    const t = makeT(lang);
    if (!root) {
      out(t('notInRepo'));
      return 1;
    }

    const statePath = join(root, STATE_FILE);
    const cfgPath = join(root, CONFIG_FILE);
    let state = {};
    if (!dry && existsSync(statePath)) {
      try { state = JSON.parse(readFileSync(statePath, 'utf8')); } catch { state = {}; }
    }
    const save = () => {
      if (dry) return;
      const tmp = statePath + '.tmp';
      writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
      renameSync(tmp, statePath);
    };
    state.lang = lang;
    state.done ??= {};
    const markDone = (k) => { state.done[k] = true; save(); };

    out(`\n=== ${t('title')} ===`);
    if (dry) out(t('dryNote'));
    const doneKeys = Object.keys(state.done).filter((k) => state.done[k]);
    if (!dry && doneKeys.length) out(t('resumeNote', doneKeys.join(', ')));

    const stepInfo = (key) => MESSAGES[lang].step[key];
    const stepHeader = (idx, arg) => {
      const [title, what] = stepInfo(STEPS[idx]);
      out(`\n[${idx + 1}/${STEPS.length}] ${title}`);
      out(`  ${t('here')}: ${title}`);
      out(`  ${t('todo')}: ${what.replace('{0}', arg ?? '')}`);
      const nx = STEPS[idx + 1];
      out(`  ${t('next')}: ${nx ? stepInfo(nx)[0] : t('last')}`);
    };

    // wrangler を呼ぶ。COVEN_WRANGLER（js のパス）があれば、それを node で動かす（偽物での試し用）
    const wranglerJs = env.COVEN_WRANGLER || join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
    const show = (args) => `wrangler ${args.join(' ')}`;
    const wr = (args, { capture = true, input: stdin = null, inherit = false } = {}) =>
      new Promise((res) => {
        const child = spawn(process.execPath, [wranglerJs, ...args], {
          cwd: root,
          env: { ...env, CI: inherit ? env.CI : '1' },
          stdio: inherit ? ['inherit', 'pipe', 'inherit'] : [stdin == null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        });
        let so = '';
        let se = '';
        child.stdout.on('data', (d) => {
          so += d;
          if (inherit) process.stdout.write(d); // 画面にも見せる（secret を入れる段では inherit しない）
        });
        child.stderr?.on('data', (d) => (se += d));
        child.on('error', (e) => res({ code: 127, out: so, err: String(e) }));
        child.on('close', (code) => res({ code: code ?? 1, out: so, err: se }));
        if (stdin != null) child.stdin.end(stdin);
      });
    const fail = (what, r) => {
      out(t('failed', what, r.code));
      const tail = (r.err || '').trim().split('\n').slice(-4).join('\n'); // 秘密は流していない。末尾だけ
      if (tail) out(tail);
      return 1;
    };
    const cfgArgs = ['-c', CONFIG_FILE];

    // 1. Node
    stepHeader(0, MIN_NODE.join('.'));
    if (!nodeAtLeast(nodeVersion)) {
      out(t('nodeOld', nodeVersion, MIN_NODE.join('.')));
      return 1;
    }
    out(`  ${t('nodeOk', nodeVersion)}`);
    if (!dry && !existsSync(wranglerJs)) {
      out(t('needInstall'));
      return 1;
    }

    // 2. アカウント
    stepHeader(1);
    let loggedIn = false;
    if (dry) {
      out('  ' + t('wouldAsk', t('hasAccount'), 'y'));
      out('  ' + t('wouldOpen', SIGNUP_URL) + '  ← ' + (lang === 'en' ? 'only if you answer n' : 'n と答えたときだけ'));
    } else if (state.done.account) {
      out(`  ${t('skipped')}`);
    } else {
      const who = await wr(['whoami', '--json']);
      if (who.code === 0) {
        loggedIn = true;
        out(`  ${t('loginAlready')}`);
      } else {
        const a = await ask(t('hasAccount'), 'n');
        if (!/^(y|yes|はい)$/i.test(a)) {
          out(t('signupOpen'));
          out(t('signupGuide', SIGNUP_URL));
          if (!opts.noOpen) openUrl(SIGNUP_URL);
          await ask(t('signupBack'), '');
        }
      }
      markDone('account');
    }

    // 3. login
    stepHeader(2);
    if (dry) {
      out('  ' + t('wouldRun', show(['login'])));
    } else if (state.done.login || loggedIn) {
      out(`  ${t('skipped')}`);
      markDone('login');
    } else {
      out(`  ${t('loginRunning')}`);
      const r = await wr(['login'], { inherit: true });
      if (r.code !== 0) return fail('wrangler login', r);
      markDone('login');
    }

    // 4. 名前
    stepHeader(3);
    out(t('nameGuide'));
    out(t('subdomainGuide', SUBDOMAIN_URL));
    if (state.name) {
      out(`  ${t('skipped')}: ${state.name}`);
    } else {
      let name = opts.name;
      if (dry) {
        name ||= 'coven';
        out('  ' + t('wouldAsk', t('nameAsk', 'coven'), name));
      } else {
        while (!name || !NAME_RE.test(name)) {
          if (name) out(t('nameBad'));
          const before = name;
          name = await ask(t('nameAsk', 'coven'), 'coven');
          if (name === before) return 1; // 入力が尽きて同じ不正な名前のまま
        }
      }
      if (!NAME_RE.test(name)) {
        out(t('nameBad'));
        return 1;
      }
      state.name = name;
      state.d1 = { name, id: null, created: false };
      state.r2 = { name: `${name}-files`, created: false };
      markDone('name');
    }
    const name = state.name;
    const d1Name = state.d1.name;
    const r2Name = state.r2.name;

    // 5. D1 と R2（自分がこのウィザードで作ったものだけ「続き」として使う。前からあった同名は取り込まない）
    stepHeader(4);
    const findD1 = async () => {
      const r = await wr(['d1', 'list', '--json']);
      if (r.code !== 0) return { err: r };
      try { return { row: JSON.parse(r.out).find((d) => d.name === d1Name) ?? null }; } catch { return { err: { ...r, code: 1 } }; }
    };
    const hasR2 = async () => {
      const r = await wr(['r2', 'bucket', 'list']);
      if (r.code !== 0) return { err: r };
      return { has: new RegExp(`^name:\\s+${r2Name.replace(/-/g, '\\-')}\\s*$`, 'm').test(r.out) };
    };
    const r2Blocked = (r) => /enable R2|10042/i.test(`${r.out}\n${r.err}`);
    if (dry) {
      out('  ' + t('wouldRun', show(['d1', 'create', d1Name])));
      out('  ' + t('wouldRun', show(['r2', 'bucket', 'create', r2Name])));
    } else if (state.done.resources && state.d1.id) {
      out(`  ${t('skipped')}`);
    } else {
      const foreign = (what) => {
        out(lang === 'en'
          ? `Stopped: a ${what} named "${what === 'D1' ? d1Name : r2Name}" already exists in this account, but this wizard did not create it. I will not reuse or touch it. Delete nothing — just run npm run setup again with a different name (remove ${STATE_FILE} first to re-pick).`
          : `止まった: この Cloudflare アカウントに「${what === 'D1' ? d1Name : r2Name}」という ${what} がもうある。このウィザードで作ったものではないので、使い回さないし、さわらない。消さずに、別の名前でやり直してね（${STATE_FILE} を消すと名前を選び直せる）。`);
        return 1;
      };
      // D1
      let d1 = await findD1();
      if (d1.err) return fail('wrangler d1 list', d1.err);
      if (d1.row && !state.d1.created) return foreign('D1');
      if (d1.row) out(`  ${t('resD1Have', d1Name)}`);
      else {
        out(`  ${t('resD1', d1Name)}`);
        state.d1.created = true; // 作る直前に印を付ける（途中で落ちても、続きで取り込める）
        save();
        const r = await wr(['d1', 'create', d1Name]);
        if (r.code !== 0) return fail(`wrangler d1 create ${d1Name}`, r);
        d1 = await findD1();
        if (d1.err) return fail('wrangler d1 list', d1.err);
      }
      if (!d1.row?.uuid) {
        out(t('d1IdMissing'));
        return 1;
      }
      state.d1.id = d1.row.uuid;
      save();
      // R2
      const h = await hasR2();
      if (h.err) return r2Blocked(h.err) ? (out(t('r2Stop')), 1) : fail('wrangler r2 bucket list', h.err);
      if (h.has && !state.r2.created) return foreign('R2');
      if (h.has) out(`  ${t('resR2Have', r2Name)}`);
      else {
        out(`  ${t('resR2', r2Name)}`);
        state.r2.created = true;
        save();
        const r = await wr(['r2', 'bucket', 'create', r2Name]);
        if (r.code !== 0) return r2Blocked(r) ? (out(t('r2Stop')), 1) : fail(`wrangler r2 bucket create ${r2Name}`, r);
      }
      markDone('resources');
    }

    // 6. 設定ファイル（見本から）
    stepHeader(5, CONFIG_FILE);
    const template = readFileSync(join(root, TEMPLATE_FILE), 'utf8');
    let email = opts.email ?? state.email;
    const writeCfg = () => {
      const subject = email ? `mailto:${email}` : null;
      writeFileSync(cfgPath, renderConfig(template, {
        workerName: name, d1Name, d1Id: state.d1.id, r2Name, vapidPublic: state.vapidPublic, vapidSubject: subject,
      }));
    };
    if (dry) {
      out('  ' + t('wouldAsk', t('subjectAsk'), '(empty)'));
      out('  ' + t('wouldWrite', CONFIG_FILE));
    } else {
      if (email === undefined) {
        email = await ask(t('subjectAsk'), '');
        if (email && !/^[^\s"\\@]+@[^\s"\\@]+$/.test(email)) email = '';
        state.email = email;
        save();
      }
      if (!state.done.config || !existsSync(cfgPath)) {
        writeCfg();
        out(`  ${t('cfgWrote', CONFIG_FILE)}`);
        markDone('config');
      } else out(`  ${t('cfgHave', CONFIG_FILE)}`);
    }

    // 7. VAPID（秘密は Cloudflare にだけ。画面にもファイルにも出さない）
    stepHeader(6);
    if (dry) {
      out('  ' + t('wouldRun', 'generate VAPID key pair (in memory only)'));
      out('  ' + t('wouldRun', show(['secret', 'put', 'VAPID_PRIVATE_JWK', ...cfgArgs]) + '   (secret via stdin)'));
    } else if (state.done.vapid && state.vapidPublic) {
      out(`  ${t('vapidHave')}`);
    } else {
      const k = makeVapid();
      const r = await wr(['secret', 'put', 'VAPID_PRIVATE_JWK', ...cfgArgs], { input: k.privateJwk });
      if (r.code !== 0) return fail('wrangler secret put VAPID_PRIVATE_JWK', { ...r, err: '' });
      state.vapidPublic = k.publicKey; // 公開鍵は秘密ではない
      writeCfg(); // 公開鍵を設定に入れる
      markDone('vapid');
      out(`  ${t('vapidGen')}`);
    }

    // 8. 表
    stepHeader(7);
    const migArgs = ['d1', 'migrations', 'apply', d1Name, '--remote', ...cfgArgs];
    if (dry) {
      out('  ' + t('wouldRun', show(migArgs)));
    } else {
      out(`  ${t('migrateRun', show(migArgs))}`);
      const r = await wr(migArgs, { inherit: true }); // 当て済みの分は wrangler が飛ばす（何度やっても同じ）
      if (r.code !== 0) return fail('wrangler d1 migrations apply', r);
      markDone('migrate');
    }

    // 9. デプロイ
    stepHeader(8);
    const depArgs = ['deploy', ...cfgArgs];
    if (dry) {
      out('  ' + t('wouldRun', show(depArgs)));
    } else {
      out(`  ${t('deployRun', show(depArgs))}`);
      const r = await wr(depArgs, { inherit: true });
      if (r.code !== 0) return fail('wrangler deploy', r);
      const m = r.out.match(/https:\/\/[A-Za-z0-9.-]+\.workers\.dev/);
      if (m) state.url = m[0];
      markDone('deploy');
    }

    // 10. 最初の招待
    stepHeader(9);
    const inviteArgs = ['scripts/first-invite.mjs', '--remote', '--db', d1Name, '--config', CONFIG_FILE];
    if (dry) {
      out('  ' + t('wouldRun', `node ${inviteArgs.join(' ')} --url https://${name}.<subdomain>.workers.dev`));
      out(`\n${t('finishedDry')}`);
      return 0;
    }
    if (state.done.invite) {
      out(`  ${t('inviteHave', `node ${inviteArgs.join(' ')} --url ${state.url ?? 'https://…'} --member`)}`);
    } else {
      let url = state.url;
      while (!url || !/^https:\/\/[^\s"'\\]+$/.test(url)) {
        if (url) out(t('urlBad'));
        const before = url;
        url = (await ask(t('deployUrlAsk'), '')).replace(/\/+$/, '');
        if (url === (before ?? '')) return 1;
      }
      state.url = url;
      save();
      const r = spawnSync(process.execPath, [...inviteArgs, '--url', url], { cwd: root, env, encoding: 'utf8' });
      if (r.status !== 0) return fail('first-invite', { code: r.status ?? 1, err: r.stderr ?? '' });
      const link = r.stdout.match(/https:\/\/\S+#join=\S+/)?.[0];
      if (!link) return fail('first-invite', { code: 1, err: '' });
      out(`  ${t('inviteShow')}`);
      out(`\n    ${link}\n`);
      out(`  ${t('inviteOpen')}`);
      markDone('invite'); // リンクは状態ファイルに書かない（画面に1回だけ）
    }
    out(`\n${t('finished', state.url)}`);
    return 0;
  }
}

function openUrl(url) {
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : ['xdg-open', [url]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* 開けなくても URL は画面に出てる */ }
}
