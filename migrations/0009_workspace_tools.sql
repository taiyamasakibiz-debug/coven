-- ワークスペースにつなぐ外の道具（2026-11-14・最初は開発用の coven だけで使っていた形。0013 で汎用の形にする）。
-- API キーは TOOLS_SECRET_KEY（Worker の secret）で暗号にして置く。画面には末尾4字（key_hint）しか出さない。
CREATE TABLE workspace_tools (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  kind TEXT NOT NULL CHECK (kind IN ('mcp')),
  url TEXT NOT NULL,
  org_id TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  key_hint TEXT NOT NULL,
  updated_by TEXT NOT NULL REFERENCES members(id),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, kind)
);
