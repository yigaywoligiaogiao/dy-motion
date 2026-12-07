# Windows 一键安装：在项目根目录右键“在终端中打开”，运行
#   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)

$py = Get-Command python -ErrorAction SilentlyContinue
if (-not $py) {
    Write-Host "没找到 Python。请先安装 Python 3.10+（https://www.python.org/downloads/ ，安装时勾选 Add python.exe to PATH）" -ForegroundColor Red
    exit 1
}
$ver = & python -c "import sys;print(sys.version_info >= (3,10))"
if ($ver -ne "True") { Write-Host "需要 Python 3.10 或更高版本" -ForegroundColor Red; exit 1 }

if (-not (Test-Path .venv)) { python -m venv .venv }
& .\.venv\Scripts\python.exe -m pip install --upgrade pip | Out-Null
& .\.venv\Scripts\python.exe -m pip install -e ".[dev]"

& .\.venv\Scripts\dym.exe init
Write-Host ""
Write-Host "安装完成。之后每次使用先激活环境：  .\.venv\Scripts\Activate.ps1" -ForegroundColor Green
Write-Host "然后在 .env 里填 USEAPI_TOKEN，再运行： dym sync"
