import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyDriveFileName,
  createDriveIndexPan115ApiGuard,
  createDriveIndexPan115Executor,
  createDriveIndexRunRecord,
  DRIVE_INDEX_ROOT_ID,
  DriveIndexScanner,
  fileExtension,
  joinDriveIndexPath,
  resolveDriveIndexConfig,
  startDriveIndexRun,
  stepDriveIndexRun,
  type DriveDirectoryLister,
  type DriveIndexScannedDirectory,
  type DriveIndexScannerState,
  type DriveIndexStepResult,
} from "../src/drive-index.js";
import { InMemoryWorkflowRepository } from "../src/repository.js";
import { createSqliteWorkflowRepository } from "../src/sqlite.js";
import { Pan115AuthError } from "../src/pan115-cookie-client.js";
import type { DriveDirectoryEntry } from "../src/ports.js";
import {
  Pan115ApiGuard,
  Pan115RiskControlError,
  Storage115Executor,
  type Pan115ActionResult,
  type Pan115DirectoryInfo,
  type Pan115Item,
  type Pan115OfflineTask,
  type Pan115StorageApi,
} from "../src/storage-115-executor.js";

const T0 = "2026-10-01T00:00:00.000Z";
const T0_MS = Date.parse(T0);

// A small 115 tree: root -> Movies -> Extras / Empty Folder; root -> TV Shows ->
// Some Show (2024) -> Season 01 (4 files). 7 directories, 9 files, 15 entries.
const TREE: Record<string, DriveDirectoryEntry[]> = {
  "0": [
    { id: "10", name: "Movies", isDir: true },
    { id: "20", name: "TV Shows", isDir: true },
    { id: "f_root_readme", name: "readme.txt", isDir: false, sizeBytes: 12 },
    { id: "f_root_video", name: "Root.Trailer.2020.mp4", isDir: false, sizeBytes: 1000 },
  ],
  "10": [
    { id: "f_inception", name: "Inception.2010.1080p.mkv", isDir: false, sizeBytes: 5000 },
    { id: "11", name: "Extras", isDir: true },
    { id: "12", name: "Empty Folder", isDir: true },
  ],
  "11": [
    { id: "f_trailer", name: "trailer.mp4", isDir: false, sizeBytes: 300 },
    { id: "f_inc_srt", name: "Inception.2010.chs.srt", isDir: false, sizeBytes: 40 },
  ],
  "12": [],
  "20": [{ id: "21", name: "Some Show (2024)", isDir: true }],
  "21": [{ id: "22", name: "Season 01", isDir: true }],
  "22": [
    { id: "f_e1", name: "Some.Show.S01E01.1080p.mkv", isDir: false, sizeBytes: 2000 },
    { id: "f_e1_ass", name: "Some.Show.S01E01.chs.ass", isDir: false, sizeBytes: 30 },
    { id: "f_e1_nfo", name: "Some.Show.S01E01.nfo", isDir: false, sizeBytes: 5 },
    { id: "f_e2", name: "Some.Show.S01E02.1080p.mp4", isDir: false, sizeBytes: 2100 },
  ],
};

const ALL_ENTRY_IDS = Object.values(TREE)
  .flat()
  .map((entry) => entry.id)
  .sort();
const TREE_FILE_BYTES = Object.values(TREE)
  .flat()
  .filter((entry) => !entry.isDir)
  .reduce((sum, entry) => sum + (entry.sizeBytes ?? 0), 0);

const treeLister: DriveDirectoryLister = async (directoryId) => TREE[directoryId] ?? [];

function pan115Tree(): Record<string, Pan115Item[]> {
  const out: Record<string, Pan115Item[]> = {};
  for (const [cid, entries] of Object.entries(TREE)) {
    out[cid] = entries.map((entry) =>
      entry.isDir
        ? { cid: entry.id, n: entry.name, fc: "0" }
        : { fid: entry.id, n: entry.name, s: String(entry.sizeBytes ?? 0), fc: "1" },
    );
  }
  return out;
}

class FakePan115Api implements Pan115StorageApi {
  readonly directories: Record<string, Pan115Item[]>;
  readonly listCalls: string[] = [];
  failOnDirectory: string | null = null;
  failure: Error = new Error("boom");

  constructor(directories: Record<string, Pan115Item[]>) {
    this.directories = directories;
  }

  async listItems(input: { directoryId: string }): Promise<Pan115Item[]> {
    this.listCalls.push(input.directoryId);
    if (this.failOnDirectory === input.directoryId) {
      throw this.failure;
    }
    return [...(this.directories[input.directoryId] ?? [])];
  }

  async createFolder(): Promise<never> {
    throw new Error("not used");
  }
  async getDirectoryInfo(): Promise<Pan115DirectoryInfo | null> {
    return null;
  }
  async receiveShare(): Promise<Pan115ActionResult> {
    throw new Error("not used");
  }
  async addOfflineTask(): Promise<Pan115ActionResult> {
    throw new Error("not used");
  }
  async removeOfflineTask(): Promise<Pan115ActionResult> {
    throw new Error("not used");
  }
  async listOfflineTasks(): Promise<Pan115OfflineTask[]> {
    return [];
  }
  async moveItems(): Promise<Pan115ActionResult> {
    throw new Error("not used");
  }
  async deleteItems(): Promise<Pan115ActionResult> {
    throw new Error("not used");
  }
  async renameFile(): Promise<Pan115ActionResult> {
    throw new Error("not used");
  }
}

function fastExecutor(api: FakePan115Api, maxCalls = 1000): Storage115Executor {
  return new Storage115Executor({
    api,
    apiGuard: new Pan115ApiGuard({ minDelayMs: 0, maxCallsPerOperation: maxCalls }),
  });
}

async function drain(
  runId: string,
  repository: InMemoryWorkflowRepository,
  executor: Storage115Executor,
  input: { maxDirectories?: number; nowMs?: () => number } = {},
): Promise<DriveIndexStepResult[]> {
  const results: DriveIndexStepResult[] = [];
  for (let guard = 0; guard < 100; guard += 1) {
    const result = await stepDriveIndexRun({
      repository,
      runId,
      executor,
      maxDirectories: input.maxDirectories ?? 10,
      nowMs: input.nowMs ?? (() => T0_MS),
    });
    results.push(result);
    if (result.status === "completed" || result.status === "paused" || result.skipped) {
      break;
    }
  }
  return results;
}

describe("drive-index file classification", () => {
  it("infers ext, video/subtitle and episode code from file names", () => {
    expect(classifyDriveFileName("Movie.2020.2160p.REMUX.mkv")).toEqual({
      ext: "mkv",
      isVideo: true,
      isSubtitle: false,
      episodeCode: null,
    });
    expect(classifyDriveFileName("Show.S02E03.1080p.WEB-DL.mp4")).toEqual({
      ext: "mp4",
      isVideo: true,
      isSubtitle: false,
      episodeCode: "S02E03",
    });
    expect(classifyDriveFileName("第12集.ass")).toEqual({
      ext: "ass",
      isVideo: false,
      isSubtitle: true,
      episodeCode: "S01E12",
    });
    expect(classifyDriveFileName("Show.S01E01.chs.ass")).toEqual({
      ext: "ass",
      isVideo: false,
      isSubtitle: true,
      episodeCode: "S01E01",
    });
    for (const subtitle of ["srt", "ssa", "vtt", "sup", "sub", "idx", "smi"]) {
      const classified = classifyDriveFileName(`Movie.${subtitle}`);
      expect(classified.isSubtitle).toBe(true);
      expect(classified.isVideo).toBe(false);
      expect(classified.ext).toBe(subtitle);
    }
    for (const video of ["mkv", "mp4", "ts", "m2ts", "avi", "mov", "webm", "rmvb"]) {
      const classified = classifyDriveFileName(`CLIP.${video.toUpperCase()}`);
      expect(classified.isVideo).toBe(true);
      expect(classified.isSubtitle).toBe(false);
      expect(classified.ext).toBe(video);
    }
    expect(classifyDriveFileName("notes.txt")).toEqual({
      ext: "txt",
      isVideo: false,
      isSubtitle: false,
      episodeCode: null,
    });
    expect(classifyDriveFileName("README")).toEqual({
      ext: "",
      isVideo: false,
      isSubtitle: false,
      episodeCode: null,
    });
    expect(fileExtension(".gitignore")).toBe("");
    expect(fileExtension("dir/sub/Name.MKV")).toBe("mkv");
    expect(fileExtension("trailing.")).toBe("");
    // Non-media files never carry an episode identity, even if their name does.
    expect(classifyDriveFileName("Show.S01E01.nfo")).toEqual({
      ext: "nfo",
      isVideo: false,
      isSubtitle: false,
      episodeCode: null,
    });
  });

  it("joins root-relative index paths without leading slashes", () => {
    expect(joinDriveIndexPath("", "Movies")).toBe("Movies");
    expect(joinDriveIndexPath("Movies", "Inception (2010)")).toBe("Movies/Inception (2010)");
    expect(joinDriveIndexPath("Movies/", "/Inception.mkv")).toBe("Movies/Inception.mkv");
    expect(joinDriveIndexPath("", "")).toBe("");
  });
});

describe("DriveIndexScanner (pure, injectable lister)", () => {
  it("walks the whole tree from root, indexing every folder and file (not just videos)", async () => {
    const scanner = new DriveIndexScanner({
      accountId: "acct_1",
      storageId: "cs_1",
      runId: "run_1",
      lister: treeLister,
      now: () => T0,
    });
    const scanned = await scanner.scanAll();
    const entries = scanned.flatMap((item) => item.entries);
    const byId = new Map(entries.map((entry) => [entry.fileId, entry]));

    // 7 directories listed, 9 files seen, 15 rows (6 folders + 9 files; root not a row).
    expect(scanned.map((item) => item.directory.id).sort()).toEqual([
      "0",
      "10",
      "11",
      "12",
      "20",
      "21",
      "22",
    ]);
    expect(byId.size).toBe(15);
    expect([...byId.keys()].sort()).toEqual(ALL_ENTRY_IDS);
    expect(scanned.flatMap((item) => item.entries).map((entry) => entry.fileId)).toHaveLength(15);

    expect(scanner.done).toBe(true);
    expect(scanner.pendingCount).toBe(0);
    expect(scanner.state).toEqual({
      queue: [],
      scannedDirs: 7,
      scannedFiles: 9,
      apiCalls: 7,
    });
    expect(await scanner.scanNext()).toBeNull();

    // Root children carry parentId "0" and no leading slash; root itself has no row.
    expect(byId.has(DRIVE_INDEX_ROOT_ID)).toBe(false);
    expect(
      entries
        .filter((entry) => entry.parentId === "0")
        .map((entry) => entry.fileId)
        .sort(),
    ).toEqual(["10", "20", "f_root_readme", "f_root_video"]);

    expect(byId.get("f_root_video")).toEqual({
      accountId: "acct_1",
      storageId: "cs_1",
      fileId: "f_root_video",
      parentId: "0",
      name: "Root.Trailer.2020.mp4",
      path: "Root.Trailer.2020.mp4",
      isDir: false,
      sizeBytes: 1000,
      ext: "mp4",
      isVideo: true,
      isSubtitle: false,
      episodeCode: null,
      firstSeenAt: T0,
      lastSeenAt: T0,
      lastSyncRunId: "run_1",
      missingAt: null,
    });
    expect(byId.get("f_root_readme")).toMatchObject({
      parentId: "0",
      path: "readme.txt",
      ext: "txt",
      isVideo: false,
      isSubtitle: false,
      episodeCode: null,
    });
    expect(byId.get("11")).toEqual({
      accountId: "acct_1",
      storageId: "cs_1",
      fileId: "11",
      parentId: "10",
      name: "Extras",
      path: "Movies/Extras",
      isDir: true,
      sizeBytes: 0,
      ext: "",
      isVideo: false,
      isSubtitle: false,
      episodeCode: null,
      firstSeenAt: T0,
      lastSeenAt: T0,
      lastSyncRunId: "run_1",
      missingAt: null,
    });
    expect(byId.get("12")).toMatchObject({ path: "Movies/Empty Folder", isDir: true });
    expect(byId.get("f_inc_srt")).toMatchObject({
      parentId: "11",
      path: "Movies/Extras/Inception.2010.chs.srt",
      ext: "srt",
      isVideo: false,
      isSubtitle: true,
      episodeCode: null,
      sizeBytes: 40,
    });
    expect(byId.get("f_e1")).toMatchObject({
      parentId: "22",
      path: "TV Shows/Some Show (2024)/Season 01/Some.Show.S01E01.1080p.mkv",
      isVideo: true,
      isSubtitle: false,
      episodeCode: "S01E01",
      sizeBytes: 2000,
    });
    expect(byId.get("f_e1_ass")).toMatchObject({
      parentId: "22",
      isVideo: false,
      isSubtitle: true,
      episodeCode: "S01E01",
      ext: "ass",
    });
    expect(byId.get("f_e1_nfo")).toMatchObject({
      isVideo: false,
      isSubtitle: false,
      episodeCode: null,
      ext: "nfo",
    });
    expect(byId.get("f_e2")).toMatchObject({
      isVideo: true,
      episodeCode: "S01E02",
      path: "TV Shows/Some Show (2024)/Season 01/Some.Show.S01E02.1080p.mp4",
    });
  });

  it("honours a depth cap while still indexing the folder at the boundary", async () => {
    const scanner = new DriveIndexScanner({
      accountId: "acct_1",
      storageId: "cs_1",
      runId: "run_depth",
      lister: treeLister,
      now: () => T0,
      maxDepth: 1,
    });
    const scanned = await scanner.scanAll();
    const entries = scanned.flatMap((item) => item.entries);
    // root (0) + its two depth-1 folders are listed. Their children are indexed
    // (including depth-2 folder rows) but depth-2 folders are not listed themselves.
    expect(scanned.map((item) => item.directory.id).sort()).toEqual(["0", "10", "20"]);
    expect(entries.map((entry) => entry.fileId).sort()).toEqual(
      ["10", "11", "12", "20", "21", "f_inception", "f_root_readme", "f_root_video"].sort(),
    );
    expect(scanner.state.scannedDirs).toBe(3);
  });

  it("restores a failed directory to the front of the persisted queue and resumes from JSON", async () => {
    const calls: string[] = [];
    let failOn: string | null = "21";
    const flakyLister: DriveDirectoryLister = async (directoryId) => {
      calls.push(directoryId);
      if (directoryId === failOn) {
        throw new Error("socket hang up");
      }
      return TREE[directoryId] ?? [];
    };
    const scanner = new DriveIndexScanner({
      accountId: "acct_1",
      storageId: "cs_1",
      runId: "run_1",
      lister: flakyLister,
      now: () => T0,
    });
    const beforeFailure: DriveIndexScannedDirectory[] = [];
    beforeFailure.push((await scanner.scanNext())!); // root
    beforeFailure.push((await scanner.scanNext())!); // TV Shows
    await expect(scanner.scanNext()).rejects.toThrow("socket hang up"); // Some Show fails
    expect(calls).toEqual(["0", "20", "21"]);

    // Persist progress exactly as the DB payload does: plain JSON.
    const persisted = JSON.parse(JSON.stringify(scanner.state)) as DriveIndexScannerState;
    expect(persisted.queue.map((item) => item.id)).toEqual(["10", "21"]);
    expect(persisted.queue[persisted.queue.length - 1]?.id).toBe("21");
    expect(persisted.scannedDirs).toBe(2);
    expect(persisted.scannedFiles).toBe(2);
    expect(persisted.apiCalls).toBe(3);

    // "Restart": a brand-new scanner built only from the persisted state. The
    // failed directory is retried first and nothing is lost or listed twice.
    failOn = null;
    calls.length = 0;
    const resumed = new DriveIndexScanner({
      accountId: "acct_1",
      storageId: "cs_1",
      runId: "run_1",
      lister: flakyLister,
      queue: persisted.queue,
      scannedDirs: persisted.scannedDirs,
      scannedFiles: persisted.scannedFiles,
      apiCalls: persisted.apiCalls,
      now: () => T0,
    });
    const rest = await resumed.scanAll();
    expect(calls).toEqual(["21", "22", "10", "12", "11"]);
    expect(resumed.state).toEqual({ queue: [], scannedDirs: 7, scannedFiles: 9, apiCalls: 8 });

    const entries = [...beforeFailure, ...rest].flatMap((item) => item.entries);
    expect(entries.map((entry) => entry.fileId).sort()).toEqual(ALL_ENTRY_IDS);
    expect(new Set(entries.map((entry) => entry.fileId)).size).toBe(15);
  });

  it("does not loop on a lister error: scanAll rethrows with state intact", async () => {
    let calls = 0;
    const scanner = new DriveIndexScanner({
      accountId: "acct_1",
      storageId: "cs_1",
      runId: "run_1",
      lister: async () => {
        calls += 1;
        throw new Error("down");
      },
      now: () => T0,
    });
    await expect(scanner.scanAll()).rejects.toThrow("down");
    expect(calls).toBe(1);
    expect(scanner.state).toEqual({
      queue: [{ id: "0", path: "", parentId: null, depth: 0 }],
      scannedDirs: 0,
      scannedFiles: 0,
      apiCalls: 1,
    });
  });
});

describe("drive index guard / executor pacing", () => {
  it("leaves Pan115ApiGuard's default pacing unchanged (no jitter, no delay)", async () => {
    let now = 0;
    const sleeps: number[] = [];
    const noJitter = new Pan115ApiGuard({
      minDelayMs: 1000,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    await noJitter.run("listItems", async () => []);
    await noJitter.run("listItems", async () => []);
    await noJitter.run("listItems", async () => []);
    expect(sleeps).toEqual([1000, 1000]);

    // Plain default (minDelayMs 0) still never sleeps and keeps the 80-call budget.
    const plain = new Pan115ApiGuard();
    await plain.run("listItems", async () => []);
    await plain.run("listItems", async () => []);
    expect(plain.callsSpent()).toBe(2);
    expect(plain.callBudget()).toBe(80);
  });

  it("adds 0..minDelayJitterMs random spacing only when explicitly enabled", async () => {
    let now = 0;
    const sleeps: number[] = [];
    const events: Array<{ kind: string; delayMs?: number }> = [];
    const jittered = new Pan115ApiGuard({
      minDelayMs: 1000,
      minDelayJitterMs: 400,
      random: () => 0.5,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      onEvent: (event) => events.push(event),
    });
    await jittered.run("listItems", async () => []);
    await jittered.run("listItems", async () => []);
    await jittered.run("listItems", async () => []);
    expect(sleeps).toEqual([1200, 1200]);
    expect(events.filter((event) => event.kind === "delay").map((event) => event.delayMs)).toEqual([
      1200, 1200,
    ]);

    let now2 = 0;
    const minJitter = new Pan115ApiGuard({
      minDelayMs: 1000,
      minDelayJitterMs: 400,
      random: () => 0,
      now: () => now2,
      sleep: async (ms) => {
        now2 += ms;
      },
    });
    await minJitter.run("listItems", async () => []);
    await minJitter.run("listItems", async () => []);
    expect(now2).toBe(1000);
  });

  it("resolves index env defaults and validates malformed values", () => {
    expect(resolveDriveIndexConfig({})).toEqual({
      minIntervalMs: 1000,
      maxApiCalls: 100000,
      jitterMs: 400,
      maxDirectoryItems: 10000,
      riskBackoffMs: 30 * 60_000,
      errorBackoffMs: 60_000,
      maxBackoffMs: 6 * 60 * 60_000,
    });
    expect(
      resolveDriveIndexConfig({
        MEDIA_TRACK_115_INDEX_MIN_INTERVAL_MS: "2500",
        MEDIA_TRACK_115_INDEX_MAX_API_CALLS: "42",
        MEDIA_TRACK_115_INDEX_JITTER_MS: "0",
        MEDIA_TRACK_115_INDEX_MAX_DIRECTORY_ITEMS: "500",
        MEDIA_TRACK_115_INDEX_RISK_BACKOFF_MS: "0",
        MEDIA_TRACK_115_INDEX_ERROR_BACKOFF_MS: "10",
        MEDIA_TRACK_115_INDEX_MAX_BACKOFF_MS: "20",
        MEDIA_TRACK_115_INDEX_UNRELATED: "ignored",
      }),
    ).toMatchObject({
      minIntervalMs: 2500,
      maxApiCalls: 42,
      jitterMs: 0,
      maxDirectoryItems: 500,
      riskBackoffMs: 0,
      errorBackoffMs: 10,
      maxBackoffMs: 20,
    });
    for (const bad of [
      { MEDIA_TRACK_115_INDEX_MAX_API_CALLS: "0" },
      { MEDIA_TRACK_115_INDEX_MAX_API_CALLS: "many" },
      { MEDIA_TRACK_115_INDEX_MIN_INTERVAL_MS: "-1" },
      { MEDIA_TRACK_115_INDEX_MIN_INTERVAL_MS: "1.5" },
      { MEDIA_TRACK_115_INDEX_JITTER_MS: "abc" },
      { MEDIA_TRACK_115_INDEX_MAX_DIRECTORY_ITEMS: "0" },
    ]) {
      expect(() => resolveDriveIndexConfig(bad)).toThrow("MEDIA_TRACK_115_INDEX_OPTION_INVALID");
    }
  });

  it("builds the dedicated index guard with 1s + jitter pacing and env-overridable limits", async () => {
    let now = 0;
    const sleeps: number[] = [];
    const clock = {
      now: () => now,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        now += ms;
      },
      random: () => 0.5,
    };
    // Defaults: 1000 ms + 0..400 ms jitter (random 0.5 -> +200 ms), 100000 ceiling.
    const defaults = createDriveIndexPan115ApiGuard({ env: {}, ...clock });
    await defaults.run("listItems", async () => []);
    await defaults.run("listItems", async () => []);
    await defaults.run("listItems", async () => []);
    expect(sleeps).toEqual([1200, 1200]);
    expect(defaults.callsSpent()).toBe(3);
    expect(defaults.callBudget()).toBe(100000);

    // Env overrides: 2500 ms spacing, no jitter, only 2 calls allowed.
    let now2 = 0;
    const sleeps2: number[] = [];
    const overridden = createDriveIndexPan115ApiGuard({
      env: {
        MEDIA_TRACK_115_INDEX_MIN_INTERVAL_MS: "2500",
        MEDIA_TRACK_115_INDEX_MAX_API_CALLS: "2",
        MEDIA_TRACK_115_INDEX_JITTER_MS: "0",
      },
      now: () => now2,
      sleep: async (ms) => {
        sleeps2.push(ms);
        now2 += ms;
      },
      random: () => 0.9,
    });
    await overridden.run("listItems", async () => []);
    await overridden.run("listItems", async () => []);
    await expect(overridden.run("listItems", async () => [])).rejects.toThrow(/budget exhausted/i);
    expect(sleeps2).toEqual([2500, 2500]);
    expect(overridden.callsSpent()).toBe(2);
    await expect(overridden.run("listItems", async () => [])).rejects.toThrow(Pan115RiskControlError);
  });

  it("creates a 115 index executor whose directory listing works on root but does not weaken listTree", async () => {
    let now = 0;
    const sleeps: number[] = [];
    const fetchJson = async (url: string) => {
      const cid = new URL(url).searchParams.get("cid") ?? "0";
      if (cid === "0") {
        return {
          state: true,
          cid: "0",
          count: 2,
          data: [
            { fid: "f1", n: "a.mkv", s: "5" },
            { cid: "dir_1", n: "Folder", fc: "0" },
          ],
        };
      }
      return { state: true, cid, count: 0, data: [] };
    };
    const executor = createDriveIndexPan115Executor({
      env: {
        PAN115_COOKIE: "UID=test;CID=test",
        MEDIA_TRACK_115_INDEX_MIN_INTERVAL_MS: "1500",
        MEDIA_TRACK_115_INDEX_MAX_API_CALLS: "2",
        MEDIA_TRACK_115_INDEX_JITTER_MS: "0",
      },
      fetchJson,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      random: () => 0.5,
    });

    expect(await executor.listDirectoryEntries("0")).toEqual([
      { id: "f1", name: "a.mkv", isDir: false, sizeBytes: 5 },
      { id: "dir_1", name: "Folder", isDir: true },
    ]);
    expect(await executor.listDirectoryEntries("dir_1")).toEqual([]);
    await expect(executor.listDirectoryEntries("dir_1")).rejects.toThrow(/budget exhausted/i);
    expect(sleeps).toEqual([1500, 1500]); // the refused third attempt still waited first
    expect(executor.apiCallCount()).toBe(2);

    // Root/protected protection for recursive listing is untouched.
    await expect(executor.listTree({ directoryId: "0" })).rejects.toThrow("SAFETY_VIOLATION");
    await expect(executor.listVideoFiles("0")).rejects.toThrow("SAFETY_VIOLATION");
    await expect(executor.listSubdirectories({ directoryId: "0" })).rejects.toThrow("SAFETY_VIOLATION");
  });

  it("lets the index client list a directory with more than the acquisition 1000-item cap", async () => {
    const items = Array.from({ length: 1001 }, (_, index) => ({
      fid: `f_${index}`,
      n: `File.${index}.mkv`,
      s: "10",
    }));
    const executor = createDriveIndexPan115Executor({
      env: {
        PAN115_COOKIE: "UID=test;CID=test",
        MEDIA_TRACK_115_INDEX_MIN_INTERVAL_MS: "0",
        MEDIA_TRACK_115_INDEX_JITTER_MS: "0",
      },
      fetchJson: async () => ({ state: true, cid: "0", count: 1001, data: items }),
      sleep: async () => {},
    });
    const entries = await executor.listDirectoryEntries("0");
    expect(entries).toHaveLength(1001);
    expect(entries[0]).toEqual({ id: "f_0", name: "File.0.mkv", isDir: false, sizeBytes: 10 });
    expect(entries[1000]?.id).toBe("f_1000");
  });
});

describe("stepDriveIndexRun (DB-backed stepper)", () => {
  it("checkpoints progress, batches upserts, completes, and marks unseen old entries missing", async () => {
    const repo = new InMemoryWorkflowRepository();
    const oldFirstSeen = "2026-01-01T00:00:00.000Z";
    await repo.upsertDriveIndexEntries([
      {
        accountId: "acct_1",
        storageId: "cs_1",
        fileId: "f_e1",
        parentId: "22",
        name: "Some.Show.S01E01.1080p.mkv",
        path: "TV Shows/Some Show (2024)/Season 01/Some.Show.S01E01.1080p.mkv",
        isDir: false,
        sizeBytes: 100,
        ext: "mkv",
        isVideo: true,
        isSubtitle: false,
        episodeCode: "S01E01",
        firstSeenAt: oldFirstSeen,
        lastSeenAt: oldFirstSeen,
        lastSyncRunId: "run_old",
        missingAt: null,
      },
      {
        accountId: "acct_1",
        storageId: "cs_1",
        fileId: "f_removed",
        parentId: "10",
        name: "Removed.mkv",
        path: "Movies/Removed.mkv",
        isDir: false,
        sizeBytes: 777,
        ext: "mkv",
        isVideo: true,
        isSubtitle: false,
        episodeCode: null,
        firstSeenAt: oldFirstSeen,
        lastSeenAt: oldFirstSeen,
        lastSyncRunId: "run_old",
        missingAt: null,
      },
    ]);

    const run = await startDriveIndexRun({
      repository: repo,
      accountId: "acct_1",
      storageId: "cs_1",
      id: "run_1",
      now: T0,
    });
    expect(run).toMatchObject({
      id: "run_1",
      status: "running",
      startedAt: T0,
      finishedAt: null,
      scannedDirs: 0,
      scannedFiles: 0,
      apiCalls: 0,
      queue: [{ id: "0", path: "", parentId: null, depth: 0 }],
      error: null,
      pauseReason: null,
      backoffUntil: null,
      missingMarked: 0,
      missingMarkedAt: null,
    });

    const api = new FakePan115Api(pan115Tree());
    const executor = fastExecutor(api);
    const nowMs = (): number => T0_MS;

    // Step 1: only the root is listed; root children are upserted in one batch and
    // the pending directories are persisted immediately.
    const step1 = await stepDriveIndexRun({
      repository: repo,
      runId: "run_1",
      executor,
      maxDirectories: 1,
      nowMs,
    });
    expect(step1.status).toBe("running");
    expect(step1.skipped).toBe(false);
    expect(step1.directoriesScanned).toBe(1);
    expect(step1.entriesUpserted).toBe(4);
    expect(step1.missingMarked).toBe(0);
    expect(step1.run).toMatchObject({
      status: "running",
      scannedDirs: 1,
      scannedFiles: 2,
      apiCalls: 1,
      finishedAt: null,
    });
    expect(step1.run.queue.map((item) => item.id)).toEqual(["10", "20"]);
    expect(api.listCalls).toEqual(["0"]);
    expect(await repo.getDriveIndexRun("run_1")).toEqual(step1.run);
    // Not complete: old entries must NOT be marked missing yet.
    expect((await repo.getDriveIndexStats("cs_1")).missing).toBe(0);

    // Step 2: two more directories; reaches a leaf and enqueues its child folder.
    const step2 = await stepDriveIndexRun({
      repository: repo,
      runId: "run_1",
      executor,
      maxDirectories: 2,
      nowMs,
    });
    expect(step2.status).toBe("running");
    expect(step2.directoriesScanned).toBe(2);
    expect(step2.run.scannedDirs).toBe(3);
    expect(step2.run.queue.map((item) => item.id)).toEqual(["10", "22"]);
    // TV Shows -> "Some Show (2024)" + Some Show -> "Season 01" (2 folder rows).
    expect(step2.entriesUpserted).toBe(2);
    expect(api.listCalls).toEqual(["0", "20", "21"]);

    // Drain the rest; the final step completes the run and marks the removed file.
    const rest = await drain("run_1", repo, executor, { maxDirectories: 10, nowMs });
    expect(rest.map((item) => item.status)).toEqual(["completed"]);
    const completed = rest[0]!;
    expect(completed.skipped).toBe(false);
    expect(completed.run).toMatchObject({
      status: "completed",
      scannedDirs: 7,
      scannedFiles: 9,
      apiCalls: 7,
      missingMarked: 1,
      missingMarkedAt: T0,
      finishedAt: T0,
      error: null,
      pauseReason: null,
      backoffUntil: null,
      queue: [],
    });
    expect(completed.missingMarked).toBe(1);
    expect(completed.run.missingMarked).toBe(1);
    expect(completed.entriesUpserted).toBe(15 - 6); // 9 remaining after the first two steps
    expect(await repo.getDriveIndexRun("run_1")).toEqual(completed.run);
    expect(api.listCalls.sort()).toEqual(["0", "10", "11", "12", "20", "21", "22"]);

    const stats = await repo.getDriveIndexStats("cs_1");
    expect(stats).toMatchObject({
      total: 16,
      files: 10,
      directories: 6,
      videos: 6,
      subtitles: 2,
      missing: 1,
      missingFiles: 1,
      presentFiles: 9,
      presentSizeBytes: TREE_FILE_BYTES,
      lastSeenAt: T0,
    });

    // The old copy of a still-present file was re-seen: original firstSeenAt kept,
    // current run recorded, no missing mark.
    const reseen = await repo.listDriveIndexEntries({
      storageId: "cs_1",
      path: "TV Shows/Some Show (2024)/Season 01/Some.Show.S01E01.1080p.mkv",
    });
    expect(reseen).toHaveLength(1);
    expect(reseen[0]).toMatchObject({
      firstSeenAt: oldFirstSeen,
      lastSeenAt: T0,
      lastSyncRunId: "run_1",
      missingAt: null,
      sizeBytes: 2000,
    });

    // The vanished file stays as a tombstone, hidden from present-only queries.
    const removed = await repo.listDriveIndexEntries({ storageId: "cs_1", path: "Movies/Removed.mkv" });
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({ fileId: "f_removed", missingAt: T0, lastSyncRunId: "run_old" });
    expect(
      await repo.listDriveIndexEntries({
        storageId: "cs_1",
        path: "Movies/Removed.mkv",
        includeMissing: false,
      }),
    ).toEqual([]);
    expect(
      (await repo.listDriveIndexEntries({ storageId: "cs_1", missingOnly: true })).map((e) => e.fileId),
    ).toEqual(["f_removed"]);

    // Stepping a completed run is a pure no-op: no new API calls, no re-marking.
    const callsBefore = api.listCalls.length;
    const afterComplete = await stepDriveIndexRun({
      repository: repo,
      runId: "run_1",
      executor,
      maxDirectories: 10,
      nowMs,
    });
    expect(afterComplete.skipped).toBe(true);
    expect(afterComplete.status).toBe("completed");
    expect(afterComplete.directoriesScanned).toBe(0);
    expect(api.listCalls).toHaveLength(callsBefore);
    expect(afterComplete.run).toEqual(completed.run);
  });

  it("pauses on 115 risk control with backoff, keeps the failed directory queued, and resumes cleanly", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.upsertDriveIndexEntries([
      {
        accountId: "acct_1",
        storageId: "cs_1",
        fileId: "f_removed",
        parentId: "10",
        name: "Removed.mkv",
        path: "Movies/Removed.mkv",
        isDir: false,
        sizeBytes: 1,
        ext: "mkv",
        isVideo: true,
        isSubtitle: false,
        episodeCode: null,
        firstSeenAt: "2026-01-01T00:00:00.000Z",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
        lastSyncRunId: "run_old",
        missingAt: null,
      },
    ]);
    await startDriveIndexRun({
      repository: repo,
      accountId: "acct_1",
      storageId: "cs_1",
      id: "run_risk",
      now: T0,
    });
    let clock = T0_MS;
    const nowMs = (): number => clock;
    const config = { riskBackoffMs: 1000, errorBackoffMs: 100, maxBackoffMs: 1500 };

    const api = new FakePan115Api(pan115Tree());
    api.failOnDirectory = "21";
    api.failure = new Error("请求过于频繁，请稍后再试");
    const pausedExecutor = fastExecutor(api);

    // Step 1: root and TV Shows list fine, then Some Show triggers 115 risk control.
    const paused = await stepDriveIndexRun({
      repository: repo,
      runId: "run_risk",
      executor: pausedExecutor,
      maxDirectories: 10,
      nowMs,
      config,
    });
    expect(paused.status).toBe("paused");
    expect(paused.skipped).toBe(false);
    expect(paused.pauseReason).toBe("risk_control");
    expect(paused.error).toContain("频繁");
    expect(paused.directoriesScanned).toBe(2);
    // Root children + "Some Show (2024)" (discovered from TV Shows) persisted despite the failure.
    expect(paused.entriesUpserted).toBe(5);
    expect(paused.missingMarked).toBe(0);
    expect(paused.run).toMatchObject({
      status: "paused",
      pauseReason: "risk_control",
      backoffUntil: new Date(T0_MS + 1000).toISOString(),
      consecutivePauses: 1,
      scannedDirs: 2,
      scannedFiles: 2,
      apiCalls: 3,
      finishedAt: null,
      missingMarked: 0,
    });
    expect(paused.run.queue.map((item) => item.id)).toEqual(["10", "21"]);
    expect(paused.run.queue[paused.run.queue.length - 1]?.id).toBe("21");
    expect(api.listCalls).toEqual(["0", "20", "21"]);
    expect(await repo.getDriveIndexRun("run_risk")).toEqual(paused.run);
    // The interrupted run has not completed → no missing marking.
    expect((await repo.getDriveIndexStats("cs_1")).missing).toBe(0);
    const oldRemoved = await repo.listDriveIndexEntries({ storageId: "cs_1", path: "Movies/Removed.mkv" });
    expect(oldRemoved[0]?.missingAt).toBeNull();

    // Before backoff expires: cheap no-op — does not even touch the circuit-open guard.
    clock = T0_MS + 999;
    const stillWaiting = await stepDriveIndexRun({
      repository: repo,
      runId: "run_risk",
      executor: pausedExecutor,
      maxDirectories: 10,
      nowMs,
      config,
    });
    expect(stillWaiting.skipped).toBe(true);
    expect(stillWaiting.status).toBe("paused");
    expect(stillWaiting.pauseReason).toBe("risk_control");
    expect(stillWaiting.backoffUntil).toBe(new Date(T0_MS + 1000).toISOString());
    expect(api.listCalls).toEqual(["0", "20", "21"]);

    // Backoff elapsed; retry with a FRESH executor (the old guard's circuit is open,
    // so reusing it would fail immediately) that still hits risk control. Zero
    // progress this time → the backoff doubles, capped at maxBackoffMs (1500).
    clock = T0_MS + 1000;
    const stillRateLimited = new FakePan115Api(pan115Tree());
    stillRateLimited.failOnDirectory = "21";
    stillRateLimited.failure = new Error("请求过于频繁，请稍后再试");
    const secondTry = await stepDriveIndexRun({
      repository: repo,
      runId: "run_risk",
      executor: fastExecutor(stillRateLimited),
      maxDirectories: 10,
      nowMs,
      config,
    });
    expect(secondTry.status).toBe("paused");
    expect(secondTry.pauseReason).toBe("risk_control");
    expect(secondTry.directoriesScanned).toBe(0);
    expect(secondTry.run.consecutivePauses).toBe(2);
    expect(secondTry.run.backoffUntil).toBe(new Date(clock + 1500).toISOString());
    expect(secondTry.run.queue.map((item) => item.id)).toEqual(["10", "21"]);
    expect(stillRateLimited.listCalls).toEqual(["21"]);
    expect((await repo.getDriveIndexStats("cs_1")).missing).toBe(0);

    // Still inside the doubled backoff: no call.
    clock += 1499;
    const thirdWait = await stepDriveIndexRun({
      repository: repo,
      runId: "run_risk",
      executor: fastExecutor(new FakePan115Api(pan115Tree()), 100),
      maxDirectories: 10,
      nowMs,
      config,
    });
    expect(thirdWait.skipped).toBe(true);

    // Backoff elapsed again; 115 is healthy now. A fresh executor resumes from the
    // persisted queue, retries the failed directory first, and completes the tree.
    clock += 1;
    const healthyApi = new FakePan115Api(pan115Tree());
    const resumed = await stepDriveIndexRun({
      repository: repo,
      runId: "run_risk",
      executor: fastExecutor(healthyApi),
      maxDirectories: 10,
      nowMs,
      config,
    });
    expect(resumed.status).toBe("completed");
    expect(resumed.run).toMatchObject({
      status: "completed",
      scannedDirs: 7,
      scannedFiles: 9,
      // 3 attempts before the first pause + 1 attempt in the second (still limited)
      // try + 5 remaining directories after the healthy resume.
      apiCalls: 9,
      missingMarked: 1,
      missingMarkedAt: new Date(clock).toISOString(),
      finishedAt: new Date(clock).toISOString(),
      consecutivePauses: 0,
      error: null,
      pauseReason: null,
      backoffUntil: null,
      queue: [],
    });
    expect(resumed.missingMarked).toBe(1);
    expect(healthyApi.listCalls).toEqual(["21", "22", "10", "12", "11"]);
    expect((await repo.getDriveIndexStats("cs_1")).missing).toBe(1);
    expect(
      (await repo.listDriveIndexEntries({ storageId: "cs_1", path: "Movies/Removed.mkv" }))[0]?.missingAt,
    ).toBe(new Date(clock).toISOString());
  });

  it("pauses on API budget exhaustion (api_budget) and counts the refused attempt", async () => {
    const repo = new InMemoryWorkflowRepository();
    await startDriveIndexRun({
      repository: repo,
      accountId: "acct_1",
      storageId: "cs_1",
      id: "run_budget",
      now: T0,
    });
    const api = new FakePan115Api(pan115Tree());
    // createDriveIndexPan115ApiGuard is exercised through the env below; max 2 calls.
    const executor = createDriveIndexPan115Executor({
      env: {
        PAN115_COOKIE: "UID=test",
        MEDIA_TRACK_115_INDEX_MIN_INTERVAL_MS: "0",
        MEDIA_TRACK_115_INDEX_JITTER_MS: "0",
        MEDIA_TRACK_115_INDEX_MAX_API_CALLS: "2",
      },
      api,
      sleep: async () => {},
    });
    const nowMs = (): number => T0_MS;
    const result = await stepDriveIndexRun({
      repository: repo,
      runId: "run_budget",
      executor,
      maxDirectories: 5,
      nowMs,
      config: { riskBackoffMs: 5000, errorBackoffMs: 100, maxBackoffMs: 60_000 },
    });
    expect(result.status).toBe("paused");
    expect(result.pauseReason).toBe("api_budget");
    expect(result.error).toMatch(/budget exhausted/i);
    expect(result.directoriesScanned).toBe(2);
    expect(result.entriesUpserted).toBe(5);
    expect(result.run.queue.map((item) => item.id)).toEqual(["10", "21"]);
    expect(result.run.apiCalls).toBe(3); // 2 allowed + the refused attempt is recorded
    expect(result.run.backoffUntil).toBe(new Date(T0_MS + 5000).toISOString());
    // The budget guard refuses BEFORE the transport call: Some Show never hit the API.
    expect(api.listCalls).toEqual(["0", "20"]);
    expect(executor.apiCallCount()).toBe(2);
    // A paused run never marks missing.
    expect((await repo.getDriveIndexStats("cs_1")).missing).toBe(0);

    // Backoff elapsed + fresh executor (fresh budget/guard): resumes and completes.
    const resumed = await stepDriveIndexRun({
      repository: repo,
      runId: "run_budget",
      executor: fastExecutor(new FakePan115Api(pan115Tree())),
      maxDirectories: 10,
      nowMs: () => T0_MS + 5000,
      config: { riskBackoffMs: 5000, errorBackoffMs: 100, maxBackoffMs: 60_000 },
    });
    expect(resumed.status).toBe("completed");
    expect(resumed.run.scannedDirs).toBe(7);
    expect(resumed.run.apiCalls).toBe(8);
    expect((await repo.getDriveIndexStats("cs_1")).total).toBe(15);
  });

  it("classifies generic errors (short backoff) and dead-cookie auth errors (max backoff)", async () => {
    const repo = new InMemoryWorkflowRepository();
    await startDriveIndexRun({
      repository: repo,
      accountId: "acct_1",
      storageId: "cs_1",
      id: "run_err",
      now: T0,
    });
    const failing: DriveDirectoryLister = async (directoryId) => {
      if (directoryId === "21") {
        throw new Error("socket hang up");
      }
      return TREE[directoryId] ?? [];
    };
    const nowMs = (): number => T0_MS;
    const config = { riskBackoffMs: 5000, errorBackoffMs: 100, maxBackoffMs: 8000 };
    const generic = await stepDriveIndexRun({
      repository: repo,
      runId: "run_err",
      lister: failing,
      maxDirectories: 10,
      nowMs,
      config,
    });
    expect(generic.status).toBe("paused");
    expect(generic.pauseReason).toBe("error");
    expect(generic.error).toBe("socket hang up");
    expect(generic.run.backoffUntil).toBe(new Date(T0_MS + 100).toISOString());
    expect(generic.run.queue[generic.run.queue.length - 1]?.id).toBe("21");
    expect(generic.directoriesScanned).toBe(2);

    // A second consecutive generic failure with no progress doubles the short backoff.
    const again = await stepDriveIndexRun({
      repository: repo,
      runId: "run_err",
      lister: failing,
      maxDirectories: 10,
      nowMs: () => T0_MS + 100,
      config,
    });
    expect(again.run.consecutivePauses).toBe(2);
    expect(again.run.backoffUntil).toBe(new Date(T0_MS + 100 + 200).toISOString());

    // Auth failure: paused with the maximum backoff (8000 ms), reason auth.
    await startDriveIndexRun({
      repository: repo,
      accountId: "acct_1",
      storageId: "cs_2",
      id: "run_auth",
      now: T0,
    });
    const authResult = await stepDriveIndexRun({
      repository: repo,
      runId: "run_auth",
      lister: async () => {
        throw new Pan115AuthError("PAN115_AUTH_FAILED: 登录超时，请重新登录。", 990001);
      },
      maxDirectories: 10,
      nowMs,
      config,
    });
    expect(authResult.status).toBe("paused");
    expect(authResult.pauseReason).toBe("auth");
    expect(authResult.error).toContain("登录超时");
    expect(authResult.run.backoffUntil).toBe(new Date(T0_MS + 8000).toISOString());
    expect(authResult.run.queue.map((item) => item.id)).toEqual(["0"]);
    expect(authResult.directoriesScanned).toBe(0);

    // HTTP 429 from the transport (not a 115 JSON body) is still rate limiting:
    // it gets the long risk backoff, never a tight short retry.
    await startDriveIndexRun({
      repository: repo,
      accountId: "acct_1",
      storageId: "cs_3",
      id: "run_429",
      now: T0,
    });
    const http429 = await stepDriveIndexRun({
      repository: repo,
      runId: "run_429",
      lister: async () => {
        throw new Error("PAN115_HTTP_FAILED: 429");
      },
      maxDirectories: 10,
      nowMs,
      config,
    });
    expect(http429.status).toBe("paused");
    expect(http429.pauseReason).toBe("risk_control");
    expect(http429.run.backoffUntil).toBe(new Date(T0_MS + 5000).toISOString());
    expect(http429.run.queue.map((item) => item.id)).toEqual(["0"]);
  });

  it("requires a lister / 115 executor and reports missing runs", async () => {
    const repo = new InMemoryWorkflowRepository();
    await expect(
      stepDriveIndexRun({ repository: repo, runId: "nope", lister: treeLister }),
    ).rejects.toThrow("DRIVE_INDEX_RUN_NOT_FOUND");
    await startDriveIndexRun({
      repository: repo,
      accountId: "acct_1",
      storageId: "cs_1",
      id: "run_no_lister",
      now: T0,
    });
    await expect(stepDriveIndexRun({ repository: repo, runId: "run_no_lister" })).rejects.toThrow(
      "DRIVE_INDEX_LISTER_REQUIRED",
    );
  });
});

describe("drive index SQLite persistence", () => {
  it("reopens the same SQLite DB and resumes a run from its persisted queue", async () => {
    const dir = await mkdtemp(join(tmpdir(), "drive-index-sqlite-"));
    const dbPath = join(dir, "repo.sqlite");
    const first = createSqliteWorkflowRepository({ path: dbPath });
    let second: ReturnType<typeof createSqliteWorkflowRepository> | null = null;
    try {
      await startDriveIndexRun({
        repository: first,
        accountId: "acct_1",
        storageId: "cs_1",
        id: "run_sqlite",
        now: T0,
      });
      const s1 = await stepDriveIndexRun({
        repository: first,
        runId: "run_sqlite",
        lister: treeLister,
        maxDirectories: 2,
        nowMs: () => T0_MS,
      });
      expect(s1.status).toBe("running");
      expect(s1.directoriesScanned).toBe(2);
      expect(s1.entriesUpserted).toBe(5);
      const persisted = await first.getDriveIndexRun("run_sqlite");
      expect(persisted).toEqual(s1.run);
      expect(persisted?.queue.map((item) => item.id)).toEqual(["10", "21"]);
      expect((await first.getDriveIndexStats("cs_1")).total).toBe(5);
      first.close();

      // "Process restart": reopen the DB and continue with no in-memory state.
      second = createSqliteWorkflowRepository({ path: dbPath });
      const before = await second.getDriveIndexRun("run_sqlite");
      expect(before?.status).toBe("running");
      expect(before?.queue.map((item) => item.id)).toEqual(["10", "21"]);
      const s2 = await stepDriveIndexRun({
        repository: second,
        runId: "run_sqlite",
        lister: treeLister,
        maxDirectories: 100,
        nowMs: () => T0_MS + 60_000,
      });
      expect(s2.status).toBe("completed");
      expect(s2.directoriesScanned).toBe(5);
      expect(s2.run).toMatchObject({
        scannedDirs: 7,
        scannedFiles: 9,
        apiCalls: 7,
        finishedAt: new Date(T0_MS + 60_000).toISOString(),
      });
      expect(await second.getLatestDriveIndexRun({ storageId: "cs_1" })).toEqual(s2.run);
      expect(await second.listDriveIndexRuns({ accountId: "acct_1" })).toHaveLength(1);
      expect(await second.getDriveIndexStats("cs_1")).toMatchObject({
        total: 15,
        files: 9,
        directories: 6,
        missing: 0,
        presentSizeBytes: TREE_FILE_BYTES,
        lastSeenAt: new Date(T0_MS + 60_000).toISOString(),
      });
      const page = await second.listDriveIndexEntries({
        storageId: "cs_1",
        parentId: "22",
        isVideo: true,
      });
      expect(page.map((entry) => entry.fileId).sort()).toEqual(["f_e1", "f_e2"]);
    } finally {
      try {
        first.close();
      } catch {
        // Already closed above before the simulated restart.
      }
      try {
        second?.close();
      } catch {
        // Best-effort cleanup.
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("createDriveIndexRunRecord", () => {
  it("builds a fresh root-queued run with generated id and defaults", () => {
    const run = createDriveIndexRunRecord({ accountId: "acct_1", storageId: "cs_1", now: T0 });
    expect(run.id.startsWith("drive_index_")).toBe(true);
    expect(run).toMatchObject({
      accountId: "acct_1",
      storageId: "cs_1",
      status: "running",
      startedAt: T0,
      updatedAt: T0,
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
      maxDepth: 64,
      queue: [{ id: "0", path: "", parentId: null, depth: 0 }],
    });
    const limited = createDriveIndexRunRecord({
      accountId: "acct_1",
      storageId: "cs_1",
      id: "run_x",
      now: T0,
      maxDepth: 3,
    });
    expect(limited).toMatchObject({ id: "run_x", maxDepth: 3 });
  });
});
