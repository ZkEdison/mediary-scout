"use client";

import { useEffect, useState, useTransition } from "react";
import { CloudDownload, LoaderCircle, Search } from "lucide-react";
import {
  analyzeShareLinkAction,
  applyLibraryNamingAction,
  backfillShareLibraryAction,
  getLatestShareImportJobAction,
  getShareImportJobAction,
  previewLibraryNamingAction,
  startShareImportAction,
} from "../app/actions";
import type { ShareAnalysis, ShareImportJob } from "../lib/share-import";
import type { NormalizeLibraryResult } from "../lib/library-normalize";

function formatShareSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${index === 0 ? Math.round(value) : Math.round(value * 10) / 10} ${units[index]}`;
}

function statusLabel(status: string): string {
  if (status === "rapid") return "已秒传入库";
  if (status === "received") return "已转存入库";
  if (status === "error") return "失败";
  if (status === "skipped") return "跳过";
  return status;
}

export function ShareImportPanel() {
  const [url, setUrl] = useState("");
  const [password, setPassword] = useState("");
  const [analysis, setAnalysis] = useState<ShareAnalysis | null>(null);
  const [folderId, setFolderId] = useState("");
  const [title, setTitle] = useState("");
  const [year, setYear] = useState("2026");
  const [mediaType, setMediaType] = useState<"tv" | "movie" | "anime">("tv");
  const [seasonNumber, setSeasonNumber] = useState("1");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [job, setJob] = useState<ShareImportJob | null>(null);
  const [backfillMessage, setBackfillMessage] = useState("");
  const [normalizeMessage, setNormalizeMessage] = useState("");
  const [normalizePreview, setNormalizePreview] = useState<NormalizeLibraryResult | null>(null);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    let alive = true;
    void getLatestShareImportJobAction().then((latest) => {
      if (alive && latest) setJob(latest);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!job || job.status !== "running") return;
    const timer = setInterval(() => {
      void getShareImportJobAction(job.id).then((next) => {
        if (next) setJob(next);
      });
    }, 2000);
    return () => clearInterval(timer);
  }, [job]);

  const analyze = () => {
    setMessage(null);
    setAnalysis(null);
    setJob(null);
    startTransition(async () => {
      const result = await analyzeShareLinkAction(url, password);
      if (!result.ok || !result.analysis) {
        setMessage({ ok: false, text: result.message ?? "分析失败" });
        return;
      }
      setAnalysis(result.analysis);
      const first = result.analysis.versions[0];
      if (first) setFolderId(first.folderId);
      setTitle(result.analysis.shareName || "");
      setMessage({ ok: true, text: `已识别 ${result.analysis.versions.length} 个版本，请确认后入库。` });
    });
  };

  const start = () => {
    if (!analysis || !folderId || !title.trim()) return;
    setMessage(null);
    startTransition(async () => {
      const result = await startShareImportAction({
        analysisId: analysis.analysisId,
        folderId,
        title: title.trim(),
        year: Number(year) || null,
        mediaType,
        seasonNumber: mediaType === "movie" ? null : Number(seasonNumber) || 1,
        baseUrl: "",
      });
      if (!result.ok || !result.job) {
        setMessage({ ok: false, text: result.message ?? "启动失败" });
        return;
      }
      setJob(result.job);
      setMessage({ ok: true, text: "已开始转存并秒传到 115，页面会自动更新进度。" });
    });
  };

  const backfill = () => {
    setBackfillMessage("正在扫描 115 媒体库目录并补登记，请稍候…");
    startTransition(async () => {
      const result = await backfillShareLibraryAction();
      setBackfillMessage(result.message);
    });
  };

  const previewNaming = () => {
    setNormalizeMessage("正在生成 LitePan 命名预览，不会改动文件…");
    setNormalizePreview(null);
    startTransition(async () => {
      const result = await previewLibraryNamingAction();
      setNormalizePreview(result);
      setNormalizeMessage(
        `${result.message}${result.errors.length ? `；${result.errors.slice(0, 2).join("；")}` : ""}`,
      );
    });
  };

  const applyNaming = () => {
    setNormalizeMessage("正在按确认的计划整理 115 命名与字幕并同步 STRM，请稍候…");
    startTransition(async () => {
      const result = await applyLibraryNamingAction();
      setNormalizePreview(null);
      setNormalizeMessage(
        `${result.message}${result.errors.length ? `；${result.errors.slice(0, 2).join("；")}` : ""}`,
      );
    });
  };

  return (
    <div>
      <section className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-header">
          <div>
            <h2 className="panel-title">
              <CloudDownload size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
              粘贴分享链接
            </h2>
            <p className="panel-note">支持阿里云盘分享（转存 + 115 秒传）和 115 分享（直接转存）。</p>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input
            type="url"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="https://www.alipan.com/s/... 或 https://115.com/s/...?password=..."
            style={{ flex: 1, minWidth: 320, padding: "10px 12px", borderRadius: 8 }}
          />
          <input
            type="text"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="提取码（可选，已写在链接里可不填）"
            style={{ width: 220, padding: "10px 12px", borderRadius: 8 }}
          />
          <button type="button" className="primary-button" disabled={pending || !url.trim()} onClick={analyze}>
            {pending ? <LoaderCircle size={14} /> : <Search size={14} />}
            分析分享
          </button>
        </div>
        {message ? (
          <p className={`push-help ${message.ok ? "" : "tone-amber"}`} style={{ marginTop: 10 }}>
            {message.text}
          </p>
        ) : null}
        <div style={{ marginTop: 10, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <button type="button" className="secondary-button" disabled={pending} onClick={backfill}>
            从 115 补登记旧作品
          </button>
          <span className="panel-note" style={{ margin: 0 }}>扫描 115 中尚未进入媒体库的作品，并同步 STRM</span>
        </div>
        {backfillMessage ? <p className="push-help" style={{ marginTop: 8 }}>{backfillMessage}</p> : null}
        <div style={{ marginTop: 10, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <button type="button" className="secondary-button" disabled={pending} onClick={previewNaming}>
            预览 LitePan 整理
          </button>
          <span className="panel-note" style={{ margin: 0 }}>先生成计划，确认后才重命名 115 目录/视频/字幕</span>
        </div>
        {normalizeMessage ? <p className="push-help" style={{ marginTop: 8 }}>{normalizeMessage}</p> : null}
        {normalizePreview && normalizePreview.plan.length > 0 ? (
          <div style={{ marginTop: 10 }}>
            <div style={{ maxHeight: 260, overflow: "auto", border: "1px solid rgba(127,127,127,.22)", borderRadius: 8, padding: 10 }}>
              {normalizePreview.plan.slice(0, 60).map((item, index) => (
                <div key={`${item.fileId}-${index}`} className="panel-note" style={{ margin: "0 0 6px" }}>
                  <b>{item.kind === "video" ? "视频" : item.kind === "subtitle" ? "字幕" : "目录"}</b>
                  ：{item.from} → <span style={{ color: "var(--accent, #5b8cff)" }}>{item.to}</span>
                </div>
              ))}
              {normalizePreview.plan.length > 60 ? (
                <div className="panel-note" style={{ margin: 0 }}>仅展示前 60 项，共 {normalizePreview.plan.length} 项</div>
              ) : null}
            </div>
            {normalizePreview.skippedTitles.length > 0 ? (
              <p className="panel-note" style={{ marginTop: 6 }}>未匹配/跳过：{normalizePreview.skippedTitles.slice(0, 8).join("、")}</p>
            ) : null}
            <button type="button" className="primary-button" style={{ marginTop: 10 }} disabled={pending} onClick={applyNaming}>
              确认执行整理（{normalizePreview.plan.length} 项）
            </button>
          </div>
        ) : null}
      </section>

      {analysis ? (
        <section className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-header">
            <div>
              <h2 className="panel-title">确认入库信息</h2>
              <p className="panel-note">
                分享名称：{analysis.shareName || "—"}；请选择版本并填写媒体信息。
              </p>
            </div>
          </div>
          <div style={{ display: "grid", gap: 10 }}>
            {analysis.versions.map((version) => (
              <label
                key={version.folderId}
                style={{
                  display: "flex",
                  gap: 10,
                  alignItems: "flex-start",
                  padding: 10,
                  border: `1px solid ${folderId === version.folderId ? "var(--accent, #5b8cff)" : "rgba(127,127,127,.25)"}`,
                  borderRadius: 8,
                  cursor: "pointer",
                }}
              >
                <input
                  type="radio"
                  name="share-version"
                  checked={folderId === version.folderId}
                  onChange={() => setFolderId(version.folderId)}
                  style={{ marginTop: 3 }}
                />
                <span>
                  <b>{version.name}</b>
                  <span className="panel-note" style={{ display: "block", margin: 0 }}>
                    {version.fileCount} 个文件 · {formatShareSize(version.totalBytes)}
                  </span>
                </span>
              </label>
            ))}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(160px,1fr))", gap: 10, marginTop: 14 }}>
            <label>
              <span className="panel-note">媒体标题</span>
              <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="例如 新聊斋" style={{ width: "100%", padding: "8px 10px", borderRadius: 8 }} />
            </label>
            <label>
              <span className="panel-note">年份</span>
              <input value={year} onChange={(event) => setYear(event.target.value)} inputMode="numeric" style={{ width: "100%", padding: "8px 10px", borderRadius: 8 }} />
            </label>
            <label>
              <span className="panel-note">类型</span>
              <select value={mediaType} onChange={(event) => setMediaType(event.target.value as "tv" | "movie" | "anime")} style={{ width: "100%", padding: "8px 10px", borderRadius: 8 }}>
                <option value="tv">剧集</option>
                <option value="anime">动漫</option>
                <option value="movie">电影</option>
              </select>
            </label>
            {mediaType !== "movie" ? (
              <label>
                <span className="panel-note">季号</span>
                <input value={seasonNumber} onChange={(event) => setSeasonNumber(event.target.value)} inputMode="numeric" style={{ width: "100%", padding: "8px 10px", borderRadius: 8 }} />
              </label>
            ) : null}
          </div>
          <div style={{ marginTop: 14 }}>
            <button type="button" className="primary-button" disabled={pending || !folderId || !title.trim()} onClick={start}>
              {pending ? <LoaderCircle size={14} /> : <CloudDownload size={14} />}
              确认并开始转存入库
            </button>
            <p className="panel-note" style={{ marginTop: 8 }}>
              将转存到你的阿里云盘 → 读取 SHA1 → 115 秒传到 115 媒体库对应目录 → 生成 STRM。
            </p>
          </div>
        </section>
      ) : null}

      {job ? (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">入库进度：{job.stage}</h2>
              <p className="panel-note">{job.message}</p>
            </div>
          </div>
          <p className="panel-note">
            已完成 {job.done}/{job.total}
            {job.strmCount != null ? `，媒体库 STRM 共 ${job.strmCount} 个（已同步）` : ""}
          </p>
          {job.libraryMessage ? (
            <p className={`push-help ${job.libraryMessage.includes("失败") ? "tone-amber" : ""}`}>
              {job.libraryMessage}
            </p>
          ) : null}
          <div style={{ display: "grid", gap: 6, marginTop: 8 }}>
            {job.results.map((item, index) => (
              <div key={`${item.name}-${index}`} style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid rgba(127,127,127,.2)" }}>
                <b>{item.name}</b>
                <span className={`push-help ${item.status === "error" ? "tone-amber" : ""}`} style={{ marginLeft: 8 }}>
                  {statusLabel(item.status)}
                  {item.error ? `：${item.error}` : ""}
                </span>
                {item.strm ? <div className="panel-note" style={{ margin: 0 }}>STRM：{item.strm}</div> : null}
                {item.aliyunCleanup === "removed" ? <div className="panel-note" style={{ margin: 0 }}>阿里云盘中转副本已清理</div> : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
