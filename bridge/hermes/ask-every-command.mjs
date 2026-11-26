#!/usr/bin/env node
// Hermes の pre_tool_call フック（入口）: terminal / execute_code / process_manage を、毎回「人の許可」に回す。
// ACP（coven の橋）では request_permission になって、許可カードが出る。中身は hook-answer.mjs。
//
// 入口は、読みこまれたらかならず動く（「直接動かされたときだけ」の判定はしない。パスの書き方で判定がずれて、
// 何も返さずに exit 0 で終わると、許可を聞かずにコマンドが通ってしまうかもしれないため）。
// 失敗したら exit 1。Hermes の設定で fail_closed: true にしておくと、道具は止まる（bridge/README.md）。
import { hookAnswer } from './hook-answer.mjs';

try {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  process.stdout.write(JSON.stringify(hookAnswer(JSON.parse(text))) + '\n');
} catch (e) {
  process.stderr.write(`ask-every-command: ${e?.message ?? e}\n`);
  process.exit(1);
}
