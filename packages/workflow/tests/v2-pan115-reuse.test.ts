import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { buildMovieSystemPrompt, buildTvAnimeSystemPrompt } from "../src/acquisition-v2/task-agents.js";
import { buildSandboxToolSet } from "../src/acquisition-v2/agent-loop.js";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { Storage115Simulator } from "../src/acquisition-v2/storage-115-simulator.js";
import { FakeResourceProviderV2 } from "../src/acquisition-v2/fake-provider.js";
import {
  replacesOldFilesCleanupEnabled,
  runAcquisitionV2,
  type RunAcquisitionV2Request,
} from "../src/acquisition-v2/orchestrator.js";
import { FakeStorageExecutor } from "../src/fakes.js";
import type { ResourceCandidate, VerifiedFile } from "../src/domain.js";
import type { ResourceProvider } from "../src/ports.js";

/**
 * 用户需求 3 — 有效利用 115 网盘现有文件，并在替换成功后清理旧文件。
 *
 * Prompt: both task prompts require inspectTargetDir BEFORE searching, reuse of a
 * file that already covers a missing episode / the film (markObtained, no transfer),
 * and same-episode dedup after a new file lands (keep the best, deleteFiles the rest).
 * Mark: an existing file can be marked obtained without any transfer (non-replace run).
 * Cleanup: 115-only, only after reportReplacement confirms "replaced" with the NEW file
 * verified in its target dir; deletes only the OLD fileIds that episode's
 * rejectCurrentSource recorded this run. Unreplaced episodes, new files, non-115 runs
 * and failed/partial deletes are covered.
 */

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;
const tool = (name: string, input: unknown, i: number) => ({
  content: [{ type: "tool-call" as const, toolCallId: `c${i}`, toolName: name, input: JSON.stringify(input) }],
  finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
  usage: USAGE,
  warnings: [],
});
const text = (t: string) => ({
  content: [{ type: "text" as const, text: t }],
  finishReason: { unified: "stop" as const, raw: "stop" as const },
  usage: USAGE,
  warnings: [],
});
const NOW = "2026-09-26T08:00:00.000Z";

/** The JSON output of the most recent tool result named `toolName` in a model prompt. */
function lastToolOutput(prompt: unknown, toolName: string): any {
  const messages = prompt as Array<{ role: string; content: unknown }>;
  for (let m = messages.length - 1; m >= 0; m--) {
    const message = messages[m]!;
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;
    for (const part of message.content as Array<{ type: string; toolName?: string; output?: { value?: unknown } }>) {
      if (part.type === "tool-result" && part.toolName === toolName) return part.output?.value;
    }
  }
  return undefined;
}

// ── 1. Prompt: reuse existing files first, then dedup after landing ──────────────

describe("pan115 reuse — both task prompts say to inspect the target dir first and reuse existing files", () => {
  const prompts: Array<[string, string]> = [
    ["TV", buildTvAnimeSystemPrompt({})],
    ["movie", buildMovieSystemPrompt({})],
  ];

  it.each(prompts)("%s: inspectTargetDir BEFORE searching; an existing episode/film is already obtained → markObtained, no re-transfer", (_name, prompt) => {
    expect(prompt).toContain("EXISTING FILES FIRST");
    expect(prompt).toMatch(/BEFORE any searchResources or transferCandidate call, call inspectTargetDir/);
    expect(prompt).toMatch(/already has its video in its season directory — or the film is already in the movie directory/);
    expect(prompt).toMatch(/ALREADY OBTAINED: markObtained its code from that evidence \(a film: markObtained\(\["MOVIE"\]\)\)/);
    expect(prompt).toMatch(/Do NOT search or transfer for what is already there/);
    expect(prompt).toMatch(/search and transfer ONLY for what is genuinely absent/);
  });

  it.each(prompts)("%s: after a new file lands, dedup same-episode versions — keep the BEST (larger) one, deleteFiles the old/redundant copies", (_name, prompt) => {
    expect(prompt).toMatch(/After a new file lands[\s\S]*inspectTargetDir again[\s\S]*duplicate versions of the SAME episode\/film/);
    expect(prompt).toMatch(/keep ONE best version \(the LARGER file[\s\S]*deleteFiles the old\/redundant copies/);
    expect(prompt).toMatch(/only one copy of each episode\/film remains/);
  });

  it("movie loop starts with inspectTargetDir before searchResources", () => {
    const prompt = buildMovieSystemPrompt({});
    expect(prompt).toMatch(/0\. inspectTargetDir FIRST — BEFORE searching:[\s\S]*1\. searchResources/);
  });

  it("a replace run keeps USER REQUESTS' own first step and does not get the generic reuse block", () => {
    const userRequests = {
      messages: [{ body: "13 发蓝", episodeTags: ["S01E13"], createdAt: NOW }],
      rejected: [],
      pending: [],
    };
    for (const build of [buildTvAnimeSystemPrompt, buildMovieSystemPrompt]) {
      const prompt = build({ userRequests });
      expect(prompt).toContain(
        "FIRST STEP of this run, before viewResourceSnapshot or any search or transfer: inspectTargetDir to see the current files, then rejectCurrentSource",
      );
      expect(prompt).not.toContain("EXISTING FILES FIRST");
    }
  });

  it("a protectExisting run still says the protected pre-existing copies are kept on purpose (never deduped/deleted)", () => {
    for (const build of [buildTvAnimeSystemPrompt, buildMovieSystemPrompt]) {
      const prompt = build({ protectExisting: { episodes: ["S01E13"] } });
      expect(prompt).toContain("EXISTING FILES FIRST");
      expect(prompt).toContain("Episodes with intentionally kept duplicates (old + replacement) — do not dedup or delete them: S01E13");
      expect(prompt).toMatch(/protected pre-existing copies already in the target folders are kept on purpose/);
    }
  });

  it("the inspectTargetDir and markObtained tool descriptions also state the reuse rule", () => {
    const sandbox = new TaskSandbox({ provider: new FakeResourceProviderV2() });
    const tools = buildSandboxToolSet(sandbox) as Record<string, { description?: string }>;
    expect(tools.inspectTargetDir?.description).toMatch(/Call this BEFORE searching or transferring/);
    expect(tools.inspectTargetDir?.description).toMatch(/reuse it with markObtained/);
    expect(tools.markObtained?.description).toMatch(/Reuse existing files: an episode\/film already present/);
  });
});

// ── 2. markObtained can reuse a file already in the target dir (no transfer) ─────

describe("pan115 reuse — an existing file is enough to mark coverage (no search, no transfer)", () => {
  it("TV: the existing episode video in its season dir is marked obtained and meets coverage", async () => {
    const storage = new Storage115Simulator({
      packs: { old_pack: { files: [{ path: "Show - 01.mkv", sizeBytes: 100 }] } },
    });
    const staging = await storage.createDirectory({ name: "staging", parentId: "root" });
    const season = await storage.createDirectory({ name: "Season 01", parentId: "root" });
    await storage.transferCandidate({ candidateId: "old_pack", intoDirectoryId: season });
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      storage,
      stagingDirectoryId: staging,
      targetSeasonDirectoryIds: { 1: season },
      need: ["S01E01"],
      deleteReplacedOldFiles: true, // irrelevant outside a replace run: no replace tools, no cleanup
    });
    const before = await sandbox.inspectTargetDir({ season: 1 });
    expect(before.map((f) => f.path)).toEqual(["Show - 01.mkv"]);
    await expect(sandbox.markObtained({ codes: ["S01E01"] })).resolves.toEqual({ confirmed: ["S01E01"] });
    const finished = await sandbox.finish();
    expect(finished.coverageMet).toBe(true);
    expect(finished.obtained).toEqual(["S01E01"]);
    expect(finished.missing).toEqual([]);
    // No search and no transfer happened: the existing 115 file was simply reused.
    expect(sandbox.searchHistory()).toEqual([]);
    expect((await storage.listTree({ directoryId: season })).map((f) => f.path)).toEqual(["Show - 01.mkv"]);
  });

  it("movie: the existing film in the movie dir is marked MOVIE and meets coverage", async () => {
    const storage = new Storage115Simulator({
      packs: { old_film: { files: [{ path: "Film.2023.1080p.mkv", sizeBytes: 4_000 }] } },
    });
    const movieDir = await storage.createDirectory({ name: "Film (2023)", parentId: "root" });
    await storage.transferCandidate({ candidateId: "old_film", intoDirectoryId: movieDir });
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({ results: {} }),
      storage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
    });
    const before = await sandbox.inspectTargetDir();
    expect(before.map((f) => f.path)).toEqual(["Film.2023.1080p.mkv"]);
    await expect(sandbox.markObtained({ codes: ["MOVIE"] })).resolves.toEqual({ confirmed: ["MOVIE"] });
    const finished = await sandbox.finish();
    expect(finished.coverageMet).toBe(true);
    expect(finished.obtained).toEqual(["MOVIE"]);
    expect(sandbox.searchHistory()).toEqual([]);
    expect((await storage.listTree({ directoryId: movieDir })).map((f) => f.path)).toEqual(["Film.2023.1080p.mkv"]);
  });
});

// ── 3. TV replace cleanup (sandbox-level) ───────────────────────────────────────

interface TvReplaceSetup {
  sandbox: TaskSandbox;
  storage: Storage115Simulator;
  season: string;
  staging: string;
  old13: string;
  old13Sub: string;
  old24: string;
  results: Array<{ episode: string; outcome: "replaced" | "not_found" }>;
}

async function tvReplaceSetup(options: { deleteReplacedOldFiles?: boolean } = {}): Promise<TvReplaceSetup> {
  const storage = new Storage115Simulator({
    packs: {
      old_pack: {
        files: [
          { path: "Show - 13 [CR 1080p].mkv", sizeBytes: 1_400_000_000 },
          { path: "Show - 13.chs.srt", sizeBytes: 10 },
          { path: "Show - 24 [CR 1080p].mkv", sizeBytes: 1_400_000_000 },
        ],
      },
      cand_new13: { files: [{ path: "[Nekomoe] Show - 13 [1080p].mkv", sizeBytes: 1_100_000_000 }] },
    },
  });
  const staging = await storage.createDirectory({ name: "staging", parentId: "root" });
  const season = await storage.createDirectory({ name: "Season 01", parentId: "root" });
  await storage.transferCandidate({ candidateId: "old_pack", intoDirectoryId: season });
  const old = await storage.listTree({ directoryId: season });
  const old13 = old.find((f) => f.path.startsWith("Show - 13 [CR"))!.id;
  const old13Sub = old.find((f) => f.isSubtitle)!.id;
  const old24 = old.find((f) => f.path.includes("24"))!.id;
  const results: Array<{ episode: string; outcome: "replaced" | "not_found" }> = [];
  const sandbox = new TaskSandbox({
    provider: new FakeResourceProviderV2({
      results: { Show: [{ id: "cand_new13", title: "[Nekomoe] Show 13 1080p" }] },
    }),
    storage,
    stagingDirectoryId: staging,
    targetSeasonDirectoryIds: { 1: season },
    need: [],
    ...(options.deleteReplacedOldFiles === undefined ? {} : { deleteReplacedOldFiles: options.deleteReplacedOldFiles }),
    replace: {
      requestedEpisodes: ["S01E13", "S01E24"],
      hasMessages: true,
      untaggedMessages: 0,
      onReject: async () => {},
      onReport: async (r) => {
        results.push(...r.map((item) => ({ episode: item.episode, outcome: item.outcome })));
      },
    },
  });
  await sandbox.captureProtectedFiles();
  return { sandbox, storage, season, staging, old13, old13Sub, old24, results };
}

/** Reject E13 (video + subtitle) and E24, land `cand_new13`, move it into Season 01,
 *  mark only E13, and report E13 replaced + E24 not_found. Returns the report result. */
async function runTvReplace(setup: TvReplaceSetup) {
  const { sandbox, old13, old13Sub, old24 } = setup;
  await sandbox.rejectCurrentSource({
    rejections: [
      { episode: "S01E13", fileIds: [old13, old13Sub] },
      { episode: "S01E24", fileIds: [old24] },
    ],
    reason: "发蓝",
  });
  const snap = (await sandbox.searchResources("Show")).snapshot!;
  const landed = await sandbox.transferCandidate({ snapshotId: snap.id, candidateId: "cand_new13" });
  const [new13] = landed.attempt.materializedFileIds;
  await sandbox.moveToSeason({ moves: [{ season: 1, fileIds: [new13!] }] });
  await sandbox.markObtained({ codes: ["S01E13"] });
  const report = await sandbox.reportReplacement({
    results: [
      { episode: "S01E13", outcome: "replaced", candidateId: "cand_new13", fileIds: [new13!], note: "喵萌版" },
      { episode: "S01E24", outcome: "not_found", note: "没找到" },
    ],
  });
  return { report, new13: new13! };
}

describe("pan115 replace cleanup — TV, switch ON", () => {
  it("deletes only the replaced episode's old video + subtitle after a confirmed replacement; new file and unreplaced E24 survive", async () => {
    const setup = await tvReplaceSetup({ deleteReplacedOldFiles: true });
    const { sandbox, storage, season, old13, old13Sub, old24, results } = setup;
    // The agent-facing deleteFiles guard still protects the old copies while working.
    await sandbox.rejectCurrentSource({
      rejections: [
        { episode: "S01E13", fileIds: [old13, old13Sub] },
        { episode: "S01E24", fileIds: [old24] },
      ],
      reason: "发蓝",
    });
    await expect(sandbox.deleteFiles({ directory: "season", season: 1, fileIds: [old13] })).rejects.toThrow(/SANDBOX_FILE_PROTECTED/);
    await expect(sandbox.deleteFiles({ directory: "season", season: 1, fileIds: [old24] })).rejects.toThrow(/SANDBOX_FILE_PROTECTED/);

    const snap = (await sandbox.searchResources("Show")).snapshot!;
    const landed = await sandbox.transferCandidate({ snapshotId: snap.id, candidateId: "cand_new13" });
    const [new13] = landed.attempt.materializedFileIds;
    expect((await storage.listTree({ directoryId: season })).map((f) => f.id)).toEqual(
      expect.arrayContaining([old13, old13Sub, old24]),
    );
    await sandbox.moveToSeason({ moves: [{ season: 1, fileIds: [new13!] }] });
    await sandbox.markObtained({ codes: ["S01E13"] });
    const report = await sandbox.reportReplacement({
      results: [
        { episode: "S01E13", outcome: "replaced", candidateId: "cand_new13", fileIds: [new13!], note: "喵萌版" },
        { episode: "S01E24", outcome: "not_found", note: "没找到" },
      ],
    });

    const after = await storage.listTree({ directoryId: season });
    const ids = after.map((f) => f.id);
    expect(ids).toContain(new13);
    expect(ids).toContain(old24); // E24 was NOT reported replaced → its old copy stays
    expect(ids).not.toContain(old13); // replaced episode's old video removed
    expect(ids).not.toContain(old13Sub); // ...and its old subtitle
    expect(ids).toHaveLength(2);
    expect(results).toEqual([
      { episode: "S01E13", outcome: "replaced" },
      { episode: "S01E24", outcome: "not_found" },
    ]);
    expect(report).toMatchObject({
      recorded: 2,
      ignored: [],
      oldFilesCleanup: {
        episodes: ["S01E13"],
        attempted: [old13, old13Sub],
        deleted: [old13, old13Sub],
        failed: [],
        kept: [],
      },
    });
    // The new file (and the unreplaced old copy) remain protected from the agent.
    await expect(sandbox.deleteFiles({ directory: "season", season: 1, fileIds: [new13!] })).rejects.toThrow(
      `SANDBOX_FILE_BACKS_REPLACEMENT: ${new13} backs S01E13`,
    );
    await expect(sandbox.deleteFiles({ directory: "season", season: 1, fileIds: [old24] })).rejects.toThrow(/SANDBOX_FILE_PROTECTED/);

    const cleanupEvent = sandbox.auditTrail().find((e) => e.type === "replacement_old_files_cleanup");
    expect(cleanupEvent?.data).toMatchObject({
      ok: true,
      episodes: ["S01E13"],
      attempted: [old13, old13Sub],
      deleted: [old13, old13Sub],
      failed: [],
      kept: [],
    });
    expect(sandbox.oldFileCleanupSummary()).toEqual({
      episodes: ["S01E13"],
      attempted: [old13, old13Sub],
      deleted: [old13, old13Sub],
      failed: [],
      kept: [],
    });
  });

  it.each([undefined, false] as const)("switch OFF (%s): old copies stay, no cleanup result, no cleanup audit event", async (flag) => {
    const setup = await tvReplaceSetup(flag === undefined ? {} : { deleteReplacedOldFiles: flag });
    const { report, new13 } = await runTvReplace(setup);
    const ids = (await setup.storage.listTree({ directoryId: setup.season })).map((f) => f.id);
    expect(ids).toEqual(expect.arrayContaining([setup.old13, setup.old13Sub, setup.old24, new13]));
    expect(ids).toHaveLength(4);
    expect(report.oldFilesCleanup).toBeUndefined();
    expect(setup.sandbox.oldFileCleanupSummary()).toBeUndefined();
    expect(setup.sandbox.auditTrail().some((e) => e.type === "replacement_old_files_cleanup")).toBe(false);
  });

  it("deleteFiles throwing: old files stay, the report still stands, and the failure is returned + audited (no false success)", async () => {
    const setup = await tvReplaceSetup({ deleteReplacedOldFiles: true });
    setup.storage.deleteFiles = async () => {
      throw new Error("115 delete API down");
    };
    const { report, new13 } = await runTvReplace(setup);
    const ids = (await setup.storage.listTree({ directoryId: setup.season })).map((f) => f.id);
    expect(ids).toEqual(expect.arrayContaining([setup.old13, setup.old13Sub, setup.old24, new13]));
    expect(ids).toHaveLength(4);
    expect(report.recorded).toBe(2);
    expect(report.oldFilesCleanup).toMatchObject({
      episodes: ["S01E13"],
      attempted: [setup.old13, setup.old13Sub],
      deleted: [],
      kept: [],
    });
    expect(report.oldFilesCleanup?.failed.map((f) => f.fileId)).toEqual([setup.old13, setup.old13Sub]);
    expect(report.oldFilesCleanup?.failed[0]?.reason).toContain("115 delete API down");
    expect(report.oldFilesCleanup?.failed[0]?.directoryId).toBe(setup.season);
    const cleanupEvent = setup.sandbox.auditTrail().find((e) => e.type === "replacement_old_files_cleanup");
    expect(cleanupEvent?.data).toMatchObject({ ok: false, attempted: [setup.old13, setup.old13Sub], deleted: [] });
    expect((cleanupEvent?.data as { failed?: Array<{ fileId: string }> })?.failed?.map((f) => f.fileId)).toEqual([
      setup.old13,
      setup.old13Sub,
    ]);
    expect(setup.results).toEqual([
      { episode: "S01E13", outcome: "replaced" },
      { episode: "S01E24", outcome: "not_found" },
    ]);
  });

  it("an incomplete `deleted` result is recorded honestly: confirmed files are deleted, the unconfirmed old file stays and is listed as failed", async () => {
    const setup = await tvReplaceSetup({ deleteReplacedOldFiles: true });
    const realDelete = setup.storage.deleteFiles.bind(setup.storage);
    setup.storage.deleteFiles = async (input) => {
      // Simulate a storage that only removes the first requested file and says so.
      return realDelete({ directoryId: input.directoryId, fileIds: input.fileIds.slice(0, 1) });
    };
    const { report } = await runTvReplace(setup);
    const ids = (await setup.storage.listTree({ directoryId: setup.season })).map((f) => f.id);
    expect(ids).toContain(setup.old13Sub); // not confirmed → old subtitle still there
    expect(ids).not.toContain(setup.old13); // confirmed deleted
    expect(ids).toContain(setup.old24);
    expect(report.oldFilesCleanup).toMatchObject({
      attempted: [setup.old13, setup.old13Sub],
      deleted: [setup.old13],
      kept: [],
    });
    expect(report.oldFilesCleanup?.failed).toEqual([
      expect.objectContaining({
        fileId: setup.old13Sub,
        episode: "S01E13",
        directoryId: setup.season,
        reason: expect.stringContaining("deleted list was incomplete"),
      }),
    ]);
    const cleanupEvent = setup.sandbox.auditTrail().find((e) => e.type === "replacement_old_files_cleanup");
    expect(cleanupEvent?.data).toMatchObject({
      ok: false,
      attempted: [setup.old13, setup.old13Sub],
      deleted: [setup.old13],
    });
  });

  it("not_found deletes nothing; an earlier not_found upgraded to replaced later deletes that episode's old copy then", async () => {
    const setup = await tvReplaceSetup({ deleteReplacedOldFiles: true });
    const { sandbox, storage, season, old13, old13Sub, old24 } = setup;
    await sandbox.rejectCurrentSource({
      rejections: [
        { episode: "S01E13", fileIds: [old13, old13Sub] },
        { episode: "S01E24", fileIds: [old24] },
      ],
      reason: "发蓝",
    });
    const snap = (await sandbox.searchResources("Show")).snapshot!;
    const landed = await sandbox.transferCandidate({ snapshotId: snap.id, candidateId: "cand_new13" });
    const [new13] = landed.attempt.materializedFileIds;
    await sandbox.moveToSeason({ moves: [{ season: 1, fileIds: [new13!] }] });
    await sandbox.markObtained({ codes: ["S01E13"] });
    // First report: not_found → no old file is touched, no cleanup result at all.
    const first = await sandbox.reportReplacement({
      results: [
        { episode: "S01E13", outcome: "not_found", note: "先没找到" },
        { episode: "S01E24", outcome: "not_found", note: "没找到" },
      ],
    });
    expect(first.oldFilesCleanup).toBeUndefined();
    expect((await storage.listTree({ directoryId: season })).map((f) => f.id)).toEqual(
      expect.arrayContaining([old13, old13Sub, old24, new13!]),
    );
    // Upgraded to replaced → now (and only now) E13's old files are removed.
    const second = await sandbox.reportReplacement({
      results: [{ episode: "S01E13", outcome: "replaced", candidateId: "cand_new13", fileIds: [new13!], note: "喵萌版" }],
    });
    expect(second.oldFilesCleanup).toMatchObject({
      episodes: ["S01E13"],
      attempted: [old13, old13Sub],
      deleted: [old13, old13Sub],
      failed: [],
      kept: [],
    });
    const ids = (await storage.listTree({ directoryId: season })).map((f) => f.id);
    expect(ids).toEqual(expect.arrayContaining([old24, new13!]));
    expect(ids).not.toContain(old13);
    expect(ids).not.toContain(old13Sub);
  });

  it("a reported 'replaced' whose new file is not in the target dir is recorded not_found — no old copy is deleted", async () => {
    const setup = await tvReplaceSetup({ deleteReplacedOldFiles: true });
    const { sandbox, storage, season, old13, old13Sub, old24 } = setup;
    await sandbox.rejectCurrentSource({
      rejections: [
        { episode: "S01E13", fileIds: [old13, old13Sub] },
        { episode: "S01E24", fileIds: [old24] },
      ],
      reason: "发蓝",
    });
    const snap = (await sandbox.searchResources("Show")).snapshot!;
    const landed = await sandbox.transferCandidate({ snapshotId: snap.id, candidateId: "cand_new13" });
    const [new13] = landed.attempt.materializedFileIds;
    // Deliberately NOT moved into the season dir: the new file is only in staging.
    await sandbox.markObtained({ codes: ["S01E13"] });
    const report = await sandbox.reportReplacement({
      results: [
        { episode: "S01E13", outcome: "replaced", candidateId: "cand_new13", fileIds: [new13!], note: "还没移进去" },
        { episode: "S01E24", outcome: "not_found", note: "没找到" },
      ],
    });
    expect(report.notInTarget).toEqual([{ episode: "S01E13", reason: expect.stringContaining(`not in the target directory now: ${new13}`) }]);
    expect(report.oldFilesCleanup).toBeUndefined();
    const ids = (await storage.listTree({ directoryId: season })).map((f) => f.id);
    expect(ids).toEqual(expect.arrayContaining([old13, old13Sub, old24]));
    expect(ids).not.toContain(new13);
    expect(sandbox.oldFileCleanupSummary()).toBeUndefined();
  });
});

// ── 4. A shared old file stays until every episode it backs is replaced ─────────

describe("pan115 replace cleanup — a file shared by two episodes is never removed for an unreplaced episode", () => {
  async function sharedSetup(deleteReplacedOldFiles: boolean) {
    const storage = new Storage115Simulator({
      packs: {
        old_pack: { files: [{ path: "Show - 13-24.mkv", sizeBytes: 2_000_000_000 }] },
        cand_new13: { files: [{ path: "[Nekomoe] Show - 13 [1080p].mkv", sizeBytes: 1_000_000_000 }] },
        cand_new24: { files: [{ path: "[Nekomoe] Show - 24 [1080p].mkv", sizeBytes: 1_000_000_000 }] },
      },
    });
    const staging = await storage.createDirectory({ name: "staging", parentId: "root" });
    const season = await storage.createDirectory({ name: "Season 01", parentId: "root" });
    await storage.transferCandidate({ candidateId: "old_pack", intoDirectoryId: season });
    const [shared] = (await storage.listTree({ directoryId: season })).map((f) => f.id);
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({
        results: {
          Show: [
            { id: "cand_new13", title: "[Nekomoe] Show 13 1080p" },
            { id: "cand_new24", title: "[Nekomoe] Show 24 1080p" },
          ],
        },
      }),
      storage,
      stagingDirectoryId: staging,
      targetSeasonDirectoryIds: { 1: season },
      need: [],
      deleteReplacedOldFiles,
      replace: {
        requestedEpisodes: ["S01E13", "S01E24"],
        hasMessages: true,
        untaggedMessages: 0,
        onReject: async () => {},
        onReport: async () => {},
      },
    });
    await sandbox.captureProtectedFiles();
    return { sandbox, storage, season, shared: shared! };
  }

  it("keeps the shared old copy while E24 is unreplaced, then deletes it once E24 is replaced too", async () => {
    const { sandbox, storage, season, shared } = await sharedSetup(true);
    // One combined old file is grouped under BOTH episodes (the agent said it backs both).
    await sandbox.rejectCurrentSource({
      rejections: [
        { episode: "S01E13", fileIds: [shared] },
        { episode: "S01E24", fileIds: [shared] },
      ],
      reason: "连播",
    });
    const snap = (await sandbox.searchResources("Show")).snapshot!;
    const first = await sandbox.transferCandidate({ snapshotId: snap.id, candidateId: "cand_new13" });
    const [new13] = first.attempt.materializedFileIds;
    await sandbox.moveToSeason({ moves: [{ season: 1, fileIds: [new13!] }] });
    await sandbox.markObtained({ codes: ["S01E13"] });
    const firstReport = await sandbox.reportReplacement({
      results: [
        { episode: "S01E13", outcome: "replaced", candidateId: "cand_new13", fileIds: [new13!], note: "喵萌版" },
        { episode: "S01E24", outcome: "not_found", note: "还没换" },
      ],
    });
    // E24 was not replaced: the shared old file is kept on purpose.
    expect(firstReport.oldFilesCleanup).toMatchObject({
      episodes: ["S01E13"],
      attempted: [],
      deleted: [],
      failed: [],
    });
    expect(firstReport.oldFilesCleanup?.kept).toEqual([
      { fileId: shared, episode: "S01E13", reason: "also the old copy of S01E24, which was not reported replaced" },
    ]);
    expect((await storage.listTree({ directoryId: season })).map((f) => f.id)).toEqual(expect.arrayContaining([shared, new13!]));

    // Now E24 is replaced too: the owner check passes and the shared old file is removed.
    const second = await sandbox.transferCandidate({ snapshotId: snap.id, candidateId: "cand_new24" });
    const [new24] = second.attempt.materializedFileIds;
    await sandbox.moveToSeason({ moves: [{ season: 1, fileIds: [new24!] }] });
    await sandbox.markObtained({ codes: ["S01E24"] });
    const secondReport = await sandbox.reportReplacement({
      results: [{ episode: "S01E24", outcome: "replaced", candidateId: "cand_new24", fileIds: [new24!], note: "喵萌版" }],
    });
    expect(secondReport.oldFilesCleanup).toMatchObject({
      episodes: ["S01E24"],
      attempted: [shared],
      deleted: [shared],
      failed: [],
      kept: [],
    });
    const finalIds = (await storage.listTree({ directoryId: season })).map((f) => f.id);
    expect(finalIds).toEqual(expect.arrayContaining([new13!, new24!]));
    expect(finalIds).not.toContain(shared);
    // The aggregate is the final truth: the shared file was deleted, not "kept".
    const summary = sandbox.oldFileCleanupSummary();
    expect(summary).toMatchObject({ episodes: ["S01E13", "S01E24"], attempted: [shared], deleted: [shared], failed: [], kept: [] });
  });

  it("with the switch off, the shared old copy is never touched", async () => {
    const { sandbox, storage, season, shared } = await sharedSetup(false);
    await sandbox.rejectCurrentSource({
      rejections: [
        { episode: "S01E13", fileIds: [shared] },
        { episode: "S01E24", fileIds: [shared] },
      ],
      reason: "连播",
    });
    const snap = (await sandbox.searchResources("Show")).snapshot!;
    const first = await sandbox.transferCandidate({ snapshotId: snap.id, candidateId: "cand_new13" });
    const [new13] = first.attempt.materializedFileIds;
    await sandbox.moveToSeason({ moves: [{ season: 1, fileIds: [new13!] }] });
    await sandbox.markObtained({ codes: ["S01E13"] });
    const report = await sandbox.reportReplacement({
      results: [
        { episode: "S01E13", outcome: "replaced", candidateId: "cand_new13", fileIds: [new13!], note: "喵萌版" },
        { episode: "S01E24", outcome: "not_found", note: "还没换" },
      ],
    });
    expect(report.oldFilesCleanup).toBeUndefined();
    expect((await storage.listTree({ directoryId: season })).map((f) => f.id)).toEqual(expect.arrayContaining([shared, new13!]));
  });
});

// ── 5. Movie replace cleanup (sandbox-level) ────────────────────────────────────

describe("pan115 replace cleanup — movie path", () => {
  async function movieSetup(deleteReplacedOldFiles?: boolean) {
    const storage = new Storage115Simulator({
      packs: {
        old_film: {
          files: [
            { path: "Film.2023.1080p.WEB.mkv", sizeBytes: 4_000 },
            { path: "Film.2023.1080p.WEB.srt", sizeBytes: 10 },
            { path: "extras/poster.jpg", sizeBytes: 5 },
          ],
        },
        good_share: { files: [{ path: "Film (2023)/Film.2023.2160p.REMUX.mkv", sizeBytes: 9_000 }] },
      },
    });
    const movieDir = await storage.createDirectory({ name: "Film (2023)", parentId: "root" });
    await storage.transferCandidate({ candidateId: "old_film", intoDirectoryId: movieDir });
    const old = await storage.listTree({ directoryId: movieDir });
    const oldFilm = old.find((f) => f.isVideo)!;
    const oldSrt = old.find((f) => f.isSubtitle)!;
    const results: unknown[] = [];
    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({
        results: { film: [{ id: "good_share", title: "Film 2023 2160p REMUX" }] },
      }),
      storage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
      ...(deleteReplacedOldFiles === undefined ? {} : { deleteReplacedOldFiles }),
      replace: {
        requestedEpisodes: ["MOVIE"],
        hasMessages: true,
        untaggedMessages: 0,
        onReject: async () => {},
        onReport: async (r) => {
          results.push(...r);
        },
      },
    });
    await sandbox.captureProtectedFiles();
    return { sandbox, storage, movieDir, oldFilm: oldFilm.id, oldSrt: oldSrt.id, results };
  }

  async function runMovieReplace(setup: Awaited<ReturnType<typeof movieSetup>>) {
    const { sandbox, oldFilm, oldSrt } = setup;
    await sandbox.rejectCurrentSource({ rejections: [{ fileIds: [oldFilm, oldSrt] }], reason: "假片" });
    const snap = (await sandbox.searchResources("film")).snapshot!;
    const landed = await sandbox.transferCandidate({ snapshotId: snap.id, candidateId: "good_share" });
    const [newFilm] = landed.attempt.materializedFileIds;
    await sandbox.flattenMovie();
    await sandbox.markObtained({ codes: ["MOVIE"] });
    const report = await sandbox.reportReplacement({
      results: [{ episode: "MOVIE", outcome: "replaced", candidateId: "good_share", fileIds: [newFilm!], note: "4K REMUX" }],
    });
    return { report, newFilm: newFilm! };
  }

  it("deletes the old film + subtitle after the replacement film is verified in the movie dir; the new film and unrejected extras stay", async () => {
    const setup = await movieSetup(true);
    const { report, newFilm } = await runMovieReplace(setup);
    const after = await setup.sandbox.inspectTargetDir();
    const paths = after.map((f) => f.path);
    expect(paths).toContain("Film.2023.2160p.REMUX.mkv");
    expect(paths).not.toContain("Film.2023.1080p.WEB.mkv");
    expect(paths).not.toContain("Film.2023.1080p.WEB.srt");
    expect(paths).toContain("extras/poster.jpg"); // never rejected → never deleted
    expect(report).toMatchObject({
      recorded: 1,
      ignored: [],
      oldFilesCleanup: {
        episodes: ["MOVIE"],
        attempted: [setup.oldFilm, setup.oldSrt],
        deleted: [setup.oldFilm, setup.oldSrt],
        failed: [],
        kept: [],
      },
    });
    expect(newFilm).toBeTruthy();
    expect((await setup.storage.listTree({ directoryId: setup.movieDir })).map((f) => f.id)).toContain(newFilm);
  });

  it("switch OFF: the old film stays beside the new one and no cleanup is reported", async () => {
    const setup = await movieSetup(undefined);
    const { report, newFilm } = await runMovieReplace(setup);
    const ids = (await setup.storage.listTree({ directoryId: setup.movieDir })).map((f) => f.id);
    expect(ids).toEqual(expect.arrayContaining([setup.oldFilm, setup.oldSrt, newFilm]));
    expect(report.oldFilesCleanup).toBeUndefined();
  });
});

// ── 6. Orchestrator wiring: only storageProvider === "pan115" turns cleanup on ──

describe("runAcquisitionV2 — 115 replace cleanup wiring (TV + movie)", () => {
  const OLD_SIZE = Math.round(1.3 * 1024 ** 3);
  const CR13_TITLE = "Show - 13 [CR 1080p] [1.3G]";
  const NEKOMOE_TITLE = "[Nekomoe] Show 13 [1.0G]";

  it("the cleanup switch is enabled only for pan115 — and for a multi-drive run only when every drive is pan115", () => {
    expect(replacesOldFilesCleanupEnabled({ storageProvider: "pan115" })).toBe(true);
    expect(replacesOldFilesCleanupEnabled({ storageProvider: "pan115", drives: [{ provider: "pan115" }, { provider: "pan115" }] })).toBe(true);
    expect(replacesOldFilesCleanupEnabled({})).toBe(false);
    expect(replacesOldFilesCleanupEnabled({ storageProvider: "quark" })).toBe(false);
    expect(replacesOldFilesCleanupEnabled({ storageProvider: "pan123" })).toBe(false);
    // Mixed drive set: all-or-nothing → no cleanup anywhere (never delete on a non-115 drive).
    expect(replacesOldFilesCleanupEnabled({ storageProvider: "pan115", drives: [{ provider: "pan115" }, { provider: "quark" }] })).toBe(false);
  });

  function tvExecutor(): FakeStorageExecutor {
    return new FakeStorageExecutor({
      directories: {
        staging: [],
        season: [
          { id: "old13", storageDirectoryId: "season", name: "Show - 13 [CR 1080p].mkv", sizeBytes: OLD_SIZE, episodeCode: "S01E13", providerFileId: "old13" },
          { id: "old24", storageDirectoryId: "season", name: "Show - 24 [CR 1080p].mkv", sizeBytes: OLD_SIZE, episodeCode: "S01E24", providerFileId: "old24" },
        ],
      },
      transferOutcomes: {
        cand_nekomoe: {
          status: "succeeded",
          providerMessage: "ok",
          files: [{ id: "new13", storageDirectoryId: "staging", name: "[Nekomoe] Show 13.mkv", sizeBytes: 1_000_000_000, episodeCode: "S01E13", providerFileId: "new13" }],
        },
        cand_cr13: {
          status: "succeeded",
          providerMessage: "ok",
          files: [{ id: "dup13", storageDirectoryId: "staging", name: "Show - 13 [CR 1080p].mkv", sizeBytes: OLD_SIZE, episodeCode: "S01E13", providerFileId: "dup13" }],
        },
      },
    });
  }

  function tvProvider(): ResourceProvider {
    return {
      search: async ({ keyword }) => {
        const snapshotId = `snap_${keyword}`;
        const candidates: ResourceCandidate[] =
          keyword === "Show" || keyword === "Show 13"
            ? [
                { id: "cand_cr13", snapshotId, index: 0, title: CR13_TITLE, type: "magnet", source: "pansou", providerPayload: { url: `magnet:?xt=urn:btih:${"a".repeat(40)}` } },
                { id: "cand_nekomoe", snapshotId, index: 1, title: NEKOMOE_TITLE, type: "magnet", source: "pansou", providerPayload: { url: `magnet:?xt=urn:btih:${"b".repeat(40)}` } },
              ]
            : [];
        return { id: snapshotId, provider: "pansou", keyword, candidates, createdAt: NOW };
      },
    };
  }

  /** Drive the normal TV replace flow: inspect → reject both → search → transfer →
   *  move → mark E13 → report E13 replaced + E24 not_found → finish. */
  function tvModel(onSearch?: (alias: string) => void): MockLanguageModelV3 {
    let alias = "";
    let i = 0;
    return new MockLanguageModelV3({
      doGenerate: async (options) => {
        i += 1;
        if (i === 1) return tool("inspectTargetDir", { season: 1 }, i);
        if (i === 2) return tool("rejectCurrentSource", { rejections: [{ episode: "S01E13", fileIds: ["old13"] }], reason: "发蓝" }, i);
        if (i === 3) return tool("rejectCurrentSource", { rejections: [{ episode: "S01E24", fileIds: ["old24"] }], reason: "发蓝" }, i);
        if (i === 4) return tool("searchResources", { keyword: "Show 13" }, i);
        if (i === 5) {
          const search = lastToolOutput(options.prompt, "searchResources");
          const candidates = search.snapshot.candidates as Array<{ id: string; title: string }>;
          alias = candidates.find((c) => c.title === NEKOMOE_TITLE)!.id;
          onSearch?.(alias);
          return tool("transferCandidate", { snapshotId: search.snapshot.id, candidateId: alias }, i);
        }
        if (i === 6) return tool("moveToSeason", { moves: [{ season: 1, fileIds: ["new13"] }] }, i);
        if (i === 7) return tool("markObtained", { codes: ["S01E13"] }, i);
        if (i === 8) return tool("reportReplacement", { results: [{ episode: "S01E13", outcome: "replaced", candidateId: alias, fileIds: ["new13"], note: "喵萌版" }, { episode: "S01E24", outcome: "not_found", note: "没找到" }] }, i);
        if (i === 9) return tool("finish", {}, i);
        return text("done");
      },
    });
  }

  function tvRequest(model: MockLanguageModelV3, exec: FakeStorageExecutor, storageProvider?: string): RunAcquisitionV2Request {
    const rejectedRows: Array<{ episode?: string; linkKey: string | null; label: string; sizeBytes: number | null }> = [];
    return {
      provider: tvProvider(),
      executor: exec,
      model,
      workflowRunId: "run-pan115-reuse",
      target: { kind: "tv", title: "Show", aliases: [], seasons: [1], missingEpisodes: [], qualityPreference: "1080p", tmdbId: 42 },
      stagingDirectoryId: "staging",
      targetSeasonDirectoryIds: { 1: "season" },
      ...(storageProvider === undefined ? {} : { storageProvider }),
      userRequest: {
        requestedEpisodes: ["S01E13", "S01E24"],
        prompt: { messages: [{ body: "13、24 发蓝", episodeTags: ["S01E13", "S01E24"], createdAt: NOW }], rejected: [], pending: [] },
        rejectedStore: {
          list: async () => rejectedRows,
          add: async (rows) => {
            rejectedRows.push(...rows);
          },
        },
      },
    };
  }

  it("storageProvider=pan115: old E13 is removed after the confirmed replacement; E24 stays; cleanup is returned + audited; oldFiles drops the deleted path", async () => {
    const exec = tvExecutor();
    const result = await runAcquisitionV2(tvRequest(tvModel(), exec, "pan115"));
    const ids = (await exec.listTree({ directoryId: "season" })).map((f) => f.providerFileId);
    expect(ids).toEqual(expect.arrayContaining(["old24", "new13"]));
    expect(ids).not.toContain("old13");
    expect(result.replacement?.results).toEqual([
      expect.objectContaining({ episode: "S01E13", outcome: "replaced", candidateId: "cand_nekomoe" }),
      { episode: "S01E24", outcome: "not_found", note: "没找到" },
    ]);
    expect(result.replacement?.oldFilesCleanup).toEqual({
      episodes: ["S01E13"],
      attempted: ["old13"],
      deleted: ["old13"],
      failed: [],
      kept: [],
    });
    // oldFiles means "still in place": the deleted old copy is gone from the list, the unreplaced one remains.
    expect(result.replacement?.oldFiles).toEqual(["Season 01/Show - 24 [CR 1080p].mkv"]);
    const cleanupEvent = result.auditEvents.find((e) => e.type === "replacement_old_files_cleanup");
    expect(cleanupEvent?.data).toMatchObject({ ok: true, attempted: ["old13"], deleted: ["old13"], failed: [], kept: [] });
  });

  it.each([undefined, "quark"] as const)("storageProvider=%s: no cleanup — old13 stays, oldFiles lists both old paths, no cleanup audit event", async (storageProvider) => {
    const exec = tvExecutor();
    const result = await runAcquisitionV2(tvRequest(tvModel(), exec, storageProvider));
    const ids = (await exec.listTree({ directoryId: "season" })).map((f) => f.providerFileId);
    expect(ids).toEqual(expect.arrayContaining(["old13", "old24", "new13"]));
    expect(ids).toHaveLength(3);
    expect(result.replacement?.oldFilesCleanup).toBeUndefined();
    expect(result.replacement?.oldFiles).toEqual([
      "Season 01/Show - 13 [CR 1080p].mkv",
      "Season 01/Show - 24 [CR 1080p].mkv",
    ]);
    expect(result.auditEvents.some((e) => e.type === "replacement_old_files_cleanup")).toBe(false);
  });

  it("pan115: a failed delete never pretends success — old13 stays, the replacement result stands, oldFiles keeps it, and the failed cleanup is audited", async () => {
    const exec = tvExecutor();
    exec.deleteFiles = async () => {
      throw new Error("115 delete down");
    };
    const result = await runAcquisitionV2(tvRequest(tvModel(), exec, "pan115"));
    const ids = (await exec.listTree({ directoryId: "season" })).map((f) => f.providerFileId);
    expect(ids).toEqual(expect.arrayContaining(["old13", "old24", "new13"]));
    expect(ids).toHaveLength(3);
    expect(result.replacement?.results).toEqual([
      expect.objectContaining({ episode: "S01E13", outcome: "replaced", candidateId: "cand_nekomoe" }),
      { episode: "S01E24", outcome: "not_found", note: "没找到" },
    ]);
    expect(result.replacement?.oldFilesCleanup).toMatchObject({
      episodes: ["S01E13"],
      attempted: ["old13"],
      deleted: [],
      kept: [],
    });
    expect(result.replacement?.oldFilesCleanup?.failed).toEqual([
      expect.objectContaining({ fileId: "old13", episode: "S01E13", directoryId: "season", reason: expect.stringContaining("115 delete down") }),
    ]);
    // The old copy is still there, so the user-facing list must still name it.
    expect(result.replacement?.oldFiles).toEqual([
      "Season 01/Show - 13 [CR 1080p].mkv",
      "Season 01/Show - 24 [CR 1080p].mkv",
    ]);
    const cleanupEvent = result.auditEvents.find((e) => e.type === "replacement_old_files_cleanup");
    expect(cleanupEvent?.data).toMatchObject({ ok: false, attempted: ["old13"], deleted: [] });
    expect(result.auditEvents.some((e) => e.type === "replacement_old_files_cleanup" && (e.data as { ok?: boolean })?.ok === true)).toBe(false);
  });

  // ── movie path through the orchestrator ──
  const MOVIE_OLD = "Film.2023.1080p.WEB.mkv";
  const MOVIE_OLD_SRT = "Film.2023.1080p.WEB.srt";
  const MOVIE_NEW = "Film.2023.2160p.REMUX.mkv";

  function movieExecutor(): FakeStorageExecutor {
    const old: VerifiedFile[] = [
      { id: "oldFilm", storageDirectoryId: "film", name: MOVIE_OLD, sizeBytes: 4_000_000_000, episodeCode: null, providerFileId: "oldFilm" },
      { id: "oldSrt", storageDirectoryId: "film", name: MOVIE_OLD_SRT, sizeBytes: 40_000, episodeCode: null, providerFileId: "oldSrt" },
    ];
    return new FakeStorageExecutor({
      directories: { film: old },
      transferOutcomes: {
        cand_newfilm: {
          status: "succeeded",
          providerMessage: "ok",
          files: [{ id: "newFilm", storageDirectoryId: "film", name: MOVIE_NEW, sizeBytes: 9_000_000_000, episodeCode: null, providerFileId: "newFilm" }],
        },
      },
    });
  }

  function movieModel(): MockLanguageModelV3 {
    let alias = "";
    let i = 0;
    return new MockLanguageModelV3({
      doGenerate: async (options) => {
        i += 1;
        if (i === 1) return tool("inspectTargetDir", {}, i);
        if (i === 2) return tool("rejectCurrentSource", { rejections: [{ fileIds: ["oldFilm", "oldSrt"] }], reason: "假片" }, i);
        if (i === 3) return tool("searchResources", { keyword: "Film" }, i);
        if (i === 4) {
          const search = lastToolOutput(options.prompt, "searchResources");
          alias = (search.snapshot.candidates as Array<{ id: string; title: string }>)[0]!.id;
          return tool("transferCandidate", { snapshotId: search.snapshot.id, candidateId: alias }, i);
        }
        if (i === 5) return tool("markObtained", { codes: ["MOVIE"] }, i);
        if (i === 6) return tool("reportReplacement", { results: [{ episode: "MOVIE", outcome: "replaced", candidateId: alias, fileIds: ["newFilm"], note: "4K REMUX" }] }, i);
        if (i === 7) return tool("finish", {}, i);
        return text("done");
      },
    });
  }

  function movieRequest(model: MockLanguageModelV3, exec: FakeStorageExecutor, storageProvider?: string): RunAcquisitionV2Request {
    const rejectedRows: Array<{ episode?: string; linkKey: string | null; label: string; sizeBytes: number | null }> = [];
    return {
      provider: {
        search: async ({ keyword }) => {
          const snapshotId = `snap_${keyword}`;
          const candidates: ResourceCandidate[] =
            keyword === "Film"
              ? [{ id: "cand_newfilm", snapshotId, index: 0, title: "Film 2023 2160p REMUX", type: "magnet", source: "pansou", providerPayload: { url: `magnet:?xt=urn:btih:${"d".repeat(40)}` } }]
              : [];
          return { id: snapshotId, provider: "pansou", keyword, candidates, createdAt: NOW };
        },
      },
      executor: exec,
      model,
      workflowRunId: "run-pan115-reuse-movie",
      target: { kind: "movie", title: "Film", aliases: [], year: 2023, qualityPreference: "1080p", tmdbId: 99 },
      stagingDirectoryId: "film",
      targetMovieDirectoryId: "film",
      ...(storageProvider === undefined ? {} : { storageProvider }),
      userRequest: {
        requestedEpisodes: ["MOVIE"],
        prompt: { messages: [{ body: "这是假片", episodeTags: [], createdAt: NOW }], rejected: [], pending: [] },
        rejectedStore: {
          list: async () => rejectedRows,
          add: async (rows) => {
            rejectedRows.push(...rows);
          },
        },
      },
    };
  }

  it("movie + storageProvider=pan115: old film + its subtitle are deleted after the confirmed replacement; the new film remains", async () => {
    const exec = movieExecutor();
    const result = await runAcquisitionV2(movieRequest(movieModel(), exec, "pan115"));
    const files = await exec.listTree({ directoryId: "film" });
    const ids = files.map((f) => f.providerFileId);
    expect(ids).toContain("newFilm");
    expect(ids).not.toContain("oldFilm");
    expect(ids).not.toContain("oldSrt");
    expect(files.map((f) => f.path)).toEqual([MOVIE_NEW]);
    expect(result.replacement?.results).toEqual([
      expect.objectContaining({ episode: "MOVIE", outcome: "replaced", candidateId: "cand_newfilm" }),
    ]);
    expect(result.replacement?.oldFilesCleanup).toMatchObject({
      episodes: ["MOVIE"],
      attempted: ["oldFilm", "oldSrt"],
      deleted: ["oldFilm", "oldSrt"],
      failed: [],
      kept: [],
    });
    expect(result.replacement?.oldFiles).toEqual([]);
    expect(result.auditEvents.find((e) => e.type === "replacement_old_files_cleanup")?.data).toMatchObject({
      ok: true,
      deleted: ["oldFilm", "oldSrt"],
    });
  });

  it("movie + non-115: old film + subtitle stay beside the new film and no cleanup is reported", async () => {
    const exec = movieExecutor();
    const result = await runAcquisitionV2(movieRequest(movieModel(), exec));
    const ids = (await exec.listTree({ directoryId: "film" })).map((f) => f.providerFileId);
    expect(ids).toEqual(expect.arrayContaining(["oldFilm", "oldSrt", "newFilm"]));
    expect(result.replacement?.oldFilesCleanup).toBeUndefined();
    expect(result.replacement?.oldFiles).toEqual([MOVIE_OLD, MOVIE_OLD_SRT]);
    expect(result.auditEvents.some((e) => e.type === "replacement_old_files_cleanup")).toBe(false);
  });
});
