// ask-every-command.mjs（Hermes の pre_tool_call フック）の中身。試しから読めるように、ここだけ別のファイルにしてある。
//
// Hermes は、フックで回した許可の rawInput.command を「<terminal> (plugin approval rule)」という名札にしてしまい、
// 本物のコマンドが橋に届かない。そこで、本物のコマンドを message（= rawInput.description）に
//   coven-cmd:{"tool":"terminal","command":"…","workdir":"…"}
// の 1 行で入れて渡す。JSON なので、コマンドの中に改行や「coven-cmd:」があっても、橋の読み方はずれない。
// 橋（coven-bridge.mjs の realCommand）は、rawInput.command が名札のときだけ、これを読んで rawInput.command に戻す。
//
// rule_key もコマンドごとにする（「このセッションは通す」を選ばれても、別のコマンドまで通らないように）。
// コマンドが読めない（空・文字列でない）ときは throw する（入口が exit 1 にして、fail_closed: true で道具は止まる）。
import { createHash } from 'node:crypto';

export const MARK = 'coven-cmd:';
const MAX = 20000; // これより長いものは、切ってから渡す（橋の上限 3000 字を超えるので、橋が「長すぎる」で断る）

export function hookAnswer(payload) {
  const tool = typeof payload?.tool_name === 'string' ? payload.tool_name : '';
  if (!tool) throw new Error('tool_name がない');
  const args = payload?.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const info = { tool };
  if (tool === 'terminal') {
    info.command = typeof args.command === 'string' ? args.command : '';
    // payload.cwd は Hermes そのもののフォルダで、terminal が動くフォルダ（セッションで続いている cd 先）ではない。
    // まちがった場所をカードに出さないように、workdir を指定したときだけ出す
    if (typeof args.workdir === 'string' && args.workdir) info.workdir = args.workdir;
    if (args.background === true) info.background = true;
  } else if (tool === 'execute_code') {
    info.command = typeof args.code === 'string' ? args.code : '';
  } else {
    // process_manage など: 引数をそのまま見せる
    info.command = JSON.stringify(args);
  }
  if (!info.command.trim()) throw new Error(`${tool} のコマンドが読めない`);
  if (info.command.length > MAX) info.command = info.command.slice(0, MAX) + '…';
  const hash = createHash('sha256').update(JSON.stringify(info)).digest('hex').slice(0, 16);
  return {
    action: 'approve',
    message: MARK + JSON.stringify(info),
    rule_key: `coven-ask:${tool}:${hash}`,
  };
}
