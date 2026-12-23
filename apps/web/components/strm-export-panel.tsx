"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  LoaderCircle,
  RefreshCw,
  TriangleAlert,
} from "lucide-react";
import type { StrmExportSummary } from "@media-track/workflow";
import { exportStrmAction, regenerateStrmTokenAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";

export interface StrmExportPanelProps {
  /** Container-side output directory (shown to the user so they can mount it). */
  outputDir: string;
  /** Public origin players will use to reach this instance. */
  baseUrl: string;
  initialToken: string;
  isOwner: boolean;
  initialLastExport: StrmExportSummary | null;
  library: {
    movies: number;
    series: number;
    episodes: number;
  };
}

type Status = { tone: "ok" | "error" | "info"; text: string };

function isLoopbackBaseUrl(baseUrl: string): boolean {
  return /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(baseUrl.trim());
}

function formatUtc(iso: string): string {
  const normalized = iso.replace("T", " ").slice(0, 19);
  return `${normalized} UTC`;
}

export function StrmExportPanel({
  outputDir,
  baseUrl,
  initialToken,
  isOwner,
  initialLastExport,
  library,
}: StrmExportPanelProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [token, setToken] = useState(initialToken);
  const [lastExport, setLastExport] = useState<StrmExportSummary | null>(initialLastExport);
  const [showToken, setShowToken] = useState(false);
  const [copiedField, setCopiedField] = useState<"dir" | "base" | "token" | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [isResetting, setIsResetting] = useState(false);

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    setToken(initialToken);
  }, [initialToken]);

  useEffect(() => {
    setLastExport(initialLastExport);
  }, [initialLastExport]);

  const copyText = useCallback(async (field: "dir" | "base" | "token", value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedField((prev) => (prev === field ? null : prev));
      }, 2000);
    } catch {
      setStatus({ tone: "error", text: "无法访问剪贴板，请手动选择复制。" });
    }
  }, []);

  const handleExport = () => {
    if (isPending || !isOwner) return;
    startTransition(async () => {
      const result = await runAction(
        () => exportStrmAction(),
        (message) => setStatus({ tone: "error", text: message }),
      );
      if (!result.ok) return;
      const value = result.value;
      if (value.ok) {
        if (value.summary) setLastExport(value.summary);
        setStatus({ tone: "ok", text: `✅ ${value.message}` });
        router.refresh();
      } else {
        setStatus({ tone: "error", text: `❌ ${value.message}` });
      }
    });
  };

  const handleResetToken = () => {
    if (isPending || isResetting || !isOwner) return;
    if (
      typeof window !== "undefined" &&
      !window.confirm(
        "重置后，所有已生成 .strm 文件里的播放地址会立即失效（需要重新生成 STRM）。确定重置 Token？",
      )
    ) {
      return;
    }
    setIsResetting(true);
    startTransition(async () => {
      try {
        const result = await runAction(
          () => regenerateStrmTokenAction(),
          (message) => setStatus({ tone: "error", text: message }),
        );
        if (!result.ok) return;
        if (result.value.ok && result.value.token) {
          setToken(result.value.token);
          setShowToken(true);
          setStatus({ tone: "ok", text: "✅ 已重置 STRM Token，请重新生成 STRM + 字幕使新地址生效。" });
          router.refresh();
        } else {
          setStatus({ tone: "error", text: `❌ ${result.value.message ?? "重置失败"}` });
        }
      } finally {
        setIsResetting(false);
      }
    });
  };

  const maskedToken = token ? `${token.slice(0, 6)}${"•".repeat(16)}${token.slice(-4)}` : "";
  const loopback = isLoopbackBaseUrl(baseUrl);
  const pending = isPending || isResetting;

  return (
    <div className="strm-panel">
      <div className="strm-head">
        <div className="strm-badges">
          <span className={`hub-badge ${lastExport ? "tone-green" : "tone-muted"}`}>
            {lastExport ? "已生成过" : "尚未生成"}
          </span>
          <span className="panel-note">
            当前库：{library.movies} 部电影 · {library.series} 部剧集（{library.episodes} 集已获得）
          </span>
        </div>
        {isOwner ? (
          <button
            type="button"
            className="primary-button"
            onClick={handleExport}
            disabled={pending}
          >
            {isPending ? (
              <LoaderCircle size={14} className="spin" aria-hidden />
            ) : (
              <RefreshCw size={14} aria-hidden />
            )}
            {isPending ? "生成中…" : "生成 / 更新 STRM + 字幕"}
          </button>
        ) : (
          <span className="panel-note">仅站主可以生成 / 重置 STRM 导出</span>
        )}
      </div>

      {lastExport ? (
        <p className="panel-note strm-last-export">
          上次导出：{formatUtc(lastExport.exportedAt)} · {lastExport.strmCount} 个 STRM ·{" "}
          {lastExport.subtitleCount} 个字幕 · 跳过 {lastExport.skippedCount} 项
        </p>
      ) : (
        <p className="panel-note">
          尚未生成过 STRM。点击上方按钮，会为当前账号已获得的电影/剧集生成 .strm
          播放文件和同目录字幕（跳过未获得或缺少可用文件的条目）。
        </p>
      )}

      <div className="strm-fields">
        <div className="strm-row">
          <label className="push-label">输出目录（容器内路径）</label>
          <div className="strm-copy-line">
            <code className="strm-code">{outputDir}</code>
            <button
              type="button"
              className="secondary-button"
              onClick={() => copyText("dir", outputDir)}
            >
              {copiedField === "dir" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
              {copiedField === "dir" ? "已复制" : "复制"}
            </button>
          </div>
          <span className="panel-note">
            这是应用容器内的路径。请把该目录（或它在宿主机上的挂载源）挂载到飞牛影视 / 播放器可访问的媒体目录，
            并让容器对它有写权限；默认目录为 <code>MEDIA_TRACK_DATA_DIR/strm</code>，也可用{" "}
            <code>MEDIA_TRACK_STRM_DIR</code> 覆盖。
          </span>
        </div>

        <div className="strm-row">
          <label className="push-label">播放地址（写入 .strm 的站点 Origin）</label>
          <div className="strm-copy-line">
            <code className="strm-code">{baseUrl}</code>
            <button
              type="button"
              className="secondary-button"
              onClick={() => copyText("base", baseUrl)}
            >
              {copiedField === "base" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
              {copiedField === "base" ? "已复制" : "复制"}
            </button>
          </div>
          <span className="panel-note">
            播放器会访问 <code>{baseUrl}/api/strm/stream/…</code> 拉取影片。优先使用环境变量{" "}
            <code>MEDIA_TRACK_PUBLIC_BASE_URL</code>，未设置时取当前访问地址。
          </span>
          {loopback ? (
            <p className="strm-warning">
              <TriangleAlert size={14} aria-hidden />
              <span>
                当前播放地址是本机回环地址（{baseUrl}），NAS / 电视上的播放器无法访问。请在 docker-compose
                中设置 <code>MEDIA_TRACK_PUBLIC_BASE_URL</code> 为播放器可访问的站点地址（例如{" "}
            <code>http://192.168.1.10:3000</code>），重启后再重新生成 STRM。
              </span>
            </p>
          ) : null}
        </div>

        <div className="strm-row">
          <label className="push-label">
            <KeyRound size={13} aria-hidden style={{ verticalAlign: "-2px", marginRight: 6 }} />
            STRM 访问 Token（已写入播放地址，请勿公开分享）
          </label>
          <div className="strm-copy-line">
            <code className="strm-code">{token ? (showToken ? token : maskedToken) : "（仅站主可管理）"}</code>
            <button
              type="button"
              className="secondary-button"
              onClick={() => setShowToken((v) => !v)}
              aria-label={showToken ? "隐藏 Token" : "显示 Token"}
              disabled={!token}
            >
              {showToken ? <EyeOff size={13} aria-hidden /> : <Eye size={13} aria-hidden />}
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => copyText("token", token)}
              disabled={!token}
            >
              {copiedField === "token" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
              {copiedField === "token" ? "已复制" : "复制"}
            </button>
            {isOwner ? (
              <button
                type="button"
                className="secondary-button"
                onClick={handleResetToken}
                disabled={pending}
                title="重置 Token（旧 STRM 里的播放地址立即失效）"
              >
                <RefreshCw size={13} aria-hidden />
                重置 Token
              </button>
            ) : null}
          </div>
          <span className="panel-note">
            Token 按账号保存；重置后旧 STRM 文件里的地址会立即失效，需要重新生成。播放端点不要求网页登录
            Cookie，只校验该 Token。
          </span>
        </div>

        <div className="strm-tips">
          <p>
            <strong>飞牛影视 / 播放器接入：</strong>
            把上方输出目录挂载给飞牛影视可访问的媒体库路径（docker-compose 里把宿主机媒体目录映射进容器），
            在飞牛影视中添加该目录并扫描即可看到 <code>Movies/</code>、<code>TV/</code>、
            <code>Anime/</code> 下的 .strm 与同目录字幕。
          </p>
          <p>
            <strong>播放链路：</strong>
            播放器打开 <code>.strm</code> 里的 URL → 本应用校验 Token → 向网盘换取新鲜直链 → 返回{" "}
            <strong>302</strong> 让播放器直连 CDN（115 等可直接 302 的网盘零服务器流量）。夸克 / UC
            等必须代理的网盘暂不支持，播放路由会返回 502 提示；导出时优先选择 115 的文件。
          </p>
          <p>
            <strong>字幕：</strong>
            已保存在本地字幕库中的字幕会复制到 .strm 同目录，命名为{" "}
            <code>&lt;剧集名&gt;.&lt;语言&gt;.&lt;扩展名&gt;</code>（重名自动加序号）。没有本地字幕的条目不生成字幕文件。
          </p>
        </div>
      </div>

      {status ? (
        <p
          className={`strm-status ${status.tone === "error" ? "is-error" : status.tone === "ok" ? "is-ok" : ""}`}
          role="status"
        >
          {status.text}
        </p>
      ) : null}
    </div>
  );
}
