# Agent 获取系统开发与交接文档

> 更新：2026-12-25 00:20（运行镜像 **v37**；`v1.0.0` tag 仍为 `3a307d8`，后续修复/文档提交在 `release/1.0.0` 分支；当前最新代码 `2d91d3b`）
> 晚间变更：测试实例 STRM 输出目录已切换到 `/vol1/1000/strm`；旧 `strmgen` 已停用，原文件已备份并清理。
> 23:38 修复：`type1_package_init`（全剧包）父 run 与 `_sN` 季通知的 runId 不匹配，导致 postprocess 跳过、火影 220 集没有 STRM；已修复并用人工整理补生成（当前 244 个 STRM）。
> 00:15 换源事故与修复：用户触发“换全部资源”→ 选中 115 `火影忍者TV全4k超分`（2.08TB 三部合集）→ 220 集 4K 超分 MKV 已实际移入季目录；但 115 大分享的 `materializedFileIds` 只记录了 293 个《博人传》文件，漏掉已移动的 220 个火影文件，`reportReplacement` 核验失败，Agent 全部上报 `not_found`、旧 168GB 文件还在、DB/STRM 仍旧。已手工完成修复（见 §7），并修代码 `2d91d3b`（`moveToSeason` 对实际从 staging 移入的缺失记录文件归属到最近成功候选），部署 v37。
>
> 面向继续开发巡影「Agent 获取 / 补缺 / 转存 / 自动收尾」链路的人。
> 现有 `docs/architecture-deep-dive.md`、`docs/workflow-product-architecture.md` 是较早/上游的整体设计资料；
> 本文以当前 `release/1.0.0` 代码为准，重点记录**实际走过的流程、今天新增的修复、踩过的坑和调试入口**。

## 1. 一句话总览

Agent 获取由「队列/巡检验证 → 选候选 → 转存到暂存目录 → 校验落盘 → 移动到目标目录 → 标记覆盖 → 自动收尾 → 通知/媒体服务器刷新」组成。

```text
worker 领取 workflow_run（movie_init / type2_init / replace_request / 巡检）
  └─ runAcquisitionV2（Agent loop + TaskSandbox）
       ├─ ResourceProvider：PanSou / Haisou / Prowlarr
       │    └─ 候选类型：115 / aliyun / magnet / quark / uc / tianyi / 123 / guangya
       ├─ transferCandidate / transferUntilLanded
       │    └─ MultiDriveStorageV2
       │         ├─ 115：RealStorageV2 → Storage115Executor
       │         └─ aliyun：跨盘中转（自有阿里云盘 → 115 秒传）
       ├─ inspectStaging / flattenMovie / moveToSeason / markObtained / reportReplacement
       └─ finish / reportNoCoverage
  └─ 持久化 resourceSnapshots / decisions / transferAttempts
  └─ finalizeAcquisitionRuns（自动命名 + 字幕 + STRM + 115 索引）
  └─ pushNotificationsSince（通知 + 媒体服务器刷新）
```

**顺序很重要**：自动收尾必须发生在 `pushNotificationsSince` **之前**，媒体服务器刷新才能看到新的 STRM；但收尾本身**不能挂在通知推送路径里**（既有约束：STRM/生成文件不依赖通知 hook）。

## 2. 目录与关键文件

| 路径 | 作用 |
|---|---|
| `packages/workflow/src/acquisition-v2/sandbox.ts` | Agent 工具沙箱：搜索、候选、转存、暂存检查、移动、覆盖/无覆盖上报 |
| `packages/workflow/src/acquisition-v2/agent-loop.ts` | Vercel AI SDK 工具定义与系统提示拼接 |
| `packages/workflow/src/acquisition-v2/task-agents.ts` | 电影/剧集/补缺/巡检的提示词与品牌转存模型说明（含 115 的阿里云盘说明） |
| `packages/workflow/src/acquisition-v2/skill.ts` | Agent 按需读取的操作手册（搜索、转存、换源、媒体库规则） |
| `packages/workflow/src/acquisition-v2/interrogation.ts` | 获取问询/提示词；分享品牌列表也在这里出现 |
| `packages/workflow/src/acquisition-v2/orchestrator.ts` | `runAcquisitionV2`：组装 provider / storage / sandbox / loop；持久化前收集 snapshots/decisions/attempts |
| `packages/workflow/src/acquisition-v2/candidate-registry.ts` | 真实候选 ID 与 Agent 短别名（`s7-1`）的映射 |
| `packages/workflow/src/acquisition-v2/multi-drive-storage.ts` | 多盘路由、暂存目录、品牌空间检查、跨品牌 attempts |
| `packages/workflow/src/acquisition-v2/real-storage-adapter.ts` | 用真实 `StorageExecutor` 实现 `StorageV2`；处理同品牌分享转存与死链记录 |
| `packages/workflow/src/acquisition-v2/dead-links.ts` | 死链 key/死亡信号/永久/软过期规则 |
| `packages/workflow/src/acquisition-v2/resource-link.ts` | URL → 品牌、品牌 → 目标盘、Agent 展示名、拒收 link key |
| `packages/workflow/src/pansou-provider.ts` / `haisou-provider.ts` | 两个主要搜索源及 `normalizeResourceType`（PanSou 导出给 Haisou 复用） |
| `packages/workflow/src/storage-brands.ts` | 各连接盘允许的资源类型 `allowedResourceTypesForKinds()` |
| `apps/web/lib/workflow-runtime.ts` | 账号上下文装配、队列/巡检入口、`finalizeAgentAcquiredRuns` 调用点 |
| `apps/web/lib/aliyun-agent-transfer.ts` | 阿里云盘分享 → 自有阿里云盘 → 115 秒传 → 清理 的真实桥接 |
| `apps/web/lib/acquisition-postprocess.ts` | Agent 成功/部分成功后的自动收尾（命名 + 字幕 + STRM） |
| `apps/web/lib/library-normalize.ts` | LitePan 命名整理 + 字幕扫描登记；apply 结束时刷新实时索引 |
| `apps/web/lib/strm-export.ts` + `packages/workflow/src/strm-export.ts` | STRM 计划与写入；manifest 清理规则 |
| `apps/web/lib/drive-index-realtime.ts` | 115 索引实时增量刷新（只扫描 `Mediary Scout` 子树） |
| `apps/web/lib/drive-index-sync.ts` | 每日 03:30 全量扫描 / 手动立即同步 / 索引概览 |
| `apps/web/lib/share-import.ts` | 手动分享入库（115 / 阿里云盘）路径，自动整理+STRM 的既有范本 |

## 3. 一次获取的详细流程

### 3.1 入口与账号上下文

`apps/web/lib/workflow-runtime.ts` 中：

- `runNextQueuedWorkflowNow`：依次运行 `runQueuedType2Workflow`、`runQueuedSeriesInitialization`、`runQueuedMovieAcquisition`、`runQueuedReplaceRequest`。
  四个非 idle 分支（`type2` / `series` / `movie` / `replace`）都在 `pushNotificationsSince` 前调用 `finalizeAgentAcquiredRuns`。
- `runScheduledType3Now`：定时巡检 / 手动巡检，结果来自 `runScheduledType3Monitoring`。在 `stopForUpdate` 和最终 `pushNotificationsSince` 前都调用 `finalizeAgentAcquiredRuns(startedAt, result)`。
- `resolveAccountActiveDrives(accountId)`：构建 `AcquisitionDriveContext[]`（storageId/provider/storage/父目录/空间），并在 115 驱动上挂 `transferAliyunShare` 回调。
- `buildAccountContextResolver`：每个账号解析出 `storage`、`resourceProvider`、`drives`、模型、语言/质量偏好、记忆等。

### 3.2 候选与别名（最容易踩的坑）

- provider 生成的真实候选 ID 形如 `composite_<run>_<hash>_candidate_1`。
- 给 Agent 看之前，`RealProviderAdapter` 会把快照/候选改写成短别名：快照 `s1`、`s2`……，候选 `s1-1`、`s10-31` 等。
- `CandidateRegistry.record(candidate, alias)` 同时登记真实 ID 和短别名，**转存/查候选时两者都能解析**。
- **但 `resource_snapshots` 里只有真实候选 ID**。所有要持久化的 `TransferAttempt.candidateId` 必须是真实 ID，否则 `validateWorkflowRunSnapshot()` 会抛：

```text
Transfer attempt ... referenced an unknown candidate
```

今天踩过并已修复：阿里云盘跨盘 attempts 最初写了 Agent 的短别名，导致 20:11 那轮补缺在 persist 阶段失败。修复为：

- `orchestrator.ts` 的 `resolveCandidate()` 返回 `{ id: c.id, url, password? }`
- `MultiDriveStorageV2` 的阿里云盘分支使用 `candidateInfo.id` 作为 bridge 的 candidateId 与跨盘 attempt 的 candidateId
- 回归测试：`packages/workflow/tests/multi-drive-storage.test.ts` 的 “records Aliyun bridge attempts under the real candidate id”

**以后新增任何跨品牌/旁路转存，都必须遵守这条。**

### 3.3 搜索源与候选类型

`ResourceType`（`packages/workflow/src/domain.ts`）：

```text
115 | aliyun | magnet | manual | quark | uc | tianyi | 123 | guangya
```

- `normalizeResourceType(rawType, url)`（`pansou-provider.ts`，Haisou 复用）**以 URL 形状为准**：
  - 115：`115.com/s/<code>` / `115cdn.com/s/<code>`
  - 阿里云盘：`alipan.com/s/<id>` / `aliyundrive.com/s/<id>`（可带 `/folder/...`、查询参数）
  - 夸克 / UC / 123 / 天翼 / 光鸭：各自 executor 的 parser
  - 磁力：`magnet:`
  - 不认识的 host/仿冒域名返回 null；阿里云盘 `parseAliyunShareId` 已加 `^` 锚定。
- `allowedResourceTypesForKinds()`（`storage-brands.ts`）：
  - 连接了 115（`pansou-115`）→ 允许 `115`、`aliyun`、`magnet`
  - 其他品牌按各自分享类型；夸克/UC/天翼/123/光鸭不允许 `aliyun`（阿里云盘中转落点是 115）
  - 没有任何 kind 时的兜底也是 `115 + aliyun + magnet`
- **PanSou**：`PanSouResourceProvider` 轮询 `/api/search`（默认最多 6 轮、每轮 2s，环境变量 `PANSOU_MAX_SEARCH_ATTEMPTS`、`PANSOU_SEARCH_POLL_MS`）；`allowedTypes` 在本地过滤。`buildPanSouProviderChain` 在自建源失败时回退官方源。
- **Haisou**（`HaisouResourceProvider`）：
  - idatariver 项目的 platform 取值与巡影类型不同：阿里云盘是 **`ali`**；
  - `ALL_PLATFORMS = ["quark","uc","115","ali","tianyi","123","guangya"]`；
  - `HAISOU_PLATFORM_BY_TYPE` 把 `aliyun → ali`；
  - 每次搜索把 `platforms` 显式传给上游（不传会按热度几乎只剩夸克）。
- **Prowlarr** 只贡献磁力。
- 搜索健康：`sourceHealth.status` 可能是 `healthy` / `degraded` / `unreachable`；`unhealthySources` 会写入运行审计事件 `search_source_unhealthy`。`pansou degraded` 可能是某个关键词临时不可用；`haisou degraded` 详见第 6 节。

### 3.4 转存路由

`MultiDriveStorageV2.transferCandidate({candidateId, intoDirectoryId})`：

1. `resolveDriveForCandidate()`：`brandOfUrl(url)` → `storageProviderForResourceType()`：
   - `115` → `pan115`
   - `aliyun` → **`pan115`**（最终落 115；中转只是实现细节）
   - magnet → 允许磁力的盘（115/光鸭/123）
   - 其他同品牌盘
2. 延迟创建暂存目录（`MULTI_DRIVE_STAGING_HANDLE`）。
3. 普通候选 → `state.adapter.transferCandidate()`（`RealStorageV2` → 对应 `StorageExecutor`）。
4. 阿里云盘候选 → 走 `MultiDriveStorageV2` 的跨盘分支：
   - 调 `state.drive.transferAliyunShare()`（在 `resolveAccountActiveDrives` 中绑定为 `transferAliyunShareTo115`）
   - `candidateLinkKind()` 把阿里云盘链接归为 `share`，因此电影 `transferUntilLanded` 可把它与 115 分享一起排序。
5. 返回的 `materializedFileIds` 会被 `scopedId` 加盘前缀，`fileToDrive` 记录归属；跨盘 attempts 追加到 `MultiDriveStorageV2.attempts()`。

#### 3.4.1 阿里云盘桥接（`apps/web/lib/aliyun-agent-transfer.ts`）

输入：candidateId、原始分享 URL、密码（providerPayload.password 或 URL 的 `password` 参数）、115 staging cid、目标 storageId；闭包带 accountId 与 115 cookie。

步骤：

1. `parseAliyunShareId` → `getAliyunAccess(accountId)`（自动刷新自有阿里云盘 token）。
2. `getAliyunShareToken(shareId, password)`；`listAliyunShareFiles` 列分享根目录。
3. 把分享根下每个顶层条目 `saveAliyunShareFile(..., toParentFileId: "root")` 保存到自有阿里云盘；按返回的 `fileId` 轮询根目录等它出现。
4. 递归列出已保存文件夹的子文件（等 SHA1 就绪）；`getAliyunDownloadUrl`，用 Range 读首 128KB 算 preid。
5. `rapidUploadPan115ByHash({cookie, dirId: stagingCid, fileName, fileSize, sha1, preid, rangeReader})`。
6. 轮询 `Pan115CookieClient.listItems({directoryId: stagingCid})` 找到落盘 fid，返回 `{status:"succeeded", materializedFileIds}`。
7. 无论成功/失败都清理自有阿里云盘顶层临时条目（`deleteAliyunFile`，失败再 `trashAliyunFile`）；失败时还尝试删除已经上传到 115 的本轮文件。
8. 失败是 fail-loud：`{status:"failed", providerMessage}`；Agent 在 `transferUntilLanded`/`transferCandidate` 结果里看到原因。

注意 / 已知限制：

- **当前实现会转存整个分享根下的顶层内容**；如果是 30 集合集，会先整包进自有阿里云盘，再全部秒传到 staging，Agent 再挑需要的集。对大合集/阿里云盘空间是压力，后续可优化为「只选中需要的文件」或按上限预检。
- 需在设置中连接自有阿里云盘；未连接时 `getAliyunAccess` 抛错 → 候选 fail-loud。
- 顶层文件较多时会逐个 save，有触发阿里云盘 `share_link is forbidden` 限流的风险（与手动分享入库类似策略，文件夹优先）。
- 这一步成功路径目前尚未在真实可用阿里云盘分享上跑通（今天 12 个匹配分享全部是死链）；失败路径、候选接入和死链记录已在真实补缺中验证。

### 3.5 校验与收尾工具

- `inspectStaging`：强制重读暂存目录，返回真实落盘文件；不要相信候选标题。
- `flattenMovie`：电影自动挖视频+字幕、删壳、清理 staging 包装目录。
- `moveToSeason`：把视频移入对应 `Season NN`。
- `markObtained`：声明哪些集已拿到（覆盖以真实文件为准）。
- `reportReplacement`：补缺/换源结果（每个待补集的 `outcome: replaced | not_found`）。
- `reportNoCoverage`：确实搜不到可转存资源时上报；会触发 `no_coverage` 通知，并保留追踪等待下次巡检。
- `rejectCurrentSource`：记下用户不要的那份资源（换源场景）。
- `inspectTargetDir`：核对目标目录已有文件（用于「已经存在就不要再搜」与用户「继续找」）。
- `discardStaging`：清理不再需要的暂存。

### 3.6 持久化与“未知候选”校验

- `runner-v2.ts` / `worker.ts` 把 `resourceSnapshots`、`decisions`、`transferAttempts` 写入仓库。
- `validateWorkflowRunSnapshot()`（`packages/workflow/src/repository.ts`）校验：
  - 每个 attempt 的 `candidateId` 必须在持久化候选集合中（真实 ID）；
  - 每个 decision 引用的候选也必须在快照内；
  - 否则整个 run 在 persist 阶段失败并通知 `❌ 获取失败`。
- 因此任何旁路/跨盘 attempt 的 candidateId 都必须回到真实 ID；测试见 `multi-drive-storage.test.ts`。

## 4. Agent 获取后的自动收尾（今天新增）

### 4.1 入口

`apps/web/lib/workflow-runtime.ts`：

- `finalizeAgentAcquiredRuns(startedAt, outcomes)`：
  - 只挑 `status === "ran"` 且 `workflowStatus` 为 `succeeded` 或 `partial` 的 run；
  - 调用 `finalizeAcquisitionRuns({repository, since: startedAt, workflowRunIds})`；
  - 异常只 `console.warn`，不中断通知/工作流结果。
- 调用点：
  - `runNextQueuedWorkflowNow` 的 type2 / series / movie / replace 四个分支，在各自 `pushNotificationsSince` 之前；
  - `runScheduledType3Now` 的 `stopForUpdate` 与最终推送之前。
- **不要**把它放回 `pushNotificationsSince`：之前就是放在通知路径里，后来为了满足「不依赖通知 hook」被移除了。

### 4.2 `acquisition-postprocess.ts`

`finalizeAcquisitionRuns` 用模块级 Promise 串行化（多个获取并发时避免同时重命名/导出冲突）：

1. 用 `repository.listRecentNotificationsWithAccount({since, limit:2000})` 找到这些 run 对应的 accountId；没有通知就记录 warning 并跳过（正常成功 run 一定有通知）。
   - **必须用 `isRunOrItsSeasonRecord(entry.notification.workflowRunId, runId)` 做父 run ↔ `_sN` 季记录匹配，不能只做精确相等**（与 `pushNotificationsSince` 的过滤保持一致）。
   - `type1_package_init`（获取全剧包，如 火影忍者）会写 5 条 run：父 `80885dba...` + 4 个季子 run `_s1.._s4`；父 run 的最终 `notifications` 写入 `_s1` 名下。旧代码用父 id 精确匹配通知 → `no notification/account found for run(s) 80885dba...` → 跳过命名/STRM，导致“已经全 4 季入库、通知也发了，但一个 STRM 都没有”。修复见 `029c1ff`；回归测试 `apps/web/lib/acquisition-postprocess.test.ts`。
2. 对每个 account：
   - 动态 import `normalizeLibraryNaming`，`apply:true`：全库扫描 115 命名、登记/下载字幕；
   - 动态 import `strm-export`，读取 `readStrmExportSummary`；baseUrl 优先 `MEDIA_TRACK_PUBLIC_BASE_URL`，否则上次导出的 `baseUrl`；无 baseUrl 则跳过 export 并 warning；
   - `runStrmExport()`。
3. 日志前缀：

```text
[acquisition-postprocess] account acct_default: renamed 3, subtitles +0; 已生成 23 个 STRM、0 个字幕。
```

### 4.3 命名整理与实时索引

- `library-normalize.ts` 的 `normalizeLibraryNaming(accountId, {apply})`：
  - 预览 `apply:false` 只出计划；
  - apply 时改 115 目录/视频/字幕名；登记字幕；结束前调用 `refreshDriveIndexFor115Library`。
- `drive-index-realtime.ts`：
  - 用 `DriveIndexScanner`，队列起点是 `storage.rootCid`（显示名解析自账号根），只扫描 `Mediary Scout` 子树；
  - upsert 根目录条目 + 所有子目录/文件/视频/字幕到 `drive_file_index`；
  - 用 synthetic `runId = realtime_<ts>_<rand>` 写 `lastSyncRunId`；**不做 missing 标记**；
  - 显式 `03:30` 全量扫描仍是补标删除/移动（`markMissingDriveIndexEntries`）的兜底。
- `backfillShareLibraryAction`（`actions.ts`）补登记后也会刷新一次索引，并在消息里显示 `115 索引已实时更新（N 条）`。
- 设置页索引面板：有实时数据但还没完整 run 时显示 `实时索引已更新` / `实时已更新` 和最近时间；每日 03:30 全量检查不变。
- 注意：实时刷新只覆盖 `Mediary Scout` 媒体库子树；`drive_file_index` 中其它 115 路径/删除项依赖 03:30 全量。

## 5. STRM 导出与目录清理规则

- 输出：`MEDIA_TRACK_STRM_DIR`（测试实例 `/app/strm`），manifest 为 `.mediary-strm-manifest.json`。
- `writeStrmExport`：
  - 先写同卷 staging，再原子 rename；
  - **只删除上一份 manifest 中登记、但这轮不再生成的旧文件**，并清理它们留下的空目录；
  - **不会删除未出现在上一份 manifest 里的“野生” `.strm` 文件**（保护输出目录里的无关文件）；
  - 空结果保护：计划为空且全部被 skipped、上一份 `strmCount > 0` 时拒绝清空旧 STRM。
- 因此：
  - 如果你手动/旧版本在 STRM 目录里留下了 manifest 之外的文件，**导出器不会自动清掉它们**；需要显式清理。
  - **测试实例当前挂载的目录是 `/vol1/1000/strm`**（`wizard_strm_dir` 同时写在 `/vol1/@appcenter/mediary-scout-test/docker/.env` 与 `/vol1/@appconf/mediary-scout-test/fnos-compose.env`）。2026-12-24 23:04 重新导出后：23 个 `.strm` + `.mediary-strm-manifest.json`，全部指向 3010，旧 `strmgen` 的 332 个文件与 `.strmgen-manifest*` 已全部清理。
  - 原来的 `/vol1/@appdata/mediary-scout-test/strm` 已清空，不再使用（旧内容备份在 `/work/backup-mediary-oldstrm-20261224-2305.tar.gz`）。
  - **`strmgen` 已停用并移除了容器**（`docker update --restart=no`，再 `stop`/`rm`；项目源文件 `/vol1/@appshare/OpenCode/projects/strmgen` 保留）。旧 `/vol1/1000/strm` 的 332 个 `.strm` + 4 个 `.ass` 已备份到 `/work/backup-strmgen-20261224-2305.tar.gz`（281.5KB）。它之前同时扫描 `/quark-path/Mediary Scout` 与 `/115/Mediary Scout`，其中旧剧来自 quark 源。
  - `/vol1/@appshare/SmartStrm/strm` 为空，属于另一个 app。
- 如果以后要给巡影自身的 STRM 目录加「孤儿 `.strm` 清理」，建议：
  - 只清 `outputDir` 下由本应用管理的 `Movies/`、`TV/` 内的 `*.strm`，保留 manifest 与未知文件；
  - 或提供显式的「清理旧 STRM」操作并要求确认；
  - 当前 `/vol1/1000/strm` 已是巡影自己的输出目录；清理前必须确认备份。

## 6. 搜索源、额度与故障排查

### 6.1 Haisou（idatariver `haisou API b9d1`）

- 平台映射：`platforms: ["ali"]` 为阿里云盘；巡影在 115 驱动下会同时请求 `115` + `ali`。
- 免费额度：每天前 100 次免费；超出按量计费（参考项目页：100–10,000 rpd 约 `$0.0001/次`，10,000+ 更低；1 积分 = 1 USD，实际以 iDataRiver 为准）。
- `code: 1005` + `message: "Credits not enough."`：
  - HTTP 200、Key 在线、但账户积分 0 或今日免费额度用完；
  - **不是 Key 格式错误，也不是网络问题**；
  - Provider 首次见到 1005 后会熔断到 UTC 日切（北京时间次日 08:00），期间不再请求上游，但组合源仍会在每次搜索记为 `haisou degraded`；
  - 控制台「用户概览」的 `上次调用API时间 / 今日消费` 只反映计费调用，免费调用和失败调用可能不显示；API Keys 页的「最近使用」会更新；只看账户积分 `0.0000`、上次充值 `Never` 就能判断“没有付费余额”；
  - 充值积分后需要新对话/重建 provider；充值后直接探测返回 `code: 0`、`count: 20`、`total: 1000`，实际运行也正常；
  - **如果 Key 暴露在截图/聊天里，请轮换**；新 Key 填 设置 → 资源与服务 → 海搜 API Key。
- 另：Haisou 返回 `share_link is cancelled by the creator` / `share_link is forbidden` 是阿里云盘分享本身死了，不是海搜额度问题。

### 6.2 PanSou

- 本地容器 `mediary-scout-test-pansou`（`ghcr.io/fish2018/pansou-web:latest`），compose 内地址 `http://pansou`。
- `PANSOU_BASE_URL` 可由 DB 设置或环境变量覆盖；`buildPanSouProviderChain` 自建源失败会回退官方源。
- `degraded` 可能只是某个关键词的某轮结果不健康（`search_source_unhealthy` audit），不代表整体挂掉；重搜/缓存规则见 `pansou-provider.ts`。
- 搜索是流式多轮，等待收敛；轮询配置见 `PANSOU_MAX_SEARCH_ATTEMPTS`、`PANSOU_SEARCH_POLL_MS`。

### 6.3 无资源（`no_coverage`）怎么读日志

以 2026-12-24 22:25–22:28 的《纽约最后的扒手》`movie_init` 为例（run `e99e663d-85b5-451f-b791-6e6f6ca8fd73`）：

- 结果：`no_coverage`；通知 `🔍 暂未找到可用资源 · 将持续尝试`。
- 7 次搜索（raw 预搜 + 6 个升级词）：

```text
纽约最后的扒手
The Only Living Pickpocket in New York
最后的扒手
紐約最後的扒手
紐約最後一個扒手
Only Living Pickpocket
The Last Pickpocket in New York
```

- 每个快照 `sourceHealth.status = healthy`、`unhealthySources = []`；候选类型 `aliyun 456 + 115 102`；**没有候选标题命中 `扒手/pickpocket`**，全是 `纽约黑帮`、`纽约的一个雨天`、`纽约提喻法`、`纽约文学地图` 之类的词元噪声。
- `transfer_attempts = 0`——没有转存尝试，不是转存失败。
- Agent `researchTitle` + 公开资料确认：这是 2026 年 10 月 23/30 日北美院线上映的《The Only Living Pickpocket in New York》（Noah Segan 导演，John Turturro 等，约 88 分钟），中文资源索引里目前没有分享；属于真实无覆盖，不是代码 bug。
- 这是新片常见情况；追踪会保留，后续巡检/补缺会再试。

查运行常用 SQL：

```sql
-- 最新 run
SELECT id, payload->>'kind', payload->>'status', payload->>'startedAt', payload->>'finishedAt'
FROM workflow_runs ORDER BY payload->>'startedAt' DESC LIMIT 3;

-- 某 run 的搜索轨迹
SELECT ordinal, payload->>'toolName', payload->'args'->>'keyword'
FROM agent_steps WHERE workflow_run_id='<run-id>' ORDER BY ordinal;

-- 某 run 的候选/sourceHealth
SELECT payload->>'keyword', jsonb_array_length(payload->'candidates'), payload->>'sourceHealth'
FROM resource_snapshots WHERE workflow_run_id='<run-id>' ORDER BY payload->>'createdAt';

-- 死链 / 最新通知
SELECT key, kind, permanent, left(reason,80) FROM dead_links ORDER BY kind, key;
SELECT payload->>'createdAt', payload->>'kind', payload->>'title', left(payload->>'body',500)
FROM notifications ORDER BY payload->>'createdAt' DESC LIMIT 5;
```

### 6.4 日志前缀速查

| 前缀 | 含义 |
|---|---|
| `[acquisition-postprocess]` | Agent 收尾：renamed / subtitles / STRM 数量 |
| `[drive-index-realtime]` | 实时索引刷新条目数 |
| `[dead-link] filtered N known-dead candidate(s)` | 搜索时过滤掉死链候选 |
| `[aliyun-bridge] candidate ... failed: ...` | 阿里云盘跨盘转存失败原因（fail-loud） |
| `[workflow] run ... failed (storage ...): ...` | run 持久化/执行失败 |
| `[user-message] ...` | 补缺留言 → replace 请求队列 |

## 7. 今天（2026-12-24）实际完成的修复与验证

| 提交 | 内容 |
|---|---|
| `7bccbbf` | Agent 成功/部分成功后自动做 LitePan 命名 + 字幕扫描 + STRM 导出，不依赖通知 hook |
| `417cd79` | 115 索引实时增量刷新（写完即索引；03:30 仍为全量检查）；设置页显示实时状态 |
| `16b22d0` | Agent 支持阿里云盘候选（PanSou/Haisou `ali` → 跨盘桥接 → 115 staging；fail-loud） |
| `8f2cb73` | 修复阿里云盘跨盘 attempts 使用 Agent 短别名导致 persist 失败（改用真实候选 ID） |
| `3a307d8` | 阿里云盘死链记录与过滤（`dead_links` kind=aliyun；11 个失效分享已回填） |
| `320999d` | 安全清理：移除上游脚本硬编码 Prowlarr key / UC 测试 token，新增 `scripts/check-secrets.mjs` + `npm run check:secrets`；AGENTS 凭据红线 |
| `d3867da` | 测试实例 STRM 输出切到 `/vol1/1000/strm`，清理旧 strmgen 产物并重新导出（文档） |
| `cfa6af7` | `AGENTS.md` 纳入版本控制；`d2c2a06` 标注上游历史旧 token 无需处理 |
| `029c1ff` | 修复 `type1_package_init` 父 run → `_sN` 季通知匹配，恢复全剧包自动命名 + STRM 导出 |
| `fca3b9f` | 记录 type1 修复与火影质量分析 |
| `2d91d3b` | 修复 115 大分享 `materializedFileIds` 不完整时换源核验误判：`moveToSeason` 把本轮从 staging 实际移入但记录缺失的文件归属到最近成功候选；回归测试 `v2-sandbox-replace.test.ts`（87 passed） |

验证数据（最终状态）：

- 新聊斋 S01 E01–E22；铁拳教育 S01 E01–E10（15:42 type2 入库）；`火影忍者 (2002)` S01–S04 共 52+52+54+62 = 220 集（已换高清）；另有柯南、欢迎来龙餐馆 2 部电影；
- `media_titles = 5`；`tracked_seasons = 8`；`episode_copies = 254`；`drive_file_index = 269`（254 video + 15 dir）；STRM = 254；字幕 = 0；
- v37 运行在 3010，`BUILD_COMMIT=share-import-v37`，health/import/show 均 200；
- 晚间 23:04 把 STRM 输出切到 `/vol1/1000/strm`；23:38 补齐火影（旧 168GB 版）STRM；`strmgen` 已停止并移除（源文件与备份保留）；旧 appdata STRM 目录已清空。
- 00:15 完成火影换源修复：115 季目录现在只有 220 个 `火影忍者 (2002) {tmdb-46260} S0xEyy.mkv`（无 mp4 残留，S01–S04=52/52/54/62；原 4K 包用绝对集号 S02E53..S04E220，已正确映射为季内 E01..E62）；`episode_copies` 220 行全部指向新文件（共 541.6GB，平均约 2.5GB/集，单集 1.6–2.58GB，全部 <80GB）；`drive_file_index` 已删 220 条旧 mp4 陈旧行；manifest 254 项（Anime 220 / TV 32 / Movies 2）；用户留言回复与 `replacement_done` 已修正为 220 集 replaced；错误的 `avoid-tv-4k-upscale-pack` 记忆已删除。旧 168GB 文件已移入 115 回收站（可恢复）；备份在 `/work/naruto-repair-backup-*`、`/work/naruto-new-files.json`。
- workflow 测试：185 文件、2507 passed、17 skipped；
- 新增：`apps/web/lib/aliyun-agent-transfer.test.ts`（3 tests）和 `multi-drive-storage.test.ts` 的阿里云盘 alias/dead-link 回归。

补充：

- 12 个真实匹配的阿里云盘合集候选全部是死链（`share_link is cancelled` / `forbidden`），E01–E05 最终是通过 115 单集补齐的；所以阿里云盘**成功转存**还没有真实成功样本，但失败/死链/持久化链路跑过了。
- 海搜充值后恢复；本轮部分关键词 `pansou degraded`（海搜健康），不影响最终补齐。
- `[dead-link] filtered 3` 那次实际运行是 v34（识别 115 死链）；v35 的阿里云盘死链过滤目前只有单元测试 + 11 条回填数据，待下次有缺失集时再真实过滤。**部署 v35 时曾因提前杀掉 deploy helper 导致新容器停在 Created、旧 v34 继续跑；已重新 compose 成功并确认 v35。**
- **火影 220 集质量现状**：旧低码率版为 115 `火影忍者 (2002)` 168.1GiB（平均 783MiB/集，`WEB-DL.4k.H265`，已删除到 115 回收站）。当前为 115 `火影忍者TV全4k超分`（约 2.08TiB / 2485 文件的三部合集，包含火影2002 + 疾风传 + 博人传）；只取 `火影忍者 (2002)` 的 220 集，约 541.6GB、平均 2.5GB/集（S04 最低 1.6GB），原 4K 超分 WEB-DL H265 mkv。换源过程事故见顶部和 §7；抓包/日志显示 Agent 曾先试阿里云盘 `1-220国日双语`（17GB，28 文件全丢）、`4k【完整】`（死链）、`4K修复典藏版720集`（只落 1 文件全丢）；“火影忍者TV全4k超分”被正确选中（新选择偏好 363 字注入），无需再因旧事故错误避开它。

## 8. 构建、测试与部署

### 8.1 本机 Node 与构建

```powershell
# Node 24（工作机）
$env:PATH = "C:\Users\administered\.workbuddy\binaries\node\versions\24.14.0;$env:PATH"
Set-Location C:\code\mediary-scout-main\mediary-scout-main

npm run build:workflow
node node_modules/typescript/bin/tsc -p apps/web/tsconfig.json --noEmit
$env:NODE_OPTIONS="--max-old-space-size=3072"; $env:NEXT_TELEMETRY_DISABLED="1"
npm run build:web
git checkout -- apps/web/next-env.d.ts
```

测试：

```powershell
node node_modules/vitest/vitest.mjs run packages/workflow/tests
node node_modules/vitest/vitest.mjs run `
  packages/workflow/tests/pansou-provider.test.ts `
  packages/workflow/tests/haisou-provider.test.ts `
  packages/workflow/tests/storage-brands.test.ts `
  packages/workflow/tests/multi-drive-storage.test.ts `
  packages/workflow/tests/v2-task-agents.test.ts `
  packages/workflow/tests/v2-sandbox-transfer-until-landed.test.ts `
  packages/workflow/tests/v2-sandbox-transfer.test.ts `
  apps/web/lib/aliyun-agent-transfer.test.ts
```

### 8.2 测试实例部署（飞牛 3010）

- 实例：`http://100.110.143.88:3010`，compose 项目 `mediary-scout-test`
- compose：`/vol1/@appcenter/mediary-scout-test/docker/docker-compose.yaml`
- 数据：`/vol1/@appdata/mediary-scout-test/data/web` → `/app/data`
- STRM：`/vol1/1000/strm` → `/app/strm`（2026-12-24 晚切换；`wizard_strm_dir` 在 docker `.env` 与 `@appconf` 的 `fnos-compose.env` 中均已改为该路径）
- 远端工作目录：`/vol1/@appshare/OpenCode/projects/mediary-scout-test-src/rebuild4`（helper 挂 `/work`）
- 当前镜像：`mediary-scout-fnos-web:latest`（v37，`BUILD_COMMIT=share-import-v37`；旧 `prev-share-v37` 为 v36）

部署大致步骤（历史脚本在 `/work/deploy-share-import-v35.sh` 等）：

1. 处理 `standalone` 包：把 `apps/web/.next/standalone` + `.next/static` + `public` + `scripts/reset-password.mjs` 复制成 tar.gz；写 `BUILD_COMMIT`（例如 `share-import-v37`）；剔除 sharp/sqlite 等平台相关包；
2. 上传到 rebuild4，在 helper（`docker.1ms.run/library/docker:cli`，挂 docker.sock + rebuild4 + 只读 appcenter）里：
   - `docker tag` 旧 `latest` → `prev-share-vNN`；
   - 用临时容器替换 `/app`，`docker commit --change 'CMD ["node","apps/web/server.js"]'` 成新 `latest`；
   - `docker compose ... up -d --force-recreate --no-deps web`。
3. **必须等 deploy helper 跑完（`Running=false`）再删它/继续**；上次 30 秒后提前删除导致 compose 停在 Recreate，出现一个 `Created` 的 `..._mediary-scout-test-web` 和仍在跑的旧容器。
4. 部署后确认：

```sh
docker ps -a --filter name=mediary-scout-test-web
docker exec mediary-scout-test-web cat /app/BUILD_COMMIT
curl http://100.110.143.88:3010/api/health
```

只删 `mediary-scout-` 前缀且非 `mediary-scout-test-*` 的 exited/created 临时容器；不要误删运行中的实例、`prowlarr`/`cloudflared`/代理服务。

### 8.3 发布（GitHub / FPK）

- 分支：`release/1.0.0`；tag：`v1.0.0`（会随最终提交移动）。
- Git push 使用 gh token Basic header + 代理；gh CLI 操作也需代理（`HTTPS_PROXY=http://127.0.0.1:7897`）。
- FPK：

```powershell
node scripts/build-fnos-fpk.mjs --out-dir dist
# dist/mediary-scout-test-1.0.0-arm.fpk
# SHA256SUMS-1.0.0.txt 手工/脚本写入
gh release upload v1.0.0 dist\mediary-scout-test-1.0.0-arm.fpk dist\SHA256SUMS-1.0.0.txt --clobber
gh release edit v1.0.0 --title "巡影 1.0.0（今日最终版）" --notes-file <notes>
```

- FPK **不包含 Docker 镜像**；只包含 fnOS 安装脚本/manifest。运行实例需要本机 `mediary-scout-fnos-web:latest` 镜像或用 wizard 填镜像地址。
- 当前 Release：`巡影 1.0.0（今日最终版）`，FPK SHA-256 `bd7768f0581c096ee8d5092b8a0b41e6db072d464861c2e7abc5cd3b82d48047`；`isLatest=true`。

## 9. 已知问题 / 建议的后续工作

1. **每周清理已取消追踪的 115 目录**：尚未实现。当前取消追踪只改库，不删 115 文件；03:30 只读索引，06:00 只巡检已追踪项。建议在取消追踪时记录待清理条目（7 天宽限、重新追踪则取消；按 category/tmdbId 定位目录，115 `rb/delete` 入回收站；验收前最好有确认/日志）。用户说“不急”。
2. **阿里云盘成功路径未真实跑通**：需要等有可用阿里云盘分享；并考虑：
   - 只转存需要的文件/集，避免整包 30 集进入阿里云盘和 staging；
   - 预检自有阿里云盘可用空间；
   - 大文件/多文件限流退避；
   - 失败时 115 残留清理与尝试记录关联更完整。
3. **STRM 孤儿清理**：`writeStrmExport` 只删旧 manifest 中的文件，manifest 外的 `.strm` 不会自动删。若要自动清理，请加显式/受限的 orphan sweep（只限本应用输出目录）。当前 `/vol1/1000/strm` 已是巡影目录，旧 strmgen 文件已备份并清理。
4. **Haisou 额度**：免费 100/天；多次别名/重搜很快用完。可考虑按关键词/天缓存、海搜不可用时跳过重复搜索、控制 `searchResources` 预算；目前 provider 已有 1005 熔断。
5. **PanSou 间歇 degraded**：本地 PanSou 多轮搜索偶尔部分关键词不健康；可观察 provider 日志/健康记录，不要把它等同于 Haisou 额度问题。
6. **115 索引 missing 对账**：实时刷新只 upsert；删除/移动条目标 missing 要等 03:30 全量任务；如需立即反映删除，需要给 repository 加按路径标记缺失或单标题清理接口。
7. **无覆盖电影（如纽约最后的扒手）**：不是 bug；追踪保留等待资源。可后续加“手动触发补缺/重试”入口或按用户的补缺留言重跑。
8. **字幕**：当前 0 外挂字幕；外挂字幕扫描/登记已接入 `library-normalize`；嵌入字幕不提取。
9. **重复通知/留言状态**：今天测试有重复的“继续找缺失的”留言，两个都 `done` 到同一个 run；若要清理 UI 文案/幂等，可在 user-message 层再整理。
10. **发布流程**：目前 FPK 依赖人工重建+上传；可考虑脚本化 `release:final`（build workflow/web → tar → deploy → verify BUILD_COMMIT → build FPK → SHA → gh release upload/edit）。

## 10. 安全与操作约束

- **token / 凭据红线（每次提交前必查）**：不要把以下内容写进日志、文档、提交、聊天或截图：115 Cookie、阿里云盘 refresh token、STRM token、haisou/prowlarr/LLM API key、数据库密码、GitHub token；也不要写带 token 的 URL、二维码/登录 token、token 截图、日志/DB 导出/备份、`.env`，以及真实值的片段/掩码/长度/提取方式。
- 文档、测试、注释只能写占位符（`<API_KEY>`、`test-token`、`idr_test`）或环境变量名；脚本凭据一律 `process.env.*` 或 ignored `.env`。
- 提交前运行 `npm run check:secrets`（`node scripts/check-secrets.mjs`，扫描 tracked + staged）并人工 review `git diff --cached`；发现真实凭据须移除并**轮换**，已推送的按已泄漏处理。
- 2026-12-24 安全清理：移除了 `scripts/prowlarr-e2e.mts`、`scripts/prowlarr-115-e2e.mjs` 中的旧硬编码 Prowlarr API key（改为 `PROWLARR_API_KEY` / `PROWLARR_BASE_URL` 环境变量）和 `apps/web/app/api/uc/qrcode/image/route.test.ts` 里真实形状的 UC token（改为 `test-token`）；把当前 DB 的 6 个凭据值与 tracked 文件及完整历史比对为 0 命中。这些旧值仍存在于上游历史（`25221b5` 等；旧 Prowlarr key 与当前 DB 的 Prowlarr key 不同）。**用户确认这些是上游历史旧值、不是本实例/用户凭据，无需处理**：不轮换本实例 key、不重写历史，仅保留记录。
- 调试 SQL 只查 key 名/长度/是否存在；输出凭据时不要原样打印。
- `/vol1/1000/strm` 现在是巡影的 STRM 输出目录；除非用户明确要求重新生成/清理，不要删除。清理前先备份（旧 strmgen 备份见 §5）。
- 不要删除运行中的 `mediary-scout-test-*`、`prowlarr`、`cloudflared`、`v2raya`、`cli-proxy-api`。`strmgen` 容器已停用并移除；若需回滚 quark STRM：其源文件在 `/vol1/@appshare/OpenCode/projects/strmgen`，旧文件在 `/work/backup-strmgen-20261224-2305.tar.gz`。
- 不要在 deploy helper 还运行时删除它；不要在没有确认 `Running=false` / `ExitCode` 时认为部署完成。
- 运行 `docker compose down` / prune 前确认项目范围；不要动旧项目以外的东西。

## 11. 快速定位表

| 想改什么 | 先看哪里 |
|---|---|
| 新增候选来源 / URL 类型 | `domain.ts` → `pansou-provider.ts normalizeResourceType` → `haisou-provider.ts ALL_PLATFORMS/HAISOU_PLATFORM_BY_TYPE` → `storage-brands.ts` → `resource-link.ts` |
| 新增转存方式 | `ports.ts AcquisitionDriveContext` → `multi-drive-storage.ts transferCandidate` → `orchestrator.ts` 的 resolveCandidate → `aliyun-agent-transfer.ts` 可参考 |
| Agent 提示/规则 | `task-agents.ts`、`skill.ts`、`agent-loop.ts` 工具描述、`interrogation.ts` |
| 候选/attempt 持久化失败 | `repository.ts validateWorkflowRunSnapshot`；检查 attempt.candidateId 是否真实 ID |
| 自动收尾不触发 | `workflow-runtime.ts finalizeAgentAcquiredRuns` 的调用点、run 状态、通知创建时间与 `since`；type1 全剧包重点看 `acquisition-postprocess.ts` 是否用 `isRunOrItsSeasonRecord` 匹配父 run 与 `_sN` 通知（`_s1` 是通知的实际 workflowRunId） |
| 换源报“没找到/旧文件还在”（大包） | 看 `transfer_attempts.payload.materializedFileIds` 数量是否远小于实际 staging 文件树（如 2485 文件只记 293）；`sandbox.ts` 的 `lastLandedCandidateId` + `moveToSeason` 归属修复（`2d91d3b`）；115 旧文件清理依赖 Agent 先 `rejectCurrentSource` 记录旧文件，再由 `reportReplacement` 触发 `cleanupReplacedOldFiles` |
| 命名/字幕不对 | `library-normalize.ts`、`share-import-library.ts`（字幕幂等）、`share-import.ts` |
| STRM 不更新/不删旧 | `apps/web/lib/strm-export.ts` → `packages/workflow/src/strm-export.ts writeStrmExport`（manifest 规则） |
| 115 索引不更新 | `library-normalize.ts` 尾部 → `drive-index-realtime.ts`；03:30 全量 `drive-index-sync.ts` |
| 海搜额度/健康 | §6.1；`haisou-provider.ts`；`account_settings.haisou_api_key`；iDataRiver 控制台「用户概览/充值积分」 |
| 死链过滤 | `dead-links.ts`；`dead_links` 表；`multi-drive-storage.ts` 跨盘记录；`real-provider-adapter.ts` 过滤 |
| 部署/版本 | §8.2；`/work/deploy-share-import-vNN.sh`；`BUILD_COMMIT`；`docker compose ps` |
