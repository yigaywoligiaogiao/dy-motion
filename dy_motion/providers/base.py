"""生成服务接口。以后换可灵、即梦等，只需新增一个实现并在 config 里切换。"""
from __future__ import annotations

from pathlib import Path
from typing import Protocol

from pydantic import BaseModel


class JobResult(BaseModel):
    job_id: str
    asset_id: str          # 生成文件在服务端的 id，可直接作为下一步的输入
    text: str = ""


class ProviderError(RuntimeError):
    def __init__(self, message: str, code: int | None = None, retry_at: str | None = None):
        super().__init__(message)
        self.code = code
        self.retry_at = retry_at

    @property
    def quota_exhausted(self) -> bool:
        """额度用完（412）时整批停下，别再继续扣请求。"""
        return self.code == 412


class Provider(Protocol):
    def upload_url(self, url: str) -> str: ...
    def generate_image(self, prompt: str, image_assets: list[str]) -> JobResult: ...
    def generate_video(self, prompt: str, image_assets: list[str]) -> JobResult: ...
    def download(self, asset_id: str, dest: Path) -> Path: ...
