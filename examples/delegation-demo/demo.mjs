#!/usr/bin/env node
// 委任の鎖のデモ。coven も Cloudflare もネットワークも使わない。
//   npm run demo:delegation            （最初に日本語か英語かを聞く）
//   npm run demo:delegation -- --lang en
//
// 判定は bridge/ucan.mjs の verifyChain そのもの（ここで別の判定は作らない）。
// 鍵はその場で作って一時フォルダ（700・鍵は 600）に置き、終わったら消す。秘密鍵は画面に出さない。
// 英語のときの理由は、verifyChain が返した理由（日本語）を訳して出す。訳せなかったら原文のまま。

import { createPrivateKey } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { LIMITS, generateKeyPair, signDelegation, verifyChain } from '../../bridge/ucan.mjs';

const H = 3600;
const RUN_CMD = '/coven/agent/run'; // 橋が見る cmd（bridge/delegation.mjs の RUN_CMD と同じ）
const ROOM = 'c_hiroba';
const OTHER_ROOM = 'c_secret';
const polFor = (room) => [['==', '.channel', room], ['==', '.scope.execute', 'ask'], ['==', '.scope.edit', 'ask']];

// ---------------------------------------------------------------- 文言

const T = {
  ja: {
    pick: '言語を選んでね / Choose a language  [1] 日本語  [2] English : ',
    title: '委任の鎖のデモ（手元だけ・ネットワークなし・鍵はその場で作って終わったら消す）',
    who: { alice: '主', kuro: 'くろ', rune: 'ルーン' },
    sceneTitle: [
      '主がくろに委任状を出す（部屋1つ・ask だけ・24時間）',
      'くろがルーンに、もっと狭く再委任する（同じ部屋・ask だけ・1時間）',
      'ルーンが広げようとする（3つとも断られるはず）',
      '主がくろあての委任状を失効させる（その下のルーンも通らなくなるはず）',
      '時計を進める（期限切れ。時計を進めたことにしているだけで、本当の時計はそのまま）',
    ],
    line: (a, b, what, until) => `${a} → ${b}｜${what}｜${until}`,
    what: (room) => `部屋 ${room}・ask だけ・${RUN_CMD}`,
    until: (h) => `${h}時間後まで`,
    ok: '通った',
    ng: '断られた',
    chainOf: '鎖',
    attempts: ['別の部屋に広げる', '期限を延ばす（25時間）', 'cmd を広げる（/coven/agent）'],
    revoked: '失効',
    clock: (h) => `時計 +${h}時間`,
    kuroAlone: 'くろ単独',
    runeChain: 'ルーン（鎖）',
    revokeNote: () => '失効に入れたのは、くろあての委任状（主→くろ の1枚目）',
    summary: (pass) => (pass ? '5場面とも想定どおり' : '想定とちがう場面がある'),
    keyNote: '鍵は一時フォルダに作って、いま片づけた。',
    reasons: [],
  },
  en: {
    pick: '言語を選んでね / Choose a language  [1] 日本語  [2] English : ',
    title: 'Delegation chain demo (local only, no network; keys are made on the spot and removed at the end)',
    who: { alice: 'Owner', kuro: 'Kuro', rune: 'Rune' },
    sceneTitle: [
      'The owner delegates to Kuro (one room, ask only, 24 hours)',
      'Kuro re-delegates to Rune, narrower (same room, ask only, 1 hour)',
      'Rune tries to widen it (all three should be refused)',
      'The owner revokes the delegation to Kuro (Rune below it should stop working too)',
      'Move the clock forward (expiry; only pretended, the real clock is untouched)',
    ],
    line: (a, b, what, until) => `${a} -> ${b} | ${what} | ${until}`,
    what: (room) => `room ${room}, ask only, ${RUN_CMD}`,
    until: (h) => `until +${h}h`,
    ok: 'ACCEPTED',
    ng: 'REFUSED',
    chainOf: 'chain',
    attempts: ['another room', 'longer expiry (25 hours)', 'wider cmd (/coven/agent)'],
    revoked: 'revoked',
    clock: (h) => `clock +${h}h`,
    kuroAlone: 'Kuro alone',
    runeChain: 'Rune (chain)',
    revokeNote: () => 'Revoked: the delegation to Kuro (the 1st link, owner -> Kuro)',
    summary: (pass) => (pass ? 'All 5 scenes came out as expected' : 'Some scene differs from what was expected'),
    keyNote: 'Keys were made in a temp folder and have just been removed.',
    // verifyChain の理由（日本語）→ 英語。順番に最初に合ったものを使う
    reasons: [
      [/#(\d): pol が親より減っている（(.*)）/, (m) => `#${m[1]}: policy is missing statements from the parent (${m[2]})`],
      [/#(\d): exp が親より遅い/, (m) => `#${m[1]}: expires later than the parent (extends the lifetime)`],
      [/#(\d): 期限が長すぎる（(\d+) 秒・(\d+) 秒まで）/, (m) => `#${m[1]}: lifetime too long (${m[2]}s, max ${m[3]}s)`],
      [/#(\d): cmd が親より広い（親 (\S+) ・子 (\S+)）/, (m) => `#${m[1]}: cmd is wider than the parent (parent ${m[2]}, child ${m[3]})`],
      [/#(\d): 失効している（cid）。これより下は全部無効/, (m) => `#${m[1]}: revoked. Everything below it is void`],
      [/#(\d): 期限切れ（exp (\d+)）/, (m) => `#${m[1]}: expired (exp ${m[2]})`],
    ],
  },
};

function tr(t, why) {
  // CID は毎回ちがう（鍵と nonce が乱数）ので、画面では伏せる（毎回同じ表示にするため）
  return why.map((w) => w.replace(/（zdpu[1-9A-HJ-NP-Za-km-z]+）/g, '（cid）')).map((w) => {
    for (const [re, f] of t.reasons) { const m = re.exec(w); if (m) return f(m); }
    return w;
  });
}

// ---------------------------------------------------------------- 本体（画面に出さず、判定を返す）

// 鍵は一時フォルダにファイルで置いて読み直す（終わったら消す）。秘密鍵は返り値にも出さない
function makeKeys(dir, names) {
  const keys = {};
  for (const n of names) {
    const { privateKey, did } = generateKeyPair();
    const p = join(dir, `${n}.pem`);
    writeFileSync(p, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    keys[n] = { privateKey: createPrivateKey(readFileSync(p)), did };
  }
  return keys;
}

// 5場面を実行して、場面ごとの判定を返す（場面5だけ、時計を進めたことにする）
// now は、見せるための決まった時刻（毎回同じ表示にするため）。verifyChain には now として渡すので、判定は本物のまま
export const DEMO_NOW = 1_800_000_000;
export function runScenes({ now = DEMO_NOW, keyDir } = {}) {
  const { alice, kuro, rune } = makeKeys(keyDir, ['alice', 'kuro', 'rune']);
  const opts = { rootKey: alice.did };
  const v = (chain, o = {}) => {
    const r = verifyChain(chain.map((d) => d.bytes), { ...opts, now, ...o });
    return { ok: r.ok, why: r.why };
  };
  const base = { sub: alice.did, cmd: RUN_CMD, nbf: now };

  // 1
  const root = signDelegation(alice.privateKey, { ...base, aud: kuro.did, pol: polFor(ROOM), exp: now + 24 * H });
  // 2
  const child = signDelegation(kuro.privateKey, { ...base, aud: rune.did, pol: polFor(ROOM), exp: now + 1 * H });
  // 3: 広げようとする（それぞれ、親より広い委任状を、鎖の2枚目として出してみる）
  const wide = {
    room: signDelegation(kuro.privateKey, { ...base, aud: rune.did, pol: polFor(OTHER_ROOM), exp: now + 1 * H }),
    exp: signDelegation(kuro.privateKey, { ...base, aud: rune.did, pol: polFor(ROOM), exp: now + 25 * H }),
    cmd: signDelegation(kuro.privateKey, { ...base, aud: rune.did, cmd: '/coven/agent', pol: polFor(ROOM), exp: now + 1 * H }),
  };
  const scenes = [
    { id: 1, who: ['alice', 'kuro'], hours: 24, checks: [{ key: 'root', ...v([root]) }] },
    { id: 2, who: ['kuro', 'rune'], hours: 1, checks: [{ key: 'chain', ...v([root, child]) }] },
    { id: 3, who: ['kuro', 'rune'], checks: ['room', 'exp', 'cmd'].map((k) => ({ key: k, ...v([root, wide[k]]) })) },
    {
      id: 4,
      checks: [
        { key: 'kuro', ...v([root], { revoked: [root.cid] }) },
        { key: 'rune', ...v([root, child], { revoked: [root.cid] }) },
      ],
    },
    {
      id: 5,
      checks: [
        { key: 'h2', hours: 2, kuro: v([root], { now: now + 2 * H }), rune: v([root, child], { now: now + 2 * H }) },
        { key: 'h25', hours: 25, kuro: v([root], { now: now + 25 * H }), rune: v([root, child], { now: now + 25 * H }) },
      ],
    },
  ];
  return scenes;
}

// 想定（これと合わなければデモが壊れている）
export const EXPECTED = {
  1: [true],
  2: [true],
  3: [false, false, false],
  4: [false, false],
  5: [[true, false], [false, false]], // [くろ, ルーン] を、時計 +2h と +25h で
};

export function matchesExpected(scenes) {
  const got = {
    1: scenes[0].checks.map((c) => c.ok),
    2: scenes[1].checks.map((c) => c.ok),
    3: scenes[2].checks.map((c) => c.ok),
    4: scenes[3].checks.map((c) => c.ok),
    5: scenes[4].checks.map((c) => [c.kuro.ok, c.rune.ok]),
  };
  return JSON.stringify(got) === JSON.stringify(EXPECTED);
}

// ---------------------------------------------------------------- 画面

export function render(scenes, lang) {
  const t = T[lang];
  const out = [];
  const verdict = (ok) => (ok ? `✔ ${t.ok}` : `✘ ${t.ng}`);
  const reasons = (why) => tr(t, why).map((w) => `      ${lang === 'en' ? 'why' : '理由'}: ${w}`);
  out.push(t.title, `verifyChain: bridge/ucan.mjs (maxRootTtl ${LIMITS.maxRootTtl / H}h, maxDelegateTtl ${LIMITS.maxDelegateTtl / H}h)`, '');
  for (const s of scenes) {
    out.push(`[${s.id}/5] ${t.sceneTitle[s.id - 1]}`);
    if (s.id === 1 || s.id === 2) {
      out.push(`  ${t.line(t.who[s.who[0]], t.who[s.who[1]], t.what(ROOM), t.until(s.hours))}`);
      const c = s.checks[0];
      out.push(`  ${s.id === 2 ? `${t.chainOf}: ${t.who.alice} → ${t.who.kuro} → ${t.who.rune}  ` : ''}${verdict(c.ok)}`, ...reasons(c.why));
    } else if (s.id === 3) {
      s.checks.forEach((c, i) => {
        out.push(`  ${t.who.rune}: ${t.attempts[i]}  ${verdict(c.ok)}`, ...reasons(c.why));
      });
    } else if (s.id === 4) {
      out.push(`  ${t.revokeNote()}`);
      out.push(`  ${t.kuroAlone}: ${verdict(s.checks[0].ok)}`, ...reasons(s.checks[0].why));
      out.push(`  ${t.runeChain}: ${verdict(s.checks[1].ok)}`, ...reasons(s.checks[1].why));
    } else {
      for (const c of s.checks) {
        out.push(`  ${t.clock(c.hours)}`);
        out.push(`    ${t.kuroAlone}: ${verdict(c.kuro.ok)}`, ...reasons(c.kuro.why).map((x) => `  ${x}`));
        out.push(`    ${t.runeChain}: ${verdict(c.rune.ok)}`, ...reasons(c.rune.why).map((x) => `  ${x}`));
      }
    }
    out.push('');
  }
  out.push(t.summary(matchesExpected(scenes)));
  return out.join('\n');
}

// ---------------------------------------------------------------- 入口

async function pickLang(argv) {
  const i = argv.indexOf('--lang');
  if (i >= 0) {
    const v = argv[i + 1];
    if (v !== 'ja' && v !== 'en') { console.error('--lang は ja か en / --lang must be ja or en'); process.exit(2); }
    return v;
  }
  if (!process.stdin.isTTY) return 'ja'; // 聞けない（パイプなど）ときは日本語。en にしたいときは --lang en
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ans = await new Promise((res) => rl.question(T.ja.pick, res));
  rl.close();
  return /^\s*(2|en)/i.test(ans) ? 'en' : 'ja';
}

async function main() {
  const lang = await pickLang(process.argv.slice(2));
  const keyDir = mkdtempSync(join(tmpdir(), 'coven-demo-')); // mkdtemp は 700
  let scenes;
  try {
    scenes = runScenes({ keyDir });
  } finally {
    rmSync(keyDir, { recursive: true, force: true });
  }
  console.log(render(scenes, lang));
  console.log(T[lang].keyNote);
  if (!matchesExpected(scenes)) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
