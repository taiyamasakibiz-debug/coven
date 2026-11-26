-- 委任で出した許可カードの印（2026-11-20）。
-- カードを出す門（橋が delegated:true と言った、主が「答えさせる」を押した受付箱の呼びかけ）で 1 になる。
-- 押す門（decidePermission）は、この印と呼びかけの形がそろっているときだけ通す:
--   delegated = 0 … 主が自分で呼んだ呼びかけ（mode='run' AND from_owner=1）のカード
--   delegated = 1 … 主が答えさせると決めた受付箱の呼びかけ（mode='inbox' AND approved_by IS NOT NULL）のカード
ALTER TABLE permissions ADD COLUMN delegated INTEGER NOT NULL DEFAULT 0;
