"""流水线各步骤：组合 → 生图 → 生视频 → 审核 → 导出待发布。"""
from __future__ import annotations

import html
import json
import random
import shutil
from pathlib import Path
from typing import Callable

from . import library
from .compose import Recipe, combo_from_json, compose
from .config import Config
from .db import DB
from .motion import load_library, pick_motion, render
from .providers import Provider, ProviderError, get_provider

Log = Callable[[str], None]


def step_compose(cfg: Config, db: DB, recipe: Recipe, count: int | None, log: Log) -> list[int]:
    libs = library.load_many(cfg, list(recipe.slots))
    combos = compose(cfg, recipe, libs, count=count, seen=db.seen_keys())
    ids = []
    for c in combos:
        ids.append(db.add(combo_key=c.key, recipe=recipe.name, summary=c.summary(),
                          combo_json=c.model_dump_json(), image_prompt=c.prompt, caption=c.caption))
        log(f"[组合 #{ids[-1]}] {c.summary()}")
    want = count or recipe.count
    if len(combos) < want:
        log(f"⚠ 只组合出 {len(combos)}/{want} 组：符合条件的新组合不够了，放宽配方筛选条件或换配方")
    return ids


def step_images(cfg: Config, db: DB, limit: int | None, log: Log, provider: Provider | None = None) -> int:
    rows = db.by_status("composed", limit=limit)
    if not rows:
        log("没有待出图的内容（先运行 dym compose）")
        return 0
    provider = provider or get_provider(cfg, cfg.image.provider)
    done = 0
    for row in rows:
        combo = combo_from_json(row["combo_json"])
        db.update(row["id"], status="image_running", error=None)
        try:
            assets = [provider.upload_url(u) for u in combo.refs]
            job = provider.generate_image(row["image_prompt"], assets)
            path = provider.download(job.asset_id, cfg.out / "images" / f"{row['id']:05d}.webp")
            db.update(row["id"], status="image_done", image_job=job.job_id, image_asset=job.asset_id, image_path=str(path))
            done += 1
            log(f"[出图 #{row['id']}] ✓ {path}")
        except ProviderError as e:
            db.fail(row["id"], "image", str(e))
            log(f"[出图 #{row['id']}] ✗ {e}")
            if e.quota_exhausted:
                log("Muse 每周额度已用完，本批停止。额度重置后再运行。")
                break
    return done


def step_videos(cfg: Config, db: DB, limit: int | None, log: Log, provider: Provider | None = None,
                rng: random.Random | None = None) -> int:
    rows = db.by_status("image_done", limit=limit)
    if not rows:
        log("没有待生成视频的内容（先运行 dym image）")
        return 0
    motions = load_library(cfg.path(cfg.video.motion_library))
    provider = provider or get_provider(cfg, cfg.video.provider)
    rng = rng or random.Random()
    done = 0
    for row in rows:
        combo = combo_from_json(row["combo_json"])
        motion = pick_motion(motions, combo, rng)
        prompt = render(motion, combo, cfg.video.aspect_ratio)
        db.update(row["id"], status="video_running", motion_id=motion.id, video_prompt=prompt, error=None)
        try:
            job = provider.generate_video(prompt, [row["image_asset"]])
            path = provider.download(job.asset_id, cfg.out / "videos" / f"{row['id']:05d}.mp4")
            db.update(row["id"], status="video_done", video_job=job.job_id, video_asset=job.asset_id, video_path=str(path))
            done += 1
            log(f"[视频 #{row['id']}] ✓ {path}（动作：{motion.id}）")
        except ProviderError as e:
            db.fail(row["id"], "video", str(e))
            log(f"[视频 #{row['id']}] ✗ {e}")
            if e.quota_exhausted or e.retry_at:
                log("Muse 额度或 24 小时视频上限已到，本批停止。" + (f"可在 {e.retry_at} 之后重试。" if e.retry_at else ""))
                break
    return done


def retry_failed(db: DB, log: Log) -> int:
    back = {"image": "composed", "video": "image_done"}
    n = 0
    for row in db.by_status("failed"):
        db.update(row["id"], status=back.get(row["failed_stage"] or "image", "composed"), error=None, failed_stage=None)
        n += 1
        log(f"#{row['id']} 退回 {back.get(row['failed_stage'] or 'image')}")
    return n


def build_review_page(cfg: Config, db: DB) -> Path:
    """生成本地审核页：并排看图片、视频、提示词，对照编号用 dym approve / dym reject 审核。"""
    rows = db.by_status("video_done", "image_done", "approved")
    out = cfg.out / "review.html"
    out.parent.mkdir(parents=True, exist_ok=True)
    cards = []
    for r in rows:
        img = Path(r["image_path"]).resolve().as_uri() if r["image_path"] else ""
        vid = Path(r["video_path"]).resolve().as_uri() if r["video_path"] else ""
        cards.append(f"""
<div class="card {r['status']}">
  <h3>#{r['id']} <small>{html.escape(r['status'])}</small></h3>
  <div class="media">{f'<img src="{img}">' if img else ''}{f'<video src="{vid}" controls loop muted></video>' if vid else ''}</div>
  <p class="sum">{html.escape(r['summary'] or '')}</p>
  <details><summary>图片提示词</summary><pre>{html.escape(r['image_prompt'] or '')}</pre></details>
  <details><summary>视频提示词（{html.escape(r['motion_id'] or '-')}）</summary><pre>{html.escape(r['video_prompt'] or '')}</pre></details>
  <p class="cap">{html.escape(r['caption'] or '')}</p>
  <code>dym approve {r['id']}</code> · <code>dym reject {r['id']}</code>
</div>""")
    out.write_text(f"""<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>dy-motion 审核</title>
<style>
body{{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#111;color:#eee;margin:20px}}
.grid{{display:grid;grid-template-columns:repeat(auto-fill,minmax(420px,1fr));gap:16px}}
.card{{background:#1c1c1c;border-radius:10px;padding:12px}} .card.approved{{outline:2px solid #3c6}}
.media{{display:flex;gap:8px}} .media img,.media video{{width:50%;border-radius:6px;background:#000}}
pre{{white-space:pre-wrap;font-size:12px;color:#bbb}} code{{background:#333;padding:2px 6px;border-radius:4px}}
small{{color:#999}} .sum{{font-size:13px;color:#ccc}} .cap{{color:#9cf}}
</style><h1>待审核 {len(rows)} 条</h1><div class="grid">{''.join(cards)}</div></html>""", encoding="utf-8")
    return out


def review(db: DB, item_id: int, approve: bool, caption: str | None = None) -> None:
    row = db.get(item_id)
    if row["status"] not in ("video_done", "approved", "rejected"):
        raise ValueError(f"#{item_id} 当前状态是 {row['status']}，视频生成完才能审核")
    fields = {"status": "approved" if approve else "rejected"}
    if caption is not None:
        fields["caption"] = caption
    db.update(item_id, **fields)


def export_approved(cfg: Config, db: DB, log: Log) -> Path:
    """把审核通过的视频和文案复制到 output/to_publish/，供发布（三期接入抖音自动发布前手动上传用）。"""
    dest = cfg.out / "to_publish"
    dest.mkdir(parents=True, exist_ok=True)
    manifest = []
    for r in db.by_status("approved"):
        if not r["video_path"] or not Path(r["video_path"]).exists():
            log(f"#{r['id']} 的视频文件不见了，跳过")
            continue
        name = f"{r['id']:05d}"
        shutil.copy2(r["video_path"], dest / f"{name}.mp4")
        (dest / f"{name}.txt").write_text(r["caption"] or "", encoding="utf-8")
        manifest.append({"id": r["id"], "video": f"{name}.mp4", "caption": r["caption"] or ""})
        log(f"#{r['id']} → {dest / (name + '.mp4')}")
    (dest / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return dest
