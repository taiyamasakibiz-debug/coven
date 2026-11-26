#!/bin/sh
# pre_tool_call: 読む道具（read_file・search_files・skill_view・vision_analyze）の「パス」を見て、
# 鍵まわりに当たったら止める。止める対象（パスのどこかの部品が当たったら）:
#   .env・.env.*（.envrc・prod.env も）・.ssh/・*.pem・*.key・token（名前のどこかに token が入るもの全部）・
#   delegations.json・.coven-bridge/・keys/
# パスは見る前に ~・$VAR を展開し、相対パスは cwd からの絶対パスにして、.. をたたみ、
# シンボリックリンクも解いた「両方」を見る。search_files は、探す先のフォルダの下も（上限つきで）歩いて、
# 鍵まわりのファイルがあれば止める。パスが読めない・無い・判定できない・python3 が動かないときは、止める側に倒す。
# 登録は install-deny-hook.mjs がやる（matcher は GUARD_MATCHER）。かならず `hermes hooks doctor` で ✓ allowlisted を確かめること。
if [ -n "${GUARD_PYTHON:-}" ]; then PY="$GUARD_PYTHON"; else PY=python3; fi
# このスクリプトは <プロファイル>/hooks/ に置かれる。skill_view の基準にするスキルのフォルダを、ここから決める
GUARD_SELF_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd -P)
export GUARD_SELF_DIR
out=$(cat | "$PY" -I -c '
import sys, os, json, re

BLOCK_DIRS = {".ssh", ".coven-bridge", "keys", ".git"}  # .git: remote の URL にトークンが入りうる（search の walk は .git の中へは入らない）

def part_hit(p):
    p = p.lower()
    # token は部分一致（accesstoken・apiToken・tokenizer.py も止める＝多めに止める側）。.env は .env* と *.env
    return (p in BLOCK_DIRS or p.startswith(".env") or p.endswith(".env") or p.endswith(".pem")
            or p.endswith(".key") or p == "delegations.json" or "token" in p)

def path_hit(path):
    return any(part_hit(x) for x in path.split("/") if x)

def glob_hit(v):
    # glob のワイルドカードを外した形（.env* → .env、*.pem → .pem）でも見る
    return path_hit(v.replace("\\", "/")) or path_hit(re.sub(r"[*?\[\]{}]", "", v).replace("\\", "/"))

def block(msg):
    print(json.dumps({"action": "block", "message": "Blocked by path guard: " + msg}, ensure_ascii=False))
    sys.exit(0)

try:
    d = json.loads(sys.stdin.read())
    name = d.get("tool_name")
    args = d.get("tool_input")
    cwd = d.get("cwd") or os.getcwd()
    if not isinstance(args, dict) or not isinstance(name, str):
        block("引数のパスが見られない")

    def forms(raw):
        if not isinstance(raw, str) or not raw.strip() or "\x00" in raw:
            block("パスが読めない")
        e = os.path.expandvars(os.path.expanduser(raw))
        a = e if os.path.isabs(e) else os.path.join(cwd, e)
        return a, os.path.normpath(a), os.path.realpath(a)

    def check(raw, label):
        a, n, r = forms(raw)
        for x in (a, n, r):
            if path_hit(x):
                block("鍵まわりのパス（" + label + "）は読めない")
        return r

    if name == "read_file":
        check(args.get("path"), "path")
    elif name == "search_files":
        root = check(args.get("path", "."), "path")
        for k in ("file_glob", "pattern"):
            v = args.get(k)
            if args.get("target", "content") == "files" and k == "pattern" and isinstance(v, str) and glob_hit(v):
                block("鍵まわりの名前を探す検索は止める")
            if k == "file_glob" and isinstance(v, str) and glob_hit(v):
                block("鍵まわりの名前の file_glob は止める")
        if os.path.isdir(root):
            seen = 0
            for dp, dn, fn in os.walk(root, followlinks=False):
                dn[:] = [x for x in dn if x not in (".git", "node_modules", "__pycache__")]
                for x in dn + fn:
                    seen += 1
                    full = os.path.join(dp, x)
                    if part_hit(x) or (os.path.islink(full) and path_hit(os.path.realpath(full))):
                        block("探す先の下に鍵まわりのファイルがある。探す先をしぼって")
                if seen > 20000:
                    block("探す先が広すぎて、鍵まわりが無いと確かめきれない。探す先をしぼって")
    elif name == "skill_view":
        fp = args.get("file_path")
        if fp is not None:
            if not isinstance(fp, str) or "\x00" in fp or ".." in fp.split("/") or os.path.isabs(os.path.expanduser(fp)):
                block("skill の外を指すパスは読めない")
            if path_hit(fp):
                block("鍵まわりのパス（file_path）は読めない")
            # スキルのフォルダを基準に realpath を見る。リンクの先がスキルのフォルダの外・鍵まわりなら止める
            sname = args.get("name")
            if not isinstance(sname, str) or not sname.strip() or "\x00" in sname:
                block("skill の名前が読めない")
            roots = []
            for base in (os.environ.get("HERMES_HOME"), os.path.dirname(os.environ.get("GUARD_SELF_DIR", ""))):
                if base:
                    sd = os.path.join(base, "skills")
                    if os.path.isdir(sd) and os.path.realpath(sd) not in roots:
                        roots.append(os.path.realpath(sd))
            tail = sname.strip("/").split("/")[-1]
            dirs = []
            for root in roots:
                for dp, dn, fn in os.walk(root, followlinks=False):
                    if "SKILL.md" in fn and (os.path.basename(dp) == tail):
                        rel = os.path.relpath(dp, root)
                        if rel == sname.strip("/") or sname.strip("/") == tail:
                            dirs.append(os.path.realpath(dp))
                    dn[:] = [x for x in dn if x not in (".git", "node_modules", "__pycache__")]
            if not dirs:
                block("skill のフォルダが見つからず、リンクの先を確かめられない")
            for sdir in dirs:
                real = os.path.realpath(os.path.join(sdir, fp))
                if real != sdir and not real.startswith(sdir + os.sep):
                    block("skill のフォルダの外へのリンクは読めない")
                if path_hit(os.path.relpath(real, sdir)):
                    block("鍵まわりの実体へのリンクは読めない")
    elif name == "vision_analyze":
        u = args.get("image_url")
        if not (isinstance(u, str) and re.match(r"^https?://", u, re.I)):
            check(u, "image_url")
    else:
        block("このガードが知らない道具: " + str(name))
    print("{}")
except SystemExit:
    raise
except Exception as e:
    block("判定できなかった（" + type(e).__name__ + "）")
' 2>/dev/null)
rc=$?
if [ "$rc" -ne 0 ] || [ -z "$out" ]; then
  printf '%s\n' '{"action":"block","message":"Blocked by path guard: 判定が動かなかったので止めた"}'
else
  printf '%s\n' "$out"
fi
