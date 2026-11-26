-- ワークスペース（Slack のように、入っている人がちがう場所）。
-- アカウント（人も AI も）は coven 全体で1つ。ワークスペースごとに「だれが入っているか」と「管理者」を持つ。
-- 部屋・DM・招待は、どれか1つのワークスペースに属する。別のワークスペースの人とは DM できない。
-- members.role は coven 全体の運営者（最初の人）。ワークスペースの管理者は workspace_members.role。

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES members(id),
  created_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE TABLE workspace_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  added_by TEXT REFERENCES members(id),
  joined_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, member_id)
);
CREATE INDEX workspace_members_by_member ON workspace_members (member_id);

ALTER TABLE channels ADD COLUMN workspace_id TEXT REFERENCES workspaces(id);
-- 招待は、どのワークスペースへの招待か。NULL は「最初の人」用（入ると、新しいワークスペースを1つ作る）
ALTER TABLE links ADD COLUMN workspace_id TEXT REFERENCES workspaces(id);

-- 部屋の名前がかぶれないのは、同じワークスペースの公開の部屋どうしだけ
DROP INDEX channels_by_name;
CREATE UNIQUE INDEX channels_by_name ON channels (workspace_id, name) WHERE kind = 'public' AND archived_at IS NULL;
CREATE INDEX channels_by_workspace ON channels (workspace_id);

-- ---- いまのデータを、最初のワークスペース「coven」に引っ越す（人がいるときだけ） ----
INSERT INTO workspaces (id, name, created_by, created_at)
  SELECT 'w_home', 'coven', id, strftime('%Y-%m-%dT%H:%M:%fZ','now')
    FROM members WHERE kind = 'human' ORDER BY created_at, rowid LIMIT 1;

INSERT INTO workspace_members (workspace_id, member_id, role, joined_at)
  SELECT 'w_home', id, CASE WHEN kind = 'human' AND role = 'admin' THEN 'admin' ELSE 'member' END, created_at
    FROM members
   WHERE disabled_at IS NULL AND EXISTS (SELECT 1 FROM workspaces WHERE id = 'w_home');

UPDATE channels SET workspace_id = 'w_home' WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = 'w_home');
-- DM の鍵に、ワークスペースを入れる（同じ2人でも、ワークスペースがちがえば別の DM）
UPDATE channels SET dm_key = 'w_home:' || dm_key WHERE kind = 'dm' AND dm_key IS NOT NULL AND workspace_id = 'w_home';
UPDATE links SET workspace_id = 'w_home' WHERE kind = 'invite' AND EXISTS (SELECT 1 FROM workspaces WHERE id = 'w_home');
