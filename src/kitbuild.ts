// 橋のキットを組み立てる（値を入れるだけの、決まった手順）。Worker からも、試し（node が .ts をそのまま読む）からも使う。
// ここでは import しない（node の型はがしでそのまま読めるように）
export type KitOs = 'unix' | 'windows';
export type KitAgent = 'claude' | 'codex' | 'hermes';

// キットのシェルの '…' に入れていい形か（入れるのは、こちらで作った決まった形の値だけ）
export const SAFE = /^[A-Za-z0-9_.:/@%+=,-]*$/;

// Hermes のプロファイル名（人が入れる値なので、英数字と _ - だけ。空なら既定のプロファイル）
export const HERMES_PROFILE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

// Hermes: `hermes [-p <プロファイル>] acp` で起こす。default モードは書く・動かす前に聞いてくる。
// 受付箱は off（既定。委任を受けたいときは、主が start の COVEN_INBOX を on に書きかえる）。毎回カードにするフック（bridge/hermes/）は、まだキットに入れない
export function hermesSpec(profile: string) {
  if (profile && !HERMES_PROFILE.test(profile)) throw new Error('Hermes のプロファイル名は英数字と _ - だけ（40字まで）');
  return {
    note: `・Hermes 用の設定（AGENT_CMD=hermes${profile ? ` -p ${profile}` : ''} acp・AGENT_MODE=default・COVEN_INBOX=off）`,
    env: [
      ['AGENT_CMD', profile ? `hermes -p ${profile} acp` : 'hermes acp'],
      ['AGENT_MODE', 'default'],
      ['COVEN_INBOX', 'off'],
    ] as [string, string][],
  };
}

// AI の種類ごとに、橋に足す設定（決まった値だけ。人の入力は入れない）
export const AGENTS = {
  claude: { note: '', env: [] as [string, string][] },
  // Codex: ACP アダプタで起こす。read-only なら書く・コマンドの前に聞いてくる（2026-11-13 に Mac で確かめた）。
  // 「読むだけの道具に絞る」は Claude Code 専用の設定なので、主じゃない人の呼びかけ（受付箱）は受けない
  codex: {
    note: '・Codex 用の設定（AGENT_CMD=codex-acp・AGENT_MODE=read-only・COVEN_INBOX=off）',
    env: [
      ['AGENT_CMD', 'npx -y @agentclientprotocol/codex-acp'],
      ['AGENT_MODE', 'read-only'],
      ['COVEN_INBOX', 'off'],
    ] as [string, string][],
  },
} as const;


const rand = (n: number) => {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => A[b % A.length]).join('');
};

export function siteOf(hostname: string): string {
  return (hostname.split('.')[0] || 'coven').toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 30) || 'coven';
}

// template: kit.sh か kit.ps1。sources: coven-bridge.mjs・ucan.mjs・delegation.mjs・package.json・package-lock.json の中身
export function buildKit(o: {
  os: KitOs; agent: KitAgent; template: string; sources: string[];
  handle: string; origin: string; host: string; site: string; day: string; token: string;
  profile?: string; // Hermes のときだけ
}) {
  const { os, handle, site, day, token } = o;
  const agentSpec = o.agent === 'hermes' ? hermesSpec(o.profile ?? '') : AGENTS[o.agent];
  // ヒアドキュメントの終わりの印。橋のコードの中に同じ行が無いように、毎回ランダム
  const eof = 'COVEN_KIT_' + rand(16);
  const heredoc = (path: string, body: string) => `cat > "${path}" <<'${eof}'\n${body.endsWith('\n') ? body : body + '\n'}${eof}\n`;
  // PowerShell の '…' の here-string。中に '@ で始まる行があると終わってしまうので、あれば断る
  const psHere = (name: string, body: string) => {
    if (/^'@/m.test(body)) throw new Error(`${name} に '@ で始まる行がある`);
    return `Put (Join-Path $Dir 'app\\${name}') @'\n${body.replace(/\n$/, '')}\n'@\n`;
  };
  const task = `coven-bridge-${site}-${handle}`;
  const vals: Record<string, string> = {
    __HANDLE__: handle,
    __SITE__: site,
    __DAY__: day,
    __HOST__: o.host,
    __COVEN_URL__: o.origin,
    __LABEL__: `dev.coven.bridge.${site}.${handle}`,
    __UNIT__: task,
    __TASK__: task,
    __TOKEN__: token,
  };
  for (const v of Object.values(vals)) if (!SAFE.test(v)) throw new Error('キットに入れられない字がある');
  const extra: Record<string, string> = {
    __AGENT_NOTE__: agentSpec.note,
    __AGENT_ENV_SH__: agentSpec.env.map(([k, v]) => `export ${k}='${v}'`).join('\n'),
    __AGENT_ENV_PS__: agentSpec.env.map(([k, v]) => `\`$env:${k} = '${v}'`).join('\n'),
  };
  const names = ['coven-bridge.mjs', 'ucan.mjs', 'delegation.mjs', 'package.json', 'package-lock.json'];
  const files =
    os === 'windows'
      ? names.map((n, k) => psHere(n, o.sources[k])).join('')
      : names.map((n, k) => heredoc(`$DIR/app/${n}`, o.sources[k])).join('');
  // 先に値を入れて、最後に橋のコードを入れる（橋のコードの中の __X__ は書きかえない）
  let script = o.template.replace(/__[A-Z_]+__/g, (k) => (k === '__FILES__' ? k : (vals[k] ?? extra[k] ?? k)));
  script = script.replace('__FILES__', () => files);
  // Windows PowerShell 5.1 は BOM のない .ps1 を日本語として読めないので、BOM を付けて、改行も CRLF に
  if (os === 'windows') script = '\uFEFF' + script.replace(/\r?\n/g, '\r\n');
  const base = `coven-bridge-${site}-${handle}`;
  return {
    filename: `${base}.${os === 'windows' ? 'ps1' : 'sh'}`,
    dir: os === 'windows' ? `%USERPROFILE%\\.coven-bridge\\${site}-${handle}` : `~/.coven-bridge/${site}-${handle}`,
    script,
  };
}
