/**
 * STRM + local-subtitle export (replaces the built-in Virtual Emby server as the
 * user-facing playback integration).
 *
 * A `.strm` file is a one-line text file holding a stable playback URL:
 *
 *   <public base>/api/strm/stream/<storageId>/<fileId>?token=<access token>
 *
 * Players (飞牛影视 / Infuse / Kodi / ...) open that URL; our route validates the
 * per-account token, resolves a fresh cloud-drive download link and answers with a
 * 302 redirect to the CDN URL. 115 is the primary target (its links are direct
 * redirects bound to the requesting User-Agent).
 *
 * This module is intentionally UI/DB-free: pure naming/token/selection helpers plus
 * the manifest-tracked disk writer. Repository assembly lives in
 * `apps/web/lib/strm-export.ts`.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_ACCOUNT_ID, type MediaType } from "./domain.js";
import type { WorkflowRepository } from "./repository.js";
import { isDirectRedirectProvider } from "./virtual-emby.js";

export const STRM_ACCESS_TOKEN_SETTING_KEY = "strm_access_token";
export const STRM_LAST_EXPORT_SETTING_KEY = "strm_last_export";
export const STRM_MANIFEST_FILE = ".mediary-strm-manifest.json";
export const STRM_MANIFEST_VERSION = 1;
export const STRM_PUBLIC_BASE_URL_ENV = "MEDIA_TRACK_PUBLIC_BASE_URL";
export const STRM_OUTPUT_DIR_ENV = "MEDIA_TRACK_STRM_DIR";
export const STRM_STREAM_ROUTE_PREFIX = "/api/strm/stream/";

const MAX_PATH_SEGMENT_LENGTH = 120;
const MAX_RELATIVE_PATH_LENGTH = 480;

// ── Output directory resolution ──────────────────────────────────────────────

/**
 * Where STRM files are written, from the point of view of the SERVER process
 * (inside the Docker container on fnOS). `MEDIA_TRACK_STRM_DIR` wins; otherwise
 * `<MEDIA_TRACK_DATA_DIR>/strm`, defaulting to `<cwd>/.mediary-data/strm`.
 */
export function resolveStrmOutputDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const explicit = env[STRM_OUTPUT_DIR_ENV]?.trim();
  if (explicit) return path.resolve(explicit);
  const dataDir = env.MEDIA_TRACK_DATA_DIR?.trim();
  const base = dataDir ? path.resolve(dataDir) : path.resolve(process.cwd(), ".mediary-data");
  return path.resolve(base, "strm");
}

// ── Naming / path helpers ────────────────────────────────────────────────────

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Make one path segment safe on every supported filesystem and impossible to use
 * for traversal: strips control characters, `< > : " / \ | ? *`, leading/trailing
 * dots and spaces, and Windows reserved device names. Never returns empty.
 */
export function sanitizeStrmPathSegment(raw: string, fallback = "Untitled"): string {
  const cleaned = String(raw ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"/\\|?*]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (!cleaned) return fallback;
  const sliced =
    cleaned.length > MAX_PATH_SEGMENT_LENGTH
      ? cleaned.slice(0, MAX_PATH_SEGMENT_LENGTH).trim().replace(/[.\s]+$/g, "")
      : cleaned;
  if (!sliced) return fallback;
  return WINDOWS_RESERVED_NAME_RE.test(sliced) ? `${sliced}_` : sliced;
}

/** `Title (Year)` (or just `Title` when the year is unknown/zero). */
export function formatStrmTitleFolder(title: string, year?: number | null): string {
  const cleanTitle = sanitizeStrmPathSegment(title, "Untitled");
  const numericYear =
    typeof year === "number" && Number.isFinite(year) && year > 0 ? Math.trunc(year) : null;
  return numericYear === null ? cleanTitle : `${cleanTitle} (${numericYear})`;
}

export interface StrmEpisodeParts {
  seasonNumber: number;
  episodeNumber: number;
}

/** Parse `S01E02` (tolerant of 1+ season digits and 1..4 episode digits). */
export function parseStrmEpisodeCode(code: string | null | undefined): StrmEpisodeParts | null {
  const raw = (code ?? "").trim();
  const match = /^S(\d{1,3})E(\d{1,4})$/i.exec(raw);
  if (!match) return null;
  const seasonNumber = Number(match[1]);
  const episodeNumber = Number(match[2]);
  if (!Number.isInteger(seasonNumber) || seasonNumber < 0) return null;
  if (!Number.isInteger(episodeNumber) || episodeNumber <= 0) return null;
  return { seasonNumber, episodeNumber };
}

export function formatStrmEpisodeCode(seasonNumber: number, episodeNumber: number): string {
  return `S${String(Math.max(0, Math.trunc(seasonNumber))).padStart(2, "0")}E${String(
    Math.max(0, Math.trunc(episodeNumber)),
  ).padStart(2, "0")}`;
}

export interface StrmPathInput {
  mediaType: MediaType;
  title: string;
  year?: number | null;
  /** TV/anime episode code, e.g. `S01E02`. Ignored for movies. */
  episodeCode?: string | null;
  /** Optional explicit season/episode fallback when `episodeCode` is missing/unparsable. */
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  /** Collision breaker appended to the title folder, e.g. `tmdb-12345`. */
  disambiguator?: string | null;
}

/**
 * Relative STRM path (always `/`-separated):
 *   Movies/<Title (Year)>/<Title (Year)>.strm
 *   TV|Anime/<Title (Year)>/Season NN/<Title> SxxEyy.strm
 *
 * Returns null for TV/anime when the episode code cannot be resolved.
 */
export function buildStrmRelativePath(input: StrmPathInput): string | null {
  const cleanTitle = sanitizeStrmPathSegment(input.title, "Untitled");
  const folderBase = formatStrmTitleFolder(input.title, input.year);
  const suffix = input.disambiguator?.trim() ? ` [tmdb-${sanitizeStrmPathSegment(input.disambiguator, "id")}]` : "";
  const folder = `${folderBase}${suffix}`;

  if (input.mediaType === "movie") {
    return ["Movies", folder, `${folder}.strm`].join("/");
  }

  let parts: StrmEpisodeParts | null = null;
  if (input.episodeCode) {
    parts = parseStrmEpisodeCode(input.episodeCode);
  }
  if (
    !parts &&
    typeof input.seasonNumber === "number" &&
    typeof input.episodeNumber === "number" &&
    Number.isFinite(input.seasonNumber) &&
    Number.isFinite(input.episodeNumber)
  ) {
    const seasonNumber = Math.trunc(input.seasonNumber);
    const episodeNumber = Math.trunc(input.episodeNumber);
    if (seasonNumber >= 0 && episodeNumber > 0) parts = { seasonNumber, episodeNumber };
  }
  if (!parts) return null;

  const category = input.mediaType === "anime" ? "Anime" : "TV";
  const seasonFolder = `Season ${String(parts.seasonNumber).padStart(2, "0")}`;
  const code = formatStrmEpisodeCode(parts.seasonNumber, parts.episodeNumber);
  return [category, folder, seasonFolder, `${cleanTitle} ${code}.strm`].join("/");
}

export function sanitizeStrmSubtitleLanguage(raw: string | null | undefined): string {
  const cleaned = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 16) : "und";
}

export function sanitizeStrmSubtitleExt(raw: string | null | undefined): string {
  const cleaned = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\.+/, "")
    .replace(/[^a-z0-9]/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 8) : "srt";
}

/**
 * Allocate sibling subtitle names for one STRM file:
 *   `<base>.<language>.<ext>` and, on collision, `<base>.<language>.<n>.<ext>` (n = 2, 3, ...).
 * Dedup is case-insensitive because the target filesystem may be too (NTFS / exFAT).
 */
export function allocateStrmSubtitleRelativePaths(
  strmRelativePath: string,
  subtitles: ReadonlyArray<{ language?: string | null; ext?: string | null }>,
): string[] {
  const slash = strmRelativePath.lastIndexOf("/");
  const dir = slash >= 0 ? strmRelativePath.slice(0, slash + 1) : "";
  const fileName = slash >= 0 ? strmRelativePath.slice(slash + 1) : strmRelativePath;
  const base = fileName.replace(/\.strm$/i, "");
  const used = new Set<string>();
  const out: string[] = [];
  for (const subtitle of subtitles) {
    const language = sanitizeStrmSubtitleLanguage(subtitle.language);
    const ext = sanitizeStrmSubtitleExt(subtitle.ext);
    let index = 1;
    let candidate = `${base}.${language}.${ext}`;
    while (used.has(candidate.toLowerCase())) {
      index += 1;
      candidate = `${base}.${language}.${index}.${ext}`;
    }
    used.add(candidate.toLowerCase());
    out.push(`${dir}${candidate}`);
  }
  return out;
}

// ── Stream URL + file content ────────────────────────────────────────────────

/** Normalize a user-configured public base URL (trim, add scheme if missing, strip trailing `/`). */
export function normalizeStrmPublicBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  // Leave any other explicit scheme untouched so buildStrmStreamUrl rejects it.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

/**
 * Stable playback URL written into a `.strm` file. Path segments are URL-encoded so
 * ids containing `/`, `?`, spaces, etc. can never change the route shape.
 */
export function buildStrmStreamUrl(input: {
  baseUrl: string;
  storageId: string;
  fileId: string;
  token: string;
}): string {
  const base = normalizeStrmPublicBaseUrl(input.baseUrl);
  if (!/^https?:\/\/[^/]+/i.test(base)) {
    throw new Error("STRM_INVALID_BASE_URL: 播放地址必须以 http:// 或 https:// 开头");
  }
  const storageId = input.storageId.trim();
  const fileId = input.fileId.trim();
  const token = input.token.trim();
  if (!storageId || !fileId || !token) {
    throw new Error("STRM_INVALID_URL_INPUT: storageId / fileId / token 不能为空");
  }
  return `${base}${STRM_STREAM_ROUTE_PREFIX}${encodeURIComponent(storageId)}/${encodeURIComponent(
    fileId,
  )}?token=${encodeURIComponent(token)}`;
}

/** `.strm` file body: one URL line terminated by `\n`. */
export function buildStrmFileContent(url: string): string {
  const trimmed = url.trim();
  return `${trimmed}\n`;
}

// ── Copy selection ───────────────────────────────────────────────────────────

export interface StrmCandidate {
  storageId: string;
  provider: string;
  fileId: string;
  sizeBytes?: number | null;
  recordedAt?: string | null;
}

/**
 * Ranking used to pick ONE file per episode/movie:
 *  1. provider `pan115` first (primary supported target),
 *  2. other direct-redirect providers (123 / 光鸭 / 天翼) before proxy-only drives,
 *  3. larger `sizeBytes` first (higher bitrate),
 *  4. newer `recordedAt` first,
 *  5. stable tie-breakers on storageId / fileId.
 */
export function rankStrmCandidates<T extends StrmCandidate>(candidates: readonly T[]): T[] {
  const providerRank = (provider: string): number =>
    provider === "pan115" ? 0 : isDirectRedirectProvider(provider) ? 1 : 2;
  return [...candidates].sort((a, b) => {
    const pa = providerRank(a.provider);
    const pb = providerRank(b.provider);
    if (pa !== pb) return pa - pb;
    const sa = typeof a.sizeBytes === "number" && Number.isFinite(a.sizeBytes) ? a.sizeBytes : -1;
    const sb = typeof b.sizeBytes === "number" && Number.isFinite(b.sizeBytes) ? b.sizeBytes : -1;
    if (sa !== sb) return sb - sa;
    const ra = a.recordedAt ?? "";
    const rb = b.recordedAt ?? "";
    if (ra !== rb) return rb.localeCompare(ra);
    if (a.storageId !== b.storageId) return a.storageId.localeCompare(b.storageId);
    return a.fileId.localeCompare(b.fileId);
  });
}

export function pickBestStrmCandidate<T extends StrmCandidate>(
  candidates: readonly T[],
): T | null {
  return rankStrmCandidates(candidates)[0] ?? null;
}

// ── Access token helpers ─────────────────────────────────────────────────────

/** 24 random bytes → 48 hex chars. Per-account, stored in `account_settings`. */
export function generateStrmAccessToken(): string {
  return randomBytes(24).toString("hex");
}

/** Constant-time token comparison (length differences short-circuit to false). */
export function constantTimeTokenEquals(
  expected: string | null | undefined,
  provided: string | null | undefined,
): boolean {
  if (typeof expected !== "string" || typeof provided !== "string") return false;
  if (expected.length === 0 || provided.length === 0) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export type StrmTokenRepository = Pick<WorkflowRepository, "getAccountSetting" | "setAccountSetting"> &
  Partial<Pick<WorkflowRepository, "findAccountBySetting" | "listAccounts" | "getSetting">>;

export async function getStrmAccessToken(
  repository: StrmTokenRepository,
  accountId: string,
): Promise<string | null> {
  const raw = await repository.getAccountSetting(accountId, STRM_ACCESS_TOKEN_SETTING_KEY);
  const token = raw?.trim() ?? "";
  return token.length > 0 ? token : null;
}

/** Read the account's token, generating and persisting one on first use. */
export async function ensureStrmAccessToken(
  repository: StrmTokenRepository,
  accountId: string,
): Promise<string> {
  const existing = await getStrmAccessToken(repository, accountId);
  if (existing) return existing;
  const token = generateStrmAccessToken();
  await repository.setAccountSetting(accountId, STRM_ACCESS_TOKEN_SETTING_KEY, token);
  return token;
}

/** Issue a fresh token, immediately invalidating the previous one. */
export async function regenerateStrmAccessToken(
  repository: StrmTokenRepository,
  accountId: string,
): Promise<string> {
  const token = generateStrmAccessToken();
  await repository.setAccountSetting(accountId, STRM_ACCESS_TOKEN_SETTING_KEY, token);
  return token;
}

/**
 * Resolve which account a playback token belongs to. Every comparison uses
 * `timingSafeEqual`; the indexed lookup is only a fast path and is re-verified.
 * Falls back to scanning accounts (and `acct_default` for single-user installs
 * whose accounts table has no row) so token checks never depend on an optional
 * repository method.
 */
export async function resolveAccountIdByStrmToken(
  repository: StrmTokenRepository,
  providedToken: string | null | undefined,
): Promise<string | null> {
  const provided = typeof providedToken === "string" ? providedToken.trim() : "";
  if (!provided) return null;

  const checked = new Set<string>();
  const tryAccount = async (accountId: string): Promise<string | null> => {
    if (!accountId || checked.has(accountId)) return null;
    checked.add(accountId);
    try {
      const stored = await repository.getAccountSetting(accountId, STRM_ACCESS_TOKEN_SETTING_KEY);
      return constantTimeTokenEquals(stored, provided) ? accountId : null;
    } catch {
      return null;
    }
  };

  if (repository.findAccountBySetting) {
    try {
      const account = await repository.findAccountBySetting(STRM_ACCESS_TOKEN_SETTING_KEY, provided);
      if (account) {
        const hit = await tryAccount(account.id);
        if (hit) return hit;
      }
    } catch {
      // Fall through to the scan below.
    }
  }

  if (repository.listAccounts) {
    try {
      for (const account of await repository.listAccounts()) {
        const hit = await tryAccount(account.id);
        if (hit) return hit;
      }
    } catch {
      // Fall through to the single-user fallbacks below.
    }
  }

  // Single-user / in-memory fakes: acct_default may not exist in the accounts map.
  const defaultHit = await tryAccount(DEFAULT_ACCOUNT_ID);
  if (defaultHit) return defaultHit;

  // Legacy/manual installs that stored the token as an instance-global setting.
  if (repository.getSetting) {
    try {
      const globalToken = await repository.getSetting(STRM_ACCESS_TOKEN_SETTING_KEY);
      if (constantTimeTokenEquals(globalToken, provided)) return DEFAULT_ACCOUNT_ID;
    } catch {
      // ignore
    }
  }
  return null;
}

// ── Export plan types ────────────────────────────────────────────────────────

export interface StrmSubtitleFile {
  relativePath: string;
  data: Uint8Array;
}

export interface StrmExportEntry {
  relativePath: string;
  content: string;
  subtitles: StrmSubtitleFile[];
}

export interface StrmExportSummary {
  exportedAt: string;
  strmCount: number;
  subtitleCount: number;
  skippedCount: number;
  outputDir: string;
  baseUrl: string;
}

export interface StrmExportWriteResult {
  outputDir: string;
  strmCount: number;
  subtitleCount: number;
  bytesWritten: number;
}

// ── Disk writer ──────────────────────────────────────────────────────────────

/** Validate a `/`-separated relative path: no absolute paths, backslashes, drive letters, `.`/`..` or empty segments. */
export function assertSafeStrmRelativePath(relativePath: string): string {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new Error("STRM_INVALID_PATH: 路径不能为空");
  }
  if (relativePath.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new Error("STRM_INVALID_PATH: 路径过长");
  }
  if (/[\u0000-\u001f\u007f]/.test(relativePath)) {
    throw new Error("STRM_INVALID_PATH: 路径包含控制字符");
  }
  if (relativePath.includes("\\")) {
    throw new Error("STRM_INVALID_PATH: 路径不得包含反斜杠");
  }
  if (relativePath.startsWith("/")) {
    throw new Error("STRM_INVALID_PATH: 路径不得为绝对路径");
  }
  if (/^[A-Za-z]:/.test(relativePath)) {
    throw new Error("STRM_INVALID_PATH: 路径不得包含盘符");
  }
  const segments = relativePath.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error("STRM_INVALID_PATH: 路径不得包含空段、. 或 ..");
    }
  }
  return segments.join("/");
}

/**
 * Refuse obviously catastrophic output directories (filesystem root, cwd or one of
 * its ancestors, the user's home directory or one of its ancestors). The writer
 * only ever touches files it recorded in its own manifest inside `outputDir`, so
 * unrelated files in a shared mount are never removed — this guard is the last
 * line of defence against a typo'd env var.
 */
export function assertSafeStrmOutputDir(outputDir: string): string {
  const resolved = path.resolve(outputDir);
  const parsed = path.parse(resolved);
  if (!parsed.base || parsed.root === resolved) {
    throw new Error("STRM_UNSAFE_OUTPUT_DIR: 拒绝使用文件系统根目录作为输出目录");
  }
  const prefix = resolved.endsWith(path.sep) ? resolved : `${resolved}${path.sep}`;
  const protectedDirs = [path.resolve(process.cwd()), path.resolve(os.homedir())];
  for (const protectedDir of protectedDirs) {
    if (protectedDir === resolved || protectedDir.startsWith(prefix)) {
      throw new Error("STRM_UNSAFE_OUTPUT_DIR: 输出目录不能是当前工作目录或用户主目录（或其上级目录）");
    }
  }
  return resolved;
}

async function readStrmManifestFiles(outputDir: string): Promise<string[]> {
  try {
    const raw = await readFile(path.join(outputDir, STRM_MANIFEST_FILE), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return [];
    const files = (parsed as { files?: unknown }).files;
    if (!Array.isArray(files)) return [];
    return files.filter((file): file is string => typeof file === "string");
  } catch {
    return [];
  }
}

/** Remove empty directories from `startDir` up to (but never including) `rootDir`. */
async function pruneEmptyParentDirs(startDir: string, rootDir: string): Promise<void> {
  const root = path.resolve(rootDir);
  let current = path.resolve(startDir);
  while (current !== root) {
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    if (!current.startsWith(prefix)) return;
    try {
      await rmdir(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

export interface WriteStrmExportInput {
  outputDir: string;
  entries: readonly StrmExportEntry[];
  now?: Date;
}

/**
 * Write a complete STRM export into `outputDir`:
 *  - every file is first staged in a sibling temp directory (same volume) and then
 *    moved into place with atomic renames;
 *  - a manifest (`.mediary-strm-manifest.json`) records what we generated, so a
 *    later export removes ONLY stale files from the previous manifest and prunes
 *    the empty directories they leave behind — unrelated files in the output
 *    directory are left untouched, and nothing outside `outputDir` is ever deleted.
 */
export async function writeStrmExport(input: WriteStrmExportInput): Promise<StrmExportWriteResult> {
  const outputDir = assertSafeStrmOutputDir(input.outputDir);
  const nonce = randomBytes(6).toString("hex");
  // Keep staging INSIDE the output directory. /app/strm is often a bind mount
  // (different filesystem from /app), and renaming from /app/.strm.staging-* to
  // /app/strm/* then fails with EXDEV. Staging in the same mount keeps the
  // final move atomic and on the same device.
  const stagingDir = path.join(outputDir, `.strm.staging-${nonce}`);

  const stagedFiles: Array<{ relativePath: string; data: Uint8Array | string }> = [];
  const newFilePaths: string[] = [];
  const newFileKeys = new Set<string>();
  let strmCount = 0;
  let subtitleCount = 0;
  let bytesWritten = 0;

  for (const entry of input.entries) {
    const relativePath = assertSafeStrmRelativePath(entry.relativePath);
    if (!/\.strm$/i.test(relativePath)) {
      throw new Error(`STRM_INVALID_ENTRY: 导出条目必须是 .strm 文件（${relativePath}）`);
    }
    const key = relativePath.toLowerCase();
    if (newFileKeys.has(key)) {
      throw new Error(`STRM_DUPLICATE_PATH: 导出条目路径重复（${relativePath}）`);
    }
    newFileKeys.add(key);
    newFilePaths.push(relativePath);
    const content = entry.content.endsWith("\n") ? entry.content : `${entry.content}\n`;
    stagedFiles.push({ relativePath, data: content });
    bytesWritten += Buffer.byteLength(content, "utf8");
    strmCount += 1;

    for (const subtitle of entry.subtitles) {
      const subPath = assertSafeStrmRelativePath(subtitle.relativePath);
      const subKey = subPath.toLowerCase();
      if (newFileKeys.has(subKey)) {
        throw new Error(`STRM_DUPLICATE_PATH: 导出条目路径重复（${subPath}）`);
      }
      newFileKeys.add(subKey);
      newFilePaths.push(subPath);
      stagedFiles.push({ relativePath: subPath, data: subtitle.data });
      bytesWritten += subtitle.data.byteLength;
      subtitleCount += 1;
    }
  }

  try {
    await mkdir(outputDir, { recursive: true });
    await mkdir(stagingDir, { recursive: false });
    for (const file of stagedFiles) {
      const stagedPath = path.join(stagingDir, ...file.relativePath.split("/"));
      await mkdir(path.dirname(stagedPath), { recursive: true });
      await writeFile(stagedPath, file.data);
    }

    // 1. Remove files generated by the previous export that are no longer part of the plan.
    const previousFiles = await readStrmManifestFiles(outputDir);
    for (const previous of previousFiles) {
      let safe: string;
      try {
        safe = assertSafeStrmRelativePath(previous);
      } catch {
        continue;
      }
      if (newFileKeys.has(safe.toLowerCase())) continue;
      const target = path.join(outputDir, ...safe.split("/"));
      try {
        await unlink(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      }
      await pruneEmptyParentDirs(path.dirname(target), outputDir);
    }

    // 2. Move the freshly staged files into place (same volume → atomic rename).
    for (const file of stagedFiles) {
      const target = path.join(outputDir, ...file.relativePath.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      await rename(path.join(stagingDir, ...file.relativePath.split("/")), target);
    }

    // 3. Persist the new manifest (atomically) so the next export knows what we own.
    const manifestPath = path.join(outputDir, STRM_MANIFEST_FILE);
    const manifestTmp = path.join(outputDir, `.${STRM_MANIFEST_FILE}.${nonce}.tmp`);
    const manifest = {
      version: STRM_MANIFEST_VERSION,
      generatedAt: (input.now ?? new Date()).toISOString(),
      files: newFilePaths,
    };
    await writeFile(manifestTmp, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    try {
      await rename(manifestTmp, manifestPath);
    } catch (error) {
      await unlink(manifestTmp).catch(() => undefined);
      throw error;
    }

    return { outputDir, strmCount, subtitleCount, bytesWritten };
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
