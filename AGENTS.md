# AGENTS.md — 巡影开发速查

给后续接手本仓库的编程 Agent / 开发者。完整背景与逐条排障见 [docs/agent-development.md](docs/agent-development.md)。

## 先读

1. [README.md](README.md)：产品、1.0.0 部署、STRM/索引/阿里云盘行为
2. [docs/agent-development.md](docs/agent-development.md)：**Agent 获取链路、自动收尾、候选/死链、部署和已知坑**
3. [docs/deploy-1.0.0.md](docs/deploy-1.0.0.md)：部署与 FPK 说明

## 当前状态（2026-12-24 最终版）

- 分支：`release/1.0.0`；tag：`v1.0.0` 仍指向 `3a307d8`；最新代码：`2d91d3b`（后续修复在分支上）
- 测试实例：`http://100.110.143.88:3010`（飞牛 FPK 测试实例 `mediary-scout-test`，保留）
- 运行镜像：`mediary-scout-fnos-web:latest`（v37，`BUILD_COMMIT=share-import-v37`）
- 数据：`/vol1/@appdata/mediary-scout-test/data`；STRM：`/vol1/1000/strm`（254 个 `.strm` + manifest：火影 220（已换 4K 超分高清版）+ 新聊斋 22 + 铁拳教育 10 + 柯南 1 + 欢迎来龙餐馆 1）
- GitHub Release：`巡影 1.0.0（今日最终版）`，FPK 已重建（SHA-256 `bd7768...8047`）
- `strmgen` 已停用并移除容器（源文件 `/vol1/@appshare/OpenCode/projects/strmgen` 与旧 STRM 备份 `/work/backup-strmgen-20261224-2305.tar.gz` 保留）；`/vol1/1000/strm` 现在是巡影的 STRM 输出目录；`/vol1/@appshare/SmartStrm` 是另一个 app。

## 常用命令

```powershell
$env:PATH = "C:\Users\administered\.workbuddy\binaries\node\versions\24.14.0;$env:PATH"
Set-Location C:\code\mediary-scout-main\mediary-scout-main

npm run build:workflow
node node_modules/typescript/bin/tsc -p apps/web/tsconfig.json --noEmit
$env:NODE_OPTIONS="--max-old-space-size=3072"; $env:NEXT_TELEMETRY_DISABLED="1"
npm run build:web
node node_modules/vitest/vitest.mjs run packages/workflow/tests
```

部署到测试实例前先读 `docs/agent-development.md` §8。**关键：deploy helper 必须等到运行结束（Running=false）再删除；部署后必须确认 `/app/BUILD_COMMIT` 和容器 Running/healthy，不要只看 health 200（旧容器还在时也会 200）。**

## 硬约束

- 不输出/提交任何凭据（115 Cookie、阿里云盘 token、STRM token、API keys、DB/gh 密码）。
- 不动运行中的 `mediary-scout-test-*`、`prowlarr`、`cloudflared`、`v2raya`、`cli-proxy-api`；`/vol1/1000/strm` 是巡影 STRM 输出，清理前先备份。
- Agent 收尾（命名 + 字幕 + STRM）在 `workflow-runtime.ts` 的 `finalizeAgentAcquiredRuns`，必须在 `pushNotificationsSince` 之前，但**不要挂进通知 hook**。
- **`finalizeAcquisitionRuns` 找 account 必须用 `isRunOrItsSeasonRecord(notification.workflowRunId, runId)` 匹配父 run 与 `_sN` 季 run，不能精确相等**：`type1_package_init`（全剧包）返回父 run id，但通知在 `<parent>_s1` 下；精确匹配会跳过命名/STRM（火影 220 集曾因此没有 STRM，`029c1ff` 修复，测试 `apps/web/lib/acquisition-postprocess.test.ts`）。
- **115 大分享的 `materializedFileIds` 可能不完整**（火影 `4K超分` 2.08TB/2485 文件只记了 293 个博人传文件）：`sandbox.ts moveToSeason` 会把本轮从 staging 实际移入、但 transfer 记录漏掉的文件归属到 `lastLandedCandidateId`，使 `reportReplacement` 能核验；`2d91d3b` 修复，测试 `v2-sandbox-replace.test.ts` 87 passed。**更换大包后必须核对 115 季目录是否仍有旧 `.mp4` 残留、`episode_copies`/`drive_file_index`/STRM 是否已指向新文件**。
- 火影换源曾因上述 bug 被误报“没找到可换的版本”，已人工修复数据并修正留言/通知；错误避坑记忆 `avoid-tv-4k-upscale-pack` 已删除。不要因此避开 `火影忍者TV全4k超分`（已验证可用，220 集约 541.6GB，平均 2.5GB/集）。
- 新增跨品牌/旁路转存时，`TransferAttempt.candidateId` 必须用真实候选 ID（不是 `s7-1` 这类 Agent 短别名）。
- STRM 导出只删除上一份 manifest 中的旧文件，不自动删除 manifest 之外的 `.strm`；清理目录前先确认归属与 manifest。

## token / 凭据红线（提交前必查）

- **禁止提交真实 token/凭据，或任何可识别它们的信息**：
  - 115 Cookie、阿里云盘 refresh token、STRM access token、Haisou / Prowlarr / LLM API Key、GitHub token、数据库密码；
  - 带 token 的 URL、二维码/登录 token、带 token 或 cookie 的截图、日志、JSON、数据库导出/备份、`.env`；
  - 文档/测试/注释里的真实值、前后缀、掩码片段、长度或“第几行”之类的提取信息也不行。
- 代码/测试/文档只能写占位符（`<API_KEY>`、`test-token`、`idr_test`）或环境变量名；脚本读取凭据一律 `process.env.*` 或 ignored `.env`。
- **每次提交前必须运行**：

```powershell
npm run check:secrets   # = node scripts/check-secrets.mjs；扫描 tracked + staged 文件
git diff --cached       # 人工确认没有 token 相关值/截图/日志/备份
```

- 发现真实凭据：先从工作区/暂存区移除并**轮换该凭据**，再提交；不能只删文件就认为安全。若已经推到远端，按已泄漏处理。
- 已知上游遗留（2026-12-24 已从当前文件移除，但仍在旧 Git 历史里）：两个 `scripts/prowlarr-*` 脚本曾硬编码一个旧 Prowlarr API key（**与当前 DB 里的 Prowlarr key 不同**）；`apps/web/app/api/uc/qrcode/image/route.test.ts` 曾带一个真实 UC 登录内容形状的 token。**用户已确认这些是上游历史旧值、不是本实例/用户自己的凭据，无需处理**：不轮换本实例 key、不重写 Git 历史，仅作记录。

## 待办优先级

1. 每周清理已取消追踪的 115 目录（7 天宽限；尚未实现；用户说暂不急）
2. 阿里云盘成功转存的真实样本验证 & 大合集只取所需文件/空间预检
3. 可选：Haisou 关键词缓存、STRM 孤儿清理、115 索引删除即时对账
