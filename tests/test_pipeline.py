"""离线测试：不调用真实接口，不花 Muse 额度。运行：pytest"""
from __future__ import annotations

import json
import random
from pathlib import Path

import httpx
import pytest

from dy_motion import library, pipeline
from dy_motion.compose import Recipe, SlotRule, compose
from dy_motion.config import Config
from dy_motion.db import DB
from dy_motion.providers.base import ProviderError
from dy_motion.providers.useapi_muse import UseapiMuse

POSES = [{
    "id": "full_single_P001", "no": "P001", "line": "全身·标准", "cat": "站姿", "zh": "叉腰站", "en": "standing, hands on hips",
    "lineEn": "full body, solo",
    "angles": [{"zh": "正面", "en": "front view", "t": "p/t/a.webp", "i": "p/i/a.webp", "o": "o/p/a.png"},
               {"zh": "侧面", "en": "side view", "t": "p/t/b.webp", "i": "p/i/b.webp", "o": "o/p/b.png"}],
}, {
    "id": "full_single_P002", "no": "P002", "line": "全身·标准", "cat": "坐姿", "zh": "坐", "en": "sitting",
    "lineEn": "full body, solo", "angles": [{"zh": "正面", "en": "front view", "t": "p/t/c.webp", "i": "p/i/c.webp"}],
}]
COSTUMES = [{"id": f"SPR-000{i}", "cat": "春季", "catEn": "spring", "kw": "coat", "zh": f"大衣{i}", "en": f"spring coat {i}",
             "ti": f"大衣{i}", "t": f"c/t/{i}.webp", "m": f"c/m/{i}.webp", "i": f"c/i/{i}.webp", "o": f"o/c/{i}.png"} for i in range(1, 4)]


@pytest.fixture
def cfg(tmp_path: Path) -> Config:
    c = Config(root=tmp_path, useapi_token="test-token")
    c.library_dir.mkdir(parents=True)
    (c.library_dir / "poses.json").write_text(json.dumps(POSES, ensure_ascii=False), encoding="utf-8")
    (c.library_dir / "costumes.json").write_text(json.dumps(COSTUMES, ensure_ascii=False), encoding="utf-8")
    (tmp_path / "prompts").mkdir()
    (tmp_path / "prompts" / "motion.yaml").write_text(
        "- id: walk\n  tags: [站姿]\n  text: 'Animate image_1: she walks. In exactly {aspect} aspect ratio.'\n"
        "- id: any\n  tags: [any]\n  text: 'she smiles'\n", encoding="utf-8")
    return c


def recipe(**kw) -> Recipe:
    return Recipe(name="t", count=2, slots={
        "poses": SlotRule(cat=["站姿"], angle="正面", ref=True),
        "costumes": SlotRule(cat=["春季"], ref=True),
    }, caption="{costumes} #穿搭", seed=1, **kw)


def test_item_prompt_and_ref_url(cfg):
    pose = library.load(cfg, "poses")[0]
    assert pose.prompt("en", 1) == "standing, hands on hips, full body, solo, side view"
    assert pose.ref_url(cfg, 0) == "https://posewear.pages.dev/p/i/a.webp"
    costume = library.load(cfg, "costumes")[0]
    assert costume.ref_url(cfg) == "https://posewear.pages.dev/c/i/1.webp"


def test_compose_filters_dedupes_and_names_refs(cfg):
    libs = library.load_many(cfg, ["poses", "costumes"])
    combos = compose(cfg, recipe(), libs)
    assert len(combos) == 2
    assert len({c.key for c in combos}) == 2
    for c in combos:
        assert c.picks["poses"].id == "full_single_P001"      # 只有站姿
        assert c.picks["poses"].angle_name == "正面"
        assert "image_1" in c.prompt and "image_2" in c.prompt
        assert c.prompt.strip().endswith("In exactly 9:16 aspect ratio.")
        assert len(c.refs) == 2
        assert c.caption.endswith("#穿搭")
    # 已有组合会被跳过；只剩 1 种新组合
    again = compose(cfg, recipe(), libs, count=5, seen={c.key for c in combos})
    assert len(again) == 1


def test_compose_empty_pool_fails_loudly(cfg):
    libs = library.load_many(cfg, ["poses", "costumes"])
    bad = Recipe(name="b", slots={"poses": SlotRule(cat=["不存在"])})
    with pytest.raises(ValueError):
        compose(cfg, bad, libs)


class FakeProvider:
    def __init__(self, fail_video: ProviderError | None = None):
        self.fail_video = fail_video
        self.calls = []

    def upload_url(self, url):
        self.calls.append(("upload", url))
        return "asset:" + url

    def generate_image(self, prompt, assets):
        from dy_motion.providers.base import JobResult
        self.calls.append(("image", assets))
        return JobResult(job_id="j-img", asset_id="img-asset")

    def generate_video(self, prompt, assets):
        from dy_motion.providers.base import JobResult
        if self.fail_video:
            raise self.fail_video
        self.calls.append(("video", prompt, assets))
        return JobResult(job_id="j-vid", asset_id="vid-asset")

    def download(self, asset_id, dest):
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(b"x")
        return dest


def test_full_pipeline_with_fake_provider(cfg):
    db = DB(cfg.db_path)
    ids = pipeline.step_compose(cfg, db, recipe(), 2, print)
    fp = FakeProvider()
    assert pipeline.step_images(cfg, db, None, print, provider=fp) == 2
    assert pipeline.step_videos(cfg, db, None, print, provider=fp, rng=random.Random(0)) == 2
    row = db.get(ids[0])
    assert row["status"] == "video_done"
    assert row["motion_id"] == "walk"                       # 站姿优先匹配专用提示词
    assert "9:16" in row["video_prompt"]
    pipeline.review(db, ids[0], True)
    pipeline.review(db, ids[1], False)
    dest = pipeline.export_approved(cfg, db, print)
    manifest = json.loads((dest / "manifest.json").read_text(encoding="utf-8"))
    assert [m["id"] for m in manifest] == [ids[0]]
    assert pipeline.build_review_page(cfg, db).exists()


def test_video_failure_is_recorded_and_retryable(cfg):
    db = DB(cfg.db_path)
    pipeline.step_compose(cfg, db, recipe(), 1, print)
    pipeline.step_images(cfg, db, None, print, provider=FakeProvider())
    pipeline.step_videos(cfg, db, None, print, provider=FakeProvider(ProviderError("limit", 412)))
    assert db.counts() == {"failed": 1}
    pipeline.retry_failed(db, print)
    assert db.counts() == {"image_done": 1}


def test_useapi_provider_polls_until_completed(cfg):
    calls = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append((req.method, req.url.path))
        if req.url.path.endswith("/jobs/image"):
            body = json.loads(req.content)
            assert body["async"] is True and body["image_1"] == "a1"
            return httpx.Response(201, json={"jobid": "j1", "status": "started"})
        if "/jobs/" in req.url.path:
            return httpx.Response(200, json={"jobid": "j1", "status": "completed",
                                             "result": {"assets": [{"assetId": "out1", "type": "image"}]}})
        return httpx.Response(404)

    p = UseapiMuse(cfg, client=httpx.Client(transport=httpx.MockTransport(handler)), sleep=lambda s: None)
    res = p.generate_image("x", ["a1"])
    assert res.asset_id == "out1"
    assert calls[-1] == ("GET", "/v1/muse/jobs/j1")


def test_useapi_provider_raises_on_failed_job(cfg):
    def handler(req):
        return httpx.Response(200, json={"jobid": "j1", "status": "failed", "error": {"code": 403, "message": "refused"}})

    p = UseapiMuse(cfg, client=httpx.Client(transport=httpx.MockTransport(handler)), sleep=lambda s: None)
    with pytest.raises(ProviderError) as e:
        p.generate_video("x", ["img"])
    assert e.value.code == 403 and "refused" in str(e.value)
