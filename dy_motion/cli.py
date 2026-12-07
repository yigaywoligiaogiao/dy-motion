"""命令行入口：dym <命令>。在项目根目录（有 config.yaml 的地方）运行。"""
from __future__ import annotations

import shutil
import sys
import webbrowser
from pathlib import Path
from typing import Optional

import typer

from . import library, pipeline
from .compose import load_recipe, pool_sizes
from .config import load_config
from .db import DB
from .motion import Motion, save_motion

if sys.platform == "win32":  # Windows 终端默认 GBK，统一成 UTF-8 避免中文乱码
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8")
        except Exception:
            pass

app = typer.Typer(help="dy-motion：素材组合 → Muse 生图 → Muse 生视频 → 审核 → 发布", no_args_is_help=True)
prompt_app = typer.Typer(help="管理视频提示词库", no_args_is_help=True)
app.add_typer(prompt_app, name="prompt")


def _ctx():
    cfg = load_config(Path.cwd())
    return cfg, DB(cfg.db_path)


def log(msg: str) -> None:
    typer.echo(msg)


@app.command()
def init():
    """首次使用：生成 config.yaml 和 .env。"""
    root = Path.cwd()
    for src, dst in [("config.example.yaml", "config.yaml"), (".env.example", ".env")]:
        if (root / dst).exists():
            log(f"{dst} 已存在，跳过")
        elif (root / src).exists():
            shutil.copy(root / src, root / dst)
            log(f"已创建 {dst}")
        else:
            log(f"找不到 {src}，请在项目根目录运行")
    log("下一步：在 .env 里填 USEAPI_TOKEN，然后运行 dym sync")


@app.command()
def sync():
    """从 wearpose.karbutack.com 同步全部素材库到本地。"""
    cfg, _ = _ctx()
    counts = library.sync(cfg)
    for name, n in counts.items():
        log(f"{library.SETS[name][1]}（{name}）: {n} 条")


@app.command()
def check(recipe: Path):
    """检查配方：每个槽位有多少条素材可选，并预览 1 组提示词（不花额度）。"""
    cfg, db = _ctx()
    r = load_recipe(recipe)
    libs = library.load_many(cfg, list(r.slots))
    for s, n in pool_sizes(r, libs).items():
        log(f"{library.SETS[s][1]}（{s}）: {n} 条可选")
    from .compose import compose
    c = compose(cfg, r, libs, count=1, seen=db.seen_keys())
    if c:
        log("\n—— 示例组合 ——\n" + c[0].summary() + "\n\n" + c[0].prompt)
        if c[0].refs:
            log("\n参考图：\n" + "\n".join(f"image_{i}: {u}" for i, u in enumerate(c[0].refs, 1)))


@app.command("compose")
def compose_cmd(recipe: Path, count: Optional[int] = typer.Option(None, "--count", "-n", help="组合几组，默认用配方里的 count")):
    """按配方组合素材、生成提示词，存入待出图队列。"""
    cfg, db = _ctx()
    pipeline.step_compose(cfg, db, load_recipe(recipe), count, log)


@app.command()
def image(limit: Optional[int] = typer.Option(None, "--limit", "-n", help="最多处理几条")):
    """对待出图的内容调用 Muse 生图并下载。"""
    cfg, db = _ctx()
    pipeline.step_images(cfg, db, limit, log)


@app.command()
def video(limit: Optional[int] = typer.Option(None, "--limit", "-n", help="最多处理几条")):
    """对已出图的内容挑选视频提示词，调用 Muse 生成视频并下载。"""
    cfg, db = _ctx()
    pipeline.step_videos(cfg, db, limit, log)


@app.command()
def run(recipe: Path, count: Optional[int] = typer.Option(None, "--count", "-n"),
        no_video: bool = typer.Option(False, "--no-video", help="只出图，不生成视频")):
    """一条命令跑完：组合 → 出图 → 视频 → 生成审核页。"""
    cfg, db = _ctx()
    ids = pipeline.step_compose(cfg, db, load_recipe(recipe), count, log)
    if not ids:
        return
    pipeline.step_images(cfg, db, len(ids), log)
    if not no_video:
        pipeline.step_videos(cfg, db, len(ids), log)
    page = pipeline.build_review_page(cfg, db)
    log(f"审核页：{page}")


@app.command("review")
def review_cmd(open_browser: bool = typer.Option(True, "--open/--no-open")):
    """生成并打开本地审核页。"""
    cfg, db = _ctx()
    page = pipeline.build_review_page(cfg, db)
    log(f"审核页：{page}")
    if open_browser:
        webbrowser.open(page.resolve().as_uri())


@app.command()
def approve(ids: list[int], caption: Optional[str] = typer.Option(None, "--caption", "-c", help="改写发布文案")):
    """审核通过（可一次传多个编号）。"""
    _, db = _ctx()
    for i in ids:
        pipeline.review(db, i, True, caption)
        log(f"#{i} 已通过")


@app.command()
def reject(ids: list[int]):
    """审核不通过。"""
    _, db = _ctx()
    for i in ids:
        pipeline.review(db, i, False)
        log(f"#{i} 已拒绝")


@app.command()
def export():
    """把审核通过的视频和文案导出到 output/to_publish/。"""
    cfg, db = _ctx()
    dest = pipeline.export_approved(cfg, db, log)
    log(f"已导出到 {dest}")


@app.command()
def published(ids: list[int]):
    """手动发布到抖音后，标记为已发布。"""
    _, db = _ctx()
    for i in ids:
        if db.get(i)["status"] != "approved":
            raise typer.BadParameter(f"#{i} 还没审核通过")
        db.update(i, status="published")
        log(f"#{i} 已标记发布")


@app.command()
def retry():
    """把失败的内容退回上一步，下次 dym image / dym video 会重新处理。"""
    _, db = _ctx()
    n = pipeline.retry_failed(db, log)
    log(f"共退回 {n} 条")


@app.command()
def status(show_failed: bool = typer.Option(False, "--failed", help="列出失败原因")):
    """各状态的数量。"""
    _, db = _ctx()
    counts = db.counts()
    if not counts:
        log("还没有任何内容")
    for k, v in counts.items():
        log(f"{k:15s} {v}")
    if show_failed:
        for r in db.by_status("failed"):
            log(f"#{r['id']} [{r['failed_stage']}] {r['error']}")


@prompt_app.command("add")
def prompt_add(id: str, text: str, tags: str = typer.Option("any", help="逗号分隔，如 站姿,城市"),
               source: str = typer.Option("", help="出处链接")):
    """把看到的好视频提示词存进库。"""
    cfg, _ = _ctx()
    save_motion(cfg.path(cfg.video.motion_library),
                Motion(id=id, text=text, tags=[t.strip() for t in tags.split(",") if t.strip()], source=source))
    log(f"已加入视频提示词库：{id}")


@prompt_app.command("list")
def prompt_list():
    """查看视频提示词库。"""
    from .motion import load_library
    cfg, _ = _ctx()
    for m in load_library(cfg.path(cfg.video.motion_library)):
        log(f"{m.id:24s} [{','.join(m.tags)}] {m.text[:70]}")


if __name__ == "__main__":
    app()
