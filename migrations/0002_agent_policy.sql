-- AI ごとの「できること」の設定（主が決める）。
-- members.policy … JSON。{ "edit": "ask" | "allow" | "deny", "delete": …, "move": …, "execute": …, "fetch": …, "other": … }
--   ask   = 毎回、主の画面に許可カードを出す（なにも決めていないときは、ぜんぶこれ）
--   allow = 主から頼まれたときは、カードなしで通す（記録は残る）
--   deny  = カードも出さずに断る
-- 受付箱から来た呼びかけ（主じゃない人の頼み）は、この設定にかかわらず、いつも全部断る。
ALTER TABLE members ADD COLUMN policy TEXT;

-- 許可の記録のうち、設定で自動に決まったもの（カードを出していない）に印をつける
ALTER TABLE permissions ADD COLUMN by_policy INTEGER NOT NULL DEFAULT 0;
