# 巡影（测试）· fnOS ARM FPK 工程

这是 [`docs/fnos-fpk.md`](../../docs/fnos-fpk.md) 对应的 fnpack 工程与生命周期脚本，用于在飞牛 fnOS（ARM64，目标 R4s / RK3399 / fnOS 1.2.1202）上安装**独立的开发测试实例**。

> 未签名、仅供自用测试。它**不会**也不会被用来修改、停止或删除现有的 `mediary-scout` Compose 项目与 `strmgen` 容器；它与现有部署使用不同的 appname、Compose 项目、容器名、数据目录、STRM 目录和端口（默认 3010，避开现有 3000）。

## 目录

```text
deploy/fnos/
├── manifest                  # appname=mediary-scout-test, version=1.0.0, platform=arm
├── ICON.PNG / ICON_256.PNG   # 64/256 包图标
├── LICENSE                   # 仓库 0BSD 许可证
├── app/
│   ├── docker/
│   │   ├── docker-compose.yaml    # 独立 test 栈：web + postgres + pansou（默认不含 updater/cloudflared）
│   │   └── pansou.channels.env    # 与主项目一致的公开 PanSou 频道配置
│   └── ui/config + images/        # 桌面入口与图标（port=${wizard_port}）
├── cmd/                      # 9 个生命周期脚本 + _common.sh（LF，tar mode 0755）
├── config/privilege|resource      # package 运行身份；docker-project=mediary-scout-test
├── wizard/install|uninstall       # 安装参数 / 卸载说明
├── tools/generate-icons.py        # 可复现生成图标（需要 Pillow；构建时不需要）
└── install.env.example            # appcenter-cli --env 示例
```

## 构建

在仓库根目录（Node.js >= 22.13；本机如默认 node 过旧请显式使用 Node 24）：

```bash
node scripts/build-fnos-fpk.mjs
```

脚本会下载/缓存官方 fnpack 1.3.4、执行 `fnpack build --nosign`，并规范化权限位，产出：

```text
dist/mediary-scout-test-1.0.0-arm.fpk
```

完整构建、安装、默认值、风险边界和未验证项见 [`docs/fnos-fpk.md`](../../docs/fnos-fpk.md)。

## 关键约定

- **镜像**：`web` 使用独立镜像 `mediary-scout-fnos-web:latest`，需要先在飞牛上构建/加载；FPK 不包含镜像，也不使用现有的 `mediary-scout-web:latest`。
- **端口**：默认 `3010`；安装向导字段 `wizard_port`（1024-65535，拒绝 3000）。
- **数据目录**：默认 `${TRIM_PKGVAR}/data`（web 用 `web/`，Postgres 用 `pgdata/`）。
- **STRM 目录**：默认 `${TRIM_PKGVAR}/strm`；如给飞牛影视扫描，请选一个**新建的、本测试实例专用**的 `/volN/...` 目录。
- **保护**：`install_init` / `install_callback` / `main start` 会拒绝把数据或 STRM 目录指到原项目目录 `/vol1/@appshare/OpenCode/projects/mediary-scout`（及其子目录）或任何含 `strmgen` 的路径；也会拒绝 3000 端口、目录重叠和非法端口。
- **卸载**：不删除数据目录和 STRM 目录，不触碰原部署；手动清理步骤见文档。
- **不含**：updater、cloudflared、docker.sock 挂载、宿主端口暴露 Postgres/PanSou。

## 说明

- 本项目没有现成的 postinstall/config 向导；安装后修改端口/目录/播放地址需要按文档保留数据重装，或自行确认 fnOS 的配置变更行为。这是开发测试包的范围限制。
- `cmd/main` 遵循官方 Docker 应用模板：**start/stop 不自行执行 compose**；fnOS 依据 `config/resource` 的 `docker-project` 启停容器，`main` 负责启动前安全校验与 `status`（0 运行 / 3 停止）。
