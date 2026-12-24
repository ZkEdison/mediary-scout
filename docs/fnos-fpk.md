# 飞牛 fnOS ARM 开发测试包（mediary-scout-test）

本文说明如何构建、安装、验证和卸载 **巡影（测试）** 的飞牛 fnOS ARM `.fpk` 开发测试包。它**不是**正式发布包：未签名、仅供自用测试，默认使用独立端口、独立容器、独立数据/STRM 目录，**不会碰现有 `mediary-scout` 部署与 `strmgen` 容器**。

> 目标环境：R4s / Rockchip RK3399 / ARM64 / 4GB RAM / fnOS 1.2.1202 / 单卷 `/vol1`。  
> 包信息：`appname=mediary-scout-test`、`version=1.0.0`、`platform=arm`、显示名「巡影（测试）」、默认端口 **3010**。  
> 本 FPK 只包含编排、生命周期、向导、图标和 PanSou 频道配置；**不包含 Docker 镜像**，不包含 `updater` / `cloudflared`。
>
> 1.0.0 的通用 Docker Compose / FPK 部署步骤见 [deploy-1.0.0.md](deploy-1.0.0.md)。**卸载或重装前务必备份数据库和 STRM**：实测应用中心卸载可能清理 `/vol1/@appdata/mediary-scout-test`，不能只依赖卸载脚本保留数据。

## 1. 边界与安全约定（先读）

- **未签名，仅供自用测试**：`fnpack build --nosign` 生成；应用中心手动安装会提示「未经验证应用安全提示」；不要公开分发或提交上架。
- **原来的不动**：现有 Compose 项目 `mediary-scout`（`/vol1/@appshare/OpenCode/projects/mediary-scout`，占用 3000 端口）和 `strmgen` 容器必须保持现状。本包不会停止、重启、重建或读取它们；不会执行它们的 `docker compose down`，也不会执行 `docker system prune` / `docker volume prune`。
- **完全独立的测试栈**：

| 项 | 本测试包 |
| --- | --- |
| appname / Compose 项目 | `mediary-scout-test` |
| 容器名 | `mediary-scout-test-web`、`mediary-scout-test-postgres`、`mediary-scout-test-pansou` |
| 默认 Web 端口 | `3010`（避开现有 3000；安装时可改） |
| 默认数据根目录 | `${TRIM_PKGVAR}/data`，即安装到 `/vol1` 时为 `/vol1/@appdata/mediary-scout-test/data` |
| 默认 STRM 输出目录 | `${TRIM_PKGVAR}/strm`，即 `/vol1/@appdata/mediary-scout-test/strm` |
| Web 镜像 | `mediary-scout-fnos-web:latest`（**独立新 tag，需先准备**；不使用 `mediary-scout-web:latest`） |
| Postgres 镜像（可覆盖） | `docker.1ms.run/library/postgres:16-alpine` |
| PanSou 镜像（可覆盖） | `ghcr.io/fish2018/pansou-web:latest` |
| 网络 / 卷 | 独立 Compose 默认网络；数据用宿主目录 bind mount，不复用旧项目的命名卷 |

  - 旧项目的 `web/postgres/pansou/updater` 容器、命名卷、网络与 STRM 目录都不会被挂载或复用。
  - 默认只启动 `web` + `postgres` + `pansou` 三个服务；不包含 `updater`、`cloudflared`，不映射 5432 / PanSou 端口到宿主机，不挂载 `/var/run/docker.sock`。
  - 这是**全新独立数据库**：旧巡影的账号、115 登录态、LLM key、库、任务、STRM 文件不会自动导入；需要在测试实例里重新配置。
- **保护性校验**：`install_init`、`install_callback` 和 `cmd/main start` 会拒绝：
  - 端口 `3000`（现有项目端口）或非法端口；
  - 数据/STRM 目录指向 `/vol1/@appshare/OpenCode/projects/mediary-scout` 或其子目录；
  - 数据/STRM 目录路径中包含 `strmgen`（大小写不敏感，避免碰 `strmgen` 的任何目录）；
  - 相对路径、`..` 路径段、`/` 或 `/volN` 存储空间根目录、目录重叠（数据目录不能等于或位于 STRM 目录内部）；
  - 非法 `wizard_public_base_url` / 镜像名。
  - 校验失败时安装/启动会被拒绝，错误写入 `TRIM_TEMP_LOGFILE`，现有部署不受影响。
- **不要**在现有项目目录中执行本包的 Compose 文件，也不要用 `docker compose -p mediary-scout ...` 做测试；本包所有命令都应明确针对 `mediary-scout-test`。

## 2. 前置条件

1. **飞牛 fnOS**：`1.2.1200` 及以上（本包 `os_min_version=1.2.1200`，目标 `1.2.1202`）。manifest 的 `service_port=${wizard_port}`、入口端口变量与 `TRIM_SYS_TIMEZONE` 需要该版本能力。
2. **Docker 应用已安装并运行**（现有部署已满足）。fnOS 1.2.1202 的 Docker 需要 Compose v2 支持嵌套变量默认值（`${A:-${B:-default}}`）——这是本包 compose 使用的标准 Compose 插值语法。
3. **ARM64 独立 Web 镜像已存在**：`mediary-scout-fnos-web:latest`。FPK 只引用镜像，不会在 NAS 上构建；准备方式见下一节。
4. **目标主机可访问的镜像源**：Postgres 默认走 `docker.1ms.run` 镜像；PanSou 走 `ghcr.io`。拉不动时用安装向导的镜像字段覆盖（见 §5）。
5. **构建 FPK 的机器**：Node.js `>= 22.13`（本仓库 `engines` 要求；本次用 Node 24 验证）。无需 `npm install`（构建脚本只用 Node 内置模块）。
6. **资源**：RK3399 只有 4GB RAM，且原 `mediary-scout`（4 容器）与 `strmgen` 要一直运行。两套栈同时运行可能吃紧；安装/首次启动时留意空闲内存与旧容器是否仍健康（见 §8 未验证项）。本测试包默认不加内存限制。

## 3. 准备 `mediary-scout-fnos-web:latest`（安装前必须）

该镜像由部署流程在飞牛上用当前源码构建/加载（`docker:cli` 或等效方式），**不要覆盖现有 `mediary-scout-web:latest`**。这里只说明需要满足的条件和检查方法：

```bash
# 在飞牛上：确认镜像存在且为 arm64（期望输出 arm64 ...）
docker image inspect mediary-scout-fnos-web:latest \
  --format '{{.Architecture}} {{.Id}} {{.Created}}'
```

若镜像不存在，典型做法是在飞牛上的源码目录用 `Dockerfile` 构建（按你的实际源码位置/构建方式调整；不要为此重建旧项目）：

```bash
# 示例，仅用于说明「从当前源码构建为独立 tag」；实际请以父流程/部署方式为准
docker build \
  --build-arg DOCKER_MIRROR=docker.1ms.run \
  --build-arg GIT_SHA="$(git rev-parse HEAD)" \
  -t mediary-scout-fnos-web:latest .
```

- 若已有一个按当前源码构建好的 arm64 镜像（例如通过 `docker:cli` 构建的），只需确保它被标记为 `mediary-scout-fnos-web:latest`：`docker tag <已有镜像> mediary-scout-fnos-web:latest`。`docker tag` 不影响任何正在运行的旧容器，但请确认该镜像是你要测试的代码。
- 构建镜像会占用 CPU/内存；建议在空闲时做，不要停止旧项目。
- 镜像构建阶段的 `MEDIA_TRACK_ALLOWED_ORIGINS` 是 Next 的构建期参数；局域网同源访问 `http://<NAS-IP>:3010` 不需要额外配置，反代到其它域名时需在构建时设置。
- 如果镜像不存在/架构不对，新栈会启动失败；查看 `docker logs mediary-scout-test-web`（或 `docker ps -a --filter name=mediary-scout-test`）。
- Postgres / PanSou 镜像可在安装前预拉取（不必需）：

```bash
docker pull docker.1ms.run/library/postgres:16-alpine
docker pull ghcr.io/fish2018/pansou-web:latest
```

  PanSou 若 `ghcr.io` 不通，可使用向导的 `wizard_pansou_image` 换成可用镜像源（例如 `ghcr.nju.edu.cn/fish2018/pansou-web:latest`，以实际可拉取为准）；Postgres 同理。

## 4. 构建 FPK

### 4.1 构建命令

在仓库根目录（Windows PowerShell / Linux shell 均可）：

```bash
# 确认 Node 版本：>= 22.13（本机默认 node 可能比较旧，请显式使用 Node 24/22）
node --version

# 构建（脚本自动下载官方 fnpack 1.3.4 到用户缓存）
node scripts/build-fnos-fpk.mjs
```

本机若默认 `node` 是 v14 等旧版本，可显式使用 Node 24（本次验证所用版本）：

```powershell
# Windows PowerShell 示例；路径以本机实际 Node 22+/24 安装为准
& 'C:\Users\administered\.workbuddy\binaries\node\versions\24.14.0\node.exe' scripts\build-fnos-fpk.mjs
```

产物：

```text
dist/mediary-scout-test-2026.11.29-arm.fpk
```

脚本结束时会打印大小与 SHA-256；每次构建的 mtime 不同，哈希可能不同，请以当次输出为准。

### 4.2 脚本做了什么

1. 从 `deploy/fnos/manifest` 读取 `appname` / `version` / `platform`（当前 `2026.11.29` / `arm`；manifest 是版本号唯一来源，因为根 `package.json` 没有 `version` 字段）。
2. 下载/复用官方 fnpack 1.3.4：Windows 下载 `fnpack-1.3.4-windows-amd64`，Linux x64 用 `linux-amd64`，Linux ARM 用 `linux-arm`，macOS 对应 `darwin-*`。缓存位置：Windows `%LOCALAPPDATA%\fnos-fpk\cache\`，Linux/macOS `~/.cache/fnos-fpk/`（或 `FNPACK_CACHE_DIR`）。
3. 只暂存 FPK 需要的文件（`manifest`、`app/`、`cmd/`、`config/`、`wizard/`、`ICON*.PNG`）；不把 `tools/`、`README.md`、`install.env.example` 打进包；文本统一 LF、去 BOM。
4. 执行 `fnpack build --nosign --directory <staging>`；校验产物确实生成且非空（规避 Windows 旧版 fnpack「退出码 0 但没产物」的假成功问题）。
5. **规范化权限位并更新校验和**：官方 fnpack 在 Windows 上把 tar 内文件都写成 `0666`（丢 `+x`，且会变成 world-writable），Linux 构建则会保留源文件模式。脚本重建外层 tar 与内层 `app.tgz`：
   - `cmd/*`（含 `_common.sh`）→ `0755`，目录 → `0755`，其余文件 → `0644`；
   - 重新计算 `app.tgz` 的 MD5 写回 fnpack 加到 `manifest` 的 `checksum` 字段（脚本会验证该 MD5 与最终 `app.tgz` 一致）。
   这样 Windows 产物与 Linux 产物的权限结构一致，`cmd/main` 等脚本在 fnOS 上可执行。
6. 自检：必需文件、9 个生命周期脚本的 shebang/LF/0755、图标 64×64 / 256×256、config JSON、独立项目/容器名、web 镜像新 tag、端口/目录变量、compose 不含 updater/cloudflared、PanSou 频道配置非空等。
7. 原子写入 `dist/`，打印大小、SHA-256 与摘要。

> 说明：fnpack 1.3.4 会把自身输出里的 `manifest` 重排为对齐的 `key = value` 并改成 CRLF（这是 fnpack 的固有行为，脚本不会改回）；`cmd/*`、`config/*`、`wizard/*`、compose 在包内保持 LF。

### 4.3 选项与环境变量

```text
node scripts/build-fnos-fpk.mjs [--fnpack <path>] [--out-dir <dir>] [--keep-staging] [-h|--help]
```

| 选项 / 环境变量 | 说明 |
| --- | --- |
| `--fnpack <path>` / `FNPACK_BIN` / `FNPACK_PATH` | 使用已有的 fnpack（离线/内网时）。Windows 请指向 `fnpack-1.3.4-windows-amd64.exe`；Linux 先 `chmod +x` |
| `--out-dir <dir>` | 输出目录，默认仓库根目录 `dist/` |
| `--keep-staging` | 保留临时 staging 目录（排查用；脚本会打印路径） |
| `FNPACK_CACHE_DIR` | fnpack 下载缓存目录 |
| `--version` | 只打印脚本/fnpack 版本 |

### 4.4 Windows / Linux 备注

- **Windows x64**：直接 `node scripts/build-fnos-fpk.mjs` 即可；脚本已处理 fnpack Windows 丢可执行位的问题，无需 WSL。若杀毒/安全软件拦截临时目录写入，可重试或设 `--keep-staging` 排查；官方 1.3.3 有过失败假成功，脚本已强制检查产物，1.3.4 实际构建通过。
- **Linux（含 ARM 飞牛/ARM Linux 开发机）**：用 Node 22+ 运行同一脚本；脚本在 Linux x64 上选 `linux-amd64`（已在 WSL / Node 22.14 实际跑通构建），在 ARM 上选 `linux-arm`，按 Linux 方式保留权限；目标包仍由 manifest 决定为 `arm`。**ARM Linux 上尚未实跑**（见 §8）；Linux 分支逻辑与 Linux 文件模式已按官方下载表实现。
- 目标平台由 `manifest` 的 `platform` 决定，不是在构建机本地检测；因此在 Windows x64 上也能构建 ARM 包（本包镜像/脚本不含构建机架构相关二进制）。
- 版本号必须符合 fnpack 要求：`x.y.z` 或 `x.y.z-r`（整数）；`2026.11.29` 可用，`2026.11.29-dev` / `1.0.0-beta` 会被 fnpack 拒绝。升级测试版本时同时改 `deploy/fnos/manifest` 的 `version`（并同步 release notes/文档）。
- 只支持 `--nosign` 本地调试；签名发布不在本脚本范围内（Windows 构建的权限位处理会破坏签名，脚本也不提供签名参数）。

### 4.5 构建产物核对（已在本机执行）

本次用官方 `fnpack-1.3.4-windows-amd64` 实际构建成功（文件位于 `dist/mediary-scout-test-2026.11.29-arm.fpk`，约 53 KiB，含 `LICENSE`）；另在 WSL 的 Linux x64 / Node 22.14 上用官方 `fnpack-1.3.4-linux-amd64` 跑通同一脚本。外层结构核对：

```text
app.tgz (0644, 内含 app/docker、app/ui、config)   manifest (0644)
cmd/ (0755) 下 9 个生命周期脚本 + _common.sh (全部 0755，LF)
config/privilege、config/resource (0644，合法 JSON)
wizard/install、wizard/uninstall (0644，合法 JSON)
ICON.PNG (64×64)、ICON_256.PNG (256×256) (0644)
LICENSE (0644)
```

`app.tgz` 内 `docker/docker-compose.yaml`、`docker/pansou.channels.env`、`ui/config`、`ui/images/icon_{64,256}.png` 均为 `0644`/`0755`，无 `.DS_Store`。`manifest` 里的 `checksum` 与 `app.tgz` 的 MD5 一致。

## 5. 安装

### 5.1 安装前快照（不要跳过）

先在飞牛 SSH 上记录旧部署状态，安装后对比，确保「原来的不动」：

```bash
docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'

# 只读查看旧项目与 strmgen 容器；不要进入旧目录执行 compose 命令
docker ps --filter label=com.docker.compose.project=mediary-scout
docker ps --filter name=strmgen

# 旧项目应仍在 3000 端口可访问
curl -sS -o /dev/null -w 'old 3000 => HTTP %{http_code}\n' http://127.0.0.1:3000/

# 3010 必须空闲（若被占用，在向导里换其它空闲端口）
ss -ltnp | grep -E ':(3000|3010)\b' || true
```

同时确认镜像可用（§3）：

```bash
docker image inspect mediary-scout-fnos-web:latest --format '{{.Architecture}} {{.Id}}'
```

### 5.2 方式 A：飞牛应用中心手动安装（推荐，最贴近真实用户）

1. 把 `dist/mediary-scout-test-2026.11.29-arm.fpk` 上传到飞牛（例如临时目录）。
2. 打开 **应用中心 → 手动安装**，选择该 `.fpk`。
3. 出现**未签名/未经验证**的安全提示时，确认这是你自己构建的本地测试包后继续。
4. 安装向导（3 步）：
   - **测试实例与访问**：端口保持 `3010`；播放地址可留空（或填 `http://<NAS-IP>:3010`，不要填 `localhost`）。
   - **独立数据目录**：全部留空即用 FPK 独立默认目录；若要自定义，必须选**新建的、专用于本测试实例**的 `/volN/...` 目录（见 §5.4）。
   - **镜像**：保持默认 `mediary-scout-fnos-web:latest`；Postgres/PanSou 只有拉不动时才改。
5. 确认安装。安装回调会校验并创建数据/STRM 目录；之后由应用中心按 `config/resource` 的 Docker 项目启动容器。
6. 首次启动可能需要拉取 Postgres/PanSou 镜像，并等待 Postgres 健康检查 + Web 启动（RK3399 上请耐心等待；`start_period` 为 60s）。
7. 浏览器打开 `http://<NAS-IP>:3010`（不是旧实例的 3000）。按项目自身流程在局域网完成首次访问密码设置（`/login`），再到设置页重新连接 115 / 填 AI 模型 / 其它配置。**这是全新数据库，旧实例的数据不会带过来。**

### 5.3 方式 B：`fnos-cli`（0.5.1）脚本化安装

本机实测 `fnos-cli 0.5.1`：`app install-fpk` 的 dry-run 需同时带 `--accept-license`、`--volume-id`、`--yes`，并用 `--custom-parameters` 传入**全部 7 个 wizard 字段**（JSON 数组）。已在飞牛真机 dry-run 通过：输出 `success_message=Dry-run passed for mediary-scout-test 2026.11.29`，`platform=arm`、`os_min_version` 约束匹配，未签名但可继续（仍需确认后安装）。推荐先 dry-run：

```bash
# dry-run：只解析安装计划，不真正安装（7 个 wizard 字段全部显式传入）
fnos-cli app install-fpk dist/mediary-scout-test-2026.11.29-arm.fpk \
  --volume-id 1 --accept-license --dry-run --yes \
  --custom-parameters '[{"key":"wizard_port","value":"3010"},{"key":"wizard_public_base_url","value":""},{"key":"wizard_data_dir","value":""},{"key":"wizard_strm_dir","value":""},{"key":"wizard_web_image","value":"mediary-scout-fnos-web:latest"},{"key":"wizard_postgres_image","value":"docker.1ms.run/library/postgres:16-alpine"},{"key":"wizard_pansou_image","value":"ghcr.io/fish2018/pansou-web:latest"}]'
```

- **正式安装**：确认 dry-run 输出后，**去掉 `--dry-run`，原样重跑上面这一条命令**（`--volume-id 1`、`--accept-license`、`--yes` 与 7 个 `--custom-parameters` 字段都保留）。不要少传字段；实际安装无需再重复执行另一条命令。
- 要改端口/目录/播放地址/镜像：同时修改 JSON 中对应 `value`；默认值对照见 `deploy/fnos/install.env.example`（该文件也给出可直接复制的完整命令）。`--volume-id 1` 对应这台单卷 `/vol1` 的飞牛，以 `fnos-cli` 列出的卷 ID 为准。
- 如果 CLI 对含 wizard 的包报错，改用 **方式 A 应用中心手动安装**；写操作必须显式 `--yes`。

### 5.4 方式 C：`appcenter-cli install-fpk --env`（设备本地/SSH）

官方 `appcenter-cli` 在飞牛本机使用，通常需要 root/足够权限；具体见[官方 appcenter-cli 文档](https://developer.fnnas.com/docs/cli/appcentercli/)。`deploy/fnos/install.env.example` 的 `KEY=VALUE` 部分可作为其 `--env` 文件格式对照（fnos-cli 请按 §5.3 使用 `--accept-license` + 全部 7 字段的 `--custom-parameters`）：

```bash
# 复制到仓库外按需修改；不要提交私密信息
cp deploy/fnos/install.env.example /tmp/mediary-fnos-install.env

appcenter-cli install-fpk /path/to/mediary-scout-test-2026.11.29-arm.fpk \
  --env /tmp/mediary-fnos-install.env
```

> 注意：`appcenter-cli install-fpk` 对已安装的同名应用可能表现为空操作；重装/升级前先确认应用状态与卸载流程（见 §7）。

### 5.5 安装参数（wizard/install 字段）

| 字段 | 默认值 | 说明 / 约束 |
| --- | --- | --- |
| `wizard_port` | `3010` | 宿主机 Web 端口，必填，整数 1024–65535；**拒绝 3000**。同时用于 `manifest.service_port`、`app/ui/config` 入口和 compose 映射。必须空闲（`checkport=true`）。 |
| `wizard_public_base_url` | 空 | 写入 `.strm` 的播放地址；必须是 `http://` 或 `https://`，无空白。留空时用当前浏览器请求 origin。填 `http://<NAS-IP>:3010`，**不要写 localhost**；改了端口/地址后需要重新生成 STRM。 |
| `wizard_data_dir` | 空 | 留空 = `${TRIM_PKGVAR}/data`。自定义必须是 `/volN/...` 绝对路径；不能是原项目目录/含 `strmgen` 的路径/存储空间根；不能等于或位于 STRM 目录内。实际使用 `<data>/web`（应用数据）与 `<data>/pgdata`（Postgres）。 |
| `wizard_strm_dir` | 空 | 留空 = `${TRIM_PKGVAR}/strm`。自定义必须是 `/volN/...` 绝对路径；不能是原项目目录/含 `strmgen` 的路径/存储空间根；不能等于或位于数据目录内。**导出会替换该目录中由巡影生成的旧文件**，请给本测试实例一个全新的专用目录，例如 `/vol1/1000/影视/巡影测试STRM`，不要复用旧巡影的 STRM 目录或 `strmgen` 输出目录。 |
| `wizard_web_image` | `mediary-scout-fnos-web:latest` | 必填，镜像引用格式；必须先在飞牛上存在/可拉取，且为 arm64。可覆盖为其它 tag/镜像。 |
| `wizard_postgres_image` | `docker.1ms.run/library/postgres:16-alpine` | 必填；拉不动时换可用镜像源。 |
| `wizard_pansou_image` | `ghcr.io/fish2018/pansou-web:latest` | 必填；`ghcr.io` 不通时换镜像源。 |

补充：

- 默认数据与 STRM 都在 `/volX/@appdata/mediary-scout-test/`（具体卷取决于安装卷；目标机 `/vol1` 时为 `/vol1/@appdata/mediary-scout-test/{data,strm}`）。卸载不会删除它们。
- **没有安装后配置向导**：本测试包未提供 `wizard/config`。若安装后要改端口/目录/播放地址，建议保留数据重装（见 §7），不要直接改正在运行的 compose 文件；原因见 §8 的端口变更说明。
- 安装回调会 `mkdir -p` 数据/STRM 根目录；自定义目录的父级需对安装流程可写/可创建，否则安装会给出明确错误。默认目录不需要用户预先创建。
- **重启兜底**：`install_callback` 还会尝试把生效的 7 个参数写入 `target/docker/.env`（并在 `${TRIM_PKGETC}/fnos-compose.env` 留一份，供 `upgrade_callback` 在升级替换 target 后恢复），以减轻某些 fnOS 版本在后续启停时不重新注入向导变量的风险。Compose 的 `.env` 只是兜底：App Center/Shell 注入的环境变量仍优先；若 target 不可写则跳过（不影响安装）。该兜底在 Docker Compose v2.29.7 上已用 `config` 验证过 `.env` 解析与优先级，但**尚未在真实 fnOS 的 App Center 启停流程中实测**（见 §8）。

### 5.6 安装后确认（必须）

```bash
# 1) 新测试栈三个容器都在运行
docker ps --filter name=mediary-scout-test- --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'

# 2) 运行状态（期望全部 true；web 的 health 需等一段时间才 healthy）
docker inspect -f '{{.Name}} running={{.State.Running}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}}' \
  mediary-scout-test-web mediary-scout-test-postgres mediary-scout-test-pansou

# 3) 只暴露 3010（不会出现 5432 / pansou 的宿主映射）
docker port mediary-scout-test-web
ss -ltnp | grep ':3010\b' || true

# 4) 健康接口 / 页面（返回 200；首次等 30–90 秒）
curl -sS -o /dev/null -w 'new 3010 => HTTP %{http_code}\n' http://127.0.0.1:3010/api/health
curl -sS -o /dev/null -w 'new 3010 page => HTTP %{http_code}\n' http://127.0.0.1:3010/

# 5) 旧部署仍然原样运行（对照 §5.1 快照；3000 应仍返回与之前相同的页面）
docker ps --filter label=com.docker.compose.project=mediary-scout
docker ps --filter name=strmgen
curl -sS -o /dev/null -w 'old 3000 => HTTP %{http_code}\n' http://127.0.0.1:3000/

# 6) 数据/STRM 默认目录已创建（路径以安装卷为准；示例为 /vol1）
ls -ld /vol1/@appdata/mediary-scout-test \
       /vol1/@appdata/mediary-scout-test/data \
       /vol1/@appdata/mediary-scout-test/data/web \
       /vol1/@appdata/mediary-scout-test/data/pgdata \
       /vol1/@appdata/mediary-scout-test/strm 2>&1 || true
```

如果 `api/health` 不通：`docker logs --tail=200 mediary-scout-test-web`、`docker logs --tail=100 mediary-scout-test-postgres`、`docker ps -a --filter name=mediary-scout-test`。常见原因：web 镜像不存在/架构不对、3010 被占用、Postgres 镜像拉取失败、PanSou 镜像拉取失败（web 会等 PanSou 启动）、自定义目录不可写。

> `cmd/main status` 规则：**web、postgres、pansou 三个容器都处于 running 才返回 0，否则返回 3**（不等待 healthcheck）。`/api/health` 才反映数据库真实可用性。

## 6. 与现有部署并存：禁止事项

- 不要对旧项目目录执行 `docker compose down` / `up` / `restart` / `rm` / `--remove-orphans`；本包的安装、启动、卸载都不需要停旧项目。
- 不要执行 `docker system prune -a`、`docker volume prune`、`docker network prune`：它们可能清理旧项目的未运行资源。
- 不要把 `wizard_data_dir` / `wizard_strm_dir` 指到旧项目目录、旧 STRM 目录或任何含 `strmgen` 的路径；即使绕过校验，也可能导致旧项目数据被覆盖或清理。
- 不要把端口设为 3000；若 3010 被别的服务占用，改用其它空闲端口（10124 等也可以，但要避开现有 3000）。
- 不要修改/覆盖 `mediary-scout-web:latest`；测试镜像必须用 `mediary-scout-fnos-web:latest`。
- 如需在飞牛影视中添加 STRM 媒体库，只选择本测试实例专属的输出目录；不要指向原巡影或 `strmgen` 的输出目录。

## 7. 卸载、保留与回滚

### 7.1 正常卸载

- 在飞牛 **应用中心 → 已安装 → 巡影（测试）→ 卸载**，或用 `fnos-cli` / `appcenter-cli` 的卸载命令（以实际 CLI 帮助为准）。
- 官方流程会停止并移除本应用的容器（Compose 项目 `mediary-scout-test`）；**本包的 `uninstall_init` / `uninstall_callback` 不会删除任何数据目录、STRM 目录或旧部署内容**。卸载向导只有一段数据保留说明，没有删除数据选项。
- 默认数据/STRM 位于 `/volX/@appdata/mediary-scout-test/`，由系统保留；自定义目录也原样保留。
- 旧 `mediary-scout` 与 `strmgen` 不会因卸载本包而被停止/删除（前提是你没有违反 §6）。

### 7.2 卸载后核对与手动清理（可选）

```bash
# 确认只剩旧项目/strmgen；不应再有 mediary-scout-test-* 容器
docker ps -a --filter label=com.docker.compose.project=mediary-scout-test
docker ps --filter label=com.docker.compose.project=mediary-scout
docker ps --filter name=strmgen

# 核对测试实例数据目录（默认路径示例；自定义路径请用你安装时选择的路径）
ls -ld /vol1/@appdata/mediary-scout-test \
       /vol1/@appdata/mediary-scout-test/data \
       /vol1/@appdata/mediary-scout-test/strm 2>&1 || true
```

确认不再需要测试数据后，**只删除本测试实例自己的目录**（下面命令会永久删除数据库/STRM，先备份；不要对旧项目或 `strmgen` 的路径执行）：

```bash
# 默认数据目录示例；执行前请再次核对路径！
rm -rf -- /vol1/@appdata/mediary-scout-test

# 如果安装时自定义了独立目录，按你选择的实际路径删除；先 ls 确认
# rm -rf -- /vol1/1000/mediary-scout-test
```

如果卸载后仍有测试容器残留（正常不应发生），仅按精确名称/项目 label 清理，不要用旧项目目录的 compose 文件：

```bash
docker ps -a --filter name=mediary-scout-test-
# 仅在确认是本测试实例的残留后：
# docker rm -f mediary-scout-test-web mediary-scout-test-postgres mediary-scout-test-pansou
# docker network rm mediary-scout-test_default
```

镜像 `mediary-scout-fnos-web:latest` 不会被卸载流程自动删除；如不再使用且确认没有其它容器引用，可自行 `docker image rm mediary-scout-fnos-web:latest`。不要删除旧项目使用的 `mediary-scout-web:latest`。

### 7.3 保留数据重装 / 回滚

- 没有测试任务在跑时，应用中心里 **停用/卸载** 本测试应用即可让测试栈停止；旧部署不受影响。若要完全回滚到安装前，执行卸载（数据默认保留），确认 §7.2 的输出。
- **重装（保留数据）**：卸载后重新安装本 FPK；默认数据在 `/volX/@appdata/mediary-scout-test`，不会随卸载删除，重新安装后仍会被同一默认路径挂载；自定义目录也保留。重装前建议先备份数据目录（尤其是 `data/pgdata` 与 `data/web`）。
- **改端口/改目录/改播放地址**：由于本测试包没有安装后配置向导，并且 fnOS 对 Docker 应用在应用设置中改端口后是否更新容器端口映射存在已知历史问题（见 §8），最稳妥是保留数据重装并选择新参数；不要直接编辑已安装的 compose 或旧项目文件。
- 若新栈启动失败需要回滚：先在应用中心**只停用/卸载 `mediary-scout-test`**，不要碰 `mediary-scout`；按 §7.2 确认旧部署仍在。

## 8. 未验证项与已知限制

本包制作阶段**没有在真实飞牛设备上执行实际安装**，也没有在真实设备上运行容器；但父流程已在飞牛真机上用 `fnos-cli 0.5.1` 完成 **dry-run**（见下）。以下需要在 R4s / fnOS 1.2.1202 上继续实测确认：

1. **真实安装/启动/卸载**：`fnos-cli 0.5.1` 真机 dry-run 已通过（需同时带 `--accept-license`、`--volume-id 1`、`--yes`，并用 `--custom-parameters` 传全部 7 个 wizard 字段；输出 `success_message=Dry-run passed for mediary-scout-test 2026.11.29`，`platform/arm`、`os_min_version` 约束匹配，未签名但可继续）。**实际安装/启用/启动**后三个容器是否起来、`main status` 是否返回 0、端口/入口是否为 3010、卸载是否按预期清理容器并保留数据，仍需在设备上确认。本次另完成了官方 fnpack 1.3.4（Windows 与 Linux x64）打包、静态结构校验、Docker Compose v2.29.7 `config` 校验与模拟 docker 的生命周期脚本测试（54 项）。
2. **向导变量在 Docker Compose / manifest / 入口中的解析**：本包依赖官方文档声明的能力——`service_port=${wizard_port}`、`app/ui/config` 的 `${wizard_port}`、compose 中的 `wizard_*` 与 `TRIM_*` 变量（含嵌套默认值）。目标 fnOS 1.2.1202 应满足 `os_min_version=1.2.1200`。为防某些版本后续启停不注入 wizard 变量，`install_callback` 会尽力写入 `target/docker/.env` 兜底（见 §5.5），该 `.env` 解析与 shell 优先级已用 Docker Compose v2.29.7 验证；但真实 App Center 的启动/重启是否读取它、是否注入 wizard 变量仍待实测。如果实际不生效，自定义端口/目录/播放地址会回落默认值（自定义端口可能仍由 `TRIM_SERVICE_PORT` 生效）；请在安装后核对并反馈。
3. **应用设置里改端口**：fnOS 历史版本中 Docker 应用在「应用设置」中改端口后，入口可能跳到新端口但容器端口映射仍为旧值（论坛有 0.8.x 报告）。本包没有 post-install 配置向导，也不绕过该行为；要改端口请保留数据重装并在安装时选择，且实测确认容器 `docker port` 与入口一致。
4. **镜像拉取**：`mediary-scout-fnos-web:latest` 由父流程在飞牛上用 `docker:cli` 构建；本次未验证其 arm64 产物能否正常启动（Next standalone、worker、健康检查）。Postgres 默认镜像 `docker.1ms.run/library/postgres:16-alpine` 与 PanSou `ghcr.io/fish2018/pansou-web:latest` 的 arm64 可拉取性未在本次验证；如失败请用向导 `wizard_pansou_image` / `wizard_postgres_image` 覆盖到可用镜像源。
5. **4GB 内存 / RK3399 性能**：旧栈（web/postgres/pansou/updater）继续运行的情况下，再启动本测试栈（web/postgres/pansou）可能内存吃紧或启动很慢；本包未设置内存限制。请观察 `free -m`、`dmesg` OOM 与旧容器状态，必要时在空闲时测试或停掉旧栈（**不要**在没有用户确认时停旧栈）。首次启动的 60s health `start_period` 在慢盘上可能不够，容器仍会运行，`/api/health` 可能稍后才 200。
6. **PanSou 频道/代理**：已附带与主项目相同的 `pansou.channels.env`（公开频道/插件名单）；但 PanSou 访问 Telegram 的外网条件、代理配置未在 FPK 中暴露为向导字段；若你的环境需要 HTTP(S)_PROXY，本次包不提供配置入口（可在后续版本加入；当前不要直接编辑 FPK 安装目录）。`pansou` 健康状态未单独设 healthcheck。
7. **STRM 播放地址**：`wizard_public_base_url` 留空时由应用使用当前请求 origin；从局域网 `http://<NAS-IP>:3010` 导出时一般可用。若从反代域名导出或飞牛影视访问地址不同，请在安装时填对；之后修改需要重装（无 config 向导）。STRM 导出会清理其输出目录内由巡影生成的旧文件——不要指向旧 STRM 或任何含 `strmgen` 的目录。
8. **`updater` / `cloudflared` / 应用内更新/远程访问**：本包**不包含**这两个服务，也不挂 docker.sock。设置页里的「一键更新」「远程访问」等依赖它们的入口在测试实例中不可用或可能报错；这是刻意裁剪，测试实例仍需手工重装更新。不要期望它自动升级。
9. **签名与分发**：未签名包不能上架/公开分发；`version=2026.11.29` 是开发测试版本标识（与最近 release-notes 日期一致，不代表正式发布），后续正式发布需单独设计签名流程与版本策略。
10. **Linux ARM 构建脚本**：脚本的 `linux-arm` fnpack 分支按官方下载命名实现，Linux x64 分支已在 WSL（Node 22.14）实际验证，但未在 ARM Linux 上跑过。若在飞牛/ARM Linux 上遇到 fnpack 下载/执行问题，可用 `--fnpack` 指定已准备的官方 `fnpack-1.3.4-linux-arm`。
11. **`fnos-cli` 参数**：已实测 0.5.1 的 dry-run 需同时带 `--accept-license`、`--volume-id 1`、`--yes`、`--dry-run`，且 `--custom-parameters` 必须传全部 7 个 wizard 字段（key 名与 `wizard/install` 字段一致）；真机 dry-run 通过。实际安装命令为去掉 `--dry-run` 的同一命令（尚未实测）；若 CLI 对含 wizard 的包报错，改用应用中心手动安装。
12. **Tar 权限/校验**：Windows 版 fnpack 的 0666 权限与丢 `+x` 已由构建脚本统一修正（外层 + 内层 `app.tgz`），并更新了 fnpack 写入 `manifest` 的 `checksum`（MD5=最终 `app.tgz`）。该后处理已在本地解包核对；尚未在真实 fnOS 安装器上验证其是否接受重打包后的校验和（理论上它就是标准 MD5；如安装器报校验失败，可改用 Linux 版 fnpack/在飞牛上打包对比，见脚本选项）。

## 9. 文件清单

```text
deploy/fnos/
├── manifest
├── ICON.PNG (64×64)
├── ICON_256.PNG (256×256)
├── LICENSE
├── README.md
├── install.env.example
├── app/
│   ├── docker/
│   │   ├── docker-compose.yaml
│   │   └── pansou.channels.env
│   └── ui/
│       ├── config
│       └── images/{icon_64.png,icon_256.png}
├── cmd/
│   ├── _common.sh
│   ├── main
│   ├── install_init / install_callback
│   ├── upgrade_init / upgrade_callback
│   ├── uninstall_init / uninstall_callback
│   └── config_init / config_callback
├── config/{privilege,resource}
├── wizard/{install,uninstall}
└── tools/generate-icons.py
scripts/build-fnos-fpk.mjs
docs/fnos-fpk.md
dist/mediary-scout-test-2026.11.29-arm.fpk
```

## 10. 参考

- [fnpack 官方文档](https://developer.fnnas.com/docs/cli/fnpack/)
- [应用框架（生命周期脚本、安装目录）](https://developer.fnnas.com/docs/core-concepts/framework/)
- [Manifest](https://developer.fnnas.com/docs/core-concepts/manifest/) 与 [环境变量](https://developer.fnnas.com/docs/core-concepts/environment-variables/)
- [应用资源（docker-project）](https://developer.fnnas.com/docs/core-concepts/resource/) 与 [用户向导](https://developer.fnnas.com/docs/core-concepts/wizard/)
- [Docker 应用案例](https://developer.fnnas.com/docs/examples/docker/) 与 [常见问题](https://developer.fnnas.com/docs/faq/)
- [appcenter-cli](https://developer.fnnas.com/docs/cli/appcentercli/)
- [图标规范](https://developer.fnnas.com/docs/core-concepts/icon/) 与 [应用入口](https://developer.fnnas.com/docs/core-concepts/app-entry/)
- 现有部署的 STRM 说明：[docs/strm-feiniu.md](strm-feiniu.md)（旧项目的 STRM 目录不要复用；本测试包默认不指向它）
