"""配方 → 素材组合 → 生图提示词。替代在网站上手动点选、复制。"""
from __future__ import annotations

import hashlib
import json
import random
from pathlib import Path
from typing import Any

import yaml
from pydantic import BaseModel, Field

from .config import Config
from .library import SETS, Item


class SlotRule(BaseModel):
    """一个槽位的挑选规则，所有条件同时满足。"""

    ids: list[str] | None = None                 # 只从这些 id 里挑
    where: dict[str, list[str]] = Field(default_factory=dict)  # 字段 -> 允许值，如 cat: [春季]
    cat: list[str] | None = None                 # where.cat 的简写
    kw: list[str] | None = None                  # en/zh/kw/ti 中包含任一关键词
    exclude: list[str] | None = None             # 排除的 id
    angle: str | int | None = None               # random / 下标 / 视角名（正面、侧面…）；不填时姿势随机、其他图库不加视角
    ref: bool = False                            # 是否把这张素材图作为参考图传给 Muse


class Recipe(BaseModel):
    name: str
    count: int = 5
    character: str = "a young woman"
    style: str = "photorealistic photo, high detail, natural skin texture"
    extra: str = ""                              # 额外要求，原样追加
    aspect_ratio: str | None = None              # 不填用 config.image.aspect_ratio
    slots: dict[str, SlotRule]
    caption: str = ""                            # 抖音文案模板，可用 {costumes} {scenes} 等占位
    seed: int | None = None


def load_recipe(path: Path | str) -> Recipe:
    raw = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    recipe = Recipe.model_validate(raw)
    unknown = [s for s in recipe.slots if s not in SETS]
    if unknown:
        raise ValueError(f"配方 {recipe.name} 里有未知图库: {unknown}（可选: {', '.join(SETS)}）")
    return recipe


def _match(item: Item, rule: SlotRule) -> bool:
    if rule.ids is not None and item.id not in rule.ids:
        return False
    if rule.exclude and item.id in rule.exclude:
        return False
    where = dict(rule.where)
    if rule.cat:
        where["cat"] = rule.cat
    for field, allowed in where.items():
        if str(item.field(field)) not in allowed:
            return False
    if rule.kw:
        text = " ".join(filter(None, [item.en, item.zh, item.kw, item.ti])).lower()
        if not any(k.lower() in text for k in rule.kw):
            return False
    return True


def candidates(items: list[Item], rule: SlotRule) -> list[Item]:
    return [it for it in items if _match(it, rule)]


class Pick(BaseModel):
    set: str
    id: str
    title: str
    cat: str | None = None
    angle: int | None
    angle_name: str | None
    en: str
    zh: str
    ref_url: str | None
    ref: bool


class Combo(BaseModel):
    recipe: str
    picks: dict[str, Pick]
    prompt: str
    refs: list[str]                 # 按 image_1..image_N 顺序的参考图 URL
    caption: str
    key: str                        # 组合指纹，用于去重

    @property
    def cats(self) -> set[str]:
        return {p.cat for p in self.picks.values() if p.cat}

    def summary(self) -> str:
        return " / ".join(f"{SETS[s][1]}:{p.title}{'·' + p.angle_name if p.angle_name else ''}" for s, p in self.picks.items())


# 默认带视角的图库（其他图库的视角词容易和姿势视角冲突）
_ANGLED = {"poses", "depths"}

# 带参考图时，告诉 Muse 每张图该取什么
_REF_HINT = {
    "Person": "the face and identity of the person in {img}",
    "Pose": "the exact body pose shown in {img}",
    "Outfit": "the outfit shown in {img}",
    "Hair": "the hairstyle shown in {img}",
    "Expression": "the facial expression shown in {img}",
    "Setting": "the location shown in {img}",
    "Lighting": "the lighting shown in {img}",
    "Prop": "the prop shown in {img}",
    "Furniture": "the furniture shown in {img}",
}


def build_prompt(recipe: Recipe, picks: dict[str, Pick], aspect_ratio: str) -> tuple[str, list[str]]:
    lines = [f"{recipe.style}. A single photo of {recipe.character}."]
    refs: list[str] = []
    for set_name, pick in picks.items():
        role = SETS[set_name][2]
        desc = _clean(pick.en)
        if pick.ref and pick.ref_url:
            refs.append(pick.ref_url)
            hint = _REF_HINT.get(role, "the reference in {img}").format(img=f"image_{len(refs)}")
            # 人物图只取脸：原描述里的背景、光线、拍法会和场景冲突，不写进提示词
            desc = f"keep {hint}" if set_name == "portraits" else f"{desc} (match {hint})"
        lines.append(f"{role}: {desc}.")
    if refs:
        lines.append("Use the reference images only for what is stated above; keep one consistent person, "
                     "photorealistic, no text, no watermark, no collage.")
    if recipe.extra:
        lines.append(recipe.extra)
    lines.append(f"In exactly {aspect_ratio} aspect ratio.")
    return "\n".join(lines), refs


def _clean(text: str) -> str:
    """网站的光影/场景描述是按人台(mannequin)写的，换成通用说法。"""
    return (text.replace("the mannequin's", "the subject's").replace("the mannequin", "the subject")
                .replace("mannequin", "subject").rstrip(". "))


def _caption(recipe: Recipe, picks: dict[str, Pick]) -> str:
    if not recipe.caption:
        return ""
    values = {s: p.title for s, p in picks.items()}
    return recipe.caption.format_map(_Default(values))


class _Default(dict):
    def __missing__(self, key: str) -> str:
        return ""


def compose(cfg: Config, recipe: Recipe, libs: dict[str, list[Item]], count: int | None = None,
            seen: set[str] | None = None, rng: random.Random | None = None, max_tries: int = 200) -> list[Combo]:
    """按配方随机组合 count 组，跳过 seen 中已生成过的组合。"""
    rng = rng or random.Random(recipe.seed)
    seen = set(seen or ())
    count = count or recipe.count
    aspect = recipe.aspect_ratio or cfg.image.aspect_ratio
    pools = {}
    for set_name, rule in recipe.slots.items():
        pool = candidates(libs[set_name], rule)
        if not pool:
            raise ValueError(f"配方 {recipe.name} 的槽位 {set_name} 没有符合条件的素材，检查筛选条件")
        pools[set_name] = pool

    combos: list[Combo] = []
    tries = 0
    while len(combos) < count and tries < max_tries:
        tries += 1
        picks: dict[str, Pick] = {}
        for set_name, rule in recipe.slots.items():
            item = rng.choice(pools[set_name])
            want = rule.angle if rule.angle is not None else ("random" if set_name in _ANGLED else None)
            ai = item.angle_index(want, rng) if want is not None else None
            picks[set_name] = Pick(
                set=set_name, id=item.id, title=item.title, cat=item.cat, angle=ai,
                angle_name=item.angles[ai].zh if (item.angles and ai is not None) else None,
                en=item.prompt("en", ai), zh=item.prompt("zh", ai),
                ref_url=item.ref_url(cfg, ai), ref=rule.ref,
            )
        key = hashlib.sha1(json.dumps({s: [p.id, p.angle] for s, p in picks.items()}, sort_keys=True).encode()).hexdigest()[:16]
        if key in seen:
            continue
        seen.add(key)
        prompt, refs = build_prompt(recipe, picks, aspect)
        combos.append(Combo(recipe=recipe.name, picks=picks, prompt=prompt, refs=refs,
                            caption=_caption(recipe, picks), key=key))
    return combos


def combo_to_json(c: Combo) -> str:
    return c.model_dump_json()


def combo_from_json(s: str) -> Combo:
    return Combo.model_validate_json(s)


def pool_sizes(recipe: Recipe, libs: dict[str, list[Item]]) -> dict[str, Any]:
    return {s: len(candidates(libs[s], r)) for s, r in recipe.slots.items()}
