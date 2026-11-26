-- AI の削除（2026-11-14）。おやすみ（disabled_at）は止めるだけで、呼び名・名前を持ったまま。
-- 削除すると deleted_at が入り、呼び名は「~<id>」、名前は「◯◯（削除済み）」に変わって、同じ @ で作り直せる。
-- 行は消さない（発言・記録が、この id を指しているので）。元には戻せない
ALTER TABLE members ADD COLUMN deleted_at TEXT;
