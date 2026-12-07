"""SQLite 进度表：每条内容一行，记录它走到了哪一步。中断后重跑不会重复花额度。"""
from __future__ import annotations

import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path

# 状态流转：
# composed → image_running → image_done → video_running → video_done → approved → published
#                                                                    ↘ rejected
# 任一步失败 → failed（error 列记录原因，可用 dym retry 退回上一步）
STATUSES = ["composed", "image_running", "image_done", "video_running", "video_done",
            "approved", "rejected", "published", "failed"]

SCHEMA = """
CREATE TABLE IF NOT EXISTS items (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  combo_key     TEXT UNIQUE NOT NULL,
  recipe        TEXT NOT NULL,
  status        TEXT NOT NULL,
  summary       TEXT,
  combo_json    TEXT NOT NULL,
  image_prompt  TEXT NOT NULL,
  image_job     TEXT,
  image_asset   TEXT,
  image_path    TEXT,
  motion_id     TEXT,
  video_prompt  TEXT,
  video_job     TEXT,
  video_asset   TEXT,
  video_path    TEXT,
  caption       TEXT,
  error         TEXT,
  failed_stage  TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_status ON items(status);
"""


def now() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


class DB:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(path)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)

    @contextmanager
    def tx(self):
        try:
            yield self.conn
            self.conn.commit()
        except Exception:
            self.conn.rollback()
            raise

    def seen_keys(self) -> set[str]:
        return {r[0] for r in self.conn.execute("SELECT combo_key FROM items")}

    def add(self, *, combo_key: str, recipe: str, summary: str, combo_json: str, image_prompt: str, caption: str) -> int:
        with self.tx() as c:
            cur = c.execute(
                "INSERT INTO items(combo_key,recipe,status,summary,combo_json,image_prompt,caption,created_at,updated_at)"
                " VALUES(?,?,?,?,?,?,?,?,?)",
                (combo_key, recipe, "composed", summary, combo_json, image_prompt, caption, now(), now()))
            return int(cur.lastrowid)

    def update(self, item_id: int, **fields) -> None:
        if "status" in fields and fields["status"] not in STATUSES:
            raise ValueError(f"未知状态 {fields['status']}")
        fields["updated_at"] = now()
        cols = ", ".join(f"{k}=?" for k in fields)
        with self.tx() as c:
            c.execute(f"UPDATE items SET {cols} WHERE id=?", (*fields.values(), item_id))

    def fail(self, item_id: int, stage: str, error: str) -> None:
        self.update(item_id, status="failed", failed_stage=stage, error=error[:2000])

    def get(self, item_id: int) -> sqlite3.Row:
        row = self.conn.execute("SELECT * FROM items WHERE id=?", (item_id,)).fetchone()
        if row is None:
            raise KeyError(f"没有编号 {item_id} 的内容")
        return row

    def by_status(self, *statuses: str, limit: int | None = None) -> list[sqlite3.Row]:
        q = f"SELECT * FROM items WHERE status IN ({','.join('?' * len(statuses))}) ORDER BY id"
        if limit:
            q += f" LIMIT {int(limit)}"
        return list(self.conn.execute(q, statuses))

    def counts(self) -> dict[str, int]:
        return {r[0]: r[1] for r in self.conn.execute("SELECT status, COUNT(*) FROM items GROUP BY status")}
