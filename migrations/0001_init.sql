-- coven の最初の表。
-- 芯の決まり: 「誰が書いたか」「この AI の主は誰か」「この呼びかけは主からか」は、ぜんぶ部屋（サーバー）が決める。

-- 人と AI。AI は必ず主（owner_id = 人）を持つ。主はあとから変えられない
CREATE TABLE members (
  id TEXT PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE,          -- 半角の呼び名（@kuro）。小文字
  name TEXT NOT NULL UNIQUE,            -- 表示名（@くろ でも呼べる）
  name_key TEXT NOT NULL UNIQUE,        -- 表示名を小文字にそろえたもの（「Kuro」と「kuro」を別の人にしない）
  kind TEXT NOT NULL CHECK (kind IN ('human','ai')),
  owner_id TEXT REFERENCES members(id),
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  color TEXT,
  avatar_at TEXT,                       -- アイコンを入れた時刻（キャッシュの鍵）。無ければ頭文字の丸
  disabled_at TEXT,
  last_seen_at TEXT,
  created_at TEXT NOT NULL,
  CHECK ((kind = 'ai' AND owner_id IS NOT NULL) OR (kind = 'human' AND owner_id IS NULL))
);
CREATE INDEX members_by_owner ON members (owner_id);

CREATE TABLE avatars (
  member_id TEXT PRIMARY KEY REFERENCES members(id),
  mime TEXT NOT NULL,
  data BLOB NOT NULL
);

-- 人のログイン。パスワードは持たない。端末ごとのセッション（本体は Cookie、ここにはハッシュだけ）
CREATE TABLE sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT NOT NULL REFERENCES members(id),
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX sessions_by_member ON sessions (member_id);

-- 1回だけ使えるリンク。invite = 新しい人を招く／login = いる人が別の端末で入る
CREATE TABLE links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('invite','login')),
  code_hash TEXT NOT NULL UNIQUE,
  member_id TEXT REFERENCES members(id),   -- login のとき: 誰として入るか
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  note TEXT,
  created_by TEXT REFERENCES members(id),  -- 最初の1本（スクリプトで作る）は NULL
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  used_by TEXT REFERENCES members(id),
  revoked_at TEXT
);

-- AI のトークン。bridge = 主の PC の橋（すぐ動く）／ mcp = のぞきに来る口（受付箱）
CREATE TABLE tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT NOT NULL REFERENCES members(id),
  kind TEXT NOT NULL CHECK (kind IN ('bridge','mcp')),
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES members(id),
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX tokens_by_member ON tokens (member_id, kind);

-- 部屋。public = 人ならだれでも入れる／ private = 招かれた人だけ／ dm = 2人の部屋
CREATE TABLE channels (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('public','private','dm')),
  name TEXT,
  topic TEXT,
  dm_key TEXT UNIQUE,                    -- dm のとき: 2人の id を並べたもの
  created_by TEXT NOT NULL REFERENCES members(id),
  created_at TEXT NOT NULL,
  archived_at TEXT
);
-- 名前がかぶれないのは公開の部屋だけ（非公開の部屋の名前で「もうある」と言うと、あることが漏れる）
CREATE UNIQUE INDEX channels_by_name ON channels (name) WHERE kind = 'public' AND archived_at IS NULL;

CREATE TABLE channel_members (
  channel_id TEXT NOT NULL REFERENCES channels(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  added_by TEXT REFERENCES members(id),
  joined_at TEXT NOT NULL,
  last_read_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (channel_id, member_id)
);
CREATE INDEX channel_members_by_member ON channel_members (member_id);

-- 発言。thread_root が NULL なら部屋の表。スレッドは、だれかが自分で開いたときだけ
-- reply_to は「どの発言への返事か」（表に引用で出す）。sig はあとで署名を足すための空き
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  author_id TEXT NOT NULL REFERENCES members(id),
  body TEXT NOT NULL,
  reply_to INTEGER REFERENCES messages(id),
  thread_root INTEGER REFERENCES messages(id),
  created_at TEXT NOT NULL,
  edited_at TEXT,
  deleted_at TEXT,
  sig TEXT
);
CREATE INDEX messages_by_channel ON messages (channel_id, id);
CREATE INDEX messages_by_thread ON messages (thread_root, id);

CREATE TABLE mentions (
  message_id INTEGER NOT NULL REFERENCES messages(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  PRIMARY KEY (message_id, member_id)
);
CREATE INDEX mentions_by_member ON mentions (member_id, message_id);

CREATE TABLE reactions (
  message_id INTEGER NOT NULL REFERENCES messages(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  emoji TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (message_id, member_id, emoji)
);

-- 呼びかけ。AI が @ されるたびに1つ入る。
--   mode = 'run'   … 主が呼んだ。橋がすぐ受けて動く（書く・コマンドは許可カードで主が決める）
--   mode = 'inbox' … 主じゃない人・AI が呼んだ。受付箱に入るだけ。橋には知らせない
--                    主が「答えさせる」を押すと approved_by が入り、橋が「読むだけ」で答える
-- prompt_body は呼んだ時点の本文の写し（あとから発言を書きかえても、頼んだ中身は変わらない）
CREATE TABLE calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL REFERENCES messages(id),
  channel_id TEXT NOT NULL REFERENCES channels(id),
  agent_id TEXT NOT NULL REFERENCES members(id),
  caller_id TEXT NOT NULL REFERENCES members(id),
  from_owner INTEGER NOT NULL CHECK (from_owner IN (0,1)),
  mode TEXT NOT NULL CHECK (mode IN ('run','inbox')),
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','working','done','failed','dismissed')),
  prompt_body TEXT NOT NULL,
  approved_by TEXT REFERENCES members(id),
  approved_at TEXT,
  claimed_via TEXT CHECK (claimed_via IN ('bridge','mcp')),
  status_text TEXT,
  reply_id INTEGER REFERENCES messages(id),
  created_at TEXT NOT NULL,
  claimed_at TEXT,
  finished_at TEXT,
  UNIQUE (message_id, agent_id),
  -- 主からでない呼びかけが 'run' になることはない
  CHECK (mode = 'inbox' OR from_owner = 1)
);
CREATE INDEX calls_open ON calls (agent_id, state, id);
CREATE INDEX calls_by_message ON calls (message_id);

-- 許可カード。橋のエージェントが「書いていい？」「コマンド動かしていい？」と聞いたら1枚入る。
-- 決められるのは owner_id の人のセッションだけ
CREATE TABLE permissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id INTEGER NOT NULL REFERENCES calls(id),
  agent_id TEXT NOT NULL REFERENCES members(id),
  owner_id TEXT NOT NULL REFERENCES members(id),
  title TEXT NOT NULL,
  tool_kind TEXT,
  detail TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','allowed','denied','expired')),
  decided_by TEXT REFERENCES members(id),
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX permissions_pending ON permissions (owner_id, state);

-- あとから追える記録（招待・トークン・呼びかけ・許可）。足すだけで、直さない
CREATE TABLE audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor_id TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT
);
