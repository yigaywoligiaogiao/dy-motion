# dy-motion

把「挑素材 → 复制提示词 → MuseAI 生图 → 找视频提示词 → 生视频 → 发抖音」这套手工流程变成几条命令。

```
PoseWear 素材库 ──► 按配方组合 ──► Muse 生图 ──► 视频提示词库 ──► Muse 生视频 ──► 本地审核页 ──► 导出待发布 ──► 抖音
(wearpose.karbutack.com)  dym compose    dym image     prompts/motion.yaml   dym video     dym review      dym export
```

- **不再手动点选和复制**：直接读取素材站的图库数据（姿势 288、服装 1407、人物 1499、场景 64、发型 122、表情 95、光影 50、道具 32），按你写的“配方”批量组合，自动拼出英文提示词，并把人物、姿势、服装图作为参考图传给 Muse。
- **不再到处找视频提示词**：把在 X、抖音看到的好提示词存进 `prompts/motion.yaml`，程序会按姿势和场景自动挑选。
- **每一步都有记录**：SQLite 记录每条内容的进度，中断后重跑不会重复消耗 Muse 额度。
- **先审核再发布**：生成完成后打开本地审核页，确认通过的才会导出待发布。

有两种用法，数据互不影响，可以并存：

- **云端控制台（推荐）**：打开 <https://dy-motion.karbutack.com>，在网页上选配方、发起生成、看进度、审核图片和视频、下载通过的视频和文案。全部跑在 Cloudflare 上，电脑关机也会继续生成。见下面「云端控制台」。
- **命令行**：在自己的 Windows 电脑上运行 `dym` 命令，见第 1–4 节。

完整方案与路线图见 [docs/PLAN.md](docs/PLAN.md)。

## 云端控制台

### 怎么用

1. 打开 <https://dy-motion.karbutack.com>，输入邮箱 `leeloud1994@gmail.com`，到邮箱里收 6 位验证码登录（Cloudflare Access，只有这个邮箱能登录，一次登录保持 30 天）。
2. **生成**：选配方 → “预览配方”看每类有多少素材和两组示例提示词（不花额度）→ 填数量 → “开始生成”。
   - 勾选“出图后自动生成视频”：图出来直接排队生视频；
   - 不勾选：图出来先停在“审核 → 图片待审核”，满意的点“满意，生成视频”，省视频额度。
3. **进度**：各状态数量、进行中的任务、失败原因（可“重试”）、运行日志。后台每分钟自动推进一次，网页不用一直开着；想马上推进可以点“立即推进一轮”。
4. **审核**：并排看视频和首帧图，可以改文案；“通过”/“拒绝”/“换个动作重新生成视频”。**视频只有在这里点了“通过”才会进入待发布，不会自动发布。**
5. **待发布**：下载视频、下载或复制文案，到抖音手动发布（按平台要求声明 AI 生成内容），发完回来点“标记已发布”。
6. **配方** / **视频提示词**：在网页上新建、修改配方（YAML 写法和 `recipes/` 下的文件一样）和视频提示词库。第一次打开时会自动导入仓库里的 `recipes/*.yaml` 和 `prompts/motion.yaml`；之后仓库里新增的，点“从仓库导入缺少的配方和提示词”即可（同名的保留网页上的版本）。

额度保护：Muse 每周额度用完（412）或触发 24 小时视频上限时，自动暂停发起新任务，内容退回队列不算失败；有恢复时间的到点自动恢复，没有的在页面顶部点“恢复生成”。

### 第一次使用前：设置 useapi.net Token（必做，只需一次）

Token 存成 Cloudflare Worker 的加密变量（secret），不进仓库。两种方法任选：

- **Cloudflare 后台**：dash.cloudflare.com → Workers 和 Pages → `dy-motion` → 设置 → 变量和机密 → 添加 → 类型选“密钥”，名称 `USEAPI_TOKEN`，值填 useapi.net 的 Token → 部署。
- **命令行**：在 `cloud` 目录运行 `npx wrangler secret put USEAPI_TOKEN`，按提示粘贴 Token。

绑定了多个 Muse 账号时，再用同样方法加一个普通变量 `MUSE_EMAIL`（要用的账号邮箱）；只有一个账号可以不加。设置后页面顶部的红色提示会消失。

### 架构

```
浏览器（dy-motion.karbutack.com，Cloudflare Access 登录）
   │  选配方 → 读取 wearpose.karbutack.com 公开 JSON → 在浏览器里组合、拼提示词（与命令行版同一套逻辑）
   ▼
Worker  dy-motion ──── D1 dy-motion（任务、配方、视频提示词、日志）
   │                └── R2 dy-motion-media（生成的图片、视频）
   └─ Cron 每分钟：轮询 useapi.net 任务 → 下载结果到 R2 → 在并发上限内发起新的生图/生视频
```

- 代码在 `cloud/`：`public/lib/compose.js`、`motion.js` 是组合与提示词逻辑（浏览器和 Worker 共用，和 Python 版 `compose.py`、`motion.py` 逐字一致，包括“人物图只取脸”“mannequin 改写”“视角只加在姿势上”这些提示词冲突修复）；`src/` 是 Worker；`migrations/` 是 D1 表结构。
- 状态流转与命令行版相同，多一个 `video_queued`（等待生成视频）：`composed → image_running → image_done → video_queued → video_running → video_done → approved → published`。
- 同一条内容的生图、生视频在同一个 Muse 账号上，视频直接用生图结果的 assetId 作首帧。
- 可调参数在 `cloud/wrangler.toml` 的 `[vars]`：`MAX_RUNNING`（同时进行的 Muse 任务数，默认 2）、`JOB_TIMEOUT_MIN`（超时分钟数）、`VIDEO_ASPECT`。
- 访问保护两道：Cloudflare Access（只允许 `ALLOWED_EMAILS`）+ Worker 自己再校验 Access 签发的登录凭证；不开放 `*.workers.dev` 地址。

### 自动部署

推送到 `main` 后 GitHub Actions（`.github/workflows/deploy-cloud.yml`）会：跑命令行版测试 → 检查两版组合逻辑一致 → 云端单元测试 → 本地端到端测试（本地 Worker + 模拟 useapi，不花额度）→ 全部通过后执行 D1 迁移和 `wrangler deploy`。

需要仓库 secret `CLOUDFLARE_API_TOKEN`（GitHub → Settings → Secrets and variables → Actions）。这个 Token 在 Cloudflare 后台“管理账户 → 账户 API 令牌”里，名称 `dy-motion-github-actions-deploy`，权限只有：

| 范围 | 权限 |
|---|---|
| 账户 | Workers 脚本：编辑、D1：编辑、Workers R2 存储：编辑、账户设置：读取 |
| 区域 karbutack.com | Workers 路由：编辑、DNS：编辑、区域：读取 |

需要重建时按上表创建“账户 API 令牌”，再更新 GitHub secret。

### 本地开发与测试

```bash
cd cloud
npm ci
npm test            # 单元测试（含与 Python 版的一致性比对）
npm run test:e2e    # 端到端：本地 Worker + 模拟 useapi，走完生成 → 审核 → 发布标记
```

本地调试界面：在 `cloud/.dev.vars` 写入 `DEV_NO_AUTH=1`（只在本地生效，跳过登录），然后 `npx wrangler d1 migrations apply dy-motion --local && npm run dev`。改了 `dy_motion/compose.py` 的提示词逻辑后，运行 `python cloud/test/gen_parity.py` 更新比对数据，并同步修改 `cloud/public/lib/compose.js`，CI 会检查两边是否一致。

## 1. 命令行版安装（Windows）

1. 安装 [Python 3.10+](https://www.python.org/downloads/)，安装时勾选 **Add python.exe to PATH**
2. 下载本仓库（`git clone` 或下载 ZIP 解压），在项目文件夹里打开 PowerShell：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
.\.venv\Scripts\Activate.ps1      # 以后每次打开新终端都先运行这一句
```

## 2. 接上 MuseAI（一次性）

Meta 官方 API 不提供 Muse 视频接口，网页版账号通过 [useapi.net](https://useapi.net/docs/api-muse-v1) 调用，生图和生视频消耗的是你 Muse 网页版账号本身的每周额度。

1. 订阅 useapi.net（每月 15 美元），拿到 API Token：<https://useapi.net/docs/start-here/setup-useapi>
2. 按 <https://useapi.net/docs/start-here/setup-muse> 绑定你的 Muse 账号（需要能用**邮箱 + 密码**登录；只用验证码登录的话，先去 Meta 账户中心设置密码）
3. 把 Token 填进项目根目录的 `.env`：

```
USEAPI_TOKEN=你的token
MUSE_EMAIL=你的muse账号邮箱
```

> 账号是美国区注册的，可以在任何地方调用 API；但用浏览器打开 muse.ai 网页时，请保持在支持地区的网络环境，避免账号被限制。

## 3. 日常使用

```powershell
dym sync                                   # 同步素材库（素材站更新后再跑一次即可）
dym check recipes\spring_street.yaml       # 预览配方：每类素材有多少条可选 + 一组示例提示词（不花额度）
dym run recipes\spring_street.yaml -n 5    # 一条命令：组合 5 组 → 生图 → 生视频 → 生成审核页
dym review                                 # 打开审核页，并排看图片、视频和提示词
dym approve 3 5 8                          # 审核通过（可改文案：dym approve 3 -c "新文案"）
dym reject 4
dym export                                 # 通过的视频 + 文案导出到 output\to_publish\
dym published 3 5 8                        # 发到抖音后标记为已发布
```

也可以分步运行：`dym compose 配方 -n 10` → `dym image` → 看图满意了再 `dym video`。只要图片不要视频：`dym run 配方 --no-video`。

其他命令：

| 命令 | 作用 |
|---|---|
| `dym status [--failed]` | 各状态数量，`--failed` 显示失败原因 |
| `dym retry` | 把失败的内容退回上一步重新生成 |
| `dym prompt add <id> "<提示词>" --tags 站姿,城市 --source <链接>` | 把看到的好视频提示词存进库 |
| `dym prompt list` | 查看视频提示词库 |

## 4. 写配方

配方是 `recipes\` 下的 YAML 文件，决定“从哪些素材里随机挑”。看 [recipes/spring_street.yaml](recipes/spring_street.yaml) 的注释，复制一份改条件即可：

```yaml
name: summer_beach
count: 5
character: "a young East Asian woman in her early twenties"
slots:
  portraits: {where: {len: [长发]}, ref: true}   # 人物：锁定脸
  poses:     {cat: [站姿, 坐姿], ref: true}       # 姿势：锁定动作
  costumes:  {cat: [泳装, 夏季], ref: true}       # 服装：锁定穿搭
  scenes:    {cat: [自然]}
  lights:    {cat: [时段]}
caption: "夏日海边｜{costumes} #穿搭 #AI写真"
```

分类名称与网站上的一致（如服装：春季/夏季/秋季/冬季/派对礼服/泳装…；场景：室内/城市/自然/历史奇幻/影棚）。

## 5. 目录

```
cloud/              云端控制台（Cloudflare Worker + D1 + R2 + 网页）
.github/workflows/  推送 main 自动测试并部署云端控制台
dy_motion/          命令行版程序代码
  library.py        素材库同步与解析
  compose.py        配方 → 组合 → 生图提示词
  motion.py         视频提示词库
  pipeline.py       各步骤与审核/导出
  providers/        生成服务（目前 useapi_muse，可扩展可灵/即梦等）
recipes/            配方
prompts/motion.yaml 视频提示词库
data/               本地素材缓存 + 进度数据库（不进仓库）
output/             图片、视频、审核页、待发布文件（不进仓库）
```

## 开发

```powershell
pytest            # 离线测试，不调用真实接口
```

云端版的测试见上面「云端控制台 → 本地开发与测试」。
