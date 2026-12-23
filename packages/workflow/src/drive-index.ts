/**
 * 115 full-account read-only file index — scanner core + persistence types.
 *
 * Design
 * ──────
 * A full-account scan is a LONG job (115's risk control wants roughly one API
 * call per second, and an account can hold tens of thousands of folders). So the
 * core deliberately owns NO timer and NO infinite loop:
 *
 *   • `DriveIndexScanner` is a pure, injectable-lister state machine. It walks the
 *     account tree from root cid `"0"` (DFS stack, files AND folders, metadata
 *     only), producing `DriveIndexEntry` batches. Its whole state (`queue`,
 *     counters) is JSON-serializable, so a caller can stop at any directory
 *     boundary and resume later — even in another process.
 *   • `stepDriveIndexRun` is the DB-backed stepper: load the persisted run, list
 *     up to `maxDirectories` directories, bulk-upsert the entries in one batch,
 *     save the remaining queue/counters, and, when the queue empties, mark the
 *     entries not seen by this run as `missing`. Calls are bounded per invocation;
 *     the caller (apps/web scheduler) decides when to call it again.
 *   • `createDriveIndexPan115Executor` builds a dedicated 115 executor whose
 *     `Pan115ApiGuard` is sized for the index (default 1s + 0–400ms jitter per
 *     listed directory, 100k-call ceiling), without touching the acquisition /
 *     patrol guards' defaults.
 *
 * Failure model
 * ─────────────
 * A step never retries a failed call in a loop. If listing a directory throws,
 * the directory is put back at the front of the pending stack, entries from
 * directories already listed in that step are persisted, and the run is saved as
 * `paused` with `pauseReason` + `backoffUntil`:
 *   - `risk_control` / `api_budget` — 115 risk control or the index call budget.
 *     Backoff starts at `MEDIA_TRACK_115_INDEX_RISK_BACKOFF_MS` (default 30 min)
 *     and doubles per consecutive pause without progress, capped at 6 h.
 *   - `auth` — the 115 cookie died; paused with the maximum backoff (6 h).
 *   - `error` — any other failure (network, a changed/deleted dir, ...); short
 *     backoff (`MEDIA_TRACK_115_INDEX_ERROR_BACKOFF_MS`, default 60 s), escalating.
 * While `backoffUntil` is in the future `stepDriveIndexRun` is a cheap no-op, so
 * repeated scheduler ticks cannot hammer 115. A paused run keeps its queue, and a
 * fresh executor (fresh guard/circuit) can resume it after the backoff expires.
 * Because missing marking happens ONLY when the queue empties, an interrupted or
 * paused scan never falsely marks entries missing.
 */
import { randomUUID } from "node:crypto";
import { episodeCodeFromFileName } from "./episode-code.js";
import {
  Pan115ApiGuard,
  Pan115RiskControlError,
  Storage115Executor,
  isPan115RiskControlSignal,
  type Pan115ApiGuardEvent,
  type Pan115ApiGuardOptions,
  type Pan115StorageApi,
} from "./storage-115-executor.js";
import {
  Pan115CookieClient,
  isPan115AuthError,
  type Pan115CookieClientOptions,
  type Pan115FetchJson,
} from "./pan115-cookie-client.js";
import type { DriveDirectoryEntry, StorageExecutor } from "./ports.js";
import type { WorkflowRepository } from "./repository.js";

// ── Public types ────────────────────────────────────────────────────────────

/** One row of the persisted full-account file index. Every file and directory
 *  under the account root gets a row (the root itself is not indexed). */
export interface DriveIndexEntry {
  accountId: string;
  storageId: string;
  /** 115 file id (fid) for files, cid for directories. Unique per storage. */
  fileId: string;
  /** Parent directory cid; `"0"` for entries directly under the account root. */
  parentId: string;
  name: string;
  /** Path relative to the account root, `/`-joined, e.g. `"Movies/Inception (2010)/Inception.mkv"`. */
  path: string;
  isDir: boolean;
  /** File size in bytes; 0 for directories. */
  sizeBytes: number;
  /** Lower-case extension without the leading dot; `""` when none. */
  ext: string;
  isVideo: boolean;
  isSubtitle: boolean;
  /** Episode code inferred from the file name (SxxEyy / 第N集), or null. */
  episodeCode: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  /** The run that most recently saw this entry (used to compute missing rows). */
  lastSyncRunId: string;
  /** Set when a completed run no longer saw this entry; cleared when seen again. */
  missingAt: string | null;
}

/** Pending directory in the persisted DFS stack. `queue[queue.length - 1]` is the
 *  NEXT directory to scan; `queue` is always safe to JSON.stringify / parse. */
export interface DriveIndexQueueItem {
  /** 115 directory cid; `"0"` is the account root. */
  id: string;
  /** Path relative to the account root; `""` for the root itself. */
  path: string;
  /** Parent directory cid; null for the root. */
  parentId: string | null;
  /** Tree depth: root = 0. */
  depth: number;
}

export type DriveIndexRunStatus = "running" | "paused" | "completed" | "failed";

/** Why a run stopped before finishing. All are retryable after `backoffUntil`. */
export type DriveIndexPauseReason = "risk_control" | "api_budget" | "auth" | "error";

/** A persisted scan run. `queue` + counters are the resumable progress. */
export interface DriveIndexRun {
  id: string;
  accountId: string;
  storageId: string;
  status: DriveIndexRunStatus;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  /** Directories listed successfully so far. */
  scannedDirs: number;
  /** Files seen so far (all extensions, not only videos). */
  scannedFiles: number;
  /** Guarded 115 list operations attempted so far. */
  apiCalls: number;
  error: string | null;
  pauseReason: DriveIndexPauseReason | null;
  /** ISO time before which a paused run should not be retried; null otherwise. */
  backoffUntil: string | null;
  /** Consecutive paused attempts without progress (drives the backoff escalation). */
  consecutivePauses: number;
  /** Entries marked missing when this run completed (0 until then). */
  missingMarked: number;
  missingMarkedAt: string | null;
  /** Maximum directory depth this run LISTS (root = 0). A directory at this depth
   *  is listed (so its children, including deeper folder rows, are indexed) but its
   *  child directories are not enqueued for listing. */
  maxDepth: number;
  /** Pending directories (DFS stack, last item = next to scan). */
  queue: DriveIndexQueueItem[];
}

/** Aggregate index counts for one storage (all rows, including missing tombstones). */
export interface DriveIndexStats {
  storageId: string;
  total: number;
  files: number;
  directories: number;
  videos: number;
  subtitles: number;
  /** Rows with a non-null missingAt (files + directories). */
  missing: number;
  /** Missing rows that are files (directories excluded). */
  missingFiles: number;
  /** Files still present (`files - missingFiles`). */
  presentFiles: number;
  /** Sum of `sizeBytes` over present files. */
  presentSizeBytes: number;
  /** Latest `lastSeenAt` over the storage's rows, or null when empty. */
  lastSeenAt: string | null;
}

/** Filters for `WorkflowRepository.listDriveIndexEntries`. All filters AND together. */
export interface DriveIndexEntryQuery {
  /** Required: only rows of this storage are searched. */
  storageId: string;
  accountId?: string;
  /** Exact parent directory cid (immediate children). */
  parentId?: string;
  /** Exact path match. */
  path?: string;
  /** Segment-aware path prefix: the entry at `pathPrefix` OR anything under it. */
  pathPrefix?: string;
  /** Exact file/folder name (case-sensitive, matching the stored name). */
  name?: string;
  /** Case-insensitive substring match on the name. */
  nameContains?: string;
  /** Extension filter, with or without a leading dot; matched case-insensitively. */
  ext?: string;
  isVideo?: boolean;
  isSubtitle?: boolean;
  isDir?: boolean;
  /** Include missing tombstones (default true). Ignored when `missingOnly` is true. */
  includeMissing?: boolean;
  /** Return ONLY rows with missingAt set (takes precedence over includeMissing). */
  missingOnly?: boolean;
  /** Page size, default 500, clamped to 1..5000. */
  limit?: number;
  /** Page offset, default 0. */
  offset?: number;
}

// ── Classification (pure) ───────────────────────────────────────────────────

/**
 * Video extensions recognised by the index (lower-case, without the leading dot).
 * A superset of the acquisition executor's default video list: the index covers
 * the whole account, including formats the agent never transfers.
 */
export const DRIVE_INDEX_VIDEO_EXTENSIONS: readonly string[] = [
  "mp4",
  "mkv",
  "avi",
  "mov",
  "wmv",
  "flv",
  "webm",
  "m4v",
  "mpg",
  "mpeg",
  "ts",
  "m2ts",
  "mts",
  "rmvb",
  "rm",
  "vob",
  "3gp",
  "asf",
  "f4v",
  "mxf",
  "ogv",
  "ogm",
  "divx",
  "m2v",
  "mpe",
  "mpv",
  "qt",
  "tp",
  "trp",
];

/** Subtitle extensions recognised by the index (lower-case, without the dot). */
export const DRIVE_INDEX_SUBTITLE_EXTENSIONS: readonly string[] = [
  "srt",
  "ass",
  "ssa",
  "vtt",
  "sup",
  "sub",
  "idx",
  "smi",
  "sami",
];

const VIDEO_EXTENSION_SET: ReadonlySet<string> = new Set(DRIVE_INDEX_VIDEO_EXTENSIONS);
const SUBTITLE_EXTENSION_SET: ReadonlySet<string> = new Set(DRIVE_INDEX_SUBTITLE_EXTENSIONS);

export interface DriveFileClassification {
  /** Lower-case extension without the dot; `""` when the name has none. */
  ext: string;
  isVideo: boolean;
  isSubtitle: boolean;
  /** `episodeCodeFromFileName(name)` — SxxEyy / 第N集, or null. */
  episodeCode: string | null;
}

/** Lower-case extension of a file name, without the leading dot. `""` for names
 *  with no real extension (including dot-files such as `.gitignore`). */
export function fileExtension(fileName: string): string {
  const base = fileName.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) {
    return "";
  }
  return base.slice(dot + 1).trim().toLowerCase();
}

/** Pure file-name classifier for the index: ext + isVideo/isSubtitle + optional
 *  episode code. A directory named `Movie.mkv` is NOT classified as a video — the
 *  scanner only calls this for non-directory entries. */
export function classifyDriveFileName(fileName: string): DriveFileClassification {
  const ext = fileExtension(fileName);
  const isVideo = ext.length > 0 && VIDEO_EXTENSION_SET.has(ext);
  const isSubtitle = ext.length > 0 && SUBTITLE_EXTENSION_SET.has(ext);
  return {
    ext,
    isVideo,
    isSubtitle,
    // Only media files carry an episode identity; an .nfo/.txt named S01E01 is
    // not an episode (and must not pollute episode-code groupings).
    episodeCode: isVideo || isSubtitle ? episodeCodeFromFileName(fileName) : null,
  };
}

/** Join a parent index path and a child name. Root children have no leading slash. */
export function joinDriveIndexPath(parentPath: string, name: string): string {
  const parent = parentPath.replace(/\/+$/, "");
  const child = name.replace(/^\/+/, "");
  if (!parent) {
    return child;
  }
  if (!child) {
    return parent;
  }
  return `${parent}/${child}`;
}

// ── Configuration / env ─────────────────────────────────────────────────────

export const DRIVE_INDEX_ROOT_ID = "0";
export const DRIVE_INDEX_DEFAULT_MAX_DEPTH = 64;

export const DEFAULT_DRIVE_INDEX_MIN_INTERVAL_MS = 1_000;
export const DEFAULT_DRIVE_INDEX_MAX_API_CALLS = 100_000;
/** Extra random spacing (0..jitterMs) added on top of MIN_INTERVAL_MS. */
export const DEFAULT_DRIVE_INDEX_JITTER_MS = 400;
/** Largest directory the index client/guard tolerates (single 115 `listItems`). */
export const DEFAULT_DRIVE_INDEX_MAX_DIRECTORY_ITEMS = 10_000;
export const DEFAULT_DRIVE_INDEX_RISK_BACKOFF_MS = 30 * 60_000;
export const DEFAULT_DRIVE_INDEX_ERROR_BACKOFF_MS = 60_000;
export const DEFAULT_DRIVE_INDEX_MAX_BACKOFF_MS = 6 * 60 * 60_000;

/** All tunables for the index scan, resolved from env (or passed explicitly). */
export interface DriveIndexConfig {
  minIntervalMs: number;
  maxApiCalls: number;
  jitterMs: number;
  maxDirectoryItems: number;
  riskBackoffMs: number;
  errorBackoffMs: number;
  maxBackoffMs: number;
}

function envInteger(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const trimmed = raw.trim();
  const value = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(
      `MEDIA_TRACK_115_INDEX_OPTION_INVALID: ${name} must be an integer >= ${min}, got "${raw}"`,
    );
  }
  return value;
}

/**
 * Resolve the drive-index tunables. Env vars (all optional):
 *   MEDIA_TRACK_115_INDEX_MIN_INTERVAL_MS       default 1000   (>= 0)
 *   MEDIA_TRACK_115_INDEX_MAX_API_CALLS         default 100000 (>= 1)
 *   MEDIA_TRACK_115_INDEX_JITTER_MS             default 400    (>= 0)
 *   MEDIA_TRACK_115_INDEX_MAX_DIRECTORY_ITEMS   default 10000  (>= 1)
 *   MEDIA_TRACK_115_INDEX_RISK_BACKOFF_MS       default 1800000 (>= 0)
 *   MEDIA_TRACK_115_INDEX_ERROR_BACKOFF_MS      default 60000  (>= 0)
 *   MEDIA_TRACK_115_INDEX_MAX_BACKOFF_MS        default 21600000 (>= 0)
 * Invalid values throw `MEDIA_TRACK_115_INDEX_OPTION_INVALID` instead of silently
 * falling back to a faster / smaller scan.
 */
export function resolveDriveIndexConfig(
  env: Record<string, string | undefined> = process.env,
): DriveIndexConfig {
  return {
    minIntervalMs: envInteger(
      env,
      "MEDIA_TRACK_115_INDEX_MIN_INTERVAL_MS",
      DEFAULT_DRIVE_INDEX_MIN_INTERVAL_MS,
      0,
    ),
    maxApiCalls: envInteger(
      env,
      "MEDIA_TRACK_115_INDEX_MAX_API_CALLS",
      DEFAULT_DRIVE_INDEX_MAX_API_CALLS,
      1,
    ),
    jitterMs: envInteger(env, "MEDIA_TRACK_115_INDEX_JITTER_MS", DEFAULT_DRIVE_INDEX_JITTER_MS, 0),
    maxDirectoryItems: envInteger(
      env,
      "MEDIA_TRACK_115_INDEX_MAX_DIRECTORY_ITEMS",
      DEFAULT_DRIVE_INDEX_MAX_DIRECTORY_ITEMS,
      1,
    ),
    riskBackoffMs: envInteger(
      env,
      "MEDIA_TRACK_115_INDEX_RISK_BACKOFF_MS",
      DEFAULT_DRIVE_INDEX_RISK_BACKOFF_MS,
      0,
    ),
    errorBackoffMs: envInteger(
      env,
      "MEDIA_TRACK_115_INDEX_ERROR_BACKOFF_MS",
      DEFAULT_DRIVE_INDEX_ERROR_BACKOFF_MS,
      0,
    ),
    maxBackoffMs: envInteger(
      env,
      "MEDIA_TRACK_115_INDEX_MAX_BACKOFF_MS",
      DEFAULT_DRIVE_INDEX_MAX_BACKOFF_MS,
      0,
    ),
  };
}

// ── 115 guard / executor factories ──────────────────────────────────────────

export interface DriveIndexGuardOptions {
  env?: Record<string, string | undefined>;
  /** Override `MEDIA_TRACK_115_INDEX_MIN_INTERVAL_MS`. */
  minIntervalMs?: number;
  /** Override `MEDIA_TRACK_115_INDEX_MAX_API_CALLS`. */
  maxApiCalls?: number;
  /** Override `MEDIA_TRACK_115_INDEX_JITTER_MS`. */
  jitterMs?: number;
  /** Override `MEDIA_TRACK_115_INDEX_MAX_DIRECTORY_ITEMS`. */
  maxDirectoryItems?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onEvent?: (event: Pan115ApiGuardEvent) => void;
}

/**
 * Build the dedicated guard for a full-account index scan. Defaults: 1000 ms
 * spacing + 0–400 ms random jitter, 100000-call ceiling, NO transfer/harness
 * reserves (the index never transfers), and a 10000-item per-listing tolerance.
 * `Pan115ApiGuard`'s own defaults are untouched for acquisition/patrol callers.
 */
export function createDriveIndexPan115ApiGuard(options: DriveIndexGuardOptions = {}): Pan115ApiGuard {
  const env = options.env ?? process.env;
  const config = resolveDriveIndexConfig(env);
  const guardOptions: Pan115ApiGuardOptions = {
    minDelayMs: options.minIntervalMs ?? config.minIntervalMs,
    minDelayJitterMs: options.jitterMs ?? config.jitterMs,
    maxCallsPerOperation: options.maxApiCalls ?? config.maxApiCalls,
    transferReserveCalls: 0,
    harnessReserveCalls: 0,
    maxListItemsPerResponse: options.maxDirectoryItems ?? config.maxDirectoryItems,
  };
  if (options.now !== undefined) guardOptions.now = options.now;
  if (options.sleep !== undefined) guardOptions.sleep = options.sleep;
  if (options.random !== undefined) guardOptions.random = options.random;
  if (options.onEvent !== undefined) guardOptions.onEvent = options.onEvent;
  return new Pan115ApiGuard(guardOptions);
}

export interface DriveIndexPan115ExecutorOptions extends DriveIndexGuardOptions {
  /** 115 cookie; defaults to `env.PAN115_COOKIE`. */
  cookie?: string;
  /** Injectable HTTP layer for the cookie client (tests / custom transport). */
  fetchJson?: Pan115FetchJson;
  /** Use a caller-supplied storage API instead of constructing a cookie client. */
  api?: Pan115StorageApi;
  /** Use a caller-supplied guard instead of building the index guard from env. */
  apiGuard?: Pan115ApiGuard;
  /** Delay between `/files` pages inside one large directory (client default 1200). */
  listPageDelayMs?: number;
  /** Page size for `/files` (client default 200). */
  listLimit?: number;
}

/**
 * Build the 115 executor used by the full-account drive index. It is a plain
 * `Storage115Executor` (so `apiCallCount()` is the guard's counter) wired to the
 * dedicated index guard and a cookie client whose per-directory item limit is
 * `MEDIA_TRACK_115_INDEX_MAX_DIRECTORY_ITEMS` (default 10000) — ordinary
 * acquisition clients keep their 1000-item cap. Use `executor.listDirectoryEntries`
 * (or pass the executor to `stepDriveIndexRun`); `listTree`/`listVideoFiles` on it
 * keep their normal root/parent protection.
 */
export function createDriveIndexPan115Executor(
  options: DriveIndexPan115ExecutorOptions = {},
): Storage115Executor {
  const env = options.env ?? process.env;
  const config = resolveDriveIndexConfig(env);
  const maxDirectoryItems = options.maxDirectoryItems ?? config.maxDirectoryItems;
  const guard =
    options.apiGuard ??
    createDriveIndexPan115ApiGuard({
      ...options,
      env,
      maxDirectoryItems,
    });
  let api: Pan115StorageApi;
  if (options.api !== undefined) {
    api = options.api;
  } else {
    const cookie = (options.cookie ?? env["PAN115_COOKIE"] ?? "").trim();
    const clientOptions: Pan115CookieClientOptions = {
      cookie,
      maxListTotal: maxDirectoryItems,
    };
    if (options.fetchJson !== undefined) clientOptions.fetchJson = options.fetchJson;
    if (options.listLimit !== undefined) clientOptions.listLimit = options.listLimit;
    if (options.listPageDelayMs !== undefined) clientOptions.listPageDelayMs = options.listPageDelayMs;
    api = new Pan115CookieClient(clientOptions);
  }
  return new Storage115Executor({ api, apiGuard: guard });
}

// ── Pure scanner state machine ──────────────────────────────────────────────

export function driveIndexRootQueueItem(): DriveIndexQueueItem {
  return { id: DRIVE_INDEX_ROOT_ID, path: "", parentId: null, depth: 0 };
}

/** JSON-serializable traversal progress. Persist this (the run stores it) and pass
 *  it back to `DriveIndexScanner` to resume at the next pending directory. */
export interface DriveIndexScannerState {
  queue: DriveIndexQueueItem[];
  scannedDirs: number;
  scannedFiles: number;
  apiCalls: number;
}

/** Injectable lister: list one directory's immediate children. The 115 executor's
 *  `listDirectoryEntries` is the production implementation. */
export type DriveDirectoryLister = (directoryId: string) => Promise<readonly DriveDirectoryEntry[]>;

export interface DriveIndexScannedDirectory {
  directory: DriveIndexQueueItem;
  /** Entries for the directory's children (folders + files), seen now. */
  entries: DriveIndexEntry[];
  /** Child directories enqueued for later scanning (depth-capped). */
  childDirectories: DriveIndexQueueItem[];
}

export interface DriveIndexScannerOptions {
  accountId: string;
  storageId: string;
  runId: string;
  lister: DriveDirectoryLister;
  /** Resume from a persisted queue (pass `run.queue`). Omit to start at root. */
  queue?: readonly DriveIndexQueueItem[];
  scannedDirs?: number;
  scannedFiles?: number;
  apiCalls?: number;
  /** Optional external counter (e.g. `executor.apiCallCount`); the scanner keeps
   *  `apiCalls` at least as high as this value so guard accounting is reflected. */
  apiCallCount?: () => number;
  /** Clock for entry timestamps. Default `new Date().toISOString()`. */
  now?: () => string;
  /** Maximum directory depth to LIST (root = 0). Default 64: directories at this
   *  depth are still listed (their children indexed) but not descended into. */
  maxDepth?: number;
}

/**
 * Pure, injectable-lister traversal state machine. No timers, no DB, no network:
 * call `scanNext()` one directory at a time (or `scanAll()` in tests) and persist
 * `state` between calls. On a lister error the failed directory is restored as
 * the next pending item and the error is rethrown, so the caller can save state
 * and resume without losing or skipping that directory.
 */
export class DriveIndexScanner {
  private readonly accountId: string;
  private readonly storageId: string;
  private readonly runId: string;
  private readonly lister: DriveDirectoryLister;
  private readonly apiCallCount: (() => number) | undefined;
  private readonly now: () => string;
  private readonly maxDepth: number;
  private readonly stack: DriveIndexQueueItem[];
  private scannedDirsCount: number;
  private scannedFilesCount: number;
  private apiCallsCount: number;

  constructor(options: DriveIndexScannerOptions) {
    this.accountId = options.accountId;
    this.storageId = options.storageId;
    this.runId = options.runId;
    this.lister = options.lister;
    this.apiCallCount = options.apiCallCount;
    this.now = options.now ?? (() => new Date().toISOString());
    this.maxDepth = Math.max(0, Math.floor(options.maxDepth ?? DRIVE_INDEX_DEFAULT_MAX_DEPTH));
    this.stack =
      options.queue === undefined
        ? [driveIndexRootQueueItem()]
        : options.queue.map((item) => ({
            id: item.id,
            path: item.path,
            parentId: item.parentId,
            depth: item.depth,
          }));
    this.scannedDirsCount = Math.max(0, Math.floor(options.scannedDirs ?? 0));
    this.scannedFilesCount = Math.max(0, Math.floor(options.scannedFiles ?? 0));
    this.apiCallsCount = Math.max(0, Math.floor(options.apiCalls ?? 0));
  }

  /** A copy of the current, JSON-serializable progress. */
  get state(): DriveIndexScannerState {
    return {
      queue: this.stack.map((item) => ({ ...item })),
      scannedDirs: this.scannedDirsCount,
      scannedFiles: this.scannedFilesCount,
      apiCalls: this.apiCallsCount,
    };
  }

  /** True once no pending directories remain. */
  get done(): boolean {
    return this.stack.length === 0;
  }

  get pendingCount(): number {
    return this.stack.length;
  }

  /**
   * List the next pending directory (DFS stack: the last queued item is next).
   * Returns null when the queue is empty. Throws on lister failure AFTER restoring
   * the directory to the stack and advancing the attempted-call counter.
   */
  async scanNext(): Promise<DriveIndexScannedDirectory | null> {
    const directory = this.stack.pop();
    if (directory === undefined) {
      return null;
    }
    this.apiCallsCount += 1;
    let listed: readonly DriveDirectoryEntry[];
    try {
      listed = await this.lister(directory.id);
    } catch (error) {
      this.syncExternalCallCount();
      // Retry this directory first on the next attempt (stack: last = next).
      this.stack.push(directory);
      throw error;
    }
    this.syncExternalCallCount();

    const seenAt = this.now();
    const byFileId = new Map<string, DriveIndexEntry>();
    const childDirectories: DriveIndexQueueItem[] = [];
    for (const item of listed) {
      const fileId = typeof item.id === "string" ? item.id : String(item.id ?? "");
      if (!fileId) {
        continue;
      }
      const name = typeof item.name === "string" ? item.name : "";
      const path = joinDriveIndexPath(directory.path, name);
      const base = {
        accountId: this.accountId,
        storageId: this.storageId,
        fileId,
        parentId: directory.id,
        name,
        path,
        firstSeenAt: seenAt,
        lastSeenAt: seenAt,
        lastSyncRunId: this.runId,
        missingAt: null,
      };
      if (item.isDir) {
        byFileId.set(fileId, {
          ...base,
          isDir: true,
          sizeBytes: 0,
          ext: "",
          isVideo: false,
          isSubtitle: false,
          episodeCode: null,
        });
        const childDepth = directory.depth + 1;
        if (childDepth <= this.maxDepth) {
          childDirectories.push({
            id: fileId,
            path,
            parentId: directory.id,
            depth: childDepth,
          });
        }
      } else {
        const classification = classifyDriveFileName(name);
        byFileId.set(fileId, {
          ...base,
          isDir: false,
          sizeBytes: normalizeSizeBytes(item.sizeBytes),
          ext: classification.ext,
          isVideo: classification.isVideo,
          isSubtitle: classification.isSubtitle,
          episodeCode: classification.episodeCode,
        });
      }
    }

    const entries = [...byFileId.values()];
    let filesInDirectory = 0;
    for (const entry of entries) {
      if (!entry.isDir) {
        filesInDirectory += 1;
      }
    }
    this.scannedDirsCount += 1;
    this.scannedFilesCount += filesInDirectory;
    // DFS: append children so the LAST one is popped (scanned) next; keeps the
    // persisted pending queue small even for very wide trees.
    for (const child of childDirectories) {
      this.stack.push(child);
    }
    return { directory, entries, childDirectories };
  }

  /**
   * Scan up to `maxDirectories` directories, returning each directory's result.
   * Stops early when the queue empties; rethrows (with the failed directory
   * restored and prior progress kept in `state`) if a lister call fails. Intended
   * for pure traversal tests and batch reporting; the DB-backed stepper drives
   * `scanNext()` itself so it can persist partial batches around an error.
   */
  async scanAll(maxDirectories = Number.POSITIVE_INFINITY): Promise<DriveIndexScannedDirectory[]> {
    const limit = Number.isFinite(maxDirectories)
      ? Math.max(0, Math.floor(maxDirectories))
      : Number.POSITIVE_INFINITY;
    const results: DriveIndexScannedDirectory[] = [];
    while (results.length < limit) {
      const next = await this.scanNext();
      if (next === null) {
        break;
      }
      results.push(next);
    }
    return results;
  }

  private syncExternalCallCount(): void {
    if (this.apiCallCount === undefined) {
      return;
    }
    const reported = this.apiCallCount();
    if (Number.isFinite(reported) && reported > this.apiCallsCount) {
      this.apiCallsCount = Math.floor(reported);
    }
  }
}

function normalizeSizeBytes(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.trunc(value);
}

// ── Error classification ────────────────────────────────────────────────────

export interface DriveIndexErrorClassification {
  reason: DriveIndexPauseReason;
  message: string;
}

/** Classify a scan failure into a pause reason. Risk-control / rate-limit errors
 *  (and the index API budget) get the long escalating risk backoff; a dead cookie
 *  gets the maximum backoff; everything else gets the short error backoff. */
export function classifyDriveIndexError(error: unknown): DriveIndexErrorClassification {
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : String(error ?? "unknown error");
  if (error instanceof Pan115RiskControlError || isPan115RiskControlSignal(message)) {
    if (/budget exhausted|maxCallsPerOperation=/i.test(message)) {
      return { reason: "api_budget", message };
    }
    return { reason: "risk_control", message };
  }
  // The default HTTP transport surfaces a 429 as `PAN115_HTTP_FAILED: 429` (not a
  // 115 JSON body), so the guard's message patterns do not recognise it. It is
  // still 115 throttling: give it the long risk backoff rather than a short retry.
  if (/PAN115_HTTP_FAILED:\s*429\b|HTTP[_\s-]*429\b|status[=:\s]+429\b|\bcode[=:\s]+429\b/i.test(message)) {
    return { reason: "risk_control", message };
  }
  if (
    isPan115AuthError(error) ||
    /PAN115_AUTH_FAILED|PAN115_COOKIE is required|登录超时|请重新登录|未登录/.test(message)
  ) {
    return { reason: "auth", message };
  }
  return { reason: "error", message };
}

// ── DB row mapping / shared query helpers ───────────────────────────────────

export interface DriveIndexRunRow {
  id: string;
  account_id: string;
  storage_id: string;
  status: string;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
  payload: unknown;
}

export interface DriveIndexEntryRow {
  storage_id: string;
  account_id: string;
  file_id: string;
  parent_id: string;
  name: string;
  path: string;
  is_dir: boolean | number;
  size_bytes: number | string;
  ext: string;
  is_video: boolean | number;
  is_subtitle: boolean | number;
  episode_code: string | null;
  first_seen_at: string;
  last_seen_at: string;
  last_sync_run_id: string;
  missing_at: string | null;
}

/** Column list shared by the Postgres/SQLite `drive_file_index` readers; matches
 *  `DriveIndexEntryRow` field-for-field. */
export const DRIVE_INDEX_ENTRY_COLUMNS =
  "storage_id, account_id, file_id, parent_id, name, path, is_dir, size_bytes, ext, is_video, is_subtitle, episode_code, first_seen_at, last_seen_at, last_sync_run_id, missing_at";

const DRIVE_INDEX_RUN_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "paused",
  "completed",
  "failed",
]);

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback = ""): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return fallback;
}

function asNullableString(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return null;
}

function asNonNegativeInt(value: unknown, fallback = 0): number {
  const numeric = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : fallback;
}

function asRunStatus(value: unknown, fallback: DriveIndexRunStatus = "running"): DriveIndexRunStatus {
  return typeof value === "string" && DRIVE_INDEX_RUN_STATUSES.has(value)
    ? (value as DriveIndexRunStatus)
    : fallback;
}

function asPauseReason(value: unknown): DriveIndexPauseReason | null {
  return value === "risk_control" || value === "api_budget" || value === "auth" || value === "error"
    ? value
    : null;
}

/** Rehydrate a `DriveIndexRun` from a `drive_index_runs` row (Postgres jsonb is
 *  already an object; SQLite text is parsed here). Identity/status/time come from
 *  the indexed columns; queue/counters/error state from the payload. */
export function driveIndexRunFromRow(row: DriveIndexRunRow): DriveIndexRun {
  let payloadRaw: unknown = row.payload;
  if (typeof payloadRaw === "string") {
    try {
      payloadRaw = JSON.parse(payloadRaw);
    } catch {
      payloadRaw = {};
    }
  }
  const payload = asRecord(payloadRaw);
  const rawQueue = Array.isArray(payload["queue"]) ? payload["queue"] : [];
  const queue: DriveIndexQueueItem[] = [];
  for (const raw of rawQueue) {
    const item = asRecord(raw);
    const id = asString(item["id"]).trim();
    if (!id) {
      continue;
    }
    const parentRaw = item["parentId"];
    queue.push({
      id,
      path: asString(item["path"]),
      parentId: typeof parentRaw === "string" && parentRaw.length > 0 ? parentRaw : null,
      depth: asNonNegativeInt(item["depth"], 0),
    });
  }
  const finishedRaw = row.finished_at ?? payload["finishedAt"];
  const maxDepthRaw = payload["maxDepth"];
  return {
    id: asString(row.id, asString(payload["id"])),
    accountId: asString(row.account_id, asString(payload["accountId"])),
    storageId: asString(row.storage_id, asString(payload["storageId"])),
    status: asRunStatus(row.status, asRunStatus(payload["status"])),
    startedAt: asString(row.started_at, asString(payload["startedAt"])),
    updatedAt: asString(row.updated_at, asString(payload["updatedAt"])),
    finishedAt: finishedRaw === null || finishedRaw === undefined || finishedRaw === "" ? null : asString(finishedRaw),
    scannedDirs: asNonNegativeInt(payload["scannedDirs"]),
    scannedFiles: asNonNegativeInt(payload["scannedFiles"]),
    apiCalls: asNonNegativeInt(payload["apiCalls"]),
    error: asNullableString(payload["error"]),
    pauseReason: asPauseReason(payload["pauseReason"]),
    backoffUntil: asNullableString(payload["backoffUntil"]),
    consecutivePauses: asNonNegativeInt(payload["consecutivePauses"]),
    missingMarked: asNonNegativeInt(payload["missingMarked"]),
    missingMarkedAt: asNullableString(payload["missingMarkedAt"]),
    maxDepth:
      maxDepthRaw === undefined
        ? DRIVE_INDEX_DEFAULT_MAX_DEPTH
        : asNonNegativeInt(maxDepthRaw, DRIVE_INDEX_DEFAULT_MAX_DEPTH),
    queue,
  };
}

/** Rehydrate one `drive_file_index` row. Booleans are normalised across engines
 *  (Postgres boolean / SQLite 0|1) and `size_bytes` across bigint-string/number. */
export function driveIndexEntryFromRow(row: DriveIndexEntryRow): DriveIndexEntry {
  const size = Number(row.size_bytes ?? 0);
  return {
    accountId: asString(row.account_id),
    storageId: asString(row.storage_id),
    fileId: asString(row.file_id),
    parentId: asString(row.parent_id),
    name: asString(row.name),
    path: asString(row.path),
    isDir: Boolean(row.is_dir),
    sizeBytes: Number.isFinite(size) && size > 0 ? Math.trunc(size) : 0,
    ext: asString(row.ext),
    isVideo: Boolean(row.is_video),
    isSubtitle: Boolean(row.is_subtitle),
    episodeCode: row.episode_code === null || row.episode_code === undefined ? null : String(row.episode_code),
    firstSeenAt: asString(row.first_seen_at),
    lastSeenAt: asString(row.last_seen_at),
    lastSyncRunId: asString(row.last_sync_run_id),
    missingAt: row.missing_at === null || row.missing_at === undefined ? null : String(row.missing_at),
  };
}

/** Normalise a `.mkv`/`MKV`/`mkv` ext filter to the stored form `mkv`. */
export function normalizeDriveIndexExt(value: string | undefined | null): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const normalized = value.trim().replace(/^\.+/, "").toLowerCase();
  return normalized.length > 0 ? normalized : undefined;
}

/** Strip trailing slashes from a path prefix; empty prefix means "no filter". */
export function normalizeDriveIndexPathPrefix(value: string | undefined | null): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const normalized = value.replace(/\/+$/, "");
  return normalized.length > 0 ? normalized : undefined;
}

/** Escape `\`, `%`, `_` for a LIKE/ILIKE pattern using `ESCAPE '\'`. */
export function escapeDriveIndexLikePattern(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export const DRIVE_INDEX_QUERY_DEFAULT_LIMIT = 500;
export const DRIVE_INDEX_QUERY_MAX_LIMIT = 5_000;

export function clampDriveIndexQueryLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DRIVE_INDEX_QUERY_DEFAULT_LIMIT;
  }
  return Math.min(DRIVE_INDEX_QUERY_MAX_LIMIT, Math.max(1, Math.floor(value)));
}

export function clampDriveIndexQueryOffset(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(value)));
}

/** Page size for `listDriveIndexRuns`: default 20, clamped to 1..200. */
export function clampDriveIndexRunLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 20;
  }
  return Math.min(200, Math.max(1, Math.floor(value)));
}

/** Deterministic ordering shared by every repository engine for
 *  `listDriveIndexEntries`: directories first, then path, then fileId. */
export function compareDriveIndexEntries(a: DriveIndexEntry, b: DriveIndexEntry): number {
  if (a.isDir !== b.isDir) {
    return a.isDir ? -1 : 1;
  }
  if (a.path !== b.path) {
    return a.path < b.path ? -1 : 1;
  }
  if (a.fileId !== b.fileId) {
    return a.fileId < b.fileId ? -1 : 1;
  }
  return 0;
}

/** In-memory implementation of the `listDriveIndexEntries` query semantics; kept
 *  next to the query type so InMemory stays in lockstep with the SQL engines. */
export function queryDriveIndexEntriesInMemory(
  entries: Iterable<DriveIndexEntry>,
  query: DriveIndexEntryQuery,
): DriveIndexEntry[] {
  const ext = normalizeDriveIndexExt(query.ext);
  const prefix = normalizeDriveIndexPathPrefix(query.pathPrefix);
  const contains = query.nameContains === undefined ? undefined : query.nameContains.toLowerCase();
  const missingOnly = query.missingOnly === true;
  const includeMissing = query.includeMissing !== false;
  const matched: DriveIndexEntry[] = [];
  for (const entry of entries) {
    if (entry.storageId !== query.storageId) continue;
    if (query.accountId !== undefined && entry.accountId !== query.accountId) continue;
    if (query.parentId !== undefined && entry.parentId !== query.parentId) continue;
    if (query.path !== undefined && entry.path !== query.path) continue;
    if (prefix !== undefined && entry.path !== prefix && !entry.path.startsWith(`${prefix}/`)) continue;
    if (query.name !== undefined && entry.name !== query.name) continue;
    if (contains !== undefined && !entry.name.toLowerCase().includes(contains)) continue;
    if (ext !== undefined && entry.ext !== ext) continue;
    if (query.isVideo !== undefined && entry.isVideo !== query.isVideo) continue;
    if (query.isSubtitle !== undefined && entry.isSubtitle !== query.isSubtitle) continue;
    if (query.isDir !== undefined && entry.isDir !== query.isDir) continue;
    if (missingOnly) {
      if (entry.missingAt === null) continue;
    } else if (!includeMissing && entry.missingAt !== null) {
      continue;
    }
    matched.push(entry);
  }
  matched.sort(compareDriveIndexEntries);
  const offset = clampDriveIndexQueryOffset(query.offset);
  const limit = clampDriveIndexQueryLimit(query.limit);
  return matched.slice(offset, offset + limit).map((entry) => ({ ...entry }));
}

export const DRIVE_INDEX_UPSERT_CHUNK_SIZE = 250;

/** Deduplicate a batch by `(storageId, fileId)`; the LAST occurrence wins. SQL
 *  `ON CONFLICT DO UPDATE` must not touch the same row twice in one statement, so
 *  both SQL engines write these deduped batches. */
export function dedupeDriveIndexEntries(entries: readonly DriveIndexEntry[]): DriveIndexEntry[] {
  const byKey = new Map<string, DriveIndexEntry>();
  for (const entry of entries) {
    byKey.set(`${entry.storageId}\u0000${entry.fileId}`, entry);
  }
  return [...byKey.values()];
}

export function chunkDriveIndexEntries(
  entries: readonly DriveIndexEntry[],
  size: number = DRIVE_INDEX_UPSERT_CHUNK_SIZE,
): DriveIndexEntry[][] {
  const chunkSize = Math.max(1, Math.floor(size));
  const chunks: DriveIndexEntry[][] = [];
  for (let index = 0; index < entries.length; index += chunkSize) {
    chunks.push(entries.slice(index, index + chunkSize));
  }
  return chunks;
}

// ── Run lifecycle + DB-backed stepper ───────────────────────────────────────

export interface CreateDriveIndexRunRecordInput {
  accountId: string;
  storageId: string;
  /** Explicit run id (defaults to `drive_index_<uuid>`). */
  id?: string;
  /** ISO start time (defaults to now). */
  now?: string;
  /** Max tree depth to descend (root = 0; default 64). */
  maxDepth?: number;
}

/** Build (but do not persist) a fresh full-account run with the root queued. */
export function createDriveIndexRunRecord(input: CreateDriveIndexRunRecordInput): DriveIndexRun {
  const now = input.now ?? new Date().toISOString();
  const maxDepth = Math.max(0, Math.floor(input.maxDepth ?? DRIVE_INDEX_DEFAULT_MAX_DEPTH));
  return {
    id: input.id ?? `drive_index_${randomUUID()}`,
    accountId: input.accountId,
    storageId: input.storageId,
    status: "running",
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    scannedDirs: 0,
    scannedFiles: 0,
    apiCalls: 0,
    error: null,
    pauseReason: null,
    backoffUntil: null,
    consecutivePauses: 0,
    missingMarked: 0,
    missingMarkedAt: null,
    maxDepth,
    queue: [driveIndexRootQueueItem()],
  };
}

export interface StartDriveIndexRunInput extends CreateDriveIndexRunRecordInput {
  repository: Pick<WorkflowRepository, "createDriveIndexRun">;
}

/** Create and persist a new run, queued at the 115 account root (`cid "0"`). */
export async function startDriveIndexRun(input: StartDriveIndexRunInput): Promise<DriveIndexRun> {
  const { repository, ...recordInput } = input;
  const run = createDriveIndexRunRecord(recordInput);
  await repository.createDriveIndexRun(run);
  return run;
}

/** Minimal repository surface the stepper needs (satisfied by every
 *  WorkflowRepository: InMemory, SQLite, Postgres). */
export type DriveIndexRepositoryPort = Pick<
  WorkflowRepository,
  | "getDriveIndexRun"
  | "updateDriveIndexRun"
  | "upsertDriveIndexEntries"
  | "markMissingDriveIndexEntries"
>;

export interface DriveIndexStepOptions {
  repository: DriveIndexRepositoryPort;
  /** The persisted run to advance (see `startDriveIndexRun` / `getLatestDriveIndexRun`). */
  runId: string;
  /** 115 executor (needs `listDirectoryEntries`). Ignored when `lister` is given. */
  executor?: Pick<StorageExecutor, "listDirectoryEntries" | "apiCallCount">;
  /** Inject a lister directly (tests, custom drives). Takes precedence over `executor`. */
  lister?: DriveDirectoryLister;
  /** How many directories to list in this call (default 1). Each listing is paced
   *  by the executor's guard; pick a batch size that keeps the scheduler tick short. */
  maxDirectories?: number;
  /** Injectable clock (epoch ms) for timestamps/backoff; defaults to Date.now. */
  nowMs?: () => number;
  /** Backoff tunables. Defaults to `resolveDriveIndexConfig(process.env)` — the
   *  constants above unless the MEDIA_TRACK_115_INDEX_*_BACKOFF_MS env vars are set. */
  config?: Pick<DriveIndexConfig, "riskBackoffMs" | "errorBackoffMs" | "maxBackoffMs">;
  /** When the final directory finishes, mark entries not seen by this run as
   *  missing (default true). Set false to defer missing marking to the caller. */
  markMissingOnComplete?: boolean;
}

export interface DriveIndexStepResult {
  /** The run as persisted after this call. */
  run: DriveIndexRun;
  status: DriveIndexRunStatus;
  /** True when no work was attempted (run already completed, or still in backoff). */
  skipped: boolean;
  /** Directories successfully listed in this call. */
  directoriesScanned: number;
  /** Index rows upserted in this call (unique by storageId+fileId). */
  entriesUpserted: number;
  /** Missing rows newly marked by this call (only when it completed the run). */
  missingMarked: number;
  pauseReason: DriveIndexPauseReason | null;
  backoffUntil: string | null;
  error: string | null;
}

/**
 * Advance a persisted drive-index run by at most `maxDirectories` directory
 * listings. One call:
 *   1. is a no-op when the run is `completed` or still inside `backoffUntil`;
 *   2. lists up to `maxDirectories` pending directories via the injected lister /
 *      executor (each listing goes through the 115 API guard);
 *   3. bulk-upserts every entry seen in one repository call;
 *   4. persists the remaining queue + counters + status:
 *        - `running` when more directories remain,
 *        - `completed` when the queue is empty — then marks entries not seen in
 *          this run as missing (`markMissingDriveIndexEntries`),
 *        - `paused` (+ `pauseReason`, `backoffUntil`, `error`) on any lister error,
 *          with the failed directory restored to the queue so nothing is skipped.
 * It never loops on errors and never sets a timer. The caller schedules the next
 * call; a paused run may be resumed after `backoffUntil` with a fresh executor
 * (the old guard's circuit may still be open).
 */
export async function stepDriveIndexRun(options: DriveIndexStepOptions): Promise<DriveIndexStepResult> {
  const { repository, runId } = options;
  const nowMsFn = options.nowMs ?? Date.now;
  const startMs = nowMsFn();
  const run = await repository.getDriveIndexRun(runId);
  if (run === null) {
    throw new Error(`DRIVE_INDEX_RUN_NOT_FOUND: ${runId}`);
  }
  const skip = (): DriveIndexStepResult => ({
    run,
    status: run.status,
    skipped: true,
    directoriesScanned: 0,
    entriesUpserted: 0,
    missingMarked: 0,
    pauseReason: run.pauseReason,
    backoffUntil: run.backoffUntil,
    error: run.error,
  });
  if (run.status === "completed") {
    return skip();
  }
  if ((run.status === "paused" || run.status === "failed") && run.backoffUntil !== null) {
    const untilMs = Date.parse(run.backoffUntil);
    if (Number.isFinite(untilMs) && startMs < untilMs) {
      return skip();
    }
  }

  let lister = options.lister;
  const executor = options.executor;
  if (lister === undefined && executor !== undefined && typeof executor.listDirectoryEntries === "function") {
    const listEntries = executor.listDirectoryEntries.bind(executor);
    lister = (directoryId: string) => listEntries(directoryId);
  }
  if (lister === undefined) {
    throw new Error(
      "DRIVE_INDEX_LISTER_REQUIRED: pass a StorageExecutor implementing listDirectoryEntries (115) or an explicit lister",
    );
  }
  const externalCallCount =
    executor !== undefined && typeof executor.apiCallCount === "function"
      ? executor.apiCallCount.bind(executor)
      : undefined;

  const maxDirectories = Math.max(1, Math.floor(options.maxDirectories ?? 1));
  const scannerOptions: DriveIndexScannerOptions = {
    accountId: run.accountId,
    storageId: run.storageId,
    runId: run.id,
    lister,
    queue: run.queue,
    scannedDirs: run.scannedDirs,
    scannedFiles: run.scannedFiles,
    apiCalls: run.apiCalls,
    now: () => new Date(nowMsFn()).toISOString(),
    maxDepth: run.maxDepth,
  };
  if (externalCallCount !== undefined) {
    scannerOptions.apiCallCount = externalCallCount;
  }
  const scanner = new DriveIndexScanner(scannerOptions);

  const scanned: DriveIndexScannedDirectory[] = [];
  const entriesById = new Map<string, DriveIndexEntry>();
  let scanError: unknown;
  let hasScanError = false;
  for (let index = 0; index < maxDirectories; index += 1) {
    let result: DriveIndexScannedDirectory | null;
    try {
      result = await scanner.scanNext();
    } catch (error) {
      scanError = error;
      hasScanError = true;
      break;
    }
    if (result === null) {
      break;
    }
    scanned.push(result);
    for (const entry of result.entries) {
      entriesById.set(`${entry.storageId}\u0000${entry.fileId}`, entry);
    }
  }

  const state = scanner.state;
  const entries = [...entriesById.values()];
  const entriesUpserted = entries.length > 0 ? await repository.upsertDriveIndexEntries(entries) : 0;
  const endMs = nowMsFn();
  const endIso = new Date(endMs).toISOString();
  const baseUpdated: DriveIndexRun = {
    ...run,
    queue: state.queue,
    scannedDirs: state.scannedDirs,
    scannedFiles: state.scannedFiles,
    apiCalls: state.apiCalls,
    updatedAt: endIso,
  };

  if (hasScanError) {
    const classification = classifyDriveIndexError(scanError);
    // Explicit `config` wins; otherwise honour the same env vars the executor
    // factory reads, so a scheduler that forgets to pass config still backs off
    // exactly as MEDIA_TRACK_115_INDEX_*_BACKOFF_MS specifies (defaults match).
    const config = options.config ?? resolveDriveIndexConfig(process.env);
    const riskBaseMs = config.riskBackoffMs;
    const errorBaseMs = config.errorBackoffMs;
    const maxBackoffMs = Math.max(0, config.maxBackoffMs);
    const baseMs =
      classification.reason === "risk_control" || classification.reason === "api_budget"
        ? riskBaseMs
        : classification.reason === "auth"
          ? maxBackoffMs
          : errorBaseMs;
    // A pause after real progress starts a new incident (count 1); repeated pauses
    // with zero progress double the wait so a scheduler cannot hammer 115.
    const pauses = scanned.length > 0 ? 1 : Math.min(1_000, Math.max(1, run.consecutivePauses + 1));
    const backoffMs = Math.max(0, Math.min(maxBackoffMs, baseMs * 2 ** (pauses - 1)));
    const backoffUntil = new Date(endMs + backoffMs).toISOString();
    const paused: DriveIndexRun = {
      ...baseUpdated,
      status: "paused",
      finishedAt: null,
      error: classification.message,
      pauseReason: classification.reason,
      backoffUntil,
      consecutivePauses: pauses,
    };
    await repository.updateDriveIndexRun(paused);
    return {
      run: paused,
      status: paused.status,
      skipped: false,
      directoriesScanned: scanned.length,
      entriesUpserted,
      missingMarked: 0,
      pauseReason: paused.pauseReason,
      backoffUntil: paused.backoffUntil,
      error: paused.error,
    };
  }

  if (state.queue.length > 0) {
    const running: DriveIndexRun = {
      ...baseUpdated,
      status: "running",
      finishedAt: null,
      error: null,
      pauseReason: null,
      backoffUntil: null,
      consecutivePauses: 0,
    };
    await repository.updateDriveIndexRun(running);
    return {
      run: running,
      status: running.status,
      skipped: false,
      directoriesScanned: scanned.length,
      entriesUpserted,
      missingMarked: 0,
      pauseReason: null,
      backoffUntil: null,
      error: null,
    };
  }

  // Queue empty: the whole tree has been listed by this run. Only now is it safe
  // to mark entries that were not seen by this run as missing.
  let missingMarked = 0;
  if (options.markMissingOnComplete !== false) {
    missingMarked = await repository.markMissingDriveIndexEntries({
      storageId: run.storageId,
      runId: run.id,
      now: endIso,
    });
  }
  const completed: DriveIndexRun = {
    ...baseUpdated,
    status: "completed",
    finishedAt: endIso,
    error: null,
    pauseReason: null,
    backoffUntil: null,
    consecutivePauses: 0,
    missingMarked: run.missingMarked + missingMarked,
    missingMarkedAt: endIso,
  };
  await repository.updateDriveIndexRun(completed);
  return {
    run: completed,
    status: completed.status,
    skipped: false,
    directoriesScanned: scanned.length,
    entriesUpserted,
    missingMarked,
    pauseReason: null,
    backoffUntil: null,
    error: null,
  };
}
