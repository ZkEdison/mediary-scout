import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID,
  InMemoryWorkflowRepository,
  startDriveIndexRun,
  stepDriveIndexRun,
  type Account,
  type ConnectedStorage,
  type DriveDirectoryEntry,
  type DriveIndexRun,
  type UpsertConnectedStorageInput,
} from "@media-track/workflow";

/**
 * `actions.ts` / `drive-index-sync.ts` lazily import workflow-runtime for the default
 * repository. Mock it here (hoisted) so the action tests run against an in-memory repo
 * with no Postgres / Next runtime. Lib tests pass their repository explicitly.
 */
const mocks = vi.hoisted(() => ({
  isOwner: true,
  accountId: "acct_default",
  repo: null as unknown as InMemoryWorkflowRepository | null,
  revalidatePath: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("./settings-attention-server", () => ({
  resolveCurrentIsOwner: vi.fn(async () => mocks.isOwner),
}));
vi.mock("./workflow-runtime", () => ({
  getWorkflowRepository: () => {
    if (!mocks.repo) throw new Error("test repo not set");
    return mocks.repo;
  },
  requireAuthenticatedAccountId: async () => mocks.accountId,
  queueCandidateSeries: vi.fn(),
  queueCandidateTracking: vi.fn(),
  reserveCandidate: vi.fn(),
}));

import {
  __resetDriveIndexSyncForTests,
  beijingDateOfIso,
  decideDriveIndexAutoAction,
  driveIndexAutoDateSettingKey,
  driveIndexBeijingClock,
  extractPan115IndexCookie,
  formatDriveIndexBeijingTime,
  getDriveIndexStatus,
  isDriveIndexLoopRunning,
  kickDriveIndexSync,
  listDriveIndexOverview,
  listEligibleDriveIndexStorages,
  nextDriveIndexScheduleAt,
  requestDriveIndexSyncNow,
  resolveDriveIndexSchedule,
  runDriveIndexPass,
  type DriveIndexExecutor,
  type DriveIndexExecutorFactory,
} from "./drive-index-sync";

// ── Fixtures / helpers ──────────────────────────────────────────────────────

const OWNER: Account = {
  id: DEFAULT_ACCOUNT_ID,
  username: "owner",
  passwordHash: "",
  groupId: null,
  isOwner: true,
  createdAt: "2026-01-01T00:00:00.000Z",
};
const SECOND: Account = {
  id: "acct_second",
  username: "second-user",
  passwordHash: "",
  groupId: null,
  isOwner: false,
  createdAt: "2026-01-01T00:00:00.000Z",
};

/** Epoch ms for a Beijing wall-clock date/time (UTC+8). */
function atBeijing(date: string, hhmm: string): number {
  const [year, month, day] = date.split("-").map(Number);
  const [hours, minutes] = hhmm.split(":").map(Number);
  return Date.UTC(year!, month! - 1, day!, hours! - 8, minutes!);
}

function freshTree(options: { withoutReadme?: boolean } = {}): Record<string, DriveDirectoryEntry[]> {
  const root: DriveDirectoryEntry[] = [
    { id: "d_movies", name: "Movies", isDir: true },
    { id: "d_tv", name: "TV", isDir: true },
  ];
  if (!options.withoutReadme) root.push({ id: "f_readme", name: "README.txt", isDir: false, sizeBytes: 10 });
  return {
    "0": root,
    d_movies: [
      { id: "f_movie", name: "Inception (2010).mkv", isDir: false, sizeBytes: 2_000_000_000 },
      { id: "f_sub", name: "Inception (2010).zh.srt", isDir: false, sizeBytes: 50_000 },
    ],
    d_tv: [{ id: "f_ep", name: "Show.S01E01.mp4", isDir: false, sizeBytes: 500_000_000 }],
  };
}

interface ExecutorSpy {
  factory: DriveIndexExecutorFactory;
  calls: Array<{ cookie: string; env: Record<string, string | undefined> }>;
  listCalls: string[];
  executors: DriveIndexExecutor[];
}

function makeExecutorFactory(tree: Record<string, DriveDirectoryEntry[]>): ExecutorSpy {
  const calls: ExecutorSpy["calls"] = [];
  const listCalls: string[] = [];
  const executors: DriveIndexExecutor[] = [];
  const factory: DriveIndexExecutorFactory = ({ cookie, env }) => {
    calls.push({ cookie, env });
    let apiCalls = 0;
    const executor: DriveIndexExecutor = {
      listDirectoryEntries: async (directoryId: string) => {
        apiCalls += 1;
        listCalls.push(directoryId);
        const entries = tree[directoryId];
        if (!entries) throw new Error(`unexpected directory ${directoryId}`);
        return entries;
      },
      apiCallCount: () => apiCalls,
    };
    executors.push(executor);
    return executor;
  };
  return { factory, calls, listCalls, executors };
}

async function addAccount(repo: InMemoryWorkflowRepository, account: Account): Promise<void> {
  await repo.createAccount(account);
}

async function addStorage(
  repo: InMemoryWorkflowRepository,
  id: string,
  overrides: Partial<UpsertConnectedStorageInput> & { accountId?: string } = {},
): Promise<void> {
  await repo.upsertConnectedStorage({
    id,
    accountId: overrides.accountId ?? DEFAULT_ACCOUNT_ID,
    provider: overrides.provider ?? "pan115",
    providerUid: overrides.providerUid ?? `uid_${id}`,
    label: overrides.label ?? `115-${id}`,
    payload: overrides.payload ?? { cookie: `UID=1_${id}_cookie` },
    rootCid: overrides.rootCid ?? "r",
    createdAt: overrides.createdAt ?? "2026-01-01T00:00:00.000Z",
  });
}

const BACKOFF_CONFIG = {
  riskBackoffMs: 30 * 60_000,
  errorBackoffMs: 60_000,
  maxBackoffMs: 6 * 60 * 60_000,
};

/** Auto-start + step a complete run for one storage (for overview/action fixtures). */
async function completeRun(
  repo: InMemoryWorkflowRepository,
  storageId: string,
  nowMs: number,
  tree = freshTree(),
): Promise<DriveIndexRun> {
  const spy = makeExecutorFactory(tree);
  const result = await runDriveIndexPass({
    repository: repo,
    env: {},
    now: () => nowMs,
    sleep: async () => undefined,
    stepGapMs: 0,
    maxSteps: 100,
    createExecutor: spy.factory,
  });
  expect(result.errors).toBe(0);
  const run = await repo.getLatestDriveIndexRun({ storageId });
  expect(run?.status).toBe("completed");
  return run!;
}

/** Create a paused run at `t0` (risk-control error → 30min backoff, root stays queued). */
async function seedPausedRun(
  repo: InMemoryWorkflowRepository,
  storageId: string,
  t0: number,
): Promise<DriveIndexRun> {
  const run = await startDriveIndexRun({
    repository: repo,
    accountId: DEFAULT_ACCOUNT_ID,
    storageId,
    now: new Date(t0).toISOString(),
  });
  const failing: DriveIndexExecutor = {
    listDirectoryEntries: async () => {
      throw new Error("PAN115_HTTP_FAILED: 429");
    },
    apiCallCount: () => 1,
  };
  const step = await stepDriveIndexRun({
    repository: repo,
    runId: run.id,
    executor: failing,
    nowMs: () => t0,
    config: BACKOFF_CONFIG,
  });
  expect(step.status).toBe("paused");
  expect(step.pauseReason).toBe("risk_control");
  expect(step.run.backoffUntil).toBe(new Date(t0 + BACKOFF_CONFIG.riskBackoffMs).toISOString());
  return step.run;
}

async function waitForLoopIdle(): Promise<void> {
  for (let i = 0; i < 1_000 && isDriveIndexLoopRunning(); i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
  expect(isDriveIndexLoopRunning()).toBe(false);
}

beforeEach(() => {
  __resetDriveIndexSyncForTests();
  mocks.isOwner = true;
  mocks.accountId = DEFAULT_ACCOUNT_ID;
  mocks.repo = null;
  mocks.revalidatePath.mockClear();
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "");
  vi.stubEnv("MEDIA_TRACK_INPROCESS_WORKER", "");
});

afterEach(() => {
  __resetDriveIndexSyncForTests();
  vi.unstubAllEnvs();
});

// ── Pure time / schedule helpers ────────────────────────────────────────────

describe("Beijing clock & daily schedule (pure)", () => {
  it("computes Beijing wall-clock date/time and minutes since midnight", () => {
    const clock = driveIndexBeijingClock(atBeijing("2026-12-22", "03:30"));
    expect(clock).toEqual({ date: "2026-12-22", hhmm: "03:30", minutes: 210 });
    // 2026-12-21T19:30Z is already 2026-12-22 03:30 in Beijing.
    expect(beijingDateOfIso("2026-12-21T19:30:00.000Z")).toBe("2026-12-22");
    expect(beijingDateOfIso("2026-12-21T15:59:59.000Z")).toBe("2026-12-21");
    expect(beijingDateOfIso(null)).toBeNull();
    expect(formatDriveIndexBeijingTime("2026-12-21T19:30:00.000Z")).toBe("2026-12-22 03:30");
  });

  it("next schedule: today's 03:30 if still ahead, otherwise tomorrow's (including across month/year)", () => {
    expect(nextDriveIndexScheduleAt(atBeijing("2026-12-22", "03:29"))).toBe(
      new Date(atBeijing("2026-12-22", "03:30")).toISOString(),
    );
    // Exactly at 03:30 the next one is tomorrow (today's gate is already open/claimed).
    expect(nextDriveIndexScheduleAt(atBeijing("2026-12-22", "03:30"))).toBe(
      new Date(atBeijing("2026-12-23", "03:30")).toISOString(),
    );
    expect(nextDriveIndexScheduleAt(atBeijing("2026-12-22", "23:59"))).toBe(
      new Date(atBeijing("2026-12-23", "03:30")).toISOString(),
    );
    expect(nextDriveIndexScheduleAt(atBeijing("2026-12-31", "04:00"))).toBe(
      new Date(atBeijing("2027-01-01", "03:30")).toISOString(),
    );
  });

  it("schedule time defaults to 03:30 and can be overridden by env (invalid values fall back)", () => {
    expect(resolveDriveIndexSchedule({})).toEqual({ time: "03:30", timezone: "Asia/Shanghai" });
    expect(resolveDriveIndexSchedule({ MEDIA_TRACK_115_INDEX_SCHEDULE_TIME: "04:15" }).time).toBe("04:15");
    expect(resolveDriveIndexSchedule({ MEDIA_TRACK_115_INDEX_SCHEDULE_TIME: "25:99" }).time).toBe("03:30");
    expect(resolveDriveIndexSchedule({ MEDIA_TRACK_115_INDEX_SCHEDULE_TIME: " " }).time).toBe("03:30");
  });
});

// ── Pure due decision ───────────────────────────────────────────────────────

function fakeRun(overrides: Partial<DriveIndexRun>): DriveIndexRun {
  const now = "2026-12-21T20:00:00.000Z";
  return {
    id: "drive_index_fake",
    accountId: DEFAULT_ACCOUNT_ID,
    storageId: "cs_115",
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
    maxDepth: 64,
    queue: [],
    ...overrides,
  };
}

describe("decideDriveIndexAutoAction — 每日 03:30 门控 / 续扫 / 同日不重跑", () => {
  const beforeSchedule = atBeijing("2026-12-22", "03:29");
  const atSchedule = atBeijing("2026-12-22", "03:30");
  const later = atBeijing("2026-12-22", "11:00");

  it("waits before 03:30 when there is no unfinished run, pointing at today's schedule", () => {
    expect(decideDriveIndexAutoAction({ now: beforeSchedule, latestRun: null })).toEqual({
      action: "wait",
      reason: "before_schedule",
      nextAt: new Date(atSchedule).toISOString(),
    });
  });

  it("starts a new run at/after 03:30 when today has not completed one", () => {
    expect(decideDriveIndexAutoAction({ now: atSchedule, latestRun: null })).toEqual({
      action: "start",
      date: "2026-12-22",
    });
    expect(decideDriveIndexAutoAction({ now: later, latestRun: null })).toEqual({
      action: "start",
      date: "2026-12-22",
    });
    // A run completed YESTERDAY (23:00 Beijing) does not block today's run.
    const yesterdayRun = fakeRun({
      status: "completed",
      finishedAt: "2026-12-21T15:00:00.000Z", // 2026-12-21 23:00 Beijing
    });
    expect(decideDriveIndexAutoAction({ now: atSchedule, latestRun: yesterdayRun }).action).toBe("start");
  });

  it("does not rerun on the same day once today's run has completed", () => {
    const completedToday = fakeRun({
      status: "completed",
      finishedAt: new Date(atBeijing("2026-12-22", "04:10")).toISOString(),
    });
    expect(decideDriveIndexAutoAction({ now: later, latestRun: completedToday })).toEqual({
      action: "wait",
      reason: "already_completed_today",
      nextAt: new Date(atBeijing("2026-12-23", "03:30")).toISOString(),
    });
    // A manual run completed before 03:30 also counts as "today's run done" after 03:30.
    const completedEarly = fakeRun({
      status: "completed",
      finishedAt: new Date(atBeijing("2026-12-22", "01:00")).toISOString(),
    });
    expect(decideDriveIndexAutoAction({ now: atSchedule, latestRun: completedEarly }).action).toBe("wait");
    // ...but before 03:30 it is simply "before schedule" (no new run anyway).
    expect(decideDriveIndexAutoAction({ now: atBeijing("2026-12-22", "02:00"), latestRun: completedEarly })).toMatchObject({
      action: "wait",
      reason: "before_schedule",
    });
  });

  it("honours the per-storage auto-dispatch date as a second same-day guard", () => {
    expect(
      decideDriveIndexAutoAction({ now: later, latestRun: null, lastAutoDate: "2026-12-22" }),
    ).toEqual({
      action: "wait",
      reason: "already_dispatched_today",
      nextAt: new Date(atBeijing("2026-12-23", "03:30")).toISOString(),
    });
    expect(
      decideDriveIndexAutoAction({ now: later, latestRun: null, lastAutoDate: "2026-12-21" }).action,
    ).toBe("start");
  });

  it("resumes a running run at any time of day (worker restart recovery), even before 03:30", () => {
    const running = fakeRun({ id: "run_running", status: "running" });
    expect(
      decideDriveIndexAutoAction({ now: beforeSchedule, latestRun: running, lastAutoDate: "2026-12-22" }),
    ).toEqual({ action: "resume", runId: "run_running", status: "running", waitUntil: null });
  });

  it("waits while a paused/failed run is still inside backoffUntil, then resumes it (before 03:30 too)", () => {
    const paused = fakeRun({
      id: "run_paused",
      status: "paused",
      pauseReason: "risk_control",
      backoffUntil: new Date(atBeijing("2026-12-22", "03:10")).toISOString(),
    });
    expect(decideDriveIndexAutoAction({ now: atBeijing("2026-12-22", "03:09"), latestRun: paused })).toEqual({
      action: "wait",
      reason: "backoff",
      nextAt: paused.backoffUntil,
    });
    expect(decideDriveIndexAutoAction({ now: atBeijing("2026-12-22", "03:10"), latestRun: paused })).toEqual({
      action: "resume",
      runId: "run_paused",
      status: "paused",
      waitUntil: paused.backoffUntil,
    });
    const failed = fakeRun({
      id: "run_failed",
      status: "failed",
      backoffUntil: new Date(atBeijing("2026-12-22", "03:10")).toISOString(),
    });
    expect(decideDriveIndexAutoAction({ now: atBeijing("2026-12-22", "03:09"), latestRun: failed }).action).toBe("wait");
    expect(decideDriveIndexAutoAction({ now: atBeijing("2026-12-22", "03:10"), latestRun: failed })).toMatchObject({
      action: "resume",
      status: "failed",
    });
    // paused without a backoff is immediately resumable.
    expect(
      decideDriveIndexAutoAction({ now: beforeSchedule, latestRun: fakeRun({ status: "paused", backoffUntil: null }) }),
    ).toMatchObject({ action: "resume", status: "paused" });
  });

  it("respects a custom schedule time and ignores invalid overrides", () => {
    expect(
      decideDriveIndexAutoAction({
        now: atBeijing("2026-12-22", "03:45"),
        latestRun: null,
        scheduleTime: "04:00",
      }),
    ).toMatchObject({ action: "wait", reason: "before_schedule" });
    expect(
      decideDriveIndexAutoAction({
        now: atBeijing("2026-12-22", "04:00"),
        latestRun: null,
        scheduleTime: "04:00",
      }).action,
    ).toBe("start");
    // invalid override → default 03:30
    expect(
      decideDriveIndexAutoAction({
        now: atBeijing("2026-12-22", "03:31"),
        latestRun: null,
        scheduleTime: "99:99",
      }).action,
    ).toBe("start");
  });
});

// ── Eligibility / credential selection ──────────────────────────────────────

describe("eligible storage selection (all accounts, active pan115 + cookie only)", () => {
  async function seedMixedRepo(): Promise<InMemoryWorkflowRepository> {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addAccount(repo, SECOND);
    await addStorage(repo, "cs_owner_a", { label: "主 115" });
    await addStorage(repo, "cs_owner_b", { label: "备用 115" });
    await addStorage(repo, "cs_owner_frozen", { label: "冻结 115" });
    await repo.setConnectedStorageStatus("cs_owner_frozen", "frozen", "cookie died", "2026-01-02T00:00:00.000Z");
    await addStorage(repo, "cs_owner_quark", { provider: "quark", providerUid: "q1", label: "夸克" });
    await addStorage(repo, "cs_owner_nocookie", { label: "缺凭据", payload: { cookie: "   " } });
    await addStorage(repo, "cs_second_c", { accountId: SECOND.id, label: "二号的 115" });
    await addStorage(repo, "cs_third_quark", {
      accountId: SECOND.id,
      provider: "quark",
      providerUid: "q2",
      label: "二号的夸克",
      payload: { cookie: "quark-cookie" },
    });
    return repo;
  }

  it("extracts only pan115 payload.cookie (trimmed) and never for other brands", () => {
    const base = { provider: "pan115", payload: { cookie: "  UID=1_abc_def  " } } as Pick<ConnectedStorage, "provider" | "payload">;
    expect(extractPan115IndexCookie(base)).toBe("UID=1_abc_def");
    expect(extractPan115IndexCookie({ provider: "pan115", payload: {} })).toBe("");
    expect(extractPan115IndexCookie({ provider: "pan115", payload: { cookie: 123 } })).toBe("");
    expect(extractPan115IndexCookie({ provider: "quark", payload: { cookie: "UID=1_abc" } })).toBe("");
    expect(extractPan115IndexCookie(null)).toBe("");
  });

  it("selects every account's active pan115 storage with a cookie; skips frozen / other brands / empty cookies", async () => {
    const repo = await seedMixedRepo();
    const all = await listEligibleDriveIndexStorages(repo);
    expect(all.map((item) => item.storage.id)).toEqual(["cs_owner_a", "cs_owner_b", "cs_second_c"]);
    expect(all.map((item) => item.accountId)).toEqual([DEFAULT_ACCOUNT_ID, DEFAULT_ACCOUNT_ID, SECOND.id]);
    expect(all.find((item) => item.storage.id === "cs_second_c")?.cookie).toBe("UID=1_cs_second_c_cookie");

    const ownerOnly = await listEligibleDriveIndexStorages(repo, { accountId: DEFAULT_ACCOUNT_ID });
    expect(ownerOnly.map((item) => item.storage.id)).toEqual(["cs_owner_a", "cs_owner_b"]);
    const secondOnly = await listEligibleDriveIndexStorages(repo, { accountId: SECOND.id });
    expect(secondOnly.map((item) => item.storage.id)).toEqual(["cs_second_c"]);
  });
});

// ── Scheduler pass (in-memory repo, fake executor, fixed clock) ─────────────

describe("runDriveIndexPass — daily auto scan, checkpointing and same-day idempotence", () => {
  it("starts nothing before 03:30 (no executor / no cookie touched, no run persisted)", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    const spy = makeExecutorFactory(freshTree());
    const result = await runDriveIndexPass({
      repository: repo,
      env: {},
      now: () => atBeijing("2026-12-22", "03:29"),
      sleep: async () => undefined,
      stepGapMs: 0,
      createExecutor: spy.factory,
    });
    expect(result).toMatchObject({ eligibleStorages: 1, started: 0, stepped: 0, waiting: 1, completed: 0, errors: 0 });
    expect(spy.calls).toHaveLength(0);
    expect(await repo.listDriveIndexRuns()).toHaveLength(0);
  });

  it("after 03:30 starts a full scan from root, indexes everything, reuses ONE executor for the run, and records today's done", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115", { label: "主 115" });
    const now = atBeijing("2026-12-22", "04:00");
    const spy = makeExecutorFactory(freshTree());
    const result = await runDriveIndexPass({
      repository: repo,
      env: {},
      now: () => now,
      sleep: async () => undefined,
      stepGapMs: 0,
      maxSteps: 100,
      createExecutor: spy.factory,
    });

    expect(result).toMatchObject({
      eligibleStorages: 1,
      started: 1,
      resumed: 0,
      completed: 1,
      paused: 0,
      errors: 0,
      stepped: 3,
    });
    expect(result.runIds).toHaveLength(1);
    // running 期间同一 run 复用同一 executor（保持 guard 限频），不会每步新建。
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0]!.cookie).toBe("UID=1_cs_115_cookie");
    expect(spy.calls[0]!.env).toEqual({});
    // DFS stack: root first, then the last-pushed child directory (d_tv) before d_movies.
    expect(spy.listCalls).toEqual(["0", "d_tv", "d_movies"]);

    const runs = await repo.listDriveIndexRuns({ storageId: "cs_115" });
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    expect(run.status).toBe("completed");
    expect(run.startedAt).toBe(new Date(now).toISOString());
    expect(run.finishedAt).toBe(new Date(now).toISOString());
    expect(run.queue).toEqual([]);
    expect(run.scannedDirs).toBe(3);
    expect(run.scannedFiles).toBe(4);
    expect(run.apiCalls).toBe(3);
    expect(run.missingMarked).toBe(0);
    expect(run.error).toBeNull();

    const stats = await repo.getDriveIndexStats("cs_115");
    expect(stats).toMatchObject({
      storageId: "cs_115",
      total: 6,
      files: 4,
      directories: 2,
      videos: 2,
      subtitles: 1,
      missing: 0,
      missingFiles: 0,
      presentFiles: 4,
      presentSizeBytes: 2_500_050_010,
    });
    expect(stats.lastSeenAt).toBe(new Date(now).toISOString());

    // The per-storage auto-dispatch date was claimed, so a racing/next tick cannot start a second run today.
    expect(await repo.getSetting(driveIndexAutoDateSettingKey("cs_115"))).toBe("2026-12-22");

    // A later pass the same day does nothing and does not build another executor.
    const laterSpy = makeExecutorFactory(freshTree());
    const later = await runDriveIndexPass({
      repository: repo,
      env: {},
      now: () => atBeijing("2026-12-22", "11:30"),
      sleep: async () => undefined,
      stepGapMs: 0,
      createExecutor: laterSpy.factory,
    });
    expect(later).toMatchObject({ eligibleStorages: 1, started: 0, stepped: 0, waiting: 1, completed: 0 });
    expect(laterSpy.calls).toHaveLength(0);
    expect(await repo.listDriveIndexRuns({ storageId: "cs_115" })).toHaveLength(1);
  });

  it("next day's scheduled pass starts a NEW run and marks entries not seen this run as missing", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115", { label: "主 115" });
    const day1 = await completeRun(repo, "cs_115", atBeijing("2026-12-22", "04:00"));
    expect(day1.status).toBe("completed");

    const day2Time = atBeijing("2026-12-23", "04:00");
    const spy = makeExecutorFactory(freshTree({ withoutReadme: true }));
    const pass = await runDriveIndexPass({
      repository: repo,
      env: {},
      now: () => day2Time,
      sleep: async () => undefined,
      stepGapMs: 0,
      maxSteps: 100,
      createExecutor: spy.factory,
    });
    expect(pass).toMatchObject({ eligibleStorages: 1, started: 1, completed: 1, errors: 0 });

    const runs = await repo.listDriveIndexRuns({ storageId: "cs_115" });
    expect(runs).toHaveLength(2);
    expect(new Set(runs.map((r) => r.id)).size).toBe(2);
    const latest = await repo.getLatestDriveIndexRun({ storageId: "cs_115" });
    expect(latest!.id).not.toBe(day1.id);
    expect(latest!.status).toBe("completed");
    expect(latest!.finishedAt).toBe(new Date(day2Time).toISOString());
    // README.txt was not seen by day 2 → marked missing; everything else still present.
    expect(latest!.missingMarked).toBe(1);
    const stats = await repo.getDriveIndexStats("cs_115");
    expect(stats).toMatchObject({ total: 6, files: 4, missing: 1, missingFiles: 1, presentFiles: 3, videos: 2, subtitles: 1 });
    const entries = await repo.listDriveIndexEntries({ storageId: "cs_115", missingOnly: true });
    expect(entries.map((e) => e.name)).toEqual(["README.txt"]);
    expect(entries[0]!.missingAt).toBe(new Date(day2Time).toISOString());
  });

  it("scans every account's eligible 115 storage in one pass and skips frozen / quark / cookie-less drives", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addAccount(repo, SECOND);
    await addStorage(repo, "cs_owner_a", { label: "主 115" });
    await addStorage(repo, "cs_second_c", { accountId: SECOND.id, label: "二号的 115" });
    await addStorage(repo, "cs_owner_frozen", { label: "冻结 115" });
    await repo.setConnectedStorageStatus("cs_owner_frozen", "frozen", "cookie died", "2026-01-02T00:00:00.000Z");
    await addStorage(repo, "cs_owner_quark", { provider: "quark", providerUid: "q1", label: "夸克" });
    await addStorage(repo, "cs_owner_nocookie", { label: "缺凭据", payload: { cookie: "" } });

    const trees: Record<string, Record<string, DriveDirectoryEntry[]>> = {
      "UID=1_cs_owner_a_cookie": freshTree(),
      "UID=1_cs_second_c_cookie": {
        "0": [{ id: "f_second", name: "Second.mkv", isDir: false, sizeBytes: 1024 }],
      },
    };
    const seen: string[] = [];
    const factory: DriveIndexExecutorFactory = ({ cookie }) => {
      seen.push(cookie);
      const tree = trees[cookie];
      expect(tree, `unexpected cookie passed to executor factory for storage`).toBeTruthy();
      let calls = 0;
      return {
        listDirectoryEntries: async (directoryId: string) => {
          calls += 1;
          return tree![directoryId] ?? [];
        },
        apiCallCount: () => calls,
      };
    };

    const result = await runDriveIndexPass({
      repository: repo,
      env: {},
      now: () => atBeijing("2026-12-22", "04:00"),
      sleep: async () => undefined,
      stepGapMs: 0,
      maxSteps: 100,
      createExecutor: factory,
    });
    expect(result).toMatchObject({ eligibleStorages: 2, started: 2, completed: 2, errors: 0 });
    expect(seen.sort()).toEqual(["UID=1_cs_owner_a_cookie", "UID=1_cs_second_c_cookie"]);

    const ownerRun = await repo.getLatestDriveIndexRun({ storageId: "cs_owner_a" });
    const secondRun = await repo.getLatestDriveIndexRun({ storageId: "cs_second_c" });
    expect(ownerRun?.status).toBe("completed");
    expect(secondRun?.status).toBe("completed");
    for (const skipped of ["cs_owner_frozen", "cs_owner_quark", "cs_owner_nocookie"]) {
      expect(await repo.getLatestDriveIndexRun({ storageId: skipped })).toBeNull();
      expect((await repo.getDriveIndexStats(skipped)).total).toBe(0);
    }
  });
});

// ── Resume / backoff ────────────────────────────────────────────────────────

describe("runDriveIndexPass — resume after pause / backoff, even before the daily schedule", () => {
  it("does not step a paused run inside its backoff window, then resumes the SAME run with a fresh executor", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    const t0 = atBeijing("2026-12-22", "02:00");
    const paused = await seedPausedRun(repo, "cs_115", t0);
    expect(paused.status).toBe("paused");
    expect(paused.queue.map((q) => q.id)).toEqual(["0"]);

    // 5 minutes later (still in 30min risk backoff): pass must neither step nor create a new run.
    const earlySpy = makeExecutorFactory(freshTree());
    const early = await runDriveIndexPass({
      repository: repo,
      env: {},
      now: () => atBeijing("2026-12-22", "02:05"),
      sleep: async () => undefined,
      stepGapMs: 0,
      maxSteps: 100,
      createExecutor: earlySpy.factory,
    });
    expect(early).toMatchObject({ started: 0, stepped: 0, waiting: 1, resumed: 0, errors: 0 });
    expect(earlySpy.calls).toHaveLength(0);
    expect((await repo.getDriveIndexRun(paused.id))!.status).toBe("paused");

    // 31 minutes later: backoff elapsed → resume the SAME run BEFORE 03:30 (未完成 run 不受时间门控).
    const resumeSpy = makeExecutorFactory(freshTree());
    const resumed = await runDriveIndexPass({
      repository: repo,
      env: {},
      now: () => atBeijing("2026-12-22", "02:31"),
      sleep: async () => undefined,
      stepGapMs: 0,
      maxSteps: 100,
      createExecutor: resumeSpy.factory,
    });
    expect(resumed).toMatchObject({ eligibleStorages: 1, started: 0, resumed: 1, completed: 1, errors: 0 });
    expect(resumeSpy.calls).toHaveLength(1); // fresh executor for the resumed run (old guard dropped on pause)
    expect(resumeSpy.listCalls[0]).toBe("0"); // paused root is back at the front of the queue

    const runs = await repo.listDriveIndexRuns({ storageId: "cs_115" });
    expect(runs).toHaveLength(1); // no new run — the same one continued
    expect(runs[0]!.id).toBe(paused.id);
    expect(runs[0]!.status).toBe("completed");
    expect(runs[0]!.scannedDirs).toBe(3);
    expect(runs[0]!.finishedAt).toBe(new Date(atBeijing("2026-12-22", "02:31")).toISOString());
  });

  it("resumes a run left 'running' by a dead process before 03:30 (restart recovery)", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    const t0 = atBeijing("2026-12-22", "01:00");
    const orphan = await startDriveIndexRun({
      repository: repo,
      accountId: DEFAULT_ACCOUNT_ID,
      storageId: "cs_115",
      now: new Date(t0).toISOString(),
    });
    expect(orphan.status).toBe("running");
    expect(orphan.queue.map((q) => q.id)).toEqual(["0"]);

    const spy = makeExecutorFactory(freshTree());
    const result = await runDriveIndexPass({
      repository: repo,
      env: {},
      now: () => atBeijing("2026-12-22", "01:01"),
      sleep: async () => undefined,
      stepGapMs: 0,
      maxSteps: 100,
      createExecutor: spy.factory,
    });
    expect(result).toMatchObject({ started: 0, resumed: 1, completed: 1, errors: 0 });
    const runs = await repo.listDriveIndexRuns({ storageId: "cs_115" });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.id).toBe(orphan.id);
    expect(runs[0]!.status).toBe("completed");
  });

  it("a paused run for one storage does not block another storage from completing", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_paused");
    await addStorage(repo, "cs_fresh");
    // Paused at 03:20 → backoff until 03:50. The 03:35 pass is after today's 03:30 gate for
    // cs_fresh but still inside cs_paused's backoff, so the paused drive must not block it.
    await seedPausedRun(repo, "cs_paused", atBeijing("2026-12-22", "03:20"));

    const spy = makeExecutorFactory(freshTree());
    const result = await runDriveIndexPass({
      repository: repo,
      env: {},
      now: () => atBeijing("2026-12-22", "03:35"),
      sleep: async () => undefined,
      stepGapMs: 0,
      maxSteps: 100,
      createExecutor: spy.factory,
    });
    expect(result).toMatchObject({ eligibleStorages: 2, started: 1, waiting: 1, completed: 1, errors: 0 });
    expect((await repo.getLatestDriveIndexRun({ storageId: "cs_paused" }))!.status).toBe("paused");
    expect((await repo.getLatestDriveIndexRun({ storageId: "cs_fresh" }))!.status).toBe("completed");
  });

  it("never steps the same storage concurrently in-process: an overlapping pass skips it and waits", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let listings = 0;
    const gatedFactory: DriveIndexExecutorFactory = () => ({
      listDirectoryEntries: async (directoryId: string) => {
        listings += 1;
        await gate; // hold the first pass mid-step
        return freshTree()[directoryId] ?? [];
      },
      apiCallCount: () => listings,
    });
    const deps = {
      repository: repo,
      env: {},
      now: () => atBeijing("2026-12-22", "04:00"),
      sleep: async () => undefined,
      stepGapMs: 0,
      maxSteps: 1,
      createExecutor: gatedFactory,
    } as const;

    const first = runDriveIndexPass(deps);
    for (let i = 0; i < 500 && listings === 0; i += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
    }
    expect(listings).toBe(1); // first pass is inside stepDriveIndexRun for cs_115

    const second = await runDriveIndexPass(deps);
    expect(second).toMatchObject({ eligibleStorages: 1, stepped: 0, started: 0, waiting: 1 });

    release();
    const firstResult = await first;
    expect(firstResult).toMatchObject({ started: 1, stepped: 1, errors: 0 });
    // Only the first pass listed a directory; the overlapping pass never called the executor.
    expect(listings).toBe(1);
    expect(await repo.listDriveIndexRuns({ storageId: "cs_115" })).toHaveLength(1);
  });
});

// ── Manual force ────────────────────────────────────────────────────────────

describe("requestDriveIndexSyncNow — manual 立即同步 (force) semantics", () => {
  it("returns no_storage when no eligible 115 storage is connected", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    const kick = vi.fn();
    const result = await requestDriveIndexSyncNow({ repository: repo, kick, env: {} });
    expect(result).toMatchObject({ ok: false, action: "no_storage", started: 0, resumed: 0 });
    expect(result.message).toContain("尚未连接");
    expect(kick).not.toHaveBeenCalled();
  });

  it("after a completed run today, force creates a NEW run (not blocked by the same-day auto gate)", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    const first = await completeRun(repo, "cs_115", atBeijing("2026-12-22", "04:00"));
    const kick = vi.fn();
    const result = await requestDriveIndexSyncNow({
      repository: repo,
      kick,
      env: {},
      now: () => atBeijing("2026-12-22", "05:00"),
    });
    expect(result).toMatchObject({ ok: true, action: "started", started: 1, resumed: 0, alreadyRunning: 0, waitingBackoff: 0 });
    expect(result.message).toContain("新一轮");
    expect(kick).toHaveBeenCalledTimes(1); // kicks the background loop, does not await the scan
    const runs = await repo.listDriveIndexRuns({ storageId: "cs_115" });
    expect(runs).toHaveLength(2);
    const latest = await repo.getLatestDriveIndexRun({ storageId: "cs_115" });
    expect(latest!.id).not.toBe(first.id);
    expect(latest!.status).toBe("running");
    expect(latest!.queue.map((q) => q.id)).toEqual(["0"]);
    expect(latest!.startedAt).toBe(new Date(atBeijing("2026-12-22", "05:00")).toISOString());
  });

  it("while a run is running, force reports already_running and does NOT create another run", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    await completeRun(repo, "cs_115", atBeijing("2026-12-22", "04:00"));
    await requestDriveIndexSyncNow({
      repository: repo,
      kick: () => undefined,
      env: {},
      now: () => atBeijing("2026-12-22", "05:00"),
    });
    const before = await repo.getLatestDriveIndexRun({ storageId: "cs_115" });
    const kick = vi.fn();
    const result = await requestDriveIndexSyncNow({
      repository: repo,
      kick,
      env: {},
      now: () => atBeijing("2026-12-22", "05:01"),
    });
    expect(result).toMatchObject({ ok: true, action: "already_running", alreadyRunning: 1, started: 0 });
    expect(result.message).toContain("已在同步中");
    expect(kick).toHaveBeenCalledTimes(1); // wake the loop so the running scan keeps advancing
    expect(await repo.listDriveIndexRuns({ storageId: "cs_115" })).toHaveLength(2);
    expect((await repo.getLatestDriveIndexRun({ storageId: "cs_115" }))!.id).toBe(before!.id);
  });

  it("while paused inside backoff, force WAITS (never bypasses 115 pacing) and never starts a new run", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    const t0 = atBeijing("2026-12-22", "02:00");
    const paused = await seedPausedRun(repo, "cs_115", t0);
    const kick = vi.fn();
    const result = await requestDriveIndexSyncNow({
      repository: repo,
      kick,
      env: {},
      now: () => atBeijing("2026-12-22", "02:05"),
    });
    expect(result).toMatchObject({
      ok: false,
      action: "waiting_backoff",
      waitingBackoff: 1,
      started: 0,
      resumed: 0,
      alreadyRunning: 0,
    });
    expect(result.results[0]).toMatchObject({
      action: "waiting_backoff",
      runId: paused.id,
      status: "paused",
      backoffUntil: paused.backoffUntil,
    });
    expect(result.message).toContain("退避");
    expect(result.message).toContain("不会绕过 115 限频");
    expect(result.message).not.toContain("UID=1_");
    expect(kick).not.toHaveBeenCalled();
    expect(await repo.listDriveIndexRuns({ storageId: "cs_115" })).toHaveLength(1);
    expect((await repo.getDriveIndexRun(paused.id))!.status).toBe("paused");
  });

  it("after the backoff elapses, force RESUMES the paused run (no new run, no bypass)", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    const t0 = atBeijing("2026-12-22", "02:00");
    const paused = await seedPausedRun(repo, "cs_115", t0);
    const kick = vi.fn();
    const result = await requestDriveIndexSyncNow({
      repository: repo,
      kick,
      env: {},
      now: () => atBeijing("2026-12-22", "02:31"),
    });
    expect(result).toMatchObject({ ok: true, action: "resumed", resumed: 1, started: 0 });
    expect(result.results[0]).toMatchObject({ action: "resumed", runId: paused.id, status: "paused" });
    expect(kick).toHaveBeenCalledTimes(1);
    expect(await repo.listDriveIndexRuns({ storageId: "cs_115" })).toHaveLength(1);

    // The kicked loop (or the next pass) then finishes the same run with the normal paced executor.
    const spy = makeExecutorFactory(freshTree());
    const pass = await runDriveIndexPass({
      repository: repo,
      env: {},
      now: () => atBeijing("2026-12-22", "02:32"),
      sleep: async () => undefined,
      stepGapMs: 0,
      maxSteps: 100,
      createExecutor: spy.factory,
    });
    expect(pass).toMatchObject({ resumed: 1, completed: 1, started: 0, errors: 0 });
    const runs = await repo.listDriveIndexRuns({ storageId: "cs_115" });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.id).toBe(paused.id);
    expect(runs[0]!.status).toBe("completed");
  });

  it("uses the same executor factory (same cookie/env, no pacing override), never a direct lister", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    const env: Record<string, string | undefined> = {
      MEDIA_TRACK_115_INDEX_MIN_INTERVAL_MS: "1000",
      MEDIA_TRACK_115_INDEX_JITTER_MS: "400",
      MEDIA_TRACK_115_INDEX_MAX_API_CALLS: "100000",
    };
    await requestDriveIndexSyncNow({ repository: repo, kick: null, env, now: () => atBeijing("2026-12-22", "05:00") });
    const spy = makeExecutorFactory(freshTree());
    const pass = await runDriveIndexPass({
      repository: repo,
      env,
      now: () => atBeijing("2026-12-22", "05:00"),
      sleep: async () => undefined,
      stepGapMs: 0,
      maxSteps: 100,
      createExecutor: spy.factory,
    });
    expect(pass.completed).toBe(1);
    // Factory got the real cookie + the unchanged pacing env; no minIntervalMs override exists in the scheduler API.
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0]!.cookie).toBe("UID=1_cs_115_cookie");
    expect(spy.calls[0]!.env.MEDIA_TRACK_115_INDEX_MIN_INTERVAL_MS).toBe("1000");
    expect(spy.calls[0]!.env.MEDIA_TRACK_115_INDEX_MAX_API_CALLS).toBe("100000");
    // And it actually went through executor.listDirectoryEntries (paced by the core guard in prod).
    expect(spy.listCalls).toEqual(["0", "d_tv", "d_movies"]);
  });
});

// ── Overview (settings page data) ───────────────────────────────────────────

describe("listDriveIndexOverview / getDriveIndexStatus — serializable settings data, no secrets", () => {
  it("before 03:30 a never-scanned eligible storage shows nextAttemptAt = today's 03:30 and dueNow=false", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115", { label: "主 115" });
    const overview = await listDriveIndexOverview({
      repository: repo,
      env: {},
      now: atBeijing("2026-12-22", "02:00"),
    });
    expect(overview).toMatchObject({
      scheduleTime: "03:30",
      scheduleTimezone: "Asia/Shanghai",
      loopRunning: false,
      anyRunning: false,
      generatedAt: new Date(atBeijing("2026-12-22", "02:00")).toISOString(),
    });
    expect(overview.storages).toHaveLength(1);
    const s = overview.storages[0]!;
    expect(s).toMatchObject({
      accountId: DEFAULT_ACCOUNT_ID,
      accountName: "owner",
      storageId: "cs_115",
      name: "主 115",
      eligible: true,
      eligibility: "eligible",
      status: null,
      running: false,
      dueNow: false,
      nextAttemptAt: new Date(atBeijing("2026-12-22", "03:30")).toISOString(),
      nextScheduledAt: new Date(atBeijing("2026-12-22", "03:30")).toISOString(),
      lastCompletedAt: null,
      lastRun: null,
      pendingDirectories: 0,
      pauseReason: null,
      backoffUntil: null,
      error: null,
    });
    expect(s.stats).toMatchObject({ total: 0, files: 0, directories: 0, videos: 0, subtitles: 0, missing: 0 });
  });

  it("after a completed run: status/stats/last+next sync; run view omits the queue; cookie never appears", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115", { label: "主 115", payload: { cookie: "UID=1_super_secret_cookie" } });
    const now = atBeijing("2026-12-22", "04:00");
    const run = await completeRun(repo, "cs_115", now);

    const overview = await getDriveIndexStatus({ repository: repo, env: {}, now: atBeijing("2026-12-22", "05:00") });
    expect(overview.anyRunning).toBe(false);
    expect(overview.totals).toEqual({
      storages: 1,
      eligibleStorages: 1,
      running: 0,
      files: 4,
      directories: 2,
      videos: 2,
      subtitles: 1,
      missing: 0,
      presentFiles: 4,
      presentSizeBytes: 2_500_050_010,
      pendingDirectories: 0,
    });
    const s = overview.storages[0]!;
    expect(s).toMatchObject({
      status: "completed",
      running: false,
      dueNow: false,
      lastCompletedAt: run.finishedAt,
      pendingDirectories: 0,
      nextAttemptAt: new Date(atBeijing("2026-12-23", "03:30")).toISOString(),
    });
    expect(s.lastRun).not.toBeNull();
    expect(s.lastRun!.id).toBe(run.id);
    expect(s.lastRun!.scannedDirs).toBe(3);
    expect(s.lastRun!.scannedFiles).toBe(4);
    expect(s.lastRun!.apiCalls).toBe(3);
    expect(s.lastRun!.pendingDirectories).toBe(0);
    expect("queue" in s.lastRun!).toBe(false);
    // The whole RSC payload must never contain the cookie/token.
    expect(JSON.stringify(overview)).not.toContain("UID=1_super_secret_cookie");
  });

  it("shows a paused run's backoff, pauseReason, error and pendingDirectories", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115", { label: "主 115" });
    const t0 = atBeijing("2026-12-22", "02:00");
    const paused = await seedPausedRun(repo, "cs_115", t0);
    const overview = await listDriveIndexOverview({
      repository: repo,
      env: {},
      now: atBeijing("2026-12-22", "02:10"),
    });
    const s = overview.storages[0]!;
    expect(s).toMatchObject({
      status: "paused",
      running: false,
      dueNow: false,
      pauseReason: "risk_control",
      backoffUntil: paused.backoffUntil,
      error: paused.error,
      pendingDirectories: 1,
      nextAttemptAt: paused.backoffUntil,
    });
    expect(s.error).toContain("429");
    expect(overview.anyRunning).toBe(false);
  });

  it("a running run is reported as running/dueNow and anyRunning=true; paused backoff elapsed is dueNow", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_running");
    await addStorage(repo, "cs_paused");
    await startDriveIndexRun({
      repository: repo,
      accountId: DEFAULT_ACCOUNT_ID,
      storageId: "cs_running",
      now: new Date(atBeijing("2026-12-22", "04:00")).toISOString(),
    });
    await seedPausedRun(repo, "cs_paused", atBeijing("2026-12-22", "02:00")); // backoff until 02:30

    const overview = await listDriveIndexOverview({
      repository: repo,
      env: {},
      now: atBeijing("2026-12-22", "04:00"),
    });
    expect(overview.anyRunning).toBe(true);
    expect(overview.totals.running).toBe(1);
    const running = overview.storages.find((s) => s.storageId === "cs_running")!;
    expect(running).toMatchObject({ status: "running", running: true, dueNow: true, nextAttemptAt: null, pendingDirectories: 1 });
    const paused = overview.storages.find((s) => s.storageId === "cs_paused")!;
    expect(paused).toMatchObject({ status: "paused", running: false, dueNow: true, nextAttemptAt: null });
  });

  it("reports frozen and cookie-less storages as ineligible without touching/creating runs", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_frozen");
    await repo.setConnectedStorageStatus("cs_frozen", "frozen", "cookie died", "2026-01-02T00:00:00.000Z");
    await addStorage(repo, "cs_nocookie", { payload: { cookie: "" } });
    await addStorage(repo, "cs_quark", { provider: "quark", providerUid: "q1", payload: { cookie: "q-cookie" } });

    const overview = await listDriveIndexOverview({
      repository: repo,
      env: {},
      now: atBeijing("2026-12-22", "04:00"),
    });
    // Only 115 storages are listed; the quark drive is not part of the 115 index.
    expect(overview.storages.map((s) => s.storageId)).toEqual(["cs_frozen", "cs_nocookie"]);
    const frozen = overview.storages[0]!;
    expect(frozen).toMatchObject({ eligible: false, eligibility: "frozen", dueNow: false, nextAttemptAt: null });
    const noCookie = overview.storages[1]!;
    expect(noCookie).toMatchObject({ eligible: false, eligibility: "missing_cookie", dueNow: false, nextAttemptAt: null });
    expect(overview.totals.eligibleStorages).toBe(0);
    expect(await repo.listDriveIndexRuns()).toHaveLength(0);
  });

  it("owner sees all accounts; accountId filter gives one account's drives; multiple accounts are totalled", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addAccount(repo, SECOND);
    await addStorage(repo, "cs_owner", { label: "主 115" });
    await completeRun(repo, "cs_owner", atBeijing("2026-12-22", "04:00"));
    // Add the second account's drive after the owner's run so the fixture only scans cs_owner.
    await addStorage(repo, "cs_second", { accountId: SECOND.id, label: "二号的 115" });

    const all = await listDriveIndexOverview({ repository: repo, env: {}, now: atBeijing("2026-12-22", "05:00") });
    expect(all.storages.map((s) => s.storageId)).toEqual(["cs_owner", "cs_second"]);
    expect(all.storages.map((s) => s.accountName)).toEqual(["owner", "second-user"]);
    expect(all.totals.files).toBe(4);
    expect(all.totals.storages).toBe(2);

    const secondOnly = await listDriveIndexOverview({
      repository: repo,
      accountId: SECOND.id,
      env: {},
      now: atBeijing("2026-12-22", "05:00"),
    });
    expect(secondOnly.storages.map((s) => s.storageId)).toEqual(["cs_second"]);
    expect(secondOnly.totals.files).toBe(0);
  });
});

// ── kick / async loop ───────────────────────────────────────────────────────

describe("kickDriveIndexSync — idempotent, fire-and-forget async loop", () => {
  it("returns immediately, drains a due storage in the background, and exits when nothing is left", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    mocks.repo = repo;
    const spy = makeExecutorFactory(freshTree());
    const nowMs = atBeijing("2026-12-22", "04:00");

    kickDriveIndexSync({
      env: {},
      now: () => nowMs,
      sleep: async () => undefined,
      stepGapMs: 0,
      createExecutor: spy.factory,
    });
    expect(isDriveIndexLoopRunning()).toBe(true);
    // A second kick while the loop is active is coalesced (no second run / executor).
    kickDriveIndexSync({ env: {}, now: () => nowMs, sleep: async () => undefined, stepGapMs: 0, createExecutor: spy.factory });
    await waitForLoopIdle();

    expect(spy.calls).toHaveLength(1);
    const runs = await repo.listDriveIndexRuns({ storageId: "cs_115" });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("completed");

    // Kicked again the same day: loop wakes, finds today's run already completed, does nothing and exits.
    kickDriveIndexSync({
      env: {},
      now: () => atBeijing("2026-12-22", "05:00"),
      sleep: async () => undefined,
      stepGapMs: 0,
      createExecutor: spy.factory,
    });
    await waitForLoopIdle();
    expect(spy.calls).toHaveLength(1);
    expect(await repo.listDriveIndexRuns({ storageId: "cs_115" })).toHaveLength(1);
  });

  it("is opt-out for multi-instance deploys via MEDIA_TRACK_INPROCESS_WORKER=0", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    mocks.repo = repo;
    vi.stubEnv("MEDIA_TRACK_INPROCESS_WORKER", "0");
    const spy = makeExecutorFactory(freshTree());
    kickDriveIndexSync({
      now: () => atBeijing("2026-12-22", "04:00"),
      sleep: async () => undefined,
      stepGapMs: 0,
      createExecutor: spy.factory,
    });
    expect(isDriveIndexLoopRunning()).toBe(false);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(spy.calls).toHaveLength(0);
    expect(await repo.listDriveIndexRuns()).toHaveLength(0);
  });

  it("a throwing loader is logged and never escapes the kick", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      kickDriveIndexSync({
        env: {},
        loadRepository: async () => {
          throw new Error("db down");
        },
        sleep: async () => undefined,
        stepGapMs: 0,
      });
      await waitForLoopIdle();
      expect(error).toHaveBeenCalledWith(expect.stringContaining("background pass failed: db down"));
    } finally {
      error.mockRestore();
    }
  });
});

// ── Server Action: runDriveIndexNowAction (owner-only + assertNotDemo) ──────

describe("runDriveIndexNowAction — owner-only Server Action", () => {
  it("refuses non-owners without creating runs or revalidating", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    await completeRun(repo, "cs_115", atBeijing("2026-12-22", "04:00"));
    mocks.repo = repo;
    mocks.isOwner = false;
    const { runDriveIndexNowAction } = await import("../app/actions");
    const result = await runDriveIndexNowAction();
    expect(result.ok).toBe(false);
    expect(result.message).toContain("只有站主");
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
    expect(await repo.listDriveIndexRuns({ storageId: "cs_115" })).toHaveLength(1);
  });

  it("is blocked in demo mode (assertNotDemo)", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    mocks.repo = repo;
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "1");
    const { runDriveIndexNowAction } = await import("../app/actions");
    await expect(runDriveIndexNowAction()).rejects.toThrow();
    expect(await repo.listDriveIndexRuns({ storageId: "cs_115" })).toHaveLength(0);
  });

  it("owner: starts a new run after today's completed one, kicks the loop, and revalidates /settings", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    const first = await completeRun(repo, "cs_115", atBeijing("2026-12-22", "04:00"));
    mocks.repo = repo;
    // Make the action's kick a no-op so the test never builds a real network executor.
    vi.stubEnv("MEDIA_TRACK_INPROCESS_WORKER", "0");
    const { runDriveIndexNowAction } = await import("../app/actions");
    const result = await runDriveIndexNowAction();
    expect(result).toMatchObject({ ok: true, action: "started", started: 1, alreadyRunning: 0, waitingBackoff: 0 });
    expect(result.message).toContain("新一轮");
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/settings");
    const runs = await repo.listDriveIndexRuns({ storageId: "cs_115" });
    expect(runs).toHaveLength(2);
    const latest = await repo.getLatestDriveIndexRun({ storageId: "cs_115" });
    expect(latest!.id).not.toBe(first.id);
    expect(latest!.status).toBe("running");
  });

  it("owner: reports already_running for an in-flight run without creating a second one", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    const running = await startDriveIndexRun({
      repository: repo,
      accountId: DEFAULT_ACCOUNT_ID,
      storageId: "cs_115",
      now: new Date(atBeijing("2026-12-22", "04:00")).toISOString(),
    });
    mocks.repo = repo;
    vi.stubEnv("MEDIA_TRACK_INPROCESS_WORKER", "0");
    const { runDriveIndexNowAction } = await import("../app/actions");
    const result = await runDriveIndexNowAction();
    expect(result).toMatchObject({ ok: true, action: "already_running", alreadyRunning: 1, started: 0 });
    expect(result.message).toContain("已在同步中");
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/settings");
    const runs = await repo.listDriveIndexRuns({ storageId: "cs_115" });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.id).toBe(running.id);
  });

  it("owner: a paused run inside backoff returns waiting_backoff with its retry time (no new run, no bypass)", async () => {
    const repo = new InMemoryWorkflowRepository();
    await addAccount(repo, OWNER);
    await addStorage(repo, "cs_115");
    // The action uses the real clock, so seed the backoff relative to now (30min in the future).
    const paused = await seedPausedRun(repo, "cs_115", Date.now());
    mocks.repo = repo;
    vi.stubEnv("MEDIA_TRACK_INPROCESS_WORKER", "0");
    const { runDriveIndexNowAction } = await import("../app/actions");
    const result = await runDriveIndexNowAction();
    expect(result).toMatchObject({
      ok: false,
      action: "waiting_backoff",
      waitingBackoff: 1,
      started: 0,
      backoffUntil: paused.backoffUntil,
    });
    expect(result.message).toContain("退避");
    expect(result.message).not.toContain("UID=1_");
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/settings");
    expect(await repo.listDriveIndexRuns({ storageId: "cs_115" })).toHaveLength(1);
  });
});
