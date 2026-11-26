// 画面の日英対応: ja.json と en.json の鍵がそろっているか、コードで使う文言が辞書にあるか。
// サーバーは要らない（ファイルを読むだけ）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const ja = JSON.parse(read('public/i18n/ja.json'));
const en = JSON.parse(read('public/i18n/en.json'));
const JA_RE = /[\u3041-\u309f\u30a0-\u30fa\u30fc-\u30ff\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/;
const holes = (s) => [...s.matchAll(/\{(\d+)\}/g)].map((m) => m[1]).sort();

// 画面のコードで tr('…') と書いている文言
function usedInScreens() {
  const keys = new Map();
  for (const f of readdirSync(join(root, 'public')).filter((f) => f.endsWith('.js') && f !== 'i18n.js')) {
    for (const m of read(`public/${f}`).matchAll(/\btr\('((?:[^'\\\n]|\\.)*)'/g)) {
      keys.set(m[1].replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c === 'r' ? '\r' : c)), f);
    }
  }
  return keys;
}

// サーバーが返す日本語のエラー文言（HttpError(…, '…') と str()/optStr() の項目名）。${…} は {0} {1} に直す
function usedInServer() {
  const keys = new Map();
  for (const f of readdirSync(join(root, 'src')).filter((f) => f.endsWith('.ts'))) {
    for (const line of read(`src/${f}`).split('\n')) {
      const lits = [];
      for (const m of line.matchAll(/(?:HttpError|UpstreamError)\(\s*(?:\d+,\s*)?(`(?:[^`\\]|\\.)*`|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/g)) lits.push(m[1]);
      for (const m of line.matchAll(/\b(?:str|optStr)\([^,()]+,\s*('[^']*')/g)) lits.push(m[1]);
      for (const lit of lits) {
        let body = lit.slice(1, -1);
        if (!JA_RE.test(body)) continue;
        if (lit[0] === '`') {
          let i = 0;
          body = body.replace(/\$\{[^}]*\}/g, () => `{${i++}}`);
        }
        keys.set(body.replace(/\\'/g, "'").replace(/\\"/g, '"'), f);
      }
    }
  }
  return keys;
}

test('i18n: ja.json と en.json の鍵がそろっている', () => {
  const a = Object.keys(ja).sort();
  const b = Object.keys(en).sort();
  assert.deepEqual(a.filter((k) => !(k in en)), [], 'en.json に無い鍵');
  assert.deepEqual(b.filter((k) => !(k in ja)), [], 'ja.json に無い鍵');
  assert.ok(a.length > 300, `鍵が少なすぎる（${a.length}）`);
});

test('i18n: ja.json は、いまの日本語の文言のまま（鍵 = 値。@@文脈 の印だけ外す）', () => {
  const diff = Object.entries(ja).filter(([k, v]) => k.replace(/@@[a-z0-9_-]+$/, '') !== v).map(([k]) => k);
  assert.deepEqual(diff, []);
});

test('i18n: en.json の値は空でなく、{0} {1} の数が鍵と同じ', () => {
  const bad = [];
  for (const [k, v] of Object.entries(en)) {
    if (typeof v !== 'string' || !v.trim()) bad.push(`空: ${k}`);
    else {
      // 単複（'1のとき||それ以外'）は、「それ以外」の側が鍵と同じ {n} を持てばよい
      const other = v.includes('||') ? v.split('||')[1] : v;
      if (holes(k).join() !== holes(other).join()) bad.push(`{n} が合わない: ${k} → ${v}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('i18n: 画面のコードが tr() で引く文言は、ぜんぶ辞書にある', () => {
  const missing = [...usedInScreens()].filter(([k]) => !(k in en)).map(([k, f]) => `${f}: ${k}`);
  assert.deepEqual(missing, []);
});

test('i18n: サーバーが返す日本語のエラー文言は、ぜんぶ辞書にある', () => {
  const missing = [...usedInServer()].filter(([k]) => !(k in en)).map(([k, f]) => `${f}: ${k}`);
  assert.deepEqual(missing, []);
});

test('i18n: index.html に最初から書いてある日本語は、ぜんぶ辞書にある', () => {
  const html = read('public/index.html');
  const texts = [];
  for (const m of html.matchAll(/(?:aria-label|content)="([^"]*)"/g)) texts.push(m[1]);
  for (const m of html.matchAll(/>([^<>]+)</g)) texts.push(m[1].trim());
  const missing = texts.filter((t) => JA_RE.test(t) && !(t in en));
  assert.deepEqual(missing, []);
});

test('i18n: 画面のコードに、tr() を通さない日本語の文字列が残っていない', () => {
  // 例外: 打つ言葉（@全員 の候補）・サーバーと同じ正規表現・コピーされる頼み文の外・コメント
  const strRe = /(?<![\w.])(['`])((?:(?!\1)[^\\\n]|\\.)*[\u3041-\u309f\u30a0-\u30fa\u30fc-\u30ff\u3400-\u9fff](?:(?!\1)[^\\\n]|\\.)*)\1/g;
  const bad = [];
  for (const f of readdirSync(join(root, 'public')).filter((f) => f.endsWith('.js'))) {
    if (['i18n.js', 'sw.js', 'theme.js'].includes(f)) continue;
    let inReading = false; // 絵文字ピッカーの「ひらがなの読み」の表は、今回そのまま
    read(`public/${f}`).split('\n').forEach((line, i) => {
      if (f === 'emoji-picker.js') {
        if (line.startsWith('const READING')) inReading = true;
        else if (inReading && line.startsWith('};')) { inReading = false; return; }
      }
      if (inReading || line.includes('i18n-ja')) return;
      const code = line.replace(/^\s*(\/\/|\/\*|\*).*$/, '').replace(/\s\/\/ .*$/, '');
      if (!JA_RE.test(code) || /\btr\(/.test(code) && !/[^r]\(['`][^'`]*[\u3041-\u9fff]/.test(code.replace(/tr\((['`])(?:(?!\1)[^\\]|\\.)*\1/g, ''))) return;
      const rest = code.replace(/\btr\((['`])(?:(?!\1)[^\\]|\\.)*\1/g, 'tr()');
      if (strRe.test(rest) ) bad.push(`${f}:${i + 1}: ${line.trim().slice(0, 80)}`);
      strRe.lastIndex = 0;
    });
  }
  assert.deepEqual(bad, [], 'tr() を通していない日本語の文字列');
});

test('i18n: server-keys.json は、src のエラー文言と同じ（画面で訳す文言の一覧）', () => {
  const listed = JSON.parse(read('public/i18n/server-keys.json'));
  const inSrc = [...usedInServer().keys()];
  assert.deepEqual(inSrc.filter((k) => !listed.includes(k)), [], 'server-keys.json に無い（src に新しいエラー文言が増えた）');
  assert.deepEqual(listed.filter((k) => !inSrc.includes(k)), [], 'src に無い（server-keys.json が古い）');
});
