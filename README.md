<p align="center">
  <img src="docs/images/hero.svg" alt="巡影 · Mediary Scout" width="600">
</p>

<p align="center">
  <b>巡影 · Mediary Scout 1.0.0</b><br>
  <b>把网盘分享链接整理成飞牛影视 / 播放器可直接使用的媒体库。</b>
</p>

<p align="center">
  <a href="https://github.com/ZkEdison/mediary-scout/releases/tag/v1.0.0"><img src="https://img.shields.io/github/v/release/ZkEdison/mediary-scout?display_name=tag" alt="最新版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-0BSD-blue" alt="license"></a>
  <a href="docs/deploy-1.0.0.md"><img src="https://img.shields.io/badge/deploy-Docker%20%2F%20fnOS-2ea44f" alt="部署指南"></a>
</p>

<p align="center">
  <a href="https://github.com/ZkEdison/mediary-scout/releases/tag/v1.0.0">📥 下载 Release</a> ·
  <a href="docs/deploy-1.0.0.md">📘 1.0.0 部署指南</a> ·
  <a href="README.en.md">English</a>
</p>

> **分支说明**：这是基于上游 [`fancydirty/mediary-scout`](https://github.com/fancydirty/mediary-scout) 的 **1.0.0 定制分支**，不是上游官方发布。当前默认分支为 `release/1.0.0`。

## 1.0.0 做了什么

1.0.0 围绕一条完整链路做了定制和验证：

```text
网盘分享链接 → 分析 → 确认 → 转存 / 秒传到 115
→ 媒体库登记 → LitePan 风格命名 → 字幕整理 → STRM + 302 播放
```

### 分享链接入库

- **阿里云盘分享**：整版本转存到自有阿里云盘，读取文件 SHA1 / preid，调用 115 秒传，成功后再清理阿里云盘中转副本。**Agent 获取/补缺搜索到的阿里云盘分享候选也会自动走这条中转链路**（需在设置里连接阿里云盘；保存到自有阿里云盘 → 115 秒传到暂存目录 → 清理中转，失败会明确报错）。
- **115 分享**：支持 `115.com/s/...`、`115cdn.com/s/...`，可直接转存到自己的 115 媒体库目录。
- 支持提取码（URL 内或单独输入）、版本确认、过期分享提示、超时保护、失败重试、已存在文件跳过与合并补集。
- 入库进度和结果会持久化；刷新页面后仍能看到最近一次任务。
- 点击「从 115 补登记旧作品」可以扫描 115 中尚未进入媒体库的目录并同步 STRM。

### 115 媒体库、命名与字幕

- 媒体库按 TMDB 匹配剧集/电影，记录季、集、文件副本和字幕。
- **LitePan 风格命名**：
  - 目录：`片名 (年份) {tmdb-id}`
  - 剧集：`片名 (年份) {tmdb-id} S01E01 [1080p H264 DDP5.1 6ch].mkv`
  - 电影：`中文名 - 英文名 (年份) {tmdb-id} [1080p H264].mkv`
  - 字幕：`<视频同名>.zh-Hans.srt` / `.zh-Hant.srt` / `.eng.srt` / `.jpn.srt`
- 命名整理改为**预览 → 确认执行**：先生成待整理清单，确认后才改 115 文件和目录。
- 同一集存在多份重复文件时，只保留主文件参与整理，避免多个文件改成同一个名字；重复字幕同样去重。
- 字幕处理覆盖分享入库和 115 媒体库中的外挂字幕，登记到本地字幕库并复制到 STRM 同目录；内嵌字幕尚未提取。

### STRM 与播放

- STRM 使用与 115 相同的 LitePan 命名并同步到媒体库目录。
- 导出前带有空结果保护：当媒体库有条目被跳过、导出结果为空时，不会清空之前有效的 STRM。
- 分享入库完成会自动整理、同步 STRM；取消追踪会重新导出并移除对应 STRM。
- 播放链接由巡影返回 **302 到 115 CDN 直链**，视频流量不经过巡影服务器；飞牛影视 / Emby / Jellyfin 等是否转码由媒体服务器决定。

### 115 文件索引

- 分享入库、Agent 获取成功、命名整理等写操作完成后会**实时增量更新**索引；每天 03:30 的自动同步负责全量一致性检查（补标删除/移动的条目），也可以手动「立即同步」做一次全量扫描。
- 索引只读取目录/文件/视频/字幕元数据，不下载、不改动 115 文件。

## 快速开始

### 方式一：Docker Compose（推荐）

完整步骤、环境变量、备份和升级见 **[docs/deploy-1.0.0.md](docs/deploy-1.0.0.md)**。

```bash
git clone -b release/1.0.0 https://github.com/ZkEdison/mediary-scout.git
cd mediary-scout
cp .env.example .env
# 编辑 .env：至少确认 WEB_PORT、MEDIA_TRACK_STRM_HOST_DIR、MEDIA_TRACK_PUBLIC_BASE_URL
docker compose up -d --build web postgres pansou
```

打开 `http://<NAS-IP>:3000`，首次使用是全新数据库，请在设置页配置自己的 115、阿里云盘（如需）和 AI 模型。

### 方式二：飞牛 fnOS ARM FPK

- Release 资产：`mediary-scout-test-1.0.0-arm.fpk`、`SHA256SUMS-1.0.0.txt`
- 这是一个**未签名的 ARM64 开发测试包**，默认应用名 `mediary-scout-test`、端口 `3010`，不会动现有 3000 端口项目。
- **FPK 不包含 Docker 镜像**。安装前目标 NAS 需要先有按本分支构建的 ARM64 镜像 `mediary-scout-fnos-web:latest`，或在安装向导中填写可访问的 Web 镜像地址。
- 卸载/重装前务必备份数据库和 STRM：实机中应用中心卸载可能清理 `/vol1/@appdata/mediary-scout-test`。

详细安装、卸载注意事项和镜像准备见 **[docs/fnos-fpk.md](docs/fnos-fpk.md)** 与 **[docs/deploy-1.0.0.md](docs/deploy-1.0.0.md)**。

## 使用流程

1. **设置** → 连接 115（以及需要时连接阿里云盘、配置 AI 模型）。
2. **分享入库** → 粘贴阿里云盘或 115 分享链接 → 分析 → 确认标题/年份/类型/季号 → 开始转存入库。
3. 入库完成后自动登记媒体库、整理 115 命名、扫描字幕后重新生成 STRM。
4. **编辑/确认**：需要手动整理时，点「预览 LitePan 整理」，确认计划后再执行；115 中的旧作品可以用「从 115 补登记旧作品」补充。
5. 在「设置 → 资源与服务」确认 STRM 输出目录和 `MEDIA_TRACK_PUBLIC_BASE_URL`。
6. 把宿主机 STRM 目录交给飞牛影视 / Emby / Jellyfin 扫描；播放器访问 `.strm` 里的地址即可。

## 当前边界

- **未包含内置虚拟 Emby 服务**；播放统一走 STRM + 302 或现有媒体服务器。
- 本分支 **未发布桌面版安装包**；请使用 Docker Compose 或飞牛 FPK。
- 1.0.0 重点验证了 **115 媒体库 + 阿里云盘/115 分享入库**；上游其他网盘和 Agent 搜索/获取代码仍在仓库中，但不在本次发布验证范围内。
- 分享入库和 Agent 获取成功后都会自动执行 LitePan 命名整理、字幕扫描、STRM 同步，并**实时增量刷新 115 文件索引**；失败的获取/暂无资源不会触发收尾。每日 03:30 的定时任务仍做全量一致性检查。
- 52 个字幕只是当前测试库实际存在的字幕；不是所有剧集都有字幕，内嵌字幕尚未处理。
- 115 分享分析在根目录为文件夹时，文件数量可能显示为 0，不影响确认入库。
- 公共 Docker 镜像/公共 GHCR 镜像尚未随 Release 发布；FPK 的镜像需自行构建或由发布者另行提供。

## 安全与数据

- 每个部署都是**独立的新数据库**，不包含任何人的测试数据、115 Cookie、阿里云盘 token、模型 Key 或媒体库记录。
- 请不要把 `.env`、Cookie、token、数据库备份提交到 Git 或发给别人。
- 数据库备份可能包含凭据，请保管好并定期清理。
- 媒体库、STRM 与字幕都来自你自己的网盘；巡影只做文件操作和 302 跳转。

## 更多文档

- [1.0.0 部署指南](docs/deploy-1.0.0.md)：Docker Compose、fnOS FPK、环境变量、备份/升级/卸载注意事项
- [Agent 获取系统开发与交接文档](docs/agent-development.md)：Agent 链路、候选/转存/死链、自动收尾、实时索引、部署与排障
- [飞牛 fnOS ARM FPK 工程](docs/fnos-fpk.md)
- [飞牛 OS 使用 STRM + 字幕](docs/strm-feiniu.md)
- [上游项目](https://github.com/fancydirty/mediary-scout)（完整 Agent/多网盘能力与上游部署文档；部分内容不适用于本分支）

## 免责声明

巡影是开源、自部署的软件，不提供托管服务。请只把它用于你自己的网盘和你有权访问的媒体资源；它执行的文件操作都可以在网盘客户端中手动完成。与 115、阿里云盘、夸克、TMDB 及任何索引器均无隶属关系。

## 致谢与许可

- 上游项目：[fancydirty/mediary-scout](https://github.com/fancydirty/mediary-scout)
- 资源搜索后端：[PanSou](https://github.com/fish2018/pansou-web)
- 115 API 参考：[p115client](https://github.com/ChenyangGao/p115client)
- 影视元数据：[TMDB](https://www.themoviedb.org/)（本产品未获 TMDB 认证或背书）
- 许可证：[0BSD](LICENSE)
