-- スレッドのタイトル（2026-11-22 UIパス1）。
-- スレッドの根の発言に付ける、任意の名前。NULL（無し）のスレッドは今までどおり、根の本文の頭で見せる。
-- 部屋の人ならだれでも付けて直せる（PATCH /api/messages/:id { thread_title }）。空にすると NULL に戻る。
ALTER TABLE messages ADD COLUMN thread_title TEXT;
