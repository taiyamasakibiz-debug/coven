#!/bin/sh
# GitHub のホスト鍵を、公式の指紋と全文で照合してから ~/.ssh/known_hosts に登録する（別のマシンで橋を入れるとき用）。
# 使い方: sh bridge/scripts/trust-github-host.sh [ホスト名]     既定: ssh.github.com（ポート 443）。github.com（22）なら第1引数に github.com
# 合わなければ何も登録せず止まる。公式の指紋は https://docs.github.com/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints
set -eu
OFFICIAL='SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU'   # GitHub 公式の Ed25519
HOST="${1:-ssh.github.com}"
if [ "$HOST" = "ssh.github.com" ]; then PORT=443; TARGET='[ssh.github.com]:443'; else PORT=22; TARGET="$HOST"; fi
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
ssh-keyscan -p "$PORT" -t ed25519 "$HOST" > "$T/key" 2>/dev/null
[ -s "$T/key" ] || { echo "ホスト鍵を取れなかった（ネットワークを確かめて）" >&2; exit 1; }
GOT=$(ssh-keygen -lf "$T/key" -E sha256 | awk '{print $2}')
if [ "$GOT" != "$OFFICIAL" ]; then
  echo "止まった: 指紋が公式と合わない（出てきたもの: $GOT / 公式: $OFFICIAL）。登録していない" >&2; exit 1
fi
mkdir -p "$HOME/.ssh"; chmod 700 "$HOME/.ssh"; touch "$HOME/.ssh/known_hosts"; chmod 600 "$HOME/.ssh/known_hosts"
if ssh-keygen -F "$TARGET" -f "$HOME/.ssh/known_hosts" >/dev/null 2>&1; then echo "登録ずみ（$TARGET）"; exit 0; fi
cat "$T/key" >> "$HOME/.ssh/known_hosts"
echo "登録した: $TARGET （$GOT は公式と一致）"
