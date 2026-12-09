-- 机器级停止派发策略字段（stop_dispatch_below_pct 为 NULL 时继承全局阈值，默认 10%）
ALTER TABLE machines ADD COLUMN stop_dispatch_below_pct REAL;
ALTER TABLE machines ADD COLUMN dispatch_paused INTEGER NOT NULL DEFAULT 0;
ALTER TABLE machines ADD COLUMN pause_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE machines ADD COLUMN pause_until TEXT;

-- 任务强制派发标记（force: true 时允许绕过额度/暂停门控定向派发给指定机器）
ALTER TABLE tasks ADD COLUMN forced INTEGER NOT NULL DEFAULT 0;

-- 每台机器各 Provider 的最新额度遥测（如 codex / claude）
CREATE TABLE IF NOT EXISTS machine_quotas (
  machine_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  remaining_pct REAL,
  used_pct REAL,
  window_label TEXT NOT NULL DEFAULT '',
  reset_at TEXT,
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'low', 'exhausted')),
  reported_at TEXT NOT NULL,
  PRIMARY KEY (machine_id, provider),
  FOREIGN KEY (machine_id) REFERENCES machines(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_machine_quotas_machine
  ON machine_quotas (machine_id, reported_at DESC);
