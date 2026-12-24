# 巡影 1.0.0 部署指南

本文面向拿到 **1.0.0 代码分支** 的部署者，说明两种部署方式：

1. 通用 Docker Compose（NAS / Linux / 软路由，推荐）
2. 飞牛 fnOS ARM FPK（开发测试包）

代码地址：

- 仓库：<https://github.com/ZkEdison/mediary-scout>
- 分支：`release/1.0.0`
- 镜像/FPK 不包含在 Git 仓库中；首次部署前请先阅读对应章节的前置条件。

1.0.0 包含分享链接入库（阿里云盘 / 115）、115 秒传、LitePan 风格命名整理、STRM 导出、统一字幕后处理和飞牛 FPK 打包脚本。每个人部署后都是**全新的独立数据库**，不会带上他人的账号、115 登录态、阿里云盘 token、媒体库或字幕记录。

---

## 一、Docker Compose 部署（推荐）

适合大多数 NAS、Linux 服务器和软路由。不需要 Node.js，Docker 会按 `Dockerfile` 构建 Web 镜像。

### 1. 前置条件

- Docker Engine 24+，带 `docker compose` v2
- 能访问 Docker Hub / GitHub Container Registry，或配置可用的镜像源
- 建议至少 2 GB 内存、2 核 CPU；媒体库/115 数据空间另计
- 一个给媒体服务器读取的宿主机目录，用来存放 STRM 和字幕

### 2. 拉代码并准备配置

```bash
git clone -b release/1.0.0 https://github.com/ZkEdison/mediary-scout.git
cd mediary-scout
cp .env.example .env
```

编辑 `.env`，常用项如下：

```dotenv
# 对外 Web 端口，默认 3000
WEB_PORT=3000

# 中国大陆网络建议设置；能直连 Docker Hub 可留空
DOCKER_MIRROR=docker.1ms.run

# STRM + 字幕写到宿主机的哪个目录（媒体服务器需要能读取）
MEDIA_TRACK_STRM_HOST_DIR=/vol1/1000/mediary-strm

# 写进 .strm 的站点地址，播放器必须能访问；不要写 localhost
MEDIA_TRACK_PUBLIC_BASE_URL=http://<NAS的局域网IP>:3000

# 通过反向代理/域名访问时，构建前填入页面 Origin，多个用逗号分隔
# MEDIA_TRACK_ALLOWED_ORIGINS=https://mediary.example.com
```

可选配置：

- `AGENT_MODEL_BASE_URL` / `AGENT_MODEL_ID` / `AGENT_MODEL_API_KEY`：使用 AI 搜索/获取时配置
- `TMDB_READ_TOKEN`：自己的 TMDB 读取 token（也可在设置页配置）
- `PANSOU_IMAGE`：PanSou 镜像地址；默认 `ghcr.io/fish2018/pansou-web:latest`

> `.env`、数据库备份、115 Cookie、阿里云盘 token、模型 Key 都属于敏感信息，**不要提交到 Git**，也不要发给别人。

### 3. 构建并启动核心服务

```bash
docker compose up -d --build web postgres pansou
```

说明：

- 只启动核心三个服务：`web`、`postgres`、`pansou`；
- 不启动 `updater` 和 `cloudflared`，避免一上来就挂 Docker socket 或要求 Tunnel token；
- 根目录 `Dockerfile` 会构建 `web`，同时支持 amd64 / arm64；
- 如果 Docker Hub 不通，先在 `.env` 设置 `DOCKER_MIRROR`，构建参数会自动传入；
- 如果需要用反向代理域名访问，先设置 `MEDIA_TRACK_ALLOWED_ORIGINS` 再重新构建。

### 4. 验证启动

```bash
curl http://127.0.0.1:${WEB_PORT:-3000}/api/health
# 期望：{"status":"ok"}

docker compose logs -f web
```

浏览器打开：

```text
http://<NAS-IP>:3000
```

首次访问按页面提示设置访问密码或直接进入设置页。

### 5. 首次配置

在「设置」中按需配置：

- 115：扫码/cookie 连接（当前媒体库与 STRM 直链的主要网盘）
- 阿里云盘：如需使用阿里云盘分享链接，扫码授权
- AI 模型：Agent 搜索/获取需要
- 其他网盘：按需连接

配置完成后，可先到「设置 → 资源与服务」把 STRM 导出目录确认一遍。

### 6. 让飞牛影视 / Emby / Jellyfin 读取

- 把 `MEDIA_TRACK_STRM_HOST_DIR` 指向的目录添加为媒体库；
- 该目录下会出现 `Movies/`、`TV/`、`Anime/`；
- `.strm` 内的 URL 使用 `MEDIA_TRACK_PUBLIC_BASE_URL`；
- 如果播放器打不开 `.strm`，先确认播放器能访问该地址和 `${WEB_PORT}` 端口；
- 修改 `MEDIA_TRACK_PUBLIC_BASE_URL` 后，需要重新执行一次「生成 / 更新 STRM + 字幕」；
- 播放时巡影返回 302 到网盘直链，不经过服务器转码；飞牛影视等媒体服务器自行决定直连播放或转码。

### 7. 备份与升级

备份数据库（文件里有设置和凭据，请妥善保存，不要提交）：

```bash
docker compose exec -T postgres pg_dump -U mediatrack -d mediatrack --clean --if-exists > backup-$(date +%Y%m%d-%H%M%S).sql
```

升级：

```bash
git pull --ff-only
docker compose up -d --build web postgres pansou
```

停止：

```bash
docker compose down
```

不要在未备份的情况下删除 `pgdata`、`mediary-data` 卷或数据库备份。

---

## 二、飞牛 fnOS ARM FPK 部署（开发测试包）

适用于飞牛 fnOS ARM64（如 R4s / RK3399）。当前 FPK 是**未签名开发测试包**，显示名为「巡影（测试）」，默认端口 `3010`，独立项目 `mediary-scout-test`，不会触碰现有 3000 端口项目。

### 1. 前置条件

FPK **不包含 Docker 镜像**，安装前目标 NAS 上必须已经有：

```text
mediary-scout-fnos-web:latest
```

该镜像需要是 ARM64，并且由当前 `release/1.0.0` 代码构建。可选做法：

```bash
# 在 ARM64 飞牛/NAS 上，于仓库根目录执行
docker build --build-arg DOCKER_MIRROR=docker.1ms.run -t mediary-scout-fnos-web:1.0.0 .
docker tag mediary-scout-fnos-web:1.0.0 mediary-scout-fnos-web:latest
```

如果要发给其他人，建议把镜像推送到公共仓库（例如 GHCR），并让安装者在向导里把「Web 镜像」填成对应地址：

```text
ghcr.io/<你的GitHub账号>/mediary-scout-fnos-web:1.0.0
```

同时准备 FPK 安装包。仓库 `dist/` 默认被忽略，不随 Git 提交；在构建机执行：

```bash
# 需要 Node.js >= 22.13
node scripts/build-fnos-fpk.mjs --out-dir dist
```

产物为：

```text
dist/mediary-scout-test-1.0.0-arm.fpk
```

### 2. 安装

把 FPK 上传到飞牛后：

```text
应用中心 → 手动安装 → 选择 mediary-scout-test-1.0.0-arm.fpk
```

这是未签名包，系统会提示未经验证，确认来源后继续。安装向导中：

| 字段 | 建议值 |
|---|---|
| Web 端口 | `3010`（不能用 3000，避免与现有项目冲突） |
| 播放地址 | `http://<NAS-IP>:3010` 或可访问的 HTTPS 域名；不要填 localhost |
| 数据目录 | 留空，使用 FPK 独立默认目录 |
| STRM 目录 | 留空，使用 FPK 独立默认目录 |
| Web 镜像 | 默认 `mediary-scout-fnos-web:latest`，或填公共镜像地址 |
| Postgres 镜像 | 默认 `docker.1ms.run/library/postgres:16-alpine` |
| PanSou 镜像 | 默认 `ghcr.io/fish2018/pansou-web:latest` |

安装后：

- Web：`http://<NAS-IP>:3010`
- 默认 STRM 目录：`/vol1/@appdata/mediary-scout-test/strm`
- 默认数据目录：`/vol1/@appdata/mediary-scout-test/data`

### 3. 首次配置

安装后是独立空库，需要重新配置：

- 115 登录/Cookie
- 阿里云盘授权（如使用）
- AI 模型与检索偏好

然后把 `/vol1/@appdata/mediary-scout-test/strm` 添加给飞牛影视或其他媒体库扫描。

### 4. 命令行安装（可选）

飞牛 CLI 安装 FPK 需要同时传入向导字段和未签名包风险确认。先 dry-run，确认输出里的 `packageRisk.fingerprint`：

```bash
fnos-cli app install-fpk dist/mediary-scout-test-1.0.0-arm.fpk \
  --volume-id 1 --accept-license --dry-run --yes \
  --custom-parameters '[{"key":"wizard_port","value":"3010"},{"key":"wizard_public_base_url","value":""},{"key":"wizard_data_dir","value":""},{"key":"wizard_strm_dir","value":""},{"key":"wizard_web_image","value":"mediary-scout-fnos-web:latest"},{"key":"wizard_postgres_image","value":"docker.1ms.run/library/postgres:16-alpine"},{"key":"wizard_pansou_image","value":"ghcr.io/fish2018/pansou-web:latest"}]'
```

确认无版本/平台约束问题后，正式安装时去掉 `--dry-run`，并加上 dry-run 给出的指纹：

```bash
fnos-cli app install-fpk dist/mediary-scout-test-1.0.0-arm.fpk \
  --volume-id 1 --accept-license \
  --accept-package-risk '<dry-run 输出的 fingerprint>' \
  --yes \
  --custom-parameters '[{"key":"wizard_port","value":"3010"},{"key":"wizard_public_base_url","value":""},{"key":"wizard_data_dir","value":""},{"key":"wizard_strm_dir","value":""},{"key":"wizard_web_image","value":"mediary-scout-fnos-web:latest"},{"key":"wizard_postgres_image","value":"docker.1ms.run/library/postgres:16-alpine"},{"key":"wizard_pansou_image","value":"ghcr.io/fish2018/pansou-web:latest"}]'
```

> 1.0.0 版本号低于旧的 `2026.11.29` 测试包。如果机器上装过旧测试包，应用中心可能判定为不可升级；需要先从应用中心卸载旧版再安装 1.0.0。

### 5. 卸载前务必备份

应用中心卸载 FPK 时会停止并移除该应用的容器；在实测中，卸载还可能清掉 `/vol1/@appdata/mediary-scout-test` 下的数据和 STRM 目录。因此卸载或重装前必须：

1. 备份数据库：

```bash
docker exec mediary-scout-test-postgres pg_dump -U mediatrack -d mediatrack --clean --if-exists > backup-mediary-scout-test.sql
```

2. 备份 STRM 目录或确认可以从媒体库和 115 重新导出；
3. 备份 `.env` / Compose 配置；
4. 备份完成后再卸载。

备份文件含有账号设置和可能的凭据，不要提交到 Git、不要发给别人。

### 6. 升级与降级

- FPK 版本号必须大于已安装版本才会被应用中心视为升级；
- 1.0.0 是独立版本号，低于旧测试日期版本时不能直接覆盖升级；
- 升级前同样建议先备份数据库和 STRM。

---

## 三、部署后检查清单

- [ ] `GET /api/health` 返回 `{"status":"ok"}`
- [ ] 设置页能看到已连接的网盘
- [ ] 115 文件索引完成（设置 → 资源与服务 → 115 文件索引）
- [ ] STRM 导出成功，`Movies/`、`TV/`、`Anime/` 出现在宿主机目录
- [ ] `.strm` 内播放地址能在播放器所在设备打开
- [ ] 飞牛影视 / Emby / Jellyfin 扫描后能看到作品
- [ ] 字幕出现在 `.strm` 同目录
- [ ] 配置了 AI 模型后再测试一份分享链接入库或 Agent 获取
- [ ] 已备份数据库，且备份文件未提交 Git / 未公开分享

## 四、常见问题

**`/api/health` 502 或打不开**

查看 `docker compose logs web`；常见原因是 Postgres 未 healthy、端口冲突、镜像拉取失败或 `MEDIA_TRACK_POSTGRES_URL` 配置错误。

**Docker 镜像拉取失败 / 构建卡在 node:22-slim**

在 `.env` 设置 `DOCKER_MIRROR=docker.1ms.run` 后重新构建；PanSou 的 `ghcr.io` 镜像不受 `DOCKER_MIRROR` 影响，必要时用 `PANSOU_IMAGE` 指定可用地址。

**飞牛影视看不到 `.strm`**

确认 `MEDIA_TRACK_STRM_HOST_DIR` 是媒体服务器可读的宿主机目录，并重新扫描媒体库。

**播放器打不开 `.strm`**

确认 `MEDIA_TRACK_PUBLIC_BASE_URL` 是播放器能访问的地址（不是 `localhost`/容器内地址），修改后重新导出 STRM。

**其他人能不能直接用我的 FPK / 我的测试实例？**

- 不要分享自己的数据库、115 Cookie、阿里云盘 token 或测试实例访问权限；
- FPK 只有安装脚本，安装者需要自己准备 ARM64 镜像；
- 没有公共镜像时，优先让其他人使用 Docker Compose 从源码构建。
