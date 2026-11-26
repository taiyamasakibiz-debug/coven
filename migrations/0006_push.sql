-- プッシュ通知の宛先（ブラウザ・スマホのホーム画面のアプリが登録する）。
-- endpoint はプッシュの配達所（Apple・Google・Mozilla など）の URL。p256dh・auth は、中身を端末にしか読めないように暗号にする鍵。
CREATE TABLE push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT NOT NULL REFERENCES members(id),
  session_id INTEGER REFERENCES sessions(id),
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL,
  last_ok_at TEXT,
  failures INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX push_by_member ON push_subscriptions (member_id);
