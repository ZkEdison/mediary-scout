"use client";

import { useEffect, useState, useTransition } from "react";
import { Clock, HardDrive, LoaderCircle, RefreshCw, TriangleAlert } from "lucide-react";
import type {
  DriveIndexStorageOverview,
  DriveIndexOverview,
  DriveIndexPauseReason,
  DriveIndexRunStatus,
} from "../lib/drive-index-sync";
import { runDriveIndexNowAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";

export interface DriveIndexPanelProps {
  overview: DriveIndexOverview;
  isOwner: boolean;
}

type Status = { tone: "ok" | "error"; text: string };

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Deterministic Beijing "YYYY-MM-DD HH:mm" (no Intl locale differences → no hydration mismatch). */
function formatBeijing(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const shifted = new Date(ms + 8 * 60 * 60 * 1000);
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())} ${pad2(
    shifted.getUTCHours(),
  )}:${pad2(shifted.getUTCMinutes())}`;
}

function formatCount(value: number): string {
  const safe = Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  return String(safe).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const rounded = index === 0 || value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${units[index]}`;
}

function pauseReasonLabel(reason: DriveIndexPauseReason | null): string {
  switch (reason) {
    case "risk_control":
      return "115 风控/限频";
    case "api_budget":
      return "API 调用预算用尽";
    case "auth":
      return "115 登录凭据失效";
    case "error":
      return "扫描出错";
    default:
      return "已暂停";
  }
}

function storageBadge(storage: DriveIndexStorageOverview): { label: string; tone: string } {
  if (!storage.eligible) {
    return storage.eligibility === "frozen"
      ? { label: "已冻结 · 不扫描", tone: "tone-muted" }
      : { label: "缺少 115 凭据 · 不扫描", tone: "tone-muted" };
  }
  const status: DriveIndexRunStatus | null = storage.status;
  switch (status) {
    case "running":
      return { label: "扫描中", tone: "tone-indigo" };
    case "paused":
      return storage.dueNow
        ? { label: "已暂停 · 即将续扫", tone: "tone-amber" }
        : { label: "已暂停 · 等待退避", tone: "tone-amber" };
    case "failed":
      return storage.dueNow
        ? { label: "失败 · 即将重试", tone: "tone-red" }
        : { label: "失败 · 等待重试", tone: "tone-red" };
    case "completed":
      return { label: "已完成", tone: "tone-green" };
    default:
      if (storage.stats.total > 0) return { label: "实时已更新", tone: "tone-green" };
      return storage.dueNow ? { label: "等待调度", tone: "tone-blue" } : { label: "尚未同步", tone: "tone-muted" };
  }
}

function overallBadge(overview: DriveIndexOverview): { label: string; tone: string } {
  if (overview.anyRunning) {
    return { label: `扫描中 · ${overview.totals.running} 个网盘`, tone: "tone-indigo" };
  }
  const eligible = overview.storages.filter((s) => s.eligible);
  const paused = eligible.filter((s) => s.status === "paused").length;
  if (paused > 0) return { label: `退避等待 · ${paused} 个网盘`, tone: "tone-amber" };
  const failed = eligible.filter((s) => s.status === "failed").length;
  if (failed > 0) return { label: "有扫描失败", tone: "tone-red" };
  if (overview.totals.eligibleStorages === 0) return { label: "无可同步网盘", tone: "tone-muted" };
  const completed = eligible.filter((s) => s.status === "completed").length;
  if (completed > 0) return { label: "已就绪", tone: "tone-green" };
  if (eligible.some((s) => s.stats.total > 0)) return { label: "实时索引已更新", tone: "tone-green" };
  return { label: "等待首次同步", tone: "tone-muted" };
}

function nextSyncText(storage: DriveIndexStorageOverview): string {
  if (!storage.eligible) return "不参与自动同步";
  if (storage.running) return "扫描进行中…";
  if (storage.dueNow) return "即将自动处理";
  if (!storage.nextAttemptAt) return "—";
  const pausedOrFailed = storage.status === "paused" || storage.status === "failed";
  const when = formatBeijing(storage.nextAttemptAt);
  return pausedOrFailed ? `${when}（退避结束后续扫）` : `${when}（北京时间）`;
}

function StorageCard({
  storage,
  showAccount,
}: {
  storage: DriveIndexStorageOverview;
  showAccount: boolean;
}) {
  const badge = storageBadge(storage);
  const run = storage.lastRun;
  const hasStats = run !== null || storage.stats.total > 0;
  return (
    <div className="drive-index-card">
      <div className="drive-index-card-head">
        <div className="drive-index-title">
          <HardDrive size={14} aria-hidden />
          <span>{storage.name}</span>
          {showAccount ? <span className="drive-index-account">账号 {storage.accountName}</span> : null}
        </div>
        <span className={`hub-badge ${badge.tone}`}>{badge.label}</span>
      </div>

      {!storage.eligible ? (
        <p className="panel-note">
          {storage.eligibility === "frozen"
            ? "该网盘已冻结（登录凭据失效或被移出），重新绑定/登录后才会参与索引扫描。"
            : "该 115 连接缺少可用凭据，重新登录绑定后才会参与索引扫描。"}
        </p>
      ) : null}

      {run ? (
        <div className="drive-index-metrics">
          <span>
            已扫描目录 <strong>{formatCount(run.scannedDirs)}</strong>
          </span>
          <span>
            已发现文件 <strong>{formatCount(run.scannedFiles)}</strong>
          </span>
          <span>
            API 调用 <strong>{formatCount(run.apiCalls)}</strong>
          </span>
          <span>
            待扫描目录 <strong>{formatCount(storage.pendingDirectories)}</strong>
          </span>
          {run.status === "running" ? (
            <span>
              本轮开始 <strong>{formatBeijing(run.startedAt)}</strong>
            </span>
          ) : null}
        </div>
      ) : (
        <p className="panel-note">
          {hasStats
            ? `实时索引已更新（${formatBeijing(storage.stats.lastSeenAt)}）；每日 ${formatBeijing(storage.nextScheduledAt).slice(11)}（北京时间）自动做全量一致性检查。`
            : `尚未同步过。每日 ${formatBeijing(storage.nextScheduledAt).slice(11)}（北京时间）后会自动开始首轮全量扫描。`}
        </p>
      )}

      {hasStats ? (
        <div className="drive-index-stats">
          <div className="drive-index-stat">
            <span className="drive-index-stat-label">文件</span>
            <span className="drive-index-stat-value">{formatCount(storage.stats.files)}</span>
          </div>
          <div className="drive-index-stat">
            <span className="drive-index-stat-label">目录</span>
            <span className="drive-index-stat-value">{formatCount(storage.stats.directories)}</span>
          </div>
          <div className="drive-index-stat">
            <span className="drive-index-stat-label">视频</span>
            <span className="drive-index-stat-value">{formatCount(storage.stats.videos)}</span>
          </div>
          <div className="drive-index-stat">
            <span className="drive-index-stat-label">字幕</span>
            <span className="drive-index-stat-value">{formatCount(storage.stats.subtitles)}</span>
          </div>
          <div className="drive-index-stat">
            <span className="drive-index-stat-label">缺失</span>
            <span className="drive-index-stat-value">{formatCount(storage.stats.missing)}</span>
          </div>
          <div className="drive-index-stat">
            <span className="drive-index-stat-label">占用</span>
            <span className="drive-index-stat-value">{formatBytes(storage.stats.presentSizeBytes)}</span>
          </div>
        </div>
      ) : null}

      <div className="drive-index-times">
        <span>
          <Clock size={12} aria-hidden /> 上次完成：<strong>{formatBeijing(storage.lastCompletedAt)}</strong>
        </span>
        <span>
          下次同步：<strong>{nextSyncText(storage)}</strong>
        </span>
      </div>

      {storage.error ? (
        <p className="drive-index-error" role="note">
          <TriangleAlert size={14} aria-hidden />
          <span>
            {pauseReasonLabel(storage.pauseReason)}
            {storage.backoffUntil ? `（${formatBeijing(storage.backoffUntil)} 自动重试）` : ""}：{storage.error}
          </span>
        </p>
      ) : null}
    </div>
  );
}

export function DriveIndexPanel({ overview, isOwner }: DriveIndexPanelProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [status, setStatus] = useState<Status | null>(null);
  const overall = overallBadge(overview);
  const showAccount = new Set(overview.storages.map((s) => s.accountId)).size > 1;

  // While a scan is running the background loop advances every ~1s per directory;
  // refresh the server-rendered overview periodically so progress is visible without
  // leaving the page. Cleaned up as soon as nothing is running.
  useEffect(() => {
    if (!overview.anyRunning) return;
    const timer = setInterval(() => {
      router.refresh();
    }, 5000);
    return () => clearInterval(timer);
  }, [overview.anyRunning, router]);

  const handleSync = () => {
    if (isPending || !isOwner) return;
    startTransition(async () => {
      const result = await runAction(
        () => runDriveIndexNowAction(),
        (message) => setStatus({ tone: "error", text: message }),
      );
      if (!result.ok) return;
      const value = result.value;
      if (value.ok) {
        setStatus({ tone: "ok", text: `✅ ${value.message}` });
      } else {
        setStatus({ tone: "error", text: `❌ ${value.message}` });
      }
      router.refresh();
    });
  };

  return (
    <div className="drive-index-panel">
      <div className="drive-index-head">
        <div className="drive-index-badges">
          <span className={`hub-badge ${overall.tone}`}>{overall.label}</span>
          <span className="panel-note">
            每日 {overview.scheduleTime}（北京时间）自动同步 · {overview.totals.eligibleStorages}/
            {overview.totals.storages} 个 115 网盘参与 · 只读列举元数据，不下载/改动文件
          </span>
        </div>
        {isOwner ? (
          <button type="button" className="primary-button" onClick={handleSync} disabled={isPending}>
            {isPending ? (
              <LoaderCircle size={14} className="spin" aria-hidden />
            ) : (
              <RefreshCw size={14} aria-hidden />
            )}
            {isPending ? "提交中…" : "立即同步"}
          </button>
        ) : (
          <span className="panel-note">仅站主可以立即同步</span>
        )}
      </div>

      {status ? (
        <p
          className={`drive-index-status ${status.tone === "error" ? "is-error" : "is-ok"}`}
          role="status"
        >
          {status.text}
        </p>
      ) : null}

      {overview.storages.length === 0 ? (
        <p className="panel-note">
          尚未连接 115 网盘。在「网盘连接」添加 115 并完成登录后，这里会显示全量索引的进度与统计。
        </p>
      ) : (
        <>
          {overview.anyRunning ? (
            <p className="panel-note">
              正在后台扫描（115 限频约 1 秒/目录，大网盘可能需要数小时）；本区域每 5 秒自动刷新进度，可离开页面。
            </p>
          ) : null}
          <div className="drive-index-cards">
            {overview.storages.map((storage) => (
              <StorageCard key={storage.storageId} storage={storage} showAccount={showAccount} />
            ))}
          </div>
          <div className="drive-index-total">
            <span>
              合计：文件 <strong>{formatCount(overview.totals.files)}</strong>
            </span>
            <span>
              目录 <strong>{formatCount(overview.totals.directories)}</strong>
            </span>
            <span>
              视频 <strong>{formatCount(overview.totals.videos)}</strong>
            </span>
            <span>
              字幕 <strong>{formatCount(overview.totals.subtitles)}</strong>
            </span>
            <span>
              缺失 <strong>{formatCount(overview.totals.missing)}</strong>
            </span>
            <span>
              占用 <strong>{formatBytes(overview.totals.presentSizeBytes)}</strong>
            </span>
          </div>
        </>
      )}
    </div>
  );
}
