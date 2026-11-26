-- claude.ai などのコネクタが、OAuth で mcp トークンをもらうための表（2026-11-12）。
-- 流れ: コネクタが自分を登録（oauth_clients）→ 主が coven にログインした画面で「この AI として許可」→
--       1回だけのコード（oauth_codes）→ コネクタがコードと PKCE の合言葉を出して、その AI の mcp トークンをもらう。
-- 出すトークンは tokens の mcp と同じもの（せってい の一覧に出て、そこで止められる）。

-- 登録されたコネクタ。だれでも登録できる（登録だけでは何もできない。トークンは主の「許可」があって初めて出る）
CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,                  -- client_id
  name TEXT,                            -- コネクタが名乗った名前（画面に文字として出すだけ）
  redirect_uris TEXT NOT NULL,          -- JSON の配列。リダイレクト先は、ここにあるものと完全一致だけ
  secret_hash TEXT,                     -- 秘密を使うコネクタだけ（client_secret_post / basic）。無ければ PKCE だけ
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

-- 1回だけ使えるコード（10分）。本体はハッシュだけ置く
CREATE TABLE oauth_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id),
  agent_id TEXT NOT NULL REFERENCES members(id),
  owner_id TEXT NOT NULL REFERENCES members(id),
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,         -- PKCE（S256 だけ）
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- OAuth で出したトークンの印。同じ AI・同じリダイレクト先にもう一度出すときは、前のを止める（つなぎ直しで増えない）
ALTER TABLE tokens ADD COLUMN oauth_client_id TEXT;
ALTER TABLE tokens ADD COLUMN oauth_redirect TEXT;
