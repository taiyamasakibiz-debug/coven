// 絵文字の一覧（public/emoji-ja.json）を作る。
// 元: emojibase-data（MIT, https://github.com/milesj/emojibase）の ja と en の data.json
// 使い方: npm pack emojibase-data@16.0.3 && tar xzf emojibase-data-16.0.3.tgz
//         node scripts/build-emoji.mjs ./package
// 古い端末で□にならないように、Emoji 15.1 までにしぼる。肌の色ちがいは入れない（標準の色だけ）。
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
if (!dir) throw new Error('emojibase-data の package フォルダを渡してね');
const ja = JSON.parse(readFileSync(join(dir, 'ja/data.json'), 'utf8'));
const en = JSON.parse(readFileSync(join(dir, 'en/data.json'), 'utf8'));
const enBy = new Map(en.map((x) => [x.hexcode, x]));
// group の番号: 0 顔 1 人 3 動物 4 食べ物 5 旅行 6 活動 7 もの 8 記号 9 旗（2 は部品なので出さない）
const GROUPS = [0, 1, 3, 4, 5, 6, 7, 8, 9];
const out = GROUPS.map(() => []);
const list = ja
  .filter((x) => x.group !== undefined && x.group !== 2 && x.version <= 15.1)
  .sort((a, b) => a.order - b.order);
for (const x of list) {
  const e = enBy.get(x.hexcode) || {};
  const words = [x.label, ...(x.tags || []), e.label, ...(e.tags || [])].filter(Boolean).map((s) => s.toLowerCase());
  out[GROUPS.indexOf(x.group)].push([x.emoji, x.label, [...new Set(words)].join(' ')]);
}
const data = { source: 'emojibase-data 16.0.3 (MIT)', groups: out };
writeFileSync(new URL('../public/emoji-ja.json', import.meta.url), JSON.stringify(data));
console.log(`${list.length} こ`);
