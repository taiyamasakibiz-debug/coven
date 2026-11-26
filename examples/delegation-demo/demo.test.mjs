// 委任デモの試し: 5場面の判定が、いつも同じ（毎回新しい鍵・乱数の nonce でも変わらない）
//   node --test examples/delegation-demo/demo.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EXPECTED, matchesExpected, render, runScenes } from './demo.mjs';

const DEMO = fileURLToPath(new URL('./demo.mjs', import.meta.url));
const run = (lang) => spawnSync(process.execPath, [DEMO, '--lang', lang], { encoding: 'utf8' });

test('5場面の判定が想定どおりで、何度やっても同じ', () => {
  const sig = () => {
    const dir = mkdtempSync(join(tmpdir(), 'demo-test-'));
    try {
      const sc = runScenes({ keyDir: dir });
      assert.ok(matchesExpected(sc));
      return JSON.stringify(sc.map((s) => s.checks.map((c) => c.key === 'h2' || c.key === 'h25' ? [c.kuro.ok, c.rune.ok] : c.ok)));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const first = sig();
  for (let i = 0; i < 3; i++) assert.equal(sig(), first);
  assert.deepEqual(Object.keys(EXPECTED), ['1', '2', '3', '4', '5']);
});

test('場面3: 広げる3つとも、理由つきで断られる', () => {
  const dir = mkdtempSync(join(tmpdir(), 'demo-test-'));
  try {
    const s3 = runScenes({ keyDir: dir })[2];
    assert.equal(s3.checks.length, 3);
    for (const c of s3.checks) { assert.equal(c.ok, false); assert.ok(c.why.length > 0); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('画面の出力は、実行ごとに変わらない（日・英）。秘密鍵は出ない', () => {
  for (const lang of ['ja', 'en']) {
    const a = run(lang); const b = run(lang);
    assert.equal(a.status, 0, a.stderr);
    assert.equal(a.stdout, b.stdout);
    assert.doesNotMatch(a.stdout + a.stderr, /PRIVATE KEY|MC4C/);
    for (let i = 1; i <= 5; i++) assert.match(a.stdout, new RegExp(`\\[${i}/5\\]`));
  }
  assert.match(run('en').stdout, /Rune: another room {2}✘ REFUSED/);
  assert.match(run('ja').stdout, /想定どおり/);
});

test('一時フォルダの鍵は終わったら消える・言語の指定が変だと断る', () => {
  const r = spawnSync(process.execPath, [DEMO, '--lang', 'fr'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  const dir = mkdtempSync(join(tmpdir(), 'demo-test-'));
  runScenes({ keyDir: dir });
  assert.ok(existsSync(join(dir, 'alice.pem'))); // runScenes は消さない（消すのは呼んだ側）
  rmSync(dir, { recursive: true, force: true });
  assert.ok(!existsSync(dir));
  assert.ok(render(runScenes({ keyDir: mkdtempSync(join(tmpdir(), 'demo-test-')) }), 'en').includes('ACCEPTED'));
});
