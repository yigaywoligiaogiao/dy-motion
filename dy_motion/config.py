"""配置加载：config.yaml（缺省时用 config.example.yaml）+ .env 中的密钥。"""
from __future__ import annotations

import os
from pathlib import Path

import yaml
from dotenv import load_dotenv
from pydantic import BaseModel, Field


class LibraryCfg(BaseModel):
    data_site: str = "https://wearpose.karbutack.com/"
    ref_site: str = "https://posewear.pages.dev/"
    asset_host: str = "https://pwimg.0vo.pro/"
    sets: list[str] = Field(default_factory=lambda: ["poses", "costumes", "scenes", "hair", "expressions", "lights"])


class StageCfg(BaseModel):
    provider: str = "useapi_muse"
    aspect_ratio: str = "9:16"
    motion_library: str = "prompts/motion.yaml"


class UseapiCfg(BaseModel):
    base_url: str = "https://api.useapi.net/v1/muse"
    job_timeout: int = 900
    poll_interval: int = 10


class ProvidersCfg(BaseModel):
    useapi_muse: UseapiCfg = Field(default_factory=UseapiCfg)


class Config(BaseModel):
    root: Path = Path(".")
    data_dir: Path = Path("data")
    output_dir: Path = Path("output")
    library: LibraryCfg = Field(default_factory=LibraryCfg)
    image: StageCfg = Field(default_factory=StageCfg)
    video: StageCfg = Field(default_factory=StageCfg)
    providers: ProvidersCfg = Field(default_factory=ProvidersCfg)
    useapi_token: str = ""
    muse_email: str = ""

    def path(self, p: Path | str) -> Path:
        p = Path(p)
        return p if p.is_absolute() else self.root / p

    @property
    def library_dir(self) -> Path:
        return self.path(self.data_dir) / "library"

    @property
    def db_path(self) -> Path:
        return self.path(self.data_dir) / "dy_motion.db"

    @property
    def out(self) -> Path:
        return self.path(self.output_dir)


def load_config(root: Path | str = ".") -> Config:
    root = Path(root).resolve()
    load_dotenv(root / ".env")
    cfg_file = root / "config.yaml"
    if not cfg_file.exists():
        cfg_file = root / "config.example.yaml"
    raw = yaml.safe_load(cfg_file.read_text(encoding="utf-8")) if cfg_file.exists() else {}
    raw = raw or {}
    raw["root"] = root
    raw["useapi_token"] = os.getenv("USEAPI_TOKEN", "").strip()
    raw["muse_email"] = os.getenv("MUSE_EMAIL", "").strip()
    return Config.model_validate(raw)
