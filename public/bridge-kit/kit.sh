#!/bin/sh
# coven の橋のキット — AI「__HANDLE__」用（__DAY__ に __HOST__ で作った）
#
# これがやること（ほかのことはしない）:
#   1. ~/.coven-bridge/__SITE__-__HANDLE__/ を作る（自分だけ読める 700）
#   2. その中に、この AI の橋用トークンを置く（600）。トークンはこのファイルの下のほうに入っている
#   3. 橋のコード（coven-bridge.mjs）を置いて、npm ci（入れるのは ws と https-proxy-agent）
#   4. 起動用の start.sh・止める stop.sh・常駐を外す uninstall.sh を作る
#      （start.sh には COVEN_URL・AI を動かすフォルダ AGENT_CWD・いまの PATH __AGENT_NOTE__ を入れておく）
#   5. --resident を付けたときだけ、常駐にする（ログインしたら起きる・落ちたら10秒おいて起こしなおす）
#        Mac:   ~/Library/LaunchAgents/__LABEL__.plist を置いて launchctl bootstrap
#        Linux: systemd --user があれば ~/.config/systemd/user/__UNIT__.service を置いて enable --now
#               （無ければ常駐はしない。start.sh で動かしてね）
#      ログは ~/.coven-bridge/__SITE__-__HANDLE__/bridge.log
#      同じ AI のキットを入れ直したときは、前の常駐を先に止めてから入れ替える
#   6. 最後に、このファイル（トークン入り）を消す
#
# 使い方:  sh coven-bridge-__SITE__-__HANDLE__.sh <AI を動かすフォルダ> [--resident]
#   例:    sh coven-bridge-__SITE__-__HANDLE__.sh ~/Documents/my-ai --resident
# このファイルは人に渡さないでね（トークンが入っている）。
set -eu
umask 077

COVEN_URL='__COVEN_URL__'
HANDLE='__HANDLE__'
LABEL='__LABEL__'
UNIT='__UNIT__'
KIT="$0"
BASE="$HOME/.coven-bridge"
DIR="$BASE/__SITE__-__HANDLE__"

say() { printf '%s\n' "$*"; }
die() { printf 'だめだった: %s\n' "$*" >&2; exit 1; }
# start.sh などに '…' で書きこむ値に、まずい字が無いか（引用符・$・\・`・改行、plist 用に & < >）
plain() {
  case "$1" in *"'"*|*'"'*|*'$'*|*'\'*|*'`'*|*'&'*|*'<'*|*'>'*) return 1;; esac
  [ "$(printf '%s' "$1" | wc -l | tr -d ' ')" = 0 ]
}

AGENT_CWD=""
RESIDENT=""
for a in "$@"; do
  case "$a" in
    --resident) RESIDENT=1 ;;
    --*) die "知らないオプション: ${a}（使えるのは --resident だけ）" ;;
    *) [ -z "$AGENT_CWD" ] || die "フォルダは1つだけ指定してね"; AGENT_CWD="$a" ;;
  esac
done
[ -n "$AGENT_CWD" ] || AGENT_CWD="${AGENT_CWD_DEFAULT:-}"
[ -n "$AGENT_CWD" ] || die "AI を動かすフォルダを指定してね（例: sh $KIT ~/Documents/my-ai）"
case "$AGENT_CWD" in "~"|"~/"*) AGENT_CWD="$HOME${AGENT_CWD#\~}";; esac
[ -d "$AGENT_CWD" ] || die "フォルダが見つからない: $AGENT_CWD"
AGENT_CWD="$(cd "$AGENT_CWD" && pwd -P)"
plain "$AGENT_CWD" || die "フォルダの名前に、引用符・\$・\\・\`・&・<・> が入っていると使えない"
plain "$HOME" || die "ホームフォルダの名前に、使えない字が入っている"
KIT_PATH="${PATH:-/usr/bin:/bin}"
plain "$KIT_PATH" || die "PATH に、使えない字が入っている"

command -v node >/dev/null 2>&1 || die "Node.js（20 以上）が要る。https://nodejs.org から入れてね"
command -v npm >/dev/null 2>&1 || die "npm が見つからない（Node.js といっしょに入る）"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || die "Node.js が古い（いま ${NODE_MAJOR}。20 以上にしてね）"

OS="$(uname -s)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UNIT_FILE="$HOME/.config/systemd/user/$UNIT.service"
has_systemd() { command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; }
# 試しのときは、launchctl・systemctl を本当には動かさない（何をするかだけ書く）
run_svc() { if [ -n "${COVEN_KIT_DRY_SERVICE:-}" ]; then say "（試し）$*"; else "$@"; fi; }

mkdir -p "$BASE" "$DIR/app" "$DIR/inbox"
chmod 700 "$BASE" "$DIR"
DIR_REAL="$(cd "$DIR" && pwd -P)"
case "$DIR_REAL/" in "$AGENT_CWD/"*) die "トークンの置き場所（${DIR}）が、AI を動かすフォルダの中になる。別のフォルダにしてね";; esac

# 入れ直し: 前の常駐が動いていたら、先に止める（古い橋とトークンのまま動き続けないように）
if [ "$OS" = Darwin ] && [ -f "$PLIST" ]; then
  say "前の常駐を止めるよ: $LABEL"
  run_svc launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
elif [ -f "$UNIT_FILE" ]; then
  say "前の常駐を止めるよ: $UNIT"
  run_svc systemctl --user disable --now "$UNIT.service" 2>/dev/null || true
  rm -f "$UNIT_FILE"
fi

say "橋のコードを置くよ: $DIR/app"
__FILES__
say "トークンを置くよ: $DIR/token（600）"
printf '%s\n' '__TOKEN__' > "$DIR/token"
chmod 600 "$DIR/token"

cat > "$DIR/start.sh" <<START
#!/bin/sh
# coven の橋（AI「${HANDLE}」・${COVEN_URL}）を動かす。ターミナルで動かしたなら、止めるのは Ctrl+C
export PATH='$KIT_PATH'
export COVEN_URL='$COVEN_URL'
export AGENT_CWD='$AGENT_CWD'
export COVEN_TOKEN_FILE='$DIR/token'
export COVEN_INBOX_CWD='$DIR/inbox'
__AGENT_ENV_SH__
cd '$DIR/app' && exec node coven-bridge.mjs
START

cat > "$DIR/stop.sh" <<STOP
#!/bin/sh
# 常駐している橋を止める（次にログインしたら、また起きる。ずっと止めるなら uninstall.sh）
if [ "\$(uname -s)" = Darwin ]; then
  launchctl bootout "gui/\$(id -u)/$LABEL" && echo "止めたよ"
else
  systemctl --user stop '$UNIT.service' && echo "止めたよ"
fi
STOP

cat > "$DIR/uninstall.sh" <<UNINSTALL
#!/bin/sh
# 常駐を外す（止めて、設定のファイルを消す）。橋とトークン（${DIR}）は残すので、いらなければ
# coven の せってい でトークンを止めてから、rm -rf '$DIR'
if [ "\$(uname -s)" = Darwin ]; then
  launchctl bootout "gui/\$(id -u)/$LABEL" 2>/dev/null
  rm -f '$PLIST'
else
  systemctl --user disable --now '$UNIT.service' 2>/dev/null
  rm -f '$UNIT_FILE'
  systemctl --user daemon-reload 2>/dev/null
fi
echo "常駐を外したよ"
UNINSTALL
chmod 700 "$DIR/start.sh" "$DIR/stop.sh" "$DIR/uninstall.sh"

if [ -z "${COVEN_KIT_SKIP_NPM:-}" ]; then
  say "npm ci（ws と https-proxy-agent）"
  (cd "$DIR/app" && npm ci --omit=dev --no-audit --no-fund >/dev/null) || die "npm ci がうまくいかなかった"
fi

STARTED=""
if [ -n "$RESIDENT" ]; then
  if [ "$OS" = Darwin ]; then
    mkdir -p "$HOME/Library/LaunchAgents"
    cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- coven の橋（AI「${HANDLE}」・${COVEN_URL}）。橋のキットが作った。
     止める: $DIR/stop.sh ／ 外す: $DIR/uninstall.sh -->
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>$DIR/start.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$DIR/bridge.log</string>
  <key>StandardErrorPath</key><string>$DIR/bridge.log</string>
</dict>
</plist>
PLIST
    chmod 600 "$PLIST"
    run_svc launchctl bootstrap "gui/$(id -u)" "$PLIST" || die "launchctl bootstrap がうまくいかなかった（${PLIST}）"
    STARTED=1
  elif has_systemd || [ -n "${COVEN_KIT_DRY_SERVICE:-}" ]; then
    mkdir -p "$HOME/.config/systemd/user"
    cat > "$UNIT_FILE" <<UNITFILE
# coven の橋（AI「${HANDLE}」・${COVEN_URL}）。橋のキットが作った。外す: $DIR/uninstall.sh
[Unit]
Description=coven bridge ($HANDLE @ $COVEN_URL)

[Service]
ExecStart=/bin/sh $DIR/start.sh
Restart=always
RestartSec=10
StandardOutput=append:$DIR/bridge.log
StandardError=append:$DIR/bridge.log

[Install]
WantedBy=default.target
UNITFILE
    run_svc systemctl --user daemon-reload
    run_svc systemctl --user enable --now "$UNIT.service" || die "systemctl --user enable がうまくいかなかった"
    STARTED=1
  else
    say "この PC には systemd --user が無いので、常駐にはしなかった。start.sh で動かしてね"
  fi
fi

# 消すのは、このキット（coven-bridge-*.sh）だけ
case "$(basename "$KIT")" in coven-bridge-*.sh) [ -f "$KIT" ] && rm -f "$KIT";; esac
say ""
say "できた！ 橋は $DIR に入れたよ（トークン入りのキットは消した）。"
if [ -n "$STARTED" ]; then
  say "常駐にした（ログインしたら起きる・落ちたら10秒おいて起こしなおす）。いまもう動いてるよ。"
  say "  ようす: tail -f $DIR/bridge.log"
  say "  止める: $DIR/stop.sh（次のログインでまた起きる）"
  say "  外す:   $DIR/uninstall.sh"
else
  say "動かす: $DIR/start.sh（ターミナルを閉じると止まる。常駐にするなら、キットを --resident で入れ直す）"
fi
say "「coven につながった」と出たら、coven で @$HANDLE を呼んでみてね。"
