-- dy-motion 云端控制台数据表
-- 状态流转（与命令行版一致，多了 video_queued 表示“等待生成视频”）：
-- composed → image_running → image_done →(审核图片/自动)→ video_queued → video_running → video_done
--   → approved（审核通过，可下载）→ published（用户在抖音手动发布后标记）
--   ↘ rejected
-- 任一步失败 → failed（error 记录原因，可“重试”退回上一步）

CREATE TABLE IF NOT EXISTS items (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id         INTEGER,
  combo_key        TEXT UNIQUE NOT NULL,
  recipe           TEXT NOT NULL,
  status           TEXT NOT NULL,
  summary          TEXT,
  combo_json       TEXT NOT NULL,
  image_prompt     TEXT NOT NULL,
  refs_json        TEXT NOT NULL DEFAULT '[]',
  auto_video       INTEGER NOT NULL DEFAULT 0,
  muse_email       TEXT,
  image_job        TEXT,
  image_asset      TEXT,
  image_key        TEXT,
  motion_id        TEXT,
  video_prompt     TEXT,
  video_job        TEXT,
  video_asset      TEXT,
  video_key        TEXT,
  caption          TEXT,
  error            TEXT,
  failed_stage     TEXT,
  job_started_at   TEXT,
  published_at     TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_status ON items(status);
CREATE INDEX IF NOT EXISTS idx_items_batch ON items(batch_id);

CREATE TABLE IF NOT EXISTS batches (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  recipe      TEXT NOT NULL,
  requested   INTEGER NOT NULL,
  created     INTEGER NOT NULL,
  auto_video  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recipes (
  name        TEXT PRIMARY KEY,
  yaml        TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS motions (
  id          TEXT PRIMARY KEY,
  text        TEXT NOT NULL,
  tags_json   TEXT NOT NULL DEFAULT '["any"]',
  weight      REAL NOT NULL DEFAULT 1,
  source      TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (
  k  TEXT PRIMARY KEY,
  v  TEXT
);

CREATE TABLE IF NOT EXISTS logs (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       TEXT NOT NULL,
  item_id  INTEGER,
  level    TEXT NOT NULL DEFAULT 'info',
  msg      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_logs_item ON logs(item_id);
