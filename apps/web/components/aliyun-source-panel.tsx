"use client";

import { useEffect, useState, useTransition } from "react";
import { Cloud, LoaderCircle, QrCode, RefreshCw, Unplug } from "lucide-react";
import type { AliyunFileItem, AliyunSourceSummary } from "../lib/aliyun-source";
import {
  disconnectAliyunSourceAction,
  pollAliyunQrLoginAction,
  startAliyunQrLoginAction,
  testAliyunSourceAction,
} from "../app/actions";
import { useRouter } from "../lib/use-router";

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

function formatTime(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("zh-CN", { hour12: false });
}

export function AliyunSourcePanel({ summary }: { summary: AliyunSourceSummary }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [qr, setQr] = useState<{ dataUrl: string; expiresAt: number } | null>(null);
  const [qrStatus, setQrStatus] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [files, setFiles] = useState<AliyunFileItem[] | null>(null);

  useEffect(() => {
    if (!qr) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      try {
        const result = await pollAliyunQrLoginAction();
        if (stopped) return;
        if (result.status === "new") {
          setQrStatus("等待扫码…");
        } else if (result.status === "scanned") {
          setQrStatus("已扫码，请在手机阿里云盘里确认登录");
        } else if (result.status === "connected") {
          setQr(null);
          setQrStatus("");
          setMessage({ ok: true, text: "阿里云盘连接成功。" });
          router.refresh();
          return;
        } else if (result.status === "expired") {
          setQr(null);
          setQrStatus("");
          setMessage({ ok: false, text: "二维码已过期，请重新生成。" });
          return;
        } else if (result.status === "error") {
          setQr(null);
          setQrStatus("");
          setMessage({ ok: false, text: result.message });
          return;
        }
      } catch (error) {
        if (stopped) return;
        setQr(null);
        setQrStatus("");
        setMessage({ ok: false, text: error instanceof Error ? error.message : String(error) });
        return;
      }
      if (!stopped) timer = setTimeout(() => { void poll(); }, 2500);
    };

    setQrStatus("等待扫码…");
    timer = setTimeout(() => { void poll(); }, 1200);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [qr, router]);

  const start = () => {
    setMessage(null);
    setFiles(null);
    startTransition(async () => {
      const result = await startAliyunQrLoginAction();
      if (!result.ok || !result.qrDataUrl || !result.expiresAt) {
        setMessage({ ok: false, text: result.message ?? "二维码生成失败" });
        return;
      }
      setQr({ dataUrl: result.qrDataUrl, expiresAt: result.expiresAt });
      setQrStatus("等待扫码…");
    });
  };

  const test = () => {
    setMessage(null);
    startTransition(async () => {
      const result = await testAliyunSourceAction();
      setMessage({ ok: result.ok, text: result.message });
      if (result.ok) {
        setFiles(result.items ?? []);
        if (result.summary) router.refresh();
      }
    });
  };

  const disconnect = () => {
    setMessage(null);
    setFiles(null);
    startTransition(async () => {
      const result = await disconnectAliyunSourceAction();
      setMessage({ ok: result.ok, text: result.message });
      if (result.ok) router.refresh();
    });
  };

  return (
    <section className="panel" style={{ maxWidth: 720, marginTop: 24 }}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            <Cloud size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
            阿里云盘来源
          </h2>
          <p className="panel-note">
            用于跨盘秒传：扫码连接后读取自有阿里云盘文件的 SHA1，后续作为秒传到 115 的来源。
          </p>
        </div>
      </div>

      {summary.connected ? (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
          <span className="push-help" style={{ margin: 0 }}>
            <b>已连接：</b>
            {summary.displayName || "阿里云盘账号"}
            {summary.connectedAt ? `（${formatTime(summary.connectedAt)}）` : ""}
          </span>
          <button type="button" className="ghost-button" disabled={pending} onClick={test}>
            {pending ? <LoaderCircle size={14} /> : <RefreshCw size={14} />}
            测试读取文件与 SHA1
          </button>
          <button type="button" className="ghost-button danger" disabled={pending} onClick={disconnect}>
            <Unplug size={14} />
            断开
          </button>
        </div>
      ) : (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
          <button type="button" className="primary-button" disabled={pending} onClick={start}>
            {pending ? <LoaderCircle size={14} /> : <QrCode size={14} />}
            {qr ? "重新生成二维码" : "扫码登录阿里云盘"}
          </button>
          <span className="panel-note" style={{ margin: 0 }}>
            使用手机阿里云盘 App 扫码；连接后只保存 refresh token，不会显示给浏览器。
          </span>
        </div>
      )}

      {qr ? (
        <div style={{ marginTop: 16, display: "flex", gap: 16, alignItems: "flex-start", flexWrap: "wrap" }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={qr.dataUrl}
            alt="阿里云盘登录二维码"
            width={260}
            height={260}
            style={{ background: "#fff", padding: 8, borderRadius: 12, border: "1px solid rgba(127,127,127,.25)" }}
          />
          <div style={{ minWidth: 220, flex: 1 }}>
            <p style={{ marginTop: 0, fontWeight: 600 }}>{qrStatus}</p>
            <p className="panel-note">
              用阿里云盘 App 扫描左侧二维码并确认登录。二维码约 5 分钟内有效，确认后本页会自动变为已连接。
            </p>
            <p className="panel-note">如果二维码无法显示，请刷新页面后重试。</p>
          </div>
        </div>
      ) : null}

      {message ? (
        <p className={`push-help ${message.ok ? "" : "tone-amber"}`} style={{ marginTop: 12 }}>
          {message.text}
        </p>
      ) : null}

      {files ? (
        <div style={{ marginTop: 16 }}>
          <p className="panel-note" style={{ marginBottom: 6 }}>
            根目录前 20 项（用于验证连接与哈希读取）：
          </p>
          <div style={{ overflowX: "auto", border: "1px solid rgba(127,127,127,.2)", borderRadius: 10 }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
              <thead>
                <tr>
                  <th style={{ textAlign: "left", padding: "8px 10px" }}>名称</th>
                  <th style={{ textAlign: "right", padding: "8px 10px" }}>大小</th>
                  <th style={{ textAlign: "left", padding: "8px 10px" }}>SHA1</th>
                </tr>
              </thead>
              <tbody>
                {files.map((file) => (
                  <tr key={file.fileId} style={{ borderTop: "1px solid rgba(127,127,127,.15)" }}>
                    <td style={{ padding: "8px 10px", wordBreak: "break-all" }}>
                      {file.isDir ? "📁 " : "📄 "}
                      {file.name}
                    </td>
                    <td style={{ padding: "8px 10px", textAlign: "right", whiteSpace: "nowrap" }}>
                      {file.isDir ? "—" : formatBytes(file.size)}
                    </td>
                    <td style={{ padding: "8px 10px", wordBreak: "break-all", fontFamily: "monospace", fontSize: 11 }}>
                      {file.isDir ? "—" : file.sha1 || "未返回 SHA1"}
                    </td>
                  </tr>
                ))}
                {files.length === 0 ? (
                  <tr>
                    <td colSpan={3} style={{ padding: "12px 10px" }} className="panel-note">
                      根目录为空。
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
          <p className="panel-note" style={{ marginTop: 8 }}>
            当前阶段只接入“扫码连接 + 读取自有盘 SHA1”；分享转存和 115 秒传会在下一步接入。
          </p>
        </div>
      ) : null}
    </section>
  );
}
