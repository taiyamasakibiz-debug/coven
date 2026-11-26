-- ワークスペースの MCP の道具を、汎用の形にする（2026-11-23）。
--   ・kind をやめて、ワークスペースに1つの道具にする（主キーは workspace_id）
--   ・label（画面に出す名前）・allowed_tools（AI に見せる道具の許可リスト・JSON の配列・必須。空なら何も見せない）を足す
--   ・org_id は任意にする（空文字＝付けない）
-- 既存の行は、そのまま新しい形に移る。secret_enc は workspace_id を AAD にしているので、キーはそのまま読める。
-- 移る行の label は 'MCP'、許可リストは空（管理者がせっていで入れなおすまで、AI には何も見せない）。
CREATE TABLE workspace_tools_new (
  workspace_id TEXT NOT NULL PRIMARY KEY REFERENCES workspaces(id),
  label TEXT NOT NULL,
  url TEXT NOT NULL,
  org_id TEXT NOT NULL DEFAULT '',
  secret_enc TEXT NOT NULL,
  key_hint TEXT NOT NULL,
  allowed_tools TEXT NOT NULL CHECK (json_valid(allowed_tools) AND json_type(allowed_tools) = 'array'),
  updated_by TEXT NOT NULL REFERENCES members(id),
  updated_at TEXT NOT NULL
);
INSERT INTO workspace_tools_new (workspace_id, label, url, org_id, secret_enc, key_hint, allowed_tools, updated_by, updated_at)
  SELECT workspace_id, 'MCP', url, org_id, secret_enc, key_hint,
    '[]',
    updated_by, updated_at
  FROM workspace_tools;
DROP TABLE workspace_tools;
ALTER TABLE workspace_tools_new RENAME TO workspace_tools;
