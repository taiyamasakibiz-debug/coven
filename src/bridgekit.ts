// 橋のキット: せってい →「この AI の橋を入れる」でダウンロードする、1つの .sh（2026-11-12）。
// 中身: その AI の新しい橋用トークン・この coven の URL・橋のコード（public/bridge-kit/ の写し）。
// 中身のシェルは public/bridge-kit/kit.sh（__X__ のところに値を入れる）。動かすと ~/.coven-bridge/<ホストの頭>-<呼び名>/ に
// 橋を置いて（フォルダは 700、トークンは 600）、npm ci して、start.sh・stop.sh・uninstall.sh を作り、
// --resident なら常駐にして（Mac は launchd、Linux は systemd --user）、最後に自分（トークン入りの .sh）を消す。
// トークンは画面には出さない。押すたびに新しい橋用トークンが1本出る（前のは止めない。いま動いている橋を、
// 入れ直しの途中で切らないため。古いのは「自分の AI」のトークン一覧から止める）
import { issueToken } from './members';
import type { Actor, Env } from './types';
import { HttpError } from './types';
import { buildKit, HERMES_PROFILE, siteOf } from './kitbuild';

const FILES = ['coven-bridge.mjs', 'ucan.mjs', 'delegation.mjs', 'package.json', 'package-lock.json'] as const;

async function readKitFile(env: Env, url: URL, name: string): Promise<string> {
  const res = await env.ASSETS.fetch(new Request(`${url.origin}/bridge-kit/${name}`));
  if (!res.ok) throw new HttpError(500, `橋のコードが見つからない（${name}）`);
  return res.text();
}

export async function bridgeKit(env: Env, me: Actor, url: URL, agentId: string, body: Record<string, unknown> = {}) {
  const os = body.os === 'windows' ? 'windows' : 'unix';
  const kind = body.agent === 'codex' ? 'codex' : body.agent === 'hermes' ? 'hermes' : 'claude';
  if (me.kind !== 'human' || me.via !== 'session') throw new HttpError(403, '人のセッションだけ');
  // Hermes のプロファイル名（空なら既定）。トークンを出す前に確かめる
  const profile = kind === 'hermes' && typeof body.profile === 'string' ? body.profile.trim() : '';
  if (profile && !HERMES_PROFILE.test(profile)) throw new HttpError(400, 'Hermes のプロファイル名は英数字と _ - だけ（40字まで）');
  // 主かどうか・おやすみでないか・本数の上限は issueToken が見る
  const handleRow = await env.DB.prepare("SELECT handle FROM members WHERE id = ?1 AND kind = 'ai' AND owner_id = ?2")
    .bind(agentId, me.id)
    .first<{ handle: string }>();
  if (!handleRow) throw new HttpError(404, 'その AI は見つからない');
  const [template, ...sources] = await Promise.all([os === 'windows' ? 'kit.ps1' : 'kit.sh', ...FILES].map((f) => readKitFile(env, url, f)));
  const day = new Date().toISOString().slice(0, 10);
  const tok = await issueToken(env, me, agentId, { kind: 'bridge', label: `橋キット ${day}` });
  const handle = handleRow.handle;
  const kit = buildKit({
    os, agent: kind, template, sources, handle, origin: url.origin, host: url.host, site: siteOf(url.hostname), day, token: tok.token, profile,
  });
  return { ...kit, os, agent: kind, ...(kind === 'hermes' ? { profile } : {}), token_id: tok.id };
}
