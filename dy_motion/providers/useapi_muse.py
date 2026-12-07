"""通过 useapi.net 调用 Meta Muse（muse.ai 网页版账号）生成图片和视频。

文档：https://useapi.net/docs/api-muse-v1
- POST /assets           上传参考图（支持传 URL）
- POST /jobs/image       生图，image_1..image_9 为参考图
- POST /jobs/video       生视频（约 10 秒、720p、带声音），image_1 为首帧图
- GET  /jobs/{jobid}     轮询任务
- GET  /assets/{assetId} 下载文件
"""
from __future__ import annotations

import time
from pathlib import Path
from urllib.parse import quote

import httpx

from ..config import Config
from .base import JobResult, ProviderError


class UseapiMuse:
    def __init__(self, cfg: Config, client: httpx.Client | None = None, sleep=time.sleep):
        if not cfg.useapi_token:
            raise ProviderError("缺少 USEAPI_TOKEN，请在 .env 里填写（见 README 第 2 步）")
        p = cfg.providers.useapi_muse
        self.base = p.base_url.rstrip("/")
        self.timeout = p.job_timeout
        self.poll = p.poll_interval
        self.email = cfg.muse_email or None
        self.sleep = sleep
        self.client = client or httpx.Client(timeout=httpx.Timeout(180, connect=30))
        self.headers = {"Authorization": f"Bearer {cfg.useapi_token}"}

    # ---- 基础请求 -------------------------------------------------------
    def _request(self, method: str, path: str, *, retries: int = 6, **kw) -> httpx.Response:
        for attempt in range(retries):
            resp = self.client.request(method, self.base + path, headers={**self.headers, **kw.pop("headers", {})}, **kw)
            if resp.status_code == 429 and attempt < retries - 1:
                err = _json(resp).get("error")
                if isinstance(err, dict) and err.get("retryAt"):
                    return resp  # 账号触发 24 小时视频上限，重试没用，交给 _check 报错
                self.sleep(int(resp.headers.get("Retry-After", "30")))
                continue
            return resp
        return resp

    def _check(self, resp: httpx.Response) -> dict:
        body = _json(resp)
        if resp.status_code >= 400:
            err = body.get("error")
            retry_at = err.get("retryAt") if isinstance(err, dict) else None
            raise ProviderError(f"HTTP {resp.status_code}: {_err_msg(body) or resp.text[:300]}", resp.status_code, retry_at)
        return body

    # ---- 素材上传 -------------------------------------------------------
    def upload_url(self, url: str) -> str:
        params = {"email": self.email} if self.email else None
        body = self._check(self._request("POST", "/assets", json={"url": url}, params=params))
        asset = body.get("assetId")
        if not asset:
            raise ProviderError(f"上传 {url} 后没有返回 assetId: {body}")
        if not self.email and body.get("email"):
            # 同一任务的所有输入必须在同一个 Muse 账号上，第一次上传后锁定账号
            self.email = body["email"]
        return asset

    # ---- 生成 -----------------------------------------------------------
    def _job(self, kind: str, prompt: str, inputs: dict[str, str]) -> JobResult:
        payload = {"prompt": prompt, "async": True, **inputs}
        if self.email:
            payload["email"] = self.email
        job = self._check(self._request("POST", f"/jobs/{kind}", json=payload))
        job = self._wait(job)
        assets = (job.get("result") or {}).get("assets") or []
        want = "video" if kind == "video" else "image"
        asset = next((a for a in assets if a.get("type") == want), None)
        if not asset:
            raise ProviderError(f"{kind} 任务完成但没有{want}文件：{job.get('result')}")
        return JobResult(job_id=job["jobid"], asset_id=asset["assetId"], text=(job.get("result") or {}).get("text", ""))

    def _wait(self, job: dict) -> dict:
        deadline = time.monotonic() + self.timeout
        while job.get("status") == "started":
            if time.monotonic() > deadline:
                raise ProviderError(f"任务超过 {self.timeout} 秒未完成：{job.get('jobid')}", 504)
            self.sleep(self.poll)
            job = self._check(self._request("GET", "/jobs/" + quote(job["jobid"], safe="")))
        if job.get("status") != "completed":
            err = job.get("error") or {}
            raise ProviderError(f"Muse 任务失败：{err.get('message') or err}", err.get("code"), err.get("retryAt"))
        return job

    def generate_image(self, prompt: str, image_assets: list[str]) -> JobResult:
        if len(image_assets) > 9:
            raise ProviderError("参考图最多 9 张")
        return self._job("image", prompt, {f"image_{i}": a for i, a in enumerate(image_assets, 1)})

    def generate_video(self, prompt: str, image_assets: list[str]) -> JobResult:
        return self._job("video", prompt, {f"image_{i}": a for i, a in enumerate(image_assets, 1)})

    # ---- 下载 -----------------------------------------------------------
    def download(self, asset_id: str, dest: Path) -> Path:
        dest.parent.mkdir(parents=True, exist_ok=True)
        with self.client.stream("GET", self.base + "/assets/" + quote(asset_id, safe=""), headers=self.headers,
                                timeout=httpx.Timeout(600, connect=30)) as resp:
            if resp.status_code >= 400:
                resp.read()
                raise ProviderError(f"下载失败 HTTP {resp.status_code}: {resp.text[:300]}", resp.status_code)
            tmp = dest.with_suffix(dest.suffix + ".part")
            with open(tmp, "wb") as f:
                for chunk in resp.iter_bytes():
                    f.write(chunk)
            tmp.replace(dest)
        if dest.stat().st_size == 0:
            raise ProviderError(f"下载到的文件是空的：{asset_id}")
        return dest


def _json(resp: httpx.Response) -> dict:
    try:
        body = resp.json()
        return body if isinstance(body, dict) else {"data": body}
    except ValueError:
        return {}


def _err_msg(body: dict) -> str:
    err = body.get("error")
    if isinstance(err, dict):
        return err.get("message") or str(err)
    return str(err or "")
