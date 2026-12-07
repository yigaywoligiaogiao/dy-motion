"""生成 JS / Python 组合逻辑一致性测试的期望值（fixtures/parity.json）。

在仓库根目录运行：python cloud/test/gen_parity.py
它用 Python 版 dy_motion 的代码，对固定素材和固定挑选结果生成提示词、参考图、文案、组合指纹；
cloud/test/unit.test.mjs 用 JS 版逐字比对，保证两边（包括提示词冲突修复）完全一致。
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

from dy_motion.compose import Pick, Recipe, SlotRule, _caption, _ANGLED, build_prompt
from dy_motion.config import Config
from dy_motion.library import Item

HERE = Path(__file__).parent
LIB = json.loads((HERE / "fixtures" / "library.json").read_text(encoding="utf-8"))
cfg = Config()

CASES = [
    {"name": "full_refs", "aspect": "9:16",
     "recipe": {"name": "t1", "character": "a young East Asian woman", "style": "photorealistic street photo",
                "slots": {"portraits": {"ref": True}, "poses": {"angle": "正面", "ref": True}, "costumes": {"ref": True},
                          "scenes": {}, "lights": {}, "expressions": {}},
                "caption": "春日穿搭｜{costumes} #穿搭 {scenes}{missing}"},
     "choose": {"portraits": [0, None], "poses": [1, 0], "costumes": [2, None], "scenes": [0, None], "lights": [0, None], "expressions": [1, None]}},
    {"name": "no_refs_side_angle_extra", "aspect": "3:4",
     "recipe": {"name": "t2", "extra": "Soft film grain.", "slots": {"poses": {}, "costumes": {}, "lights": {}}, "caption": ""},
     "choose": {"poses": [2, 3], "costumes": [4, None], "lights": [2, None]}},
    {"name": "scene_ref_and_light_ref", "aspect": "9:16",
     "recipe": {"name": "t3", "slots": {"costumes": {"ref": True}, "scenes": {"ref": True}, "lights": {"ref": True}, "portraits": {"ref": True}},
                "caption": "{portraits}"},
     "choose": {"costumes": [0, None], "scenes": [2, None], "lights": [1, None], "portraits": [4, None]}},
]

out = []
for case in CASES:
    recipe = Recipe.model_validate(case["recipe"])
    picks = {}
    for set_name, (idx, angle) in case["choose"].items():
        item = Item.model_validate(LIB[set_name][idx])
        rule: SlotRule = recipe.slots[set_name]
        picks[set_name] = Pick(set=set_name, id=item.id, title=item.title, cat=item.cat, angle=angle,
                               angle_name=item.angles[angle].zh if (item.angles and angle is not None) else None,
                               en=item.prompt("en", angle), zh=item.prompt("zh", angle),
                               ref_url=item.ref_url(cfg, angle), ref=rule.ref)
    prompt, refs = build_prompt(recipe, picks, case["aspect"])
    key = hashlib.sha1(json.dumps({s: [p.id, p.angle] for s, p in picks.items()}, sort_keys=True).encode()).hexdigest()[:16]
    out.append({**case, "expected": {"prompt": prompt, "refs": refs, "caption": _caption(recipe, picks), "key": key,
                                      "picks": {s: p.model_dump() for s, p in picks.items()}}})

angle_cases = []
for idx, item_raw in enumerate(LIB["poses"]):
    item = Item.model_validate(item_raw)
    for want in ["正面", "side view", "不存在的视角", 1, 99]:
        angle_cases.append({"set": "poses", "idx": idx, "want": want, "expected": item.angle_index(want, None)})

(HERE / "fixtures" / "parity.json").write_text(json.dumps({"cases": out, "angles": angle_cases, "angled": sorted(_ANGLED)},
                                                          ensure_ascii=False, indent=1), encoding="utf-8")
print(f"wrote {len(out)} cases, {len(angle_cases)} angle cases")
