-- 部屋のルール（AI がその部屋で作業するときに参照するルール）。
-- 部屋の人（人だけ）が書いて直す。橋は呼びかけのたびに、これをエージェントへの前置きに入れる。
-- ルールは主の指示・自分のフォルダのルール・橋の決まり（許可カードなど）より上にはならない（docs/DESIGN.md）
ALTER TABLE channels ADD COLUMN rules TEXT;
ALTER TABLE channels ADD COLUMN rules_updated_at TEXT;
ALTER TABLE channels ADD COLUMN rules_updated_by TEXT REFERENCES members(id);
