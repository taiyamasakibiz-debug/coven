-- パスキー（顔・指紋・端末のロックでログインする鍵）。
-- 秘密の鍵は端末の中にだけあって、サーバーには公開鍵だけを置く。
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,                -- credential id（base64url）
  member_id TEXT NOT NULL REFERENCES members(id),
  public_key BLOB NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,                    -- JSON の配列
  device_type TEXT,                   -- singleDevice / multiDevice（iCloud キーチェーンなどで同期される鍵）
  backed_up INTEGER NOT NULL DEFAULT 0,
  label TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE INDEX passkeys_by_member ON passkeys (member_id);

-- パスキーのやりとり1回ぶんの「お題」（challenge）。5分・1回だけ
CREATE TABLE webauthn_challenges (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('register','login','stepup')),
  member_id TEXT REFERENCES members(id),   -- login のときは NULL（だれかは、鍵で分かる）
  session_id INTEGER REFERENCES sessions(id),
  challenge TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- いつ、この端末で顔・指紋を確かめたか（大事な操作の前に、10分以内の確かめを求める）
ALTER TABLE sessions ADD COLUMN verified_at TEXT;
