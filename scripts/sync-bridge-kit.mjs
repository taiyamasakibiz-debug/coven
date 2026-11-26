// 橋のキット（せってい →「この AI の橋を入れる」でダウンロードする .sh）に入れる、橋のコードの写しを作る。
// bridge/ を直したら、これを動かしてから deploy する（ズレていると npm test が落ちる）:
//   node scripts/sync-bridge-kit.mjs
// 写しは public/bridge-kit/ に置くが、外から直接は取れない（Worker が 404 にする。キットを作るときに中で読むだけ）
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'public', 'bridge-kit');
mkdirSync(out, { recursive: true });
for (const f of ['coven-bridge.mjs', 'ucan.mjs', 'delegation.mjs', 'package.json', 'package-lock.json']) {
  copyFileSync(join(root, 'bridge', f), join(out, f));
  console.log('写した:', f);
}
