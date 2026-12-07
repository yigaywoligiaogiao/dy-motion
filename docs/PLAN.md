# dy-motion 方案

## 现状流程（手工）

1. 在 wearpose.karbutack.com 上逐个选人物、服装、姿势、场景，复制组合提示词
2. 粘贴到 MuseAI 网页版生成图片
3. 去 X、抖音等平台找视频提示词
4. 用图片 + 视频提示词生成视频，手动下载保存
5. 手动发布抖音

痛点：选素材和复制粘贴重复劳动多；视频提示词每次都要重新找；生成过程需要守着；产出没有统一记录。

## 关键调研结论（2026-12）

| 环节 | 结论 | 方案 |
|---|---|---|
| 素材 | 网站所有图库都是公开 JSON（poses/costumes/portraits/scenes/hair/expressions/lights/props 等），每条自带中英文提示词；参考图中图在 posewear.pages.dev，原图在 pwimg.0vo.pro | 直接同步 JSON，本地按配方组合，与网站取图逻辑一致 |
| 生图 | Meta 官方 Model API 提供 Muse Image（$0.01/张），但需开发者账号；网页版账号可通过 useapi.net 调用 | 默认 useapi.net（与生视频共用一个 Token、消耗网页版额度） |
| 生视频 | Meta 官方无 Muse 视频 API；useapi.net 提供 POST /jobs/video（约 10 秒、720p、有声，免费档每条约占周额度 2–3%，另有 24 小时视频数上限）；开源 muse2api 可自托管但需 Docker + cookie | 默认 useapi.net；生成服务抽象成接口，后续可加 muse2api / 可灵 / 即梦 |
| 发布 | 抖音开放平台发布接口对个人账号门槛高 | 三期用 Playwright 操作抖音创作者中心（扫码登录一次，保存登录状态），仅发布审核通过的内容 |

## 已确认的约束

- 命令行版运行在用户自己的 Windows 电脑上；云端控制台运行在 Cloudflare
- MuseAI 网页版，美国区账号
- **生成后必须人工审核，审核通过才发布**

## 架构

```
          ┌────────── config.yaml / .env ──────────┐
recipes/*.yaml                                       prompts/motion.yaml
     │                                                     │
 [sync] ─► data/library/*.json                             │
     │                                                     │
 [compose] ─► items(composed) ─► [image] ─► items(image_done) ─► [video] ─► items(video_done)
                                   │ upload refs → jobs/image        │ jobs/video(image_1=上一步图片)
                                   ▼                                 ▼
                           output/images/                     output/videos/
                                                                     │
                                           [review] output/review.html → approve / reject
                                                                     │
                                  [export] output/to_publish/ ─► [publish]（三期：抖音自动上传）
```

- 进度存于 SQLite（data/dy_motion.db），状态：composed → image_running → image_done → video_running → video_done → approved/rejected → published；失败记录 failed_stage 与原因，`dym retry` 退回重跑。
- 组合指纹去重：同一组素材（含视角）不会重复生成。
- Muse 额度用完（412）或触发 24 小时视频上限时整批停止，不浪费请求。
- 生图与生视频在同一个 Muse 账号上运行（useapi 要求同一任务的输入在同一账号），视频直接用生图结果的 assetId 作首帧，不用重复上传。

## 分期

### 一期（已完成，本仓库当前版本）
- [x] 素材库同步、配方筛选与随机组合、组合去重
- [x] 生图提示词自动拼接（人物/姿势/服装可作参考图）
- [x] useapi.net Muse 生图、生视频、下载
- [x] 视频提示词库 + 按姿势/场景自动匹配 + `dym prompt add`
- [x] 本地审核页、approve/reject、导出待发布（视频 + 文案 + manifest）
- [x] 失败记录与重试、离线测试

### 云端控制台（已完成，2026-12）
- [x] 网页控制台 dy-motion.karbutack.com：选配方、预览、发起生成、看进度、审核图片和视频、改文案、下载、标记已发布（替代三期的“本地网页应用”）
- [x] Cloudflare Workers + D1 + R2 + Cron 每分钟轮询 useapi.net，电脑关机也能继续生成
- [x] Cloudflare Access 只允许本人邮箱登录，Worker 二次校验
- [x] 推送 main 自动测试并部署（GitHub Actions）
- [x] 命令行版保留，两种方式并存；组合与提示词逻辑两边逐字一致（CI 检查）

### 二期
- [ ] AI 看图写视频提示词：把生成的图片和提示词库示例交给 Muse 对话（POST /chats）或其他大模型，生成更贴合画面的动作/运镜描述，作为提示词库之外的补充
- [ ] 每条组合可出多张候选图，审核时挑最好的一张再生视频（省视频额度）
- [ ] 配方支持“固定人物 + 轮换服装”的系列化内容，便于账号统一人设

### 三期
- [ ] 审核页升级为本地网页应用：点按钮通过/拒绝、在线改文案
- [ ] 抖音自动上传：Playwright 打开创作者中心，首次扫码登录后保存状态；只上传 approved 的内容，支持定时发布
- [ ] Windows 任务计划程序定时跑 `dym run`（例如每晚生成一批，第二天早上审核）

## 风险与注意

- useapi.net 是第三方服务，非 Meta 官方；Muse 账号要能用邮箱 + 密码登录，账号只用于 API，在浏览器打开 muse.ai 时需在支持地区的网络环境。
- Muse 会拒绝部分内容（403），失败原因会写入数据库；素材库中“性感/内衣”等分类更容易被拒，配方里可按需排除。
- 抖音对 AI 生成内容有标注要求，发布时需按平台规定声明。
- 素材站 JSON 结构若变更，`dym sync` 会直接报错而不是静默生成错误数据。
