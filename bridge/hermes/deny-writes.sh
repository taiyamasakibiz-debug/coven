#!/bin/sh
# pre_tool_call: 「読む道具だけ通す」allowlist 方式。matcher（install-deny-hook.mjs の MATCHER）が
# 読む道具（read_file・search_files・skill_view・skills_list・session_search・vision_analyze・clarify・todo_list）
# 以外（web_search・web_extract も止める。調べものはルーンがやる）の全部（あとから増えた道具・MCP の道具も）をここに回し、ここでいつも断る。
# 読むだけの下の AI たち用。人の許可カードには回さず、その場で断る。
# sh だけで動く（node に頼らない）。このスクリプトが壊れた・消えた・読めないときは、
# 設定の fail_closed: true で道具が止まる。ただし allowlist（同意）が無いとフックごと登録されず黙って通る。
# かならず `hermes hooks doctor` で ✓ allowlisted を確かめること。
cat >/dev/null
printf '%s\n' '{"action":"block","message":"このプロファイルは読むだけ。書く・動かすのは、ルーンに頼んで（Blocked by deny-writes gate）"}'
