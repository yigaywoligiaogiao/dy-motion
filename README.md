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

完整方案与路线图见 [docs/PLAN.md](docs/PLAN.md)。

## 1. 安装（Windows）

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
dy_motion/          程序代码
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
