from __future__ import annotations

from ..config import Config
from .base import JobResult, Provider, ProviderError


def get_provider(cfg: Config, name: str) -> Provider:
    if name == "useapi_muse":
        from .useapi_muse import UseapiMuse
        return UseapiMuse(cfg)
    raise ProviderError(f"未知生成服务 {name}（目前支持：useapi_muse）")


__all__ = ["JobResult", "Provider", "ProviderError", "get_provider"]
