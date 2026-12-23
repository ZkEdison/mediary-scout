/**
 * 115 全量文件索引 —— apps/web 侧调度器。
 *
 * 核心库（@media-track/workflow 的 drive-index.ts）故意不带定时器：它只提供
 * 可注入的步进器（`stepDriveIndexRun`）与持久化的断点队列。本文件是「什么时候
 * 步进、用哪个凭据、隔多久再试」的应用层粘合：
 *
 *   • 自动调度：每天 Asia/Shanghai 03:30 后，为每个 active + pan115 + payload.cookie
 *     非空的 connected storage 启动一轮全量扫描（从 root "0" 开始）；当天已完成过
 *     不再重跑。错过 03:30（进程当时没运行）会在当天稍后补跑一次。
 *   • 断点续扫：未完成的 run（running，或 paused/failed 且 backoffUntil 已到）优先
 *     继续，不受 03:30 时间门控；进程重启后同样从持久化队列恢复。仍处于退避期的
 *     paused/failed run 绝不提前重试——手动「立即同步」也不会绕过 115 限频。
 *   • 限频：每次 step 至多列 1 个目录（可用 deps.maxDirectories 调到 1..5），目录
 *     之间的 1s + jitter 间隔由核心的 `createDriveIndexPan115Executor` guard 控制；
 *     running 期间同一 run 复用同一 executor（保持 guard 的连续限频），paused 后
 *     恢复或进程重启则新建 executor（旧的熔断/guard 状态不复用）。本文件不覆盖任何
 *     MEDIA_TRACK_115_INDEX_* 节流参数。
 *   • 非阻塞：worker 每个 tick 调 `kickDriveIndexSync()`，它只置位并确保一个后台
 *     async loop 在跑，马上返回；loop 用 `await sleep` 在目录之间让出事件循环，
 *     没有 setInterval，也没有无工作的忙等（没有可推进的 run 时 loop 退出，下个
 *     tick 再检查）。状态存在 globalThis 上，Next dev/prod 重复加载模块也只会有
 *     一份（单进程内）。
 *   • 凭据：从 connected storage 的 `payload.cookie` 取（与 workflow-runtime 的
 *     extractStorageCredential 对 pan115 的取法一致）；cookie 只在内存里传给 executor，
 *     绝不写日志、不返回给页面、不进入 overview。overview 里的 run 也去掉了整条
 *     队列（可能很大），只暴露 `pendingDirectories` 计数。
 *
 * 限制：锁/单例只在当前进程内生效；多实例部署请只让一个进程跑 in-process worker
 * （`MEDIA_TRACK_INPROCESS_WORKER=0` 在其它实例关闭），否则同一 storage 可能被两个
 * 进程同时 step。核心的 step 是「读 run → 写 run」，没有跨进程租约。
 */
import {
  createDriveIndexPan115Executor,
  resolveDriveIndexConfig,
  startDriveIndexRun,
  stepDriveIndexRun,
  type ConnectedStorage,
  type DriveDirectoryEntry,
  type DriveIndexConfig,
  type DriveIndexPauseReason,
  type DriveIndexRun,
  type DriveIndexRunStatus,
  type DriveIndexStats,
  type DriveIndexStepResult,
  type WorkflowRepository,
} from "@media-track/workflow";

// Re-exported for the settings panel (client component only needs these types).
export type { DriveIndexPauseReason, DriveIndexRunStatus } from "@media-track/workflow";

// ── Constants ───────────────────────────────────────────────────────────────

/** 自动全量同步的默认时刻（Asia/Shanghai，24h "HH:MM"）。 */
export const DRIVE_INDEX_SCHEDULE_TIME = "03:30";
export const DRIVE_INDEX_SCHEDULE_TIMEZONE = "Asia/Shanghai" as const;
/** 可选覆盖调度时刻的 env（格式 HH:MM；非法值静默回退 03:30）。 */
export const DRIVE_INDEX_SCHEDULE_TIME_ENV = "MEDIA_TRACK_115_INDEX_SCHEDULE_TIME";

/** 记录「该 storage 最近一次自动调度发生在哪个北京日期」的 global setting 前缀（按 storageId 区分）。 */
export const DRIVE_INDEX_LAST_AUTO_DATE_SETTING_KEY = "drive_index_last_auto_date";

/** 每次 step 最多列几个目录（1..5）。默认 1：每目录一次 checkpoint，最稳。 */
export const DRIVE_INDEX_DEFAULT_MAX_DIRECTORIES_PER_STEP = 1;
export const DRIVE_INDEX_MIN_DIRECTORIES_PER_STEP = 1;
export const DRIVE_INDEX_MAX_DIRECTORIES_PER_STEP = 5;
/** 两次 step 之间让出事件循环的停顿（真实 API 间隔由 executor guard 负责）。 */
export const DRIVE_INDEX_DEFAULT_STEP_GAP_MS = 150;

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const GLOBAL_STATE_KEY = "__mediaryScoutDriveIndexSyncState__";

// ── Small helpers ───────────────────────────────────────────────────────────

export type DriveIndexEnv = Record<string, string | undefined>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function toEpochMs(now?: Date | number): number {
  if (now === undefined) return Date.now();
  const ms = now instanceof Date ? now.getTime() : now;
  return Number.isFinite(ms) ? ms : Date.now();
}

function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export function driveIndexAutoDateSettingKey(storageId: string): string {
  return `${DRIVE_INDEX_LAST_AUTO_DATE_SETTING_KEY}:${storageId}`;
}

// ── Beijing time / schedule (pure) ──────────────────────────────────────────

export interface DriveIndexBeijingClock {
  /** Beijing calendar date, YYYY-MM-DD. */
  date: string;
  /** Beijing wall-clock time, HH:MM. */
  hhmm: string;
  /** Minutes since Beijing midnight. */
  minutes: number;
}

/** Asia/Shanghai is UTC+8 year-round (no DST), so fixed-offset arithmetic is exact
 *  and deterministic in Node and the browser (no Intl locale hydration risk). */
export function driveIndexBeijingClock(now?: Date | number): DriveIndexBeijingClock {
  const shifted = new Date(toEpochMs(now) + BEIJING_OFFSET_MS);
  const date = `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
  const hhmm = `${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}`;
  return { date, hhmm, minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes() };
}

/** Beijing calendar date (YYYY-MM-DD) of an ISO timestamp, or null when absent/invalid. */
export function beijingDateOfIso(value: string | null | undefined): string | null {
  const ms = parseIsoMs(value);
  return ms === null ? null : driveIndexBeijingClock(ms).date;
}

/** Beijing wall-clock "YYYY-MM-DD HH:mm" of an ISO timestamp (for messages only). */
export function formatDriveIndexBeijingTime(value: string | null | undefined): string {
  const ms = parseIsoMs(value);
  if (ms === null) return "—";
  const clock = driveIndexBeijingClock(ms);
  return `${clock.date} ${clock.hhmm}`;
}

function hhmmToMinutes(value: string): number | null {
  if (!HHMM_RE.test(value)) return null;
  const [hours, minutes] = value.split(":");
  return Number(hours) * 60 + Number(minutes);
}

/** Coerce a configured schedule value to a valid HH:MM, falling back to 03:30. */
export function normalizeDriveIndexScheduleTime(value: string | null | undefined): string {
  const trimmed = (value ?? "").trim();
  return HHMM_RE.test(trimmed) ? trimmed : DRIVE_INDEX_SCHEDULE_TIME;
}

/** The effective schedule: `MEDIA_TRACK_115_INDEX_SCHEDULE_TIME` (HH:MM) or 03:30. */
export function resolveDriveIndexSchedule(env: DriveIndexEnv = process.env): {
  time: string;
  timezone: typeof DRIVE_INDEX_SCHEDULE_TIMEZONE;
} {
  return {
    time: normalizeDriveIndexScheduleTime(env[DRIVE_INDEX_SCHEDULE_TIME_ENV]),
    timezone: DRIVE_INDEX_SCHEDULE_TIMEZONE,
  };
}

/** The next Beijing schedule instant strictly after `now` (today's 03:30 if still
 *  ahead, otherwise tomorrow's), as an ISO timestamp. */
export function nextDriveIndexScheduleAt(now?: Date | number, scheduleTime?: string): string {
  const ms = toEpochMs(now);
  const shifted = new Date(ms + BEIJING_OFFSET_MS);
  const time = normalizeDriveIndexScheduleTime(scheduleTime);
  const [hours, minutes] = time.split(":").map(Number);
  let dueMs =
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), hours!, minutes!) -
    BEIJING_OFFSET_MS;
  if (ms >= dueMs) dueMs += DAY_MS;
  return new Date(dueMs).toISOString();
}

// ── Pure due decision ───────────────────────────────────────────────────────

export type DriveIndexAutoWaitReason =
  | "before_schedule"
  | "already_completed_today"
  | "already_dispatched_today"
  | "backoff";

export type DriveIndexAutoDecision =
  | { action: "start"; date: string }
  | { action: "resume"; runId: string; status: "running" | "paused" | "failed"; waitUntil: string | null }
  | { action: "wait"; reason: DriveIndexAutoWaitReason; nextAt: string | null };

export interface DriveIndexAutoDecisionInput {
  now?: Date | number;
  /** The storage's newest run (any status), or null when it has never run. */
  latestRun?: DriveIndexRun | null;
  /** Beijing date stored by the last automatic dispatch for this storage, if any. */
  lastAutoDate?: string | null;
  /** HH:MM override; defaults to 03:30. */
  scheduleTime?: string;
}

/**
 * Decide what the scheduler should do for ONE storage right now.
 *
 * Priority:
 *   1. an unfinished run (`running`, or `paused`/`failed` past its backoff) is always
 *      resumed — including before 03:30 and after a process restart;
 *   2. an unfinished run still inside `backoffUntil` waits (never bypasses 115 pacing);
 *   3. otherwise a new run starts only after today's scheduled time AND only if today's
 *      run has not already completed AND the per-storage auto-dispatch date is not today.
 */
export function decideDriveIndexAutoAction(input: DriveIndexAutoDecisionInput = {}): DriveIndexAutoDecision {
  const nowMs = toEpochMs(input.now);
  const clock = driveIndexBeijingClock(nowMs);
  const scheduleTime = normalizeDriveIndexScheduleTime(input.scheduleTime);
  const scheduleMinutes = hhmmToMinutes(scheduleTime) ?? hhmmToMinutes(DRIVE_INDEX_SCHEDULE_TIME)!;
  const latest = input.latestRun ?? null;

  if (latest !== null && latest.status !== "completed") {
    if (latest.status === "paused" || latest.status === "failed") {
      const untilMs = parseIsoMs(latest.backoffUntil);
      if (untilMs !== null && nowMs < untilMs) {
        return { action: "wait", reason: "backoff", nextAt: latest.backoffUntil };
      }
      return { action: "resume", runId: latest.id, status: latest.status, waitUntil: latest.backoffUntil };
    }
    return { action: "resume", runId: latest.id, status: "running", waitUntil: null };
  }

  if (clock.minutes < scheduleMinutes) {
    return { action: "wait", reason: "before_schedule", nextAt: nextDriveIndexScheduleAt(nowMs, scheduleTime) };
  }
  const completedDate = beijingDateOfIso(latest?.finishedAt ?? latest?.updatedAt ?? null);
  if (completedDate === clock.date) {
    return { action: "wait", reason: "already_completed_today", nextAt: nextDriveIndexScheduleAt(nowMs, scheduleTime) };
  }
  if ((input.lastAutoDate ?? "").trim() === clock.date) {
    return { action: "wait", reason: "already_dispatched_today", nextAt: nextDriveIndexScheduleAt(nowMs, scheduleTime) };
  }
  return { action: "start", date: clock.date };
}

// ── Storage / credential selection ──────────────────────────────────────────

/** Extract the pan115 cookie from a connected storage payload, exactly like the
 *  worker's `extractStorageCredential` does for cookie-auth brands. Never log it. */
export function extractPan115IndexCookie(
  storage: Pick<ConnectedStorage, "provider" | "payload"> | null | undefined,
): string {
  if (!storage || storage.provider !== "pan115") return "";
  const payload = storage.payload as { cookie?: unknown } | null | undefined;
  return typeof payload?.cookie === "string" ? payload.cookie.trim() : "";
}

export function driveIndexStorageDisplayName(label: string | null | undefined): string {
  const trimmed = (label ?? "").trim();
  return trimmed.length > 0 ? trimmed : "115 网盘";
}

export interface EligibleDriveIndexStorage {
  accountId: string;
  storage: ConnectedStorage;
  cookie: string;
}

/**
 * Every account's active pan115 connected storage that has a non-empty cookie.
 * Frozen drives, other brands and cookie-less rows are skipped (never scanned).
 */
export async function listEligibleDriveIndexStorages(
  repository: WorkflowRepository,
  options: { accountId?: string } = {},
): Promise<EligibleDriveIndexStorage[]> {
  const accounts = (await repository.listAccounts()).filter(
    (account) => options.accountId === undefined || account.id === options.accountId,
  );
  const eligible: EligibleDriveIndexStorage[] = [];
  for (const account of accounts) {
    const storages = await repository.listConnectedStorages(account.id);
    for (const storage of storages) {
      if (storage.provider !== "pan115" || storage.status !== "active") continue;
      const cookie = extractPan115IndexCookie(storage);
      if (cookie.length === 0) continue;
      eligible.push({ accountId: account.id, storage, cookie });
    }
  }
  return eligible;
}

// ── Runtime state (globalThis singleton, survives Next module reloads) ──────

export interface DriveIndexExecutor {
  listDirectoryEntries(directoryId: string): Promise<DriveDirectoryEntry[]>;
  apiCallCount(): number;
}

export type DriveIndexExecutorFactory = (input: { cookie: string; env: DriveIndexEnv }) => DriveIndexExecutor;

interface CachedDriveIndexExecutor {
  runId: string;
  storageId: string;
  cookie: string;
  executor: DriveIndexExecutor;
}

interface DriveIndexSyncState {
  /** A kick loop is currently running. */
  running: boolean;
  /** A kick arrived while running → run one more pass before exiting. */
  rerunRequested: boolean;
  /** Per-run cached executor: reused while a run stays `running`, dropped on pause/end. */
  executors: Map<string, CachedDriveIndexExecutor>;
  /** Storage ids currently being stepped in this process (no same-storage concurrent step). */
  stepping: Set<string>;
  /** Per-storage promise-chain lock for the decide+create critical section. */
  locks: Map<string, Promise<void>>;
}

function runtimeState(): DriveIndexSyncState {
  const globalStore = globalThis as unknown as Record<string, DriveIndexSyncState | undefined>;
  let state = globalStore[GLOBAL_STATE_KEY];
  if (!state) {
    state = {
      running: false,
      rerunRequested: false,
      executors: new Map(),
      stepping: new Set(),
      locks: new Map(),
    };
    globalStore[GLOBAL_STATE_KEY] = state;
  }
  return state;
}

/** True while the in-process drive-index loop is active. */
export function isDriveIndexLoopRunning(): boolean {
  return runtimeState().running;
}

/** Test-only: drop loop flags/caches so a fresh scheduler state can be exercised. */
export function __resetDriveIndexSyncForTests(): void {
  const state = runtimeState();
  state.running = false;
  state.rerunRequested = false;
  state.executors.clear();
  state.stepping.clear();
  state.locks.clear();
}

async function withDriveIndexStorageLock<T>(storageId: string, fn: () => Promise<T>): Promise<T> {
  const state = runtimeState();
  const previous = state.locks.get(storageId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const guard = run.then(
    () => undefined,
    () => undefined,
  );
  state.locks.set(storageId, guard);
  try {
    return await run;
  } finally {
    if (state.locks.get(storageId) === guard) state.locks.delete(storageId);
  }
}

// ── Dependency-injected orchestration ───────────────────────────────────────

export interface DriveIndexSyncDeps {
  repository: WorkflowRepository;
  env?: DriveIndexEnv;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Override executor construction (tests). Production always uses the core's
   *  115 index executor, which owns the 1s + jitter guard / api-call budget. */
  createExecutor?: DriveIndexExecutorFactory;
  /** Directories listed per step, clamped to 1..5 (default 1). */
  maxDirectories?: number;
  /** Pause between steps so the event loop breathes (default 150ms). */
  stepGapMs?: number;
  /** Test hook: stop the pass after this many step calls. */
  maxSteps?: number;
  /** HH:MM override for the daily schedule (default 03:30 or env override). */
  scheduleTime?: string;
  /** Backoff tunables override (defaults resolve from env). */
  config?: DriveIndexConfig;
}

interface NormalizedDriveIndexSyncDeps {
  repository: WorkflowRepository;
  env: DriveIndexEnv;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  createExecutor: DriveIndexExecutorFactory;
  maxDirectories: number;
  stepGapMs: number;
  maxSteps: number | undefined;
  scheduleTime: string;
  config: DriveIndexConfig;
}

function defaultExecutorFactory(input: { cookie: string; env: DriveIndexEnv }): DriveIndexExecutor {
  // No pacing overrides here on purpose: env MEDIA_TRACK_115_INDEX_* (and the core
  // defaults 1s + 0–400ms jitter, 100k-call budget) govern the 115 call rate.
  return createDriveIndexPan115Executor({ cookie: input.cookie, env: input.env });
}

function normalizeDriveIndexSyncDeps(input: DriveIndexSyncDeps): NormalizedDriveIndexSyncDeps {
  const env = input.env ?? process.env;
  const schedule = resolveDriveIndexSchedule(env);
  return {
    repository: input.repository,
    env,
    now: input.now ?? Date.now,
    sleep: input.sleep ?? defaultSleep,
    createExecutor: input.createExecutor ?? defaultExecutorFactory,
    maxDirectories: clampInt(
      input.maxDirectories,
      DRIVE_INDEX_MIN_DIRECTORIES_PER_STEP,
      DRIVE_INDEX_MAX_DIRECTORIES_PER_STEP,
      DRIVE_INDEX_DEFAULT_MAX_DIRECTORIES_PER_STEP,
    ),
    stepGapMs: Math.max(0, Math.floor(input.stepGapMs ?? DRIVE_INDEX_DEFAULT_STEP_GAP_MS)),
    maxSteps: input.maxSteps,
    scheduleTime: input.scheduleTime ?? schedule.time,
    config: input.config ?? resolveDriveIndexConfig(env),
  };
}

function executorForDriveIndexRun(input: {
  state: DriveIndexSyncState;
  deps: NormalizedDriveIndexSyncDeps;
  run: DriveIndexRun;
  item: EligibleDriveIndexStorage;
}): DriveIndexExecutor {
  const { state, deps, run, item } = input;
  const cached = state.executors.get(run.id);
  if (cached && cached.storageId === item.storage.id && cached.cookie === item.cookie) {
    return cached.executor;
  }
  if (cached) state.executors.delete(run.id);
  const executor = deps.createExecutor({ cookie: item.cookie, env: deps.env });
  state.executors.set(run.id, {
    runId: run.id,
    storageId: item.storage.id,
    cookie: item.cookie,
    executor,
  });
  return executor;
}

type AdvanceOutcome =
  | { kind: "waited"; decision: DriveIndexAutoDecision }
  | {
      kind: "stepped";
      decision: DriveIndexAutoDecision;
      step: DriveIndexStepResult;
      autoStarted: boolean;
      resumed: boolean;
    };

async function advanceDriveIndexStorage(input: {
  deps: NormalizedDriveIndexSyncDeps;
  item: EligibleDriveIndexStorage;
  state: DriveIndexSyncState;
}): Promise<AdvanceOutcome> {
  const { deps, item, state } = input;
  const repository = deps.repository;
  const autoDateKey = driveIndexAutoDateSettingKey(item.storage.id);

  // Decide, and (when due) create the run, under a per-storage lock so a manual
  // 立即同步 racing the auto scheduler cannot create two runs for one storage.
  const plan = await withDriveIndexStorageLock(item.storage.id, async () => {
    const latest = await repository.getLatestDriveIndexRun({ storageId: item.storage.id });
    const lastAutoDate = await repository.getSetting(autoDateKey);
    const nowMs = deps.now();
    const decision = decideDriveIndexAutoAction({
      now: nowMs,
      latestRun: latest,
      lastAutoDate,
      scheduleTime: deps.scheduleTime,
    });
    if (decision.action === "wait") {
      return { decision, run: null, autoStarted: false } as const;
    }
    if (decision.action === "resume") {
      if (latest === null) {
        // Defensive: decide() only returns resume for an existing unfinished run.
        return {
          decision: { action: "wait", reason: "before_schedule", nextAt: null } as DriveIndexAutoDecision,
          run: null,
          autoStarted: false,
        } as const;
      }
      return { decision, run: latest, autoStarted: false } as const;
    }
    // decision.action === "start": create the run first, then record today's auto-dispatch
    // date. Creating first is crash-safe (a crash before the date write still leaves a
    // `running` run that the next tick resumes); the per-storage lock above prevents the
    // in-process racing tick from creating a second run in between. If recording the date
    // fails, the created run still exists and will be resumed, so only log.
    const run = await startDriveIndexRun({
      repository,
      accountId: item.accountId,
      storageId: item.storage.id,
      now: new Date(nowMs).toISOString(),
    });
    try {
      await repository.setSetting(autoDateKey, decision.date);
    } catch (error) {
      console.error(
        `[drive-index] run ${run.id} started but could not record auto-dispatch date ${autoDateKey}: ${errorMessage(error)}`,
      );
    }
    return { decision, run, autoStarted: true } as const;
  });

  if (plan.decision.action === "wait" || plan.run === null) {
    return { kind: "waited", decision: plan.decision };
  }

  // Step OUTSIDE the creation lock (a large directory may take a while), still inside
  // the caller's per-storage `stepping` guard.
  const run = plan.run;
  const executor = executorForDriveIndexRun({ state, deps, run, item });
  const step = await stepDriveIndexRun({
    repository,
    runId: run.id,
    executor,
    maxDirectories: deps.maxDirectories,
    nowMs: deps.now,
    config: deps.config,
  });
  if (step.status !== "running") {
    // Paused/failed/completed: drop the guard too. A later resume gets a fresh executor
    // (a paused guard's circuit may still be open), and completed runs need no cache.
    state.executors.delete(run.id);
  }
  return {
    kind: "stepped",
    decision: plan.decision,
    step,
    autoStarted: plan.autoStarted,
    resumed: plan.decision.action === "resume",
  };
}

export interface DriveIndexPassResult {
  /** Eligible (active pan115 + cookie) storages considered. */
  eligibleStorages: number;
  /** New scheduled runs started. */
  started: number;
  /** Existing unfinished runs resumed (at least one step attempted). */
  resumed: number;
  /** stepDriveIndexRun calls made. */
  stepped: number;
  completed: number;
  paused: number;
  /** Storages whose decision was "wait" (schedule gate / backoff / already done). */
  waiting: number;
  errors: number;
  /** Run ids touched by this pass (newest run per storage). */
  runIds: string[];
}

/**
 * One scheduler pass: walk every eligible storage in order, advance each run step by
 * step until it completes / pauses / hits its backoff, then move to the next storage.
 * Yields via `await sleep(gap)` between steps; returns when no storage can progress
 * now (the worker's next tick will call kick again).
 */
export async function runDriveIndexPass(input: DriveIndexSyncDeps): Promise<DriveIndexPassResult> {
  const deps = normalizeDriveIndexSyncDeps(input);
  const state = runtimeState();
  const result: DriveIndexPassResult = {
    eligibleStorages: 0,
    started: 0,
    resumed: 0,
    stepped: 0,
    completed: 0,
    paused: 0,
    waiting: 0,
    errors: 0,
    runIds: [],
  };
  const eligible = await listEligibleDriveIndexStorages(deps.repository);
  result.eligibleStorages = eligible.length;
  const resumedRunIds = new Set<string>();
  const autoStartedRunIds = new Set<string>();
  let stop = false;

  for (const item of eligible) {
    if (stop) break;
    if (state.stepping.has(item.storage.id)) {
      result.waiting += 1;
      continue;
    }
    state.stepping.add(item.storage.id);
    try {
      for (;;) {
        if (deps.maxSteps !== undefined && result.stepped >= deps.maxSteps) {
          stop = true;
          break;
        }
        const outcome = await advanceDriveIndexStorage({ deps, item, state });
        if (outcome.kind === "waited") {
          result.waiting += 1;
          break;
        }
        result.stepped += 1;
        if (!result.runIds.includes(outcome.step.run.id)) result.runIds.push(outcome.step.run.id);
        if (outcome.autoStarted) {
          result.started += 1;
          autoStartedRunIds.add(outcome.step.run.id);
          console.log(
            `[drive-index] scheduled run ${outcome.step.run.id} for storage ${item.storage.id} ` +
              `(${outcome.step.run.queue.length} dir(s) queued)`,
          );
        }
        if (
          outcome.resumed &&
          !autoStartedRunIds.has(outcome.step.run.id) &&
          !resumedRunIds.has(outcome.step.run.id)
        ) {
          // Count a resumed run once per pass even though it may take many steps.
          resumedRunIds.add(outcome.step.run.id);
          result.resumed += 1;
        }
        if (outcome.step.status === "completed") {
          result.completed += 1;
          console.log(
            `[drive-index] run ${outcome.step.run.id} completed for storage ${item.storage.id} ` +
              `(dirs=${outcome.step.run.scannedDirs}, files=${outcome.step.run.scannedFiles}, missingMarked=${outcome.step.missingMarked})`,
          );
          break;
        }
        if (outcome.step.status === "paused" || outcome.step.status === "failed") {
          result.paused += 1;
          console.warn(
            `[drive-index] run ${outcome.step.run.id} for storage ${item.storage.id} paused ` +
              `(${outcome.step.pauseReason ?? outcome.step.status}); retry after ${outcome.step.backoffUntil ?? "next tick"}`,
          );
          break;
        }
        // Still running: keep stepping this run, yielding between directory batches.
        if (outcome.step.skipped || outcome.step.directoriesScanned <= 0) {
          // No progress (e.g. run completed concurrently) — do not hot-loop on it.
          break;
        }
        await deps.sleep(deps.stepGapMs);
      }
    } catch (error) {
      result.errors += 1;
      console.error(`[drive-index] storage ${item.storage.id} pass failed: ${errorMessage(error)}`);
    } finally {
      state.stepping.delete(item.storage.id);
    }
  }
  return result;
}

// ── Background kick / loop ──────────────────────────────────────────────────

export interface DriveIndexKickOptions extends Partial<Omit<DriveIndexSyncDeps, "repository">> {
  repository?: WorkflowRepository;
  /** Override for tests; defaults to `getWorkflowRepository()` from workflow-runtime. */
  loadRepository?: () => Promise<WorkflowRepository>;
}

async function defaultDriveIndexRepository(): Promise<WorkflowRepository> {
  const { getWorkflowRepository } = await import("./workflow-runtime");
  return getWorkflowRepository();
}

/**
 * Fire-and-forget background kick. Idempotent: if the loop is already going this just
 * asks it to run another pass before exiting; otherwise it starts one async loop.
 * Never throws to the caller (errors are logged and the loop settles back to idle).
 * Returns immediately — it does NOT await the scan.
 */
export function kickDriveIndexSync(options: DriveIndexKickOptions = {}): void {
  const env = options.env ?? process.env;
  if (env.MEDIA_TRACK_INPROCESS_WORKER === "0") {
    // Multi-instance / dedicated worker deploy: the dedicated worker process calls
    // kick from its tick; this web process must not run a second concurrent scanner.
    return;
  }
  const state = runtimeState();
  state.rerunRequested = true;
  if (state.running) return;
  state.running = true;
  const loadRepository = options.loadRepository ?? defaultDriveIndexRepository;
  void (async () => {
    try {
      do {
        state.rerunRequested = false;
        try {
          const repository = options.repository ?? (await loadRepository());
          const { repository: _repo, loadRepository: _load, ...rest } = options;
          await runDriveIndexPass({ ...rest, repository });
        } catch (error) {
          console.error(`[drive-index] background pass failed: ${errorMessage(error)}`);
        }
      } while (state.rerunRequested);
    } finally {
      state.running = false;
      if (state.rerunRequested) kickDriveIndexSync(options);
    }
  })();
}

// ── Manual "立即同步" (force) ────────────────────────────────────────────────

export type DriveIndexForceAction =
  | "started"
  | "resumed"
  | "already_running"
  | "waiting_backoff"
  | "no_storage";

export interface DriveIndexForceStorageResult {
  accountId: string;
  storageId: string;
  label: string | null;
  name: string;
  action: DriveIndexForceAction;
  runId: string | null;
  status: DriveIndexRunStatus | null;
  backoffUntil: string | null;
  message: string;
}

export interface DriveIndexForceResult {
  ok: boolean;
  action: DriveIndexForceAction | "mixed";
  message: string;
  results: DriveIndexForceStorageResult[];
  started: number;
  resumed: number;
  alreadyRunning: number;
  waitingBackoff: number;
}

export interface DriveIndexSyncNowOptions {
  repository?: WorkflowRepository;
  /** Limit to one account (default: every account's eligible 115 storage). */
  accountId?: string;
  /** Limit to one storage id (default: all eligible storages). */
  storageId?: string;
  now?: () => number;
  env?: DriveIndexEnv;
  /** Inject the background kick (tests); `null` disables kicking. Default: kickDriveIndexSync. */
  kick?: (() => void) | null;
}

/**
 * Manual 「立即同步」 (owner-only at the Server Action layer):
 *   • `running`   → already in progress; just make sure the background loop is awake;
 *   • `paused`/`failed` inside backoff → wait; never bypass 115 pacing; no new run;
 *   • `paused`/`failed` past backoff → continue the same run;
 *   • `completed` / never run → create a NEW run starting from the account root.
 * Returns quickly after the (small) DB writes; the scan itself continues in the
 * fire-and-forget background loop. Passes through the same executor factory/guard as
 * the automatic path, so manual syncing never raises the 115 call rate.
 */
export async function requestDriveIndexSyncNow(
  options: DriveIndexSyncNowOptions = {},
): Promise<DriveIndexForceResult> {
  const repository = options.repository ?? (await defaultDriveIndexRepository());
  const nowMs = (options.now ?? Date.now)();
  const eligible = (
    await listEligibleDriveIndexStorages(repository, {
      ...(options.accountId === undefined ? {} : { accountId: options.accountId }),
    })
  ).filter((item) => options.storageId === undefined || item.storage.id === options.storageId);

  const results: DriveIndexForceStorageResult[] = [];
  for (const item of eligible) {
    const name = driveIndexStorageDisplayName(item.storage.label);
    const label = item.storage.label;
    const result = await withDriveIndexStorageLock(item.storage.id, async (): Promise<DriveIndexForceStorageResult> => {
      const latest = await repository.getLatestDriveIndexRun({ storageId: item.storage.id });
      const base = {
        accountId: item.accountId,
        storageId: item.storage.id,
        label,
        name,
      };
      if (latest === null) {
        const run = await startDriveIndexRun({
          repository,
          accountId: item.accountId,
          storageId: item.storage.id,
          now: new Date(nowMs).toISOString(),
        });
        return {
          ...base,
          action: "started",
          runId: run.id,
          status: run.status,
          backoffUntil: null,
          message: `已开始同步「${name}」，后台扫描中。`,
        };
      }
      if (latest.status === "running") {
        return {
          ...base,
          action: "already_running",
          runId: latest.id,
          status: latest.status,
          backoffUntil: null,
          message: `「${name}」已在同步中，无需重复启动。`,
        };
      }
      if (latest.status === "completed") {
        const run = await startDriveIndexRun({
          repository,
          accountId: item.accountId,
          storageId: item.storage.id,
          now: new Date(nowMs).toISOString(),
        });
        return {
          ...base,
          action: "started",
          runId: run.id,
          status: run.status,
          backoffUntil: null,
          message: `已开始新一轮同步「${name}」，后台扫描中。`,
        };
      }
      // paused / failed
      const untilMs = parseIsoMs(latest.backoffUntil);
      if (untilMs !== null && nowMs < untilMs) {
        return {
          ...base,
          action: "waiting_backoff",
          runId: latest.id,
          status: latest.status,
          backoffUntil: latest.backoffUntil,
          message: `「${name}」正在退避等待，预计 ${formatDriveIndexBeijingTime(latest.backoffUntil)}（北京时间）自动续扫；本次不会绕过 115 限频。`,
        };
      }
      return {
        ...base,
        action: "resumed",
        runId: latest.id,
        status: latest.status,
        backoffUntil: null,
        message: `正在继续「${name}」未完成的扫描。`,
      };
    });
    results.push(result);
  }

  const started = results.filter((r) => r.action === "started").length;
  const resumed = results.filter((r) => r.action === "resumed").length;
  const alreadyRunning = results.filter((r) => r.action === "already_running").length;
  const waitingBackoff = results.filter((r) => r.action === "waiting_backoff").length;

  if (results.length === 0) {
    return {
      ok: false,
      action: "no_storage",
      message: "尚未连接可用的 115 网盘（需要启用中且带凭据的 115 连接）。",
      results,
      started: 0,
      resumed: 0,
      alreadyRunning: 0,
      waitingBackoff: 0,
    };
  }

  const actionable = started + resumed + alreadyRunning > 0;
  if (actionable) {
    if (options.kick === null) {
      // test: do not start the background loop
    } else if (typeof options.kick === "function") {
      options.kick();
    } else {
      kickDriveIndexSync();
    }
  }

  let message: string;
  if (results.length === 1) {
    message = results[0]!.message;
  } else {
    const parts: string[] = [];
    if (started > 0) parts.push(`已开始 ${started} 个网盘的新一轮同步`);
    if (resumed > 0) parts.push(`继续 ${resumed} 个未完成的扫描`);
    if (alreadyRunning > 0) parts.push(`${alreadyRunning} 个已在同步中`);
    if (waitingBackoff > 0) parts.push(`${waitingBackoff} 个正在退避等待`);
    message = `${parts.join("；")}（后台执行，不阻塞页面）。`;
  }
  const actions = new Set(results.map((r) => r.action));
  const action: DriveIndexForceAction | "mixed" = actions.size === 1 ? [...actions][0]! : "mixed";
  return { ok: actionable, action, message, results, started, resumed, alreadyRunning, waitingBackoff };
}

// ── Settings overview (serializable, no cookies/queues) ─────────────────────

/** A run as exposed to the settings page: the (potentially huge) pending queue is
 *  replaced by its length. */
export type DriveIndexRunView = Omit<DriveIndexRun, "queue"> & { pendingDirectories: number };

export type DriveIndexStorageEligibility = "eligible" | "frozen" | "missing_cookie";

export interface DriveIndexStorageOverview {
  accountId: string;
  accountName: string;
  storageId: string;
  label: string | null;
  name: string;
  /** Active + pan115 + non-empty cookie → the scheduler will scan it. */
  eligible: boolean;
  eligibility: DriveIndexStorageEligibility;
  /** Status of the newest run, or null when this storage has never been scanned. */
  status: DriveIndexRunStatus | null;
  /** Newest run is `running` AND the storage is eligible (actively scanned). */
  running: boolean;
  /** The scheduler would advance/start this storage on its next pass. */
  dueNow: boolean;
  /** Next time the scheduler will attempt this storage:
   *   — paused/failed: its `backoffUntil`
   *   — otherwise: next daily schedule (03:30 Asia/Shanghai)
   *  null when a run is due now / in progress. */
  nextAttemptAt: string | null;
  /** Next daily scheduled time (03:30 Asia/Shanghai). */
  nextScheduledAt: string;
  lastCompletedAt: string | null;
  lastRun: DriveIndexRunView | null;
  stats: DriveIndexStats;
  pendingDirectories: number;
  pauseReason: DriveIndexPauseReason | null;
  backoffUntil: string | null;
  error: string | null;
}

export interface DriveIndexOverviewTotals {
  storages: number;
  eligibleStorages: number;
  running: number;
  files: number;
  directories: number;
  videos: number;
  subtitles: number;
  missing: number;
  presentFiles: number;
  presentSizeBytes: number;
  pendingDirectories: number;
}

export interface DriveIndexOverview {
  generatedAt: string;
  scheduleTime: string;
  scheduleTimezone: typeof DRIVE_INDEX_SCHEDULE_TIMEZONE;
  /** The in-process background loop is active. */
  loopRunning: boolean;
  anyRunning: boolean;
  storages: DriveIndexStorageOverview[];
  totals: DriveIndexOverviewTotals;
}

export interface DriveIndexOverviewOptions {
  repository?: WorkflowRepository;
  /** Restrict to one account (non-owner view). Omit → all accounts (owner view). */
  accountId?: string;
  now?: Date | number;
  env?: DriveIndexEnv;
}

function driveIndexRunView(run: DriveIndexRun): DriveIndexRunView {
  const { queue, ...rest } = run;
  return { ...rest, pendingDirectories: queue.length };
}

/**
 * Per-storage status for the settings page (one entry per pan115 connected storage,
 * across all accounts unless `accountId` is given). Pure read; never exposes cookies.
 */
export async function listDriveIndexOverview(
  options: DriveIndexOverviewOptions = {},
): Promise<DriveIndexOverview> {
  const repository = options.repository ?? (await defaultDriveIndexRepository());
  const env = options.env ?? process.env;
  const nowMs = toEpochMs(options.now);
  const schedule = resolveDriveIndexSchedule(env);
  const nextScheduledAt = nextDriveIndexScheduleAt(nowMs, schedule.time);
  const state = runtimeState();
  const accounts = (await repository.listAccounts()).filter(
    (account) => options.accountId === undefined || account.id === options.accountId,
  );

  const storages: DriveIndexStorageOverview[] = [];
  for (const account of accounts) {
    const rows = await repository.listConnectedStorages(account.id);
    for (const storage of rows) {
      if (storage.provider !== "pan115") continue;
      const cookie = extractPan115IndexCookie(storage);
      const eligibility: DriveIndexStorageEligibility =
        storage.status !== "active" ? "frozen" : cookie.length === 0 ? "missing_cookie" : "eligible";
      const eligible = eligibility === "eligible";
      const autoDateKey = driveIndexAutoDateSettingKey(storage.id);
      const [latestRun, lastCompletedRun, stats, lastAutoDate] = await Promise.all([
        repository.getLatestDriveIndexRun({ storageId: storage.id }),
        repository.getLatestDriveIndexRun({ storageId: storage.id, status: "completed" }),
        repository.getDriveIndexStats(storage.id),
        repository.getSetting(autoDateKey),
      ]);
      const decision = decideDriveIndexAutoAction({
        now: nowMs,
        latestRun,
        lastAutoDate,
        scheduleTime: schedule.time,
      });
      const running = eligible && latestRun?.status === "running";
      const dueNow = eligible && decision.action !== "wait";
      const nextAttemptAt = eligible && decision.action === "wait" ? decision.nextAt : null;
      storages.push({
        accountId: account.id,
        accountName: account.username,
        storageId: storage.id,
        label: storage.label,
        name: driveIndexStorageDisplayName(storage.label),
        eligible,
        eligibility,
        status: latestRun?.status ?? null,
        running,
        dueNow,
        nextAttemptAt,
        nextScheduledAt,
        lastCompletedAt: lastCompletedRun?.finishedAt ?? lastCompletedRun?.updatedAt ?? null,
        lastRun: latestRun ? driveIndexRunView(latestRun) : null,
        stats,
        pendingDirectories: latestRun ? latestRun.queue.length : 0,
        pauseReason: latestRun?.pauseReason ?? null,
        backoffUntil: latestRun?.backoffUntil ?? null,
        error: latestRun?.error ?? null,
      });
    }
  }

  const totals: DriveIndexOverviewTotals = {
    storages: storages.length,
    eligibleStorages: storages.filter((s) => s.eligible).length,
    running: storages.filter((s) => s.running).length,
    files: 0,
    directories: 0,
    videos: 0,
    subtitles: 0,
    missing: 0,
    presentFiles: 0,
    presentSizeBytes: 0,
    pendingDirectories: 0,
  };
  for (const storage of storages) {
    totals.files += storage.stats.files;
    totals.directories += storage.stats.directories;
    totals.videos += storage.stats.videos;
    totals.subtitles += storage.stats.subtitles;
    totals.missing += storage.stats.missing;
    totals.presentFiles += storage.stats.presentFiles;
    totals.presentSizeBytes += storage.stats.presentSizeBytes;
    totals.pendingDirectories += storage.pendingDirectories;
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    scheduleTime: schedule.time,
    scheduleTimezone: schedule.timezone,
    loopRunning: state.running,
    anyRunning: totals.running > 0,
    storages,
    totals,
  };
}

/** Alias kept for callers that ask for the settings "status" view. */
export async function getDriveIndexStatus(
  options: DriveIndexOverviewOptions = {},
): Promise<DriveIndexOverview> {
  return listDriveIndexOverview(options);
}
