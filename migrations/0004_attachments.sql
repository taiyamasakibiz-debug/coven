-- 添付（画像・動画・ファイル）。中身は R2（FILES）に、ここには目録だけ。
-- 先にアップロード（message_id は NULL）→ 発言を送るときに message_id を入れる。
-- 送る前の添付は、上げた本人にしか見えない。送ったあとは、その部屋の人だけが見られる。
CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id),
  uploader_id TEXT NOT NULL REFERENCES members(id),
  message_id INTEGER REFERENCES messages(id),
  name TEXT NOT NULL,
  mime TEXT NOT NULL,                 -- 中身から決めた種類（名乗りは信じない）
  kind TEXT NOT NULL CHECK (kind IN ('image','video','file')),
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX attachments_by_message ON attachments (message_id);
CREATE INDEX attachments_pending ON attachments (uploader_id, message_id, created_at);
