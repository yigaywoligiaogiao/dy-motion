"""PoseWear 素材库：同步 JSON、加载条目、拼提示词片段、解析参考图地址。"""
from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import httpx
from pydantic import BaseModel, ConfigDict

from .config import Config

# 图库名 -> (JSON 文件名, 中文名, 在提示词中的角色)
SETS: dict[str, tuple[str, str, str]] = {
    "portraits": ("portraits.json", "人物", "Person"),
    "poses": ("poses.json", "姿势", "Pose"),
    "costumes": ("costumes.json", "服装", "Outfit"),
    "hair": ("hair.json", "发型", "Hair"),
    "expressions": ("expressions.json", "表情", "Expression"),
    "scenes": ("scenes.json", "场景", "Setting"),
    "lights": ("lights.json", "光影", "Lighting"),
    "props": ("props.json", "道具", "Prop"),
    "anime": ("anime.json", "动画服装", "Outfit"),
    "dynasties": ("dynasties.json", "历代服饰", "Outfit"),
    "furniture": ("furniture.json", "家具", "Furniture"),
    "depths": ("depths.json", "深度姿势", "Pose"),
}


class Angle(BaseModel):
    model_config = ConfigDict(extra="allow")
    zh: str = ""
    en: str = ""
    t: str | None = None
    i: str | None = None
    m: str | None = None
    o: str | None = None


class Item(BaseModel):
    """一条素材。网站各图库字段略有差异，未知字段原样保留。"""

    model_config = ConfigDict(extra="allow")
    id: str
    cat: str | None = None
    ti: str | None = None
    zh: str = ""
    en: str = ""
    line: str | None = None
    lineEn: str | None = None
    kw: str | None = None
    angles: list[Angle] | None = None
    t: str | None = None
    i: str | None = None
    m: str | None = None
    o: str | None = None

    def field(self, name: str) -> Any:
        return getattr(self, name, None) if name in type(self).model_fields else (self.model_extra or {}).get(name)

    @property
    def title(self) -> str:
        return self.ti or self.zh or self.id

    def angle_index(self, want: str | int | None, rng) -> int | None:
        """want: None/'random' 随机；int 下标；str 按中文/英文视角名匹配（如 '正面'）。"""
        if not self.angles:
            return None
        if isinstance(want, int):
            return want if 0 <= want < len(self.angles) else 0
        if isinstance(want, str) and want != "random":
            for idx, a in enumerate(self.angles):
                if want in (a.zh, a.en):
                    return idx
            return 0
        return rng.randrange(len(self.angles))

    def prompt(self, lang: str = "en", angle: int | None = None) -> str:
        """与网站 app.js 的 prompt() 一致：条目描述 + 线别 + 视角。"""
        view = self.angles[angle] if (self.angles and angle is not None) else None
        parts = [self.en if lang == "en" else self.zh]
        if view:
            parts += [self.lineEn if lang == "en" else self.line, view.en if lang == "en" else view.zh]
        return (", " if lang == "en" else "，").join(p for p in parts if p)

    def ref_url(self, cfg: Config, angle: int | None = None) -> str | None:
        """与网站 references.js 一致：优先中图(i/m，ref_site)，否则原图(o，asset_host)。"""
        view = self.angles[angle if angle is not None else 0] if self.angles else None
        src = view or self
        display = src.i or src.m
        path = display or src.o or src.t
        if not path:
            return None
        if path.startswith("http"):
            return path
        base = cfg.library.ref_site if display else cfg.library.asset_host
        return base.rstrip("/") + "/" + path.lstrip("/")


class LibraryError(RuntimeError):
    pass


def sync(cfg: Config, sets: list[str] | None = None, client: httpx.Client | None = None) -> dict[str, int]:
    """从素材站下载各图库 JSON 到 data/library/，返回每个图库的条目数。"""
    sets = sets or cfg.library.sets
    cfg.library_dir.mkdir(parents=True, exist_ok=True)
    own = client is None
    client = client or httpx.Client(timeout=60, follow_redirects=True)
    counts: dict[str, int] = {}
    try:
        for name in sets:
            if name not in SETS:
                raise LibraryError(f"未知图库: {name}（可选: {', '.join(SETS)}）")
            url = cfg.library.data_site.rstrip("/") + "/" + SETS[name][0]
            resp = client.get(url)
            resp.raise_for_status()
            data = resp.json()
            if not isinstance(data, list):
                raise LibraryError(f"{url} 返回的不是列表，网站数据结构可能变了")
            items = [Item.model_validate(x) for x in data]  # 校验结构，坏数据立即报错
            (cfg.library_dir / f"{name}.json").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
            counts[name] = len(items)
        meta = {"synced_at": time.strftime("%Y-%m-%d %H:%M:%S"), "counts": counts}
        (cfg.library_dir / "_meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    finally:
        if own:
            client.close()
    return counts


def load(cfg: Config, name: str) -> list[Item]:
    path = cfg.library_dir / f"{name}.json"
    if not path.exists():
        raise LibraryError(f"本地没有图库 {name}，先运行 dym sync")
    return [Item.model_validate(x) for x in json.loads(path.read_text(encoding="utf-8"))]


def load_many(cfg: Config, names: list[str]) -> dict[str, list[Item]]:
    return {n: load(cfg, n) for n in names}
