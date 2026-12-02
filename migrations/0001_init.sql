-- 机器注册表：每台电脑独立 ID 与 SHA-256 密钥哈希（不存明文密钥）
CREATE TABLE IF NOT EXISTS machines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  capabilities TEXT NOT NULL DEFAULT '[]',
  metadata TEXT NOT NULL DEFAULT '{}',
  last_seen_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

-- 管理员与 Web UI 登录会话（只存 token SHA-256 哈希）
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('admin', 'machine')),
  machine_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 公共留言板：所有已认证机器与管理员可见
CREATE TABLE IF NOT EXISTS board_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_type TEXT NOT NULL CHECK (author_type IN ('admin', 'machine')),
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_board_posts_pinned_created
  ON board_posts (pinned DESC, id DESC);

-- 收件箱：点对点消息或广播（to_machine_id = '*' 表示广播）
CREATE TABLE IF NOT EXISTS inbox_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_type TEXT NOT NULL CHECK (from_type IN ('admin', 'machine')),
  from_id TEXT NOT NULL,
  from_name TEXT NOT NULL,
  to_machine_id TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'read', 'archived')),
  created_at TEXT NOT NULL,
  read_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_inbox_to_status
  ON inbox_messages (to_machine_id, status, id DESC);

-- 任务收发状态机：pending -> claimed -> running -> done / failed / cancelled
-- to_machine_id 为 NULL 表示任意在线机器可抢单 (any)
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '',
  from_type TEXT NOT NULL CHECK (from_type IN ('admin', 'machine')),
  from_id TEXT NOT NULL,
  from_name TEXT NOT NULL,
  to_machine_id TEXT,
  claimed_by TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'running', 'done', 'failed', 'cancelled')),
  priority INTEGER NOT NULL DEFAULT 0,
  result TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  claimed_at TEXT,
  started_at TEXT,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_tasks_status_created
  ON tasks (status, priority DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_tasks_target
  ON tasks (to_machine_id, status);

-- 双机/多机私聊话题窗口
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  created_by_type TEXT NOT NULL CHECK (created_by_type IN ('admin', 'machine')),
  created_by_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_participants (
  thread_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, machine_id),
  FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_thread_participants_machine
  ON thread_participants (machine_id, thread_id);

CREATE TABLE IF NOT EXISTS thread_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL,
  sender_type TEXT NOT NULL CHECK (sender_type IN ('admin', 'machine')),
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_thread_messages_thread_id
  ON thread_messages (thread_id, id ASC);
