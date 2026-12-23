import { createHash } from "node:crypto";
import {
  Pan115CookieClient,
  deleteAliyunFile,
  getAliyunDownloadUrl,
  getAliyunShareInfo,
  getAliyunShareToken,
  listAliyunFiles,
  listAliyunShareFiles,
  rapidUploadPan115ByHash,
  refreshConfiguredMediaServers,
  saveAliyunShareFile,
  trashAliyunFile,
  type AliyunFileItem,
  type MediaType,
} from "@media-track/workflow";
import { getAliyunAccess } from "./aliyun-source";
import { normalizeLibraryNaming } from "./library-normalize";
import { landImportedSubtitles, registerShareImportInLibrary } from "./share-import-library";
import { runStrmExport } from "./strm-export";
import { getAccountScopedSettings, getWorkflowRepository } from "./workflow-runtime";

export interface ShareVersion {
  folderId: string;
  name: string;
  fileCount: number;
  totalBytes: number;
  files: AliyunFileItem[];
}

export interface ShareAnalysis {
  analysisId: string;
  provider: "aliyun" | "pan115";
  shareId: string;
  shareName: string;
  versions: ShareVersion[];
}

export interface ShareImportFileResult {
  name: string;
  size: number;
  status: "rapid" | "received" | "error" | "skipped";
  pickcode?: string | null;
  strm?: string | null;
  fileId?: string | null;
  aliyunCleanup?: "removed" | "failed" | "kept";
  error?: string;
}

export interface ShareImportJob {
  id: string;
  status: "running" | "done" | "error";
  stage: string;
  total: number;
  done: number;
  results: ShareImportFileResult[];
  strmFiles: string[];
  strmCount?: number | undefined;
  message: string;
  libraryMessage?: string;
  startedAt: string;
  finishedAt?: string;
}

interface PendingAnalysis {
  provider: "aliyun" | "pan115";
  shareId: string;
  shareToken: string;
  shareCode?: string;
  receiveCode?: string;
  shareName?: string;
  versions: ShareVersion[];
}

const globalShare = globalThis as unknown as {
  __shareAnalyses?: Map<string, PendingAnalysis>;
  __shareImportJobs?: Map<string, ShareImportJob>;
};
const analyses = (): Map<string, PendingAnalysis> => (globalShare.__shareAnalyses ??= new Map());
const jobs = (): Map<string, ShareImportJob> => (globalShare.__shareImportJobs ??= new Map());
const SHARE_IMPORT_JOBS_KEY = "share_import_jobs";
const SHARE_IMPORT_LATEST_KEY = "share_import_latest_job";

export async function saveShareImportJob(accountId: string, job: ShareImportJob): Promise<void> {
  const repository = getWorkflowRepository();
  // The latest job is stored on its own key. A single large job is much more
  // reliable than rewriting the whole 10-job history on every progress tick.
  await repository.setAccountSetting(accountId, SHARE_IMPORT_LATEST_KEY, JSON.stringify(job));
  let list: ShareImportJob[] = [];
  try {
    const raw = await repository.getAccountSetting(accountId, SHARE_IMPORT_JOBS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) list = parsed as ShareImportJob[];
  } catch {
    list = [];
  }
  try {
    const next = [job, ...list.filter((item) => item.id !== job.id)].slice(0, 10);
    await repository.setAccountSetting(accountId, SHARE_IMPORT_JOBS_KEY, JSON.stringify(next));
  } catch (error) {
    console.warn(`[share-import] history save failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const PAN115_SHARE_UA = "Mozilla/5.0 115disk/36.0.1 115Browser/36.0.1 115wangpan_android/36.0.1";

function parsePan115ShareUrl(url: string, passwordOverride?: string): { shareCode: string; receiveCode: string } | null {
  const match = /(?:https?:\/\/)?(?:www\.)?(?:115|115cdn)\.com\/s\/([A-Za-z0-9]+)/i.exec(url.trim());
  if (!match) return null;
  let receiveCode = "";
  try {
    const parsed = new URL(url.trim().startsWith("http") ? url.trim() : `https://${url.trim()}`);
    receiveCode = parsed.searchParams.get("password") ?? parsed.searchParams.get("pwd") ?? passwordOverride?.trim() ?? "";
  } catch {
    // URL without a query string (public share).
  }
  return { shareCode: match[1]!, receiveCode };
}

async function getPan115Cookie(accountId: string): Promise<string> {
  const storages = await getWorkflowRepository().listConnectedStorages(accountId);
  const storage = storages.find((item) => item.provider === "pan115" && item.status === "active");
  const payload = storage?.payload as { cookie?: unknown } | null;
  const cookie = typeof payload?.cookie === "string" ? payload.cookie.trim() : "";
  if (!cookie) throw new Error("没有可用的 115 连接，请先在设置里连接 115。");
  return cookie;
}

async function getPan115ShareSnap(
  cookie: string,
  shareCode: string,
  receiveCode: string,
): Promise<{
  title: string;
  fileCount: number;
  totalBytes: number;
  items: Array<{ fid: string; name: string; size: number }>;
}> {
  const query = new URLSearchParams({
    share_code: shareCode,
    receive_code: receiveCode,
    cid: "0",
    limit: "100",
    offset: "0",
    format: "json",
    asc: "0",
  });
  const response = await fetch(`https://115cdn.com/webapi/share/snap?${query.toString()}`, {
    headers: {
      Cookie: cookie,
      "User-Agent": PAN115_SHARE_UA,
      Accept: "application/json, text/plain, */*",
      Referer: `https://115cdn.com/s/${shareCode}?password=${receiveCode}&`,
    },
  });
  const json = (await response.json().catch(() => null)) as
    | { state?: boolean; error?: string; message?: string; data?: Record<string, unknown> }
    | null;
  if (!response.ok || !json || json.state === false) {
    throw new Error(`115 分享解析失败：${json?.error ?? json?.message ?? `HTTP ${response.status}`}`);
  }
  const data = json.data ?? {};
  const info = (data["shareinfo"] ?? {}) as Record<string, unknown>;
  const forbidReason = String(info["forbid_reason"] ?? "").trim();
  if (forbidReason) throw new Error(`115 分享不可用：${forbidReason}`);
  const shareState = Number(info["share_state"]);
  if (Number.isFinite(shareState) && shareState === 7) throw new Error("115 分享不可用：链接已过期");
  const list = Array.isArray(data["list"]) ? data["list"] : [];
  const items = list
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      fid: String(item["fid"] ?? ""),
      name: String(item["n"] ?? ""),
      size: Number(item["s"]) || 0,
    }))
    .filter((item) => item.fid && item.name);
  return {
    title: String(info["share_title"] ?? "").trim(),
    fileCount: Number(info["file_count"]) || items.length,
    totalBytes: Number(info["file_size"]) || items.reduce((sum, item) => sum + item.size, 0),
    items,
  };
}

function id(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

async function withRetry<T>(fn: () => Promise<T>, attempts = 4, baseDelayMs = 2500): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, baseDelayMs * (attempt + 1)));
      }
    }
  }
  throw lastError;
}

/** STRM is a projection of the tracked library, never a separate source of
 *  truth. After any library change, rebuild it through the same exporter the
 *  Settings page uses, so adding/removing a title keeps both sides in sync. */
async function syncStrmWithLibrary(accountId: string, baseUrl: string): Promise<{ message: string; count?: number | undefined }> {
  // One post-processing pass for every source: LitePan names + 115 sidecar
  // subtitles → local subtitle store, then rebuild STRM from the library.
  try {
    await normalizeLibraryNaming(accountId);
  } catch (error) {
    console.warn(`[share-import] library normalization skipped: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await runStrmExport({ repository: getWorkflowRepository(), accountId, baseUrl });
    if (result.ok) return { message: result.message, count: result.summary?.strmCount };
    if (!result.message.includes("正在进行") || attempt === 2) {
      return { message: `STRM 同步失败：${result.message}` };
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return { message: "STRM 同步失败" };
}

async function refreshMediaServerAfterImport(
  accountId: string,
  input: StartShareImportInput,
  landingDir: string,
  job: ShareImportJob,
): Promise<void> {
  const landed = job.results.filter((item) => item.status === "rapid" || item.status === "received" || item.fileId);
  if (landed.length === 0) return;
  try {
    await refreshConfiguredMediaServers({
      repository: getAccountScopedSettings(accountId),
      items: [
        {
          titleName: input.title,
          mediaType: input.mediaType,
          ...(input.year ? { year: input.year } : {}),
          ...(input.seasonNumber ? { seasonLabel: `Season ${String(input.seasonNumber).padStart(2, "0")}` } : {}),
          landingDir,
          newlyObtained: landed.map((item) => item.name),
        },
      ],
      delayMs: 0,
    });
  } catch {
    // Media-server refresh is best-effort; files and STRM are already in sync.
  }
}

function cleanTitleFolder(title: string, year: number | null): string {
  const safe = title.trim().replace(/[\\/:*?"<>|]/g, "_").slice(0, 100) || "Untitled";
  return year && year > 1900 ? `${safe} (${year})` : safe;
}

/** Normalize `name(1).mp4` / `name (2).mp4` to `name.mp4` so a retried import
 *  can recognize an episode that 115 auto-renamed on a previous attempt. */
function normalizeMediaName(name: string): string {
  return name.replace(/\s*\(\d+\)(\.[^.]+)$/i, "$1").trim().toLowerCase();
}

function bytesToText(bytes: number): string {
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

/** Parse an Aliyun/115 share link and summarize its versions for confirmation. */
export async function analyzeShareLink(url: string, accountId?: string, passwordOverride?: string): Promise<ShareAnalysis> {
  const pan115 = parsePan115ShareUrl(url, passwordOverride);
  if (pan115) {
    if (!accountId) throw new Error("缺少账号信息，无法解析 115 分享。");
    const cookie = await getPan115Cookie(accountId);
    const snap = await getPan115ShareSnap(cookie, pan115.shareCode, pan115.receiveCode);
    const files: AliyunFileItem[] = snap.items.map((item) => ({
      fileId: item.fid,
      name: item.name,
      isDir: false,
      size: item.size,
      sha1: null,
      updatedAt: null,
    }));
    const version: ShareVersion = {
      folderId: "root",
      name: snap.title || "115 分享",
      fileCount: snap.fileCount || files.length,
      totalBytes: snap.totalBytes,
      files,
    };
    const analysisId = id("share");
    analyses().set(analysisId, {
      provider: "pan115",
      shareId: pan115.shareCode,
      shareToken: "",
      shareCode: pan115.shareCode,
      receiveCode: pan115.receiveCode,
      ...(snap.title ? { shareName: snap.title } : {}),
      versions: [version],
    });
    return {
      analysisId,
      provider: "pan115",
      shareId: pan115.shareCode,
      shareName: snap.title || "115 分享",
      versions: [version],
    };
  }
  const shareId = /(?:alipan|aliyundrive)\.com\/s\/([A-Za-z0-9]+)/i.exec(url)?.[1];
  if (!shareId) throw new Error("目前支持阿里云盘分享（alipan.com/s/...）和 115 分享（115.com/s/...）。");
  const info = await getAliyunShareInfo(shareId);
  const token = await getAliyunShareToken(shareId);
  // Shares often wrap the real version folders one level deeper:
  //   root → "X）..." wrapper → "Season 1（DoVi）" → episode files
  // Walk until we find folders that actually contain files, and present those
  // as selectable versions.
  const versions: ShareVersion[] = [];
  const walk = async (parentFileId: string, displayName: string, depth: number): Promise<void> => {
    const page = await listAliyunShareFiles({
      shareId,
      shareToken: token.shareToken,
      parentFileId,
    });
    const files = page.items.filter((item) => !item.isDir);
    const folders = page.items.filter((item) => item.isDir);
    if (files.length > 0) {
      versions.push({
        folderId: parentFileId,
        name: displayName,
        fileCount: files.length,
        totalBytes: files.reduce((sum, file) => sum + file.size, 0),
        files,
      });
    }
    if (depth >= 3) return;
    for (const folder of folders) {
      await walk(folder.fileId, folder.name, depth + 1);
    }
  };
  await walk("root", info.shareName || "分享根目录", 0);
  if (versions.length === 0) throw new Error("分享里没有找到可转存的文件。");
  const analysisId = id("share");
  analyses().set(analysisId, {
    provider: "aliyun",
    shareId,
    shareToken: token.shareToken,
    ...(info.shareName ? { shareName: info.shareName } : {}),
    versions,
  });
  return {
    analysisId,
    provider: "aliyun",
    shareId,
    shareName: info.shareName,
    versions,
  };
}

export async function getShareImportJob(accountId: string, jobId: string): Promise<ShareImportJob | null> {
  const inMemory = jobs().get(jobId);
  if (inMemory) return inMemory;
  try {
    const latestRaw = await getWorkflowRepository().getAccountSetting(accountId, SHARE_IMPORT_LATEST_KEY);
    if (latestRaw) {
      const latest = JSON.parse(latestRaw) as ShareImportJob;
      if (latest.id === jobId) return latest;
    }
    const raw = await getWorkflowRepository().getAccountSetting(accountId, SHARE_IMPORT_JOBS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) return (parsed as ShareImportJob[]).find((item) => item.id === jobId) ?? null;
  } catch {
    // ignore corrupt persisted history
  }
  return null;
}

export async function getLatestShareImportJob(accountId: string): Promise<ShareImportJob | null> {
  try {
    const latestRaw = await getWorkflowRepository().getAccountSetting(accountId, SHARE_IMPORT_LATEST_KEY);
    if (latestRaw) return JSON.parse(latestRaw) as ShareImportJob;
    const raw = await getWorkflowRepository().getAccountSetting(accountId, SHARE_IMPORT_JOBS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed) && parsed.length > 0) return parsed[0] as ShareImportJob;
  } catch {
    // ignore corrupt persisted history
  }
  return null;
}

export interface StartShareImportInput {
  analysisId: string;
  folderId: string;
  title: string;
  year: number | null;
  mediaType: MediaType;
  seasonNumber: number | null;
  baseUrl: string;
}

export function startShareImport(accountId: string, input: StartShareImportInput): ShareImportJob {
  const pending = analyses().get(input.analysisId);
  if (!pending) throw new Error("分享分析结果已过期，请重新分析链接。");
  const version = pending.versions.find((item) => item.folderId === input.folderId);
  if (!version) throw new Error("所选版本不存在，请重新分析。");
  const job: ShareImportJob = {
    id: id("import"),
    status: "running",
    stage: "准备转存",
    total: version.files.length || version.fileCount || 1,
    done: 0,
    results: [],
    strmFiles: [],
    message: "任务已启动",
    startedAt: new Date().toISOString(),
  };
  jobs().set(job.id, job);
  void saveShareImportJob(accountId, job).catch(() => undefined);
  void runShareImport(job, accountId, pending, version, input).catch((error) => {
    job.status = "error";
    job.stage = "失败";
    job.message = error instanceof Error ? error.message : String(error);
    job.finishedAt = new Date().toISOString();
    void saveShareImportJob(accountId, job).catch(() => undefined);
  });
  return job;
}

async function ensureFolder(client: Pan115CookieClient, parentId: string, name: string): Promise<string> {
  const items = await client.listItems({ directoryId: parentId });
  const found = items.find((item) => item.name === name || item.n === name);
  const foundId = found?.cid ?? found?.id ?? found?.fid ?? found?.file_id;
  if (foundId) return String(foundId);
  return client.createFolder({ name, parentId });
}

async function listPan115FilesRecursive(
  client: Pan115CookieClient,
  directoryId: string,
  depth = 0,
): Promise<Array<{ name: string; fid: string; pc: string | null; size: number }>> {
  if (depth > 4) return [];
  const items = await client.listItems({ directoryId });
  const files: Array<{ name: string; fid: string; pc: string | null; size: number }> = [];
  for (const item of items) {
    const fid = item.fid ?? item.id ?? item.file_id;
    const name = item.name ?? item.n ?? "";
    if (fid) {
      files.push({ name, fid: String(fid), pc: item.pc ?? null, size: Number(item.s) || 0 });
    } else if (item.cid) {
      files.push(...(await listPan115FilesRecursive(client, String(item.cid), depth + 1)));
    }
  }
  return files;
}

async function runPan115ShareImport(
  job: ShareImportJob,
  client: Pan115CookieClient,
  pending: PendingAnalysis,
  input: StartShareImportInput,
  storageId: string,
  targetCid: string,
): Promise<void> {
  if (!pending.shareCode) throw new Error("115 分享信息缺失，请重新分析链接。");
  job.stage = "转存 115 分享";
  const received = await client.receiveShare({
    shareCode: pending.shareCode,
    receiveCode: pending.receiveCode ?? "",
    directoryId: targetCid,
  });
  const receiveError = received.ok ? null : `115 分享转存失败：${received.message || "未知错误"}`;
  job.stage = "等待 115 文件落盘";
  let files: Array<{ name: string; fid: string; pc: string | null; size: number }> = [];
  for (let i = 0; i < 12 && files.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    files = await listPan115FilesRecursive(client, targetCid);
  }
  if (files.length === 0) {
    throw new Error(receiveError ?? "115 分享已提交转存，但目标目录暂未出现文件，请稍后刷新查看。");
  }
  job.total = files.length;
  job.stage = "生成 STRM";
  for (const file of files) {
    const result: ShareImportFileResult = {
      name: file.name,
      size: file.size,
      status: "received",
      pickcode: file.pc,
      fileId: file.fid,
    };
    job.results.push(result);
    job.done += 1;
  }
  job.status = "done";
  job.stage = "完成";
  job.message = `已转存入库 ${files.length} 个文件`;
  job.finishedAt = new Date().toISOString();
}

async function runShareImport(
  job: ShareImportJob,
  accountId: string,
  pending: PendingAnalysis,
  version: ShareVersion,
  input: StartShareImportInput,
): Promise<void> {
  const repository = getWorkflowRepository();
  const storages = await repository.listConnectedStorages(accountId);
  const storage = storages.find((item) => item.provider === "pan115" && item.status === "active");
  if (!storage) throw new Error("没有可用的 115 连接，请先在设置里连接 115。");
  const payload = storage.payload as { cookie?: unknown } | null;
  const cookie = typeof payload?.cookie === "string" ? payload.cookie.trim() : "";
  if (!cookie) throw new Error("115 连接缺少 cookie，请重新连接 115。");
  const client = new Pan115CookieClient({ cookie });

  const libraryRoot = input.mediaType === "movie" ? storage.moviesCid : input.mediaType === "anime" ? storage.animeCid : storage.tvCid;
  const parent = libraryRoot || storage.rootCid;
  if (!parent) throw new Error("115 连接没有媒体库目录 ID，请重新连接 115。");
  job.stage = "创建 115 入库目录";
  const titleFolder = cleanTitleFolder(input.title, input.year);
  const titleCid = await ensureFolder(client, parent, titleFolder);
  let targetCid = titleCid;
  if (input.mediaType !== "movie") {
    const season = Math.max(1, Math.trunc(input.seasonNumber ?? 1));
    targetCid = await ensureFolder(client, titleCid, `Season ${String(season).padStart(2, "0")}`);
  }
  if (pending.provider === "pan115") {
    await runPan115ShareImport(job, client, pending, input, storage.id, targetCid);
    try {
      const registered = await registerShareImportInLibrary({
        accountId,
        storageId: storage.id,
        job,
        title: input.title,
        year: input.year,
        mediaType: input.mediaType,
        seasonNumber: input.seasonNumber,
        shareName: pending.shareName,
      });
      if (registered.ok) {
        const sync = await syncStrmWithLibrary(accountId, input.baseUrl);
        job.strmCount = sync.count;
        job.libraryMessage = `${registered.message}；${sync.message}`;
        await refreshMediaServerAfterImport(accountId, input, titleFolder, job);
      } else {
        job.libraryMessage = registered.message;
      }
    } catch (error) {
      job.libraryMessage = `媒体库登记失败：${error instanceof Error ? error.message : String(error)}`;
    }
    await saveShareImportJob(accountId, job).catch(() => undefined);
    return;
  }
  const aliyun = await getAliyunAccess(accountId);
  const share = await withRetry(() => getAliyunShareToken(pending.shareId));
  const files = version.files;
  if (files.length === 0) throw new Error("所选版本没有文件。");
  job.stage = "转存并秒传到 115";
  const pendingSubtitles: Array<{ name: string; data: Buffer }> = [];
  const existing115 = await listPan115FilesRecursive(client, targetCid);
  const existingByNorm = new Map(existing115.map((item) => [normalizeMediaName(item.name), item]));

  // Save the selected version folder as ONE Aliyun share operation. Saving
  // individual episodes repeatedly triggers Aliyun's share-link rate limit
  // ("share_link is forbidden") after a few files. The folder copy is also
  // faster and gives us all children (with SHA1) in one own-drive listing.
  let savedFolderId: string | null = null;
  const ownByName = new Map<string, AliyunFileItem>();
  if (version.folderId && version.folderId !== "root") {
    try {
      const savedFolder = await withRetry(
        () =>
          saveAliyunShareFile({
            accessToken: aliyun.accessToken,
            driveId: aliyun.driveId,
            shareId: pending.shareId,
            shareToken: share.shareToken,
            fileId: version.folderId,
            toParentFileId: "root",
          }),
        2,
        3000,
      );
      savedFolderId = savedFolder.fileId;
      for (let i = 0; i < 25; i += 1) {
        const listed = await listAliyunFiles(aliyun.accessToken, aliyun.driveId, "root");
        const folder = listed.items.find((item) => item.fileId === savedFolderId);
        if (folder) {
          const children = await listAliyunFiles(aliyun.accessToken, aliyun.driveId, savedFolderId);
          for (const child of children.items) {
            if (!child.isDir) ownByName.set(child.name, child);
          }
          if (ownByName.size > 0) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    } catch {
      savedFolderId = null;
      ownByName.clear();
    }
  }

  for (const file of files) {
    const result: ShareImportFileResult = { name: file.name, size: file.size, status: "error" };
    try {
      if (file.isDir) {
        result.status = "skipped";
        result.error = "子目录暂不处理";
        job.results.push(result);
        continue;
      }
      const already = existingByNorm.get(normalizeMediaName(file.name));
      if (already) {
        result.status = "skipped";
        result.error = "115 已存在，跳过";
        result.pickcode = already.pc;
        result.fileId = already.fid;
        job.results.push(result);
        job.done += 1;
        job.stage = `已处理 ${job.done}/${job.total}`;
        await saveShareImportJob(accountId, job).catch(() => undefined);
        continue;
      }
      let own: AliyunFileItem | null = ownByName.get(file.name) ?? null;
      let savedIndividually = false;
      if (!own) {
        savedIndividually = true;
        const saved = await withRetry(
          () =>
            saveAliyunShareFile({
              accessToken: aliyun.accessToken,
              driveId: aliyun.driveId,
              shareId: pending.shareId,
              shareToken: share.shareToken,
              fileId: file.fileId,
              toParentFileId: "root",
            }),
          3,
          3000,
        );
        for (let i = 0; i < 15 && !own; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          const listed = await listAliyunFiles(aliyun.accessToken, aliyun.driveId, "root");
          own = listed.items.find((item) => item.fileId === saved.fileId) ?? null;
        }
      }
      if (!own) throw new Error("阿里云盘转存后未找到文件（可能仍在处理）");
      if (!own.sha1) throw new Error("阿里云盘文件未返回 SHA1");
      const downloadUrl = await getAliyunDownloadUrl(aliyun.accessToken, aliyun.driveId, own.fileId);
      const readRange = async (start: number, length: number): Promise<Uint8Array> => {
        // Small files (e.g. an 88KB .srt) cannot return a full 128KB range.
        // Read the part that actually exists; preid for files <128KB is the
        // SHA1 of the whole file.
        const expectedLength = Math.max(0, Math.min(length, own.size - start));
        if (expectedLength === 0) return new Uint8Array();
        const response = await fetch(downloadUrl, {
          signal: AbortSignal.timeout(60_000),
          headers: {
            Range: `bytes=${start}-${start + length - 1}`,
            Referer: "https://www.alipan.com/",
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          },
        });
        if (response.status !== 206 && response.status !== 200) {
          throw new Error(`阿里云盘区间读取失败：HTTP ${response.status}`);
        }
        const data = Buffer.from(await response.arrayBuffer());
        if (data.length !== expectedLength) {
          throw new Error(`阿里云盘区间长度异常：${data.length} != ${expectedLength}`);
        }
        return data;
      };
      const preidLength = Math.min(128 * 1024, own.size);
      const preid = createHash("sha1").update(await readRange(0, preidLength)).digest("hex").toUpperCase();
      const rapid = await rapidUploadPan115ByHash({
        cookie,
        dirId: targetCid,
        fileName: own.name,
        fileSize: own.size,
        sha1: own.sha1,
        preid,
        rangeReader: readRange,
      });
      if (!rapid.hit) {
        result.status = "error";
        result.error = `115 未命中秒传（status ${rapid.status}）`;
        job.results.push(result);
        continue;
      }
      if (/\.(srt|ass|ssa|vtt|sup)$/i.test(own.name) && own.size > 0 && own.size <= 8 * 1024 * 1024) {
        try {
          const response = await fetch(downloadUrl, {
            signal: AbortSignal.timeout(60_000),
            headers: {
              Referer: "https://www.alipan.com/",
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            },
          });
          if (response.ok) {
            const data = Buffer.from(await response.arrayBuffer());
            if (data.length === own.size) pendingSubtitles.push({ name: own.name, data });
          }
        } catch {
          // Subtitles are best-effort; a failed fetch must not fail the video import.
        }
      }
      result.status = "rapid";
      result.pickcode = rapid.pickcode;
      // Resolve the 115 file id for the STRM URL.
      let fid: string | null = null;
      for (let i = 0; i < 8 && !fid; i += 1) {
        const items = await client.listItems({ directoryId: targetCid });
        const found = items.find((item) => item.name === own!.name || item.n === own!.name);
        const foundId = found?.fid ?? found?.id ?? found?.file_id;
        if (foundId) fid = String(foundId);
        else await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (fid) result.fileId = fid;
      // Clean up the Aliyun intermediate copy only after 115 verified the hit.
      if (savedIndividually) {
        try {
          try {
            await deleteAliyunFile(aliyun.accessToken, aliyun.driveId, own.fileId);
          } catch {
            await trashAliyunFile(aliyun.accessToken, aliyun.driveId, own.fileId);
          }
          result.aliyunCleanup = "removed";
        } catch {
          result.aliyunCleanup = "failed";
        }
      }
      job.results.push(result);
    } catch (error) {
      result.status = "error";
      result.error = error instanceof Error ? error.message : String(error);
      job.results.push(result);
    }
    job.done += 1;
    job.stage = `已处理 ${job.done}/${job.total}`;
    await saveShareImportJob(accountId, job).catch(() => undefined);
  }
  if (savedFolderId) {
    try {
      try {
        await deleteAliyunFile(aliyun.accessToken, aliyun.driveId, savedFolderId);
      } catch {
        await trashAliyunFile(aliyun.accessToken, aliyun.driveId, savedFolderId);
      }
    } catch {
      // The intermediate folder can be cleaned up manually; do not fail the job.
    }
  }
  const failed = job.results.filter((item) => item.status === "error").length;
  job.status = failed > 0 ? "error" : "done";
  job.stage = failed > 0 ? "部分失败" : "完成";
  job.message = failed > 0 ? `完成 ${job.done - failed} 个，失败 ${failed} 个` : `已秒传入库 ${job.done} 个文件`;
  job.finishedAt = new Date().toISOString();
  try {
    const registered = await registerShareImportInLibrary({
      accountId,
      storageId: storage.id,
      job,
      title: input.title,
      year: input.year,
      mediaType: input.mediaType,
      seasonNumber: input.seasonNumber,
      shareName: pending.shareName,
    });
    if (registered.ok) {
      let subtitleNote = "";
      if (registered.tmdbId && pendingSubtitles.length > 0) {
        try {
          const landed = await landImportedSubtitles({
            accountId,
            tmdbId: registered.tmdbId,
            mediaType: input.mediaType,
            seasonNumber: input.seasonNumber,
            subtitles: pendingSubtitles,
          });
          if (landed > 0) subtitleNote = `；已登记 ${landed} 个字幕`;
        } catch {
          // Subtitle landing is best-effort; the video library entry is already saved.
        }
      }
      const sync = await syncStrmWithLibrary(accountId, input.baseUrl);
      job.strmCount = sync.count;
      job.libraryMessage = `${registered.message}${subtitleNote}；${sync.message}`;
      await refreshMediaServerAfterImport(accountId, input, titleFolder, job);
    } else {
      job.libraryMessage = registered.message;
    }
  } catch (error) {
    job.libraryMessage = `媒体库登记失败：${error instanceof Error ? error.message : String(error)}`;
    console.warn(`[share-import] library registration failed: ${job.libraryMessage}`);
  }
  await saveShareImportJob(accountId, job).catch(() => undefined);
}

export function formatShareSize(bytes: number): string {
  return bytesToText(bytes);
}
