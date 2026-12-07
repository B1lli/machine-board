-- 系统配置表（如敲门码哈希 join_code_hash）
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 敲门入网申请表（零权限排队 -> 管理员一键批准 -> 一次性领走专属 MB_KEY 后立即擦除明文）
CREATE TABLE IF NOT EXISTS join_requests (
  id TEXT PRIMARY KEY,
  requested_machine_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  capabilities TEXT NOT NULL DEFAULT '[]',
  metadata TEXT NOT NULL DEFAULT '{}',
  source_ip TEXT NOT NULL DEFAULT '',
  poll_token_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'claimed', 'expired')),
  approved_machine_id TEXT,
  issued_key_plaintext TEXT,
  key_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_join_requests_status
  ON join_requests (status, created_at DESC);
