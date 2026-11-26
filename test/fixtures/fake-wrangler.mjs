// 偽の wrangler（ウィザードの試し用）。FAKE_DIR に「Cloudflare の中身」の代わりを持つ。何にも接続しない
import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
const d = process.env.FAKE_DIR;
mkdirSync(d, { recursive: true });
const a = process.argv.slice(2);
appendFileSync(join(d, 'calls.log'), a.join(' ') + '\n');
const rd = (f, def) => (existsSync(join(d, f)) ? JSON.parse(readFileSync(join(d, f), 'utf8')) : def);
const wr = (f, v) => writeFileSync(join(d, f), JSON.stringify(v));
const key = a.slice(0, 2).join(' ');
if (a[0] === 'whoami') {
  if (!existsSync(join(d, 'loggedin'))) { console.error('not authenticated'); process.exit(1); }
  console.log('{"loggedIn":true}');
} else if (a[0] === 'login') {
  writeFileSync(join(d, 'loggedin'), '1');
  console.log('Successfully logged in.');
} else if (key === 'd1 list') {
  console.log(JSON.stringify(rd('d1.json', [])));
} else if (key === 'd1 create') {
  wr('d1.json', [...rd('d1.json', []), { name: a[2], uuid: '11111111-2222-3333-4444-555555555555' }]);
  console.log('created');
} else if (key === 'r2 bucket' && a[2] === 'list') {
  console.log(rd('r2.json', []).map((n) => `name:           ${n}\ncreation_date:  2026-11-23`).join('\n\n'));
} else if (key === 'r2 bucket' && a[2] === 'create') {
  if (process.env.FAKE_R2_FAIL === 'enable') { console.error('✘ [ERROR] Please enable R2 through the Cloudflare Dashboard. [code: 10042]'); process.exit(1); }
  if (process.env.FAKE_R2_FAIL === 'other') { console.error('boom'); process.exit(1); }
  wr('r2.json', [...rd('r2.json', []), a[3]]);
} else if (key === 'secret put') {
  let s = '';
  process.stdin.on('data', (c) => (s += c));
  process.stdin.on('end', () => { writeFileSync(join(d, 'secret-' + a[2]), s); });
} else if (key === 'd1 migrations') {
  console.log('Migrations to be applied: 0001 ... 0013 (fake)');
} else if (key === 'd1 execute') {
  appendFileSync(join(d, 'invite-calls.log'), 'execute\n');
} else if (a[0] === 'deploy') {
  console.log('Deployed ' + (process.env.FAKE_NAME ?? 'x') + '\n  https://' + (process.env.FAKE_NAME ?? 'x') + '.fake-sub.workers.dev');
} else {
  console.error('fake wrangler: unknown ' + a.join(' ')); process.exit(2);
}
