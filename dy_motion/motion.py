"""视频提示词库：把在 X / 抖音上看到的好提示词存下来，按姿势、场景自动挑选。

prompts/motion.yaml 每条：
  id: 唯一名
  text: 提示词。用 image_1 指代首帧图；可用占位 {aspect} {pose} {scene} {costume}
  tags: 适用标签，匹配姿势分类 / 场景分类（如 站姿、城市），写 any 表示通用
  weight: 被选中的权重，默认 1
"""
from __future__ import annotations

import random
from pathlib import Path

import yaml
from pydantic import BaseModel

from .compose import Combo


class Motion(BaseModel):
    id: str
    text: str
    tags: list[str] = ["any"]
    weight: float = 1.0
    source: str = ""   # 出处，例如 X 链接


def load_library(path: Path) -> list[Motion]:
    if not path.exists():
        raise FileNotFoundError(f"找不到视频提示词库 {path}")
    raw = yaml.safe_load(path.read_text(encoding="utf-8")) or []
    motions = [Motion.model_validate(x) for x in raw]
    ids = [m.id for m in motions]
    dup = {i for i in ids if ids.count(i) > 1}
    if dup:
        raise ValueError(f"视频提示词库里 id 重复: {dup}")
    return motions


def save_motion(path: Path, motion: Motion) -> None:
    motions = load_library(path) if path.exists() else []
    if any(m.id == motion.id for m in motions):
        raise ValueError(f"id {motion.id} 已存在")
    motions.append(motion)
    data = [m.model_dump(exclude_defaults=True) | {"id": m.id, "text": m.text} for m in motions]
    path.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False, width=1000), encoding="utf-8")


def pick_motion(motions: list[Motion], combo: Combo, rng: random.Random) -> Motion:
    """优先挑标签与本条内容（姿势/场景分类）匹配的，其次挑通用的。"""
    specific = [m for m in motions if set(m.tags) & combo.cats]
    pool = specific or [m for m in motions if "any" in m.tags] or motions
    if not pool:
        raise ValueError("视频提示词库是空的")
    return rng.choices(pool, weights=[m.weight for m in pool], k=1)[0]


def render(motion: Motion, combo: Combo, aspect: str) -> str:
    values = {"aspect": aspect, **{s: p.en for s, p in combo.picks.items()},
              "pose": combo.picks["poses"].en if "poses" in combo.picks else "",
              "scene": combo.picks["scenes"].en if "scenes" in combo.picks else "",
              "costume": combo.picks["costumes"].en if "costumes" in combo.picks else ""}
    text = motion.text.format_map(_Default(values)).strip()
    if "aspect ratio" not in text.lower():
        text += f" Keep the vertical frame in exactly {aspect} aspect ratio."
    if "image_1" not in text:
        text = "Animate image_1. " + text
    return text


class _Default(dict):
    def __missing__(self, key: str) -> str:
        return ""
