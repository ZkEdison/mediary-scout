/**
 * Web-side STRM export assembly: reads the account's tracked library + local
 * subtitles from the repository, builds the export plan (pure naming/selection
 * helpers live in `@media-track/workflow`), and writes it to disk.
 *
 * Nothing in here talks to cloud drives: the `.strm` files only carry stable
 * playback URLs, resolved lazily by `app/api/strm/stream/...` when a player opens
 * them.
 */
import {
  STRM_LAST_EXPORT_SETTING_KEY,
  STRM_PUBLIC_BASE_URL_ENV,
  allocateStrmSubtitleRelativePaths,
  buildStrmFileContent,
  buildLitePanStrmRelativePath,
  buildStrmStreamUrl,
  ensureStrmAccessToken,
  formatStrmTitleFolder,
  normalizeStrmPublicBaseUrl,
  parseStrmEpisodeCode,
  pickBestStrmCandidate,
  readLocalSubtitleFile,
  resolveStrmOutputDir,
  writeStrmExport,
  type ConnectedStorage,
  type EpisodeCopy,
  type LocalSubtitle,
  type MediaType,
  type StrmCandidate,
  type StrmExportEntry,
  type StrmExportSummary,
  type StrmSubtitleFile,
  type TrackedSeasonState,
  type WorkflowRepository,
} from "@media-track/workflow";
import { resolveRequestOrigin } from "./request-origin";

export { STRM_LAST_EXPORT_SETTING_KEY };
export type { StrmExportSummary };

// ── Public playback origin ───────────────────────────────────────────────────

/**
 * Origin written into `.strm` files. `MEDIA_TRACK_PUBLIC_BASE_URL` wins (required
 * when the player reaches the NAS through a different address than the browser,
 * e.g. fnOS LAN IP / reverse proxy); otherwise the current request's origin
 * (x-forwarded-host/proto first, then Host). Never hard-coded to localhost when a
 * request is available.
 */
export function resolveStrmPublicBaseUrl(
  input: {
    env?: Readonly<Record<string, string | undefined>>;
    requestHeaders?: { get(name: string): string | null } | null;
  } = {},
): string {
  const env = input.env ?? process.env;
  const configured = normalizeStrmPublicBaseUrl(env[STRM_PUBLIC_BASE_URL_ENV] ?? "");
  if (configured) return configured;
  if (input.requestHeaders) {
    return normalizeStrmPublicBaseUrl(resolveRequestOrigin(input.requestHeaders));
  }
  return normalizeStrmPublicBaseUrl(resolveRequestOrigin({ get: () => null }));
}

// ── Plan building ────────────────────────────────────────────────────────────

export type StrmSkipKind = "movie" | "episode" | "subtitle";

export interface StrmSkippedItem {
  kind: StrmSkipKind;
  reason: string;
  tmdbId?: number;
  mediaType?: MediaType;
  episodeCode?: string;
}

export interface StrmLibraryCounts {
  movies: number;
  series: number;
  episodes: number;
}

export interface StrmExportPlan {
  entries: StrmExportEntry[];
  skipped: StrmSkippedItem[];
  counts: StrmLibraryCounts & { subtitles: number };
}

export type StrmSubtitleReader = (input: {
  storageKey: string;
  rootDir?: string;
}) => Promise<Buffer | null>;

export interface BuildStrmExportPlanInput {
  repository: WorkflowRepository;
  accountId: string;
  baseUrl: string;
  token: string;
  /** Test seam; defaults to the real local-subtitle reader. */
  readSubtitleFile?: StrmSubtitleReader;
}

interface MergedEpisode {
  episodeCode: string;
  obtained: boolean;
  verifiedFileIds: string[];
  seasonNumber: number;
}

interface PlannedEntry {
  entry: StrmExportEntry;
  episodeCode: string;
  isMovie: boolean;
  movieSubtitleCodes?: Set<string>;
}

function compareEpisodeCodes(a: string, b: string): number {
  const pa = parseStrmEpisodeCode(a);
  const pb = parseStrmEpisodeCode(b);
  if (pa && pb) return pa.seasonNumber - pb.seasonNumber || pa.episodeNumber - pb.episodeNumber;
  if (pa) return -1;
  if (pb) return 1;
  return a.localeCompare(b);
}

function groupKeyOf(state: TrackedSeasonState): string {
  return `${state.title.type}::${state.title.tmdbId}`;
}

/**
 * Reserve a unique `<Category>/<Title (Year)>` folder for a title. Two different
 * TMDB entries with the same name/year would otherwise overwrite each other; the
 * second one gets a ` [tmdb-<id>]` suffix. Returns the disambiguator to pass to
 * `buildStrmRelativePath` (null when the plain folder is free).
 */
function reserveTitleFolder(
  used: Set<string>,
  mediaType: MediaType,
  title: string,
  year: number | null | undefined,
  tmdbId: number,
): string | null {
  const category = mediaType === "movie" ? "Movies" : mediaType === "anime" ? "Anime" : "TV";
  const baseFolder = formatStrmTitleFolder(title, year);
  const baseKey = `${category}/${baseFolder.toLowerCase()}`;
  let disambiguator: string | null = null;
  let key = baseKey;
  if (used.has(key)) {
    disambiguator = String(tmdbId);
    key = `${baseKey} [tmdb-${disambiguator}]`;
    let n = 2;
    while (used.has(key)) {
      disambiguator = `${tmdbId}-${n}`;
      key = `${baseKey} [tmdb-${disambiguator}]`;
      n += 1;
    }
  }
  used.add(key);
  return disambiguator;
}

/**
 * Find a storage id for a legacy `episode.verifiedFileIds` fallback: prefer the
 * tracked season's own `connectedStorageId`; only when that is null (pre-tree rows)
 * try to match `storageDirectoryId` against the account's connected drive CIDs.
 */
function resolveStorageIdForState(
  state: TrackedSeasonState,
  storages: readonly ConnectedStorage[],
  storagesById: ReadonlyMap<string, ConnectedStorage>,
): string | null {
  if (state.connectedStorageId) {
    return storagesById.has(state.connectedStorageId) ? state.connectedStorageId : null;
  }
  const dir = state.season.storageDirectoryId?.trim();
  if (!dir) return null;
  const categoryField =
    state.title.type === "movie" ? "moviesCid" : state.title.type === "anime" ? "animeCid" : "tvCid";
  const categoryHit = storages.find((storage) => {
    const value =
      categoryField === "moviesCid"
        ? storage.moviesCid
        : categoryField === "animeCid"
          ? storage.animeCid
          : storage.tvCid;
    return value === dir;
  });
  if (categoryHit) return categoryHit.id;
  const anyHit = storages.find(
    (storage) =>
      storage.rootCid === dir ||
      storage.moviesCid === dir ||
      storage.tvCid === dir ||
      storage.animeCid === dir,
  );
  return anyHit?.id ?? null;
}

/**
 * Collect playable candidates for one episode code across every tracked season row
 * of a title group:
 *  1. `episode_copies` rows (skipping `missing_on_drive`, fileIds non-empty);
 *  2. legacy fallback — `episode.verifiedFileIds` + the season's storage.
 * `storageUnknown` is true when a legacy row had verified file ids but no drive
 * could be resolved (the caller skips + counts it).
 */
function collectCandidates(input: {
  group: readonly TrackedSeasonState[];
  seasonIds: readonly string[];
  episodeCode: string;
  copiesBySeasonEp: ReadonlyMap<string, EpisodeCopy[]>;
  storages: readonly ConnectedStorage[];
  storagesById: ReadonlyMap<string, ConnectedStorage>;
}): { candidates: StrmCandidate[]; storageUnknown: boolean } {
  const candidates: StrmCandidate[] = [];
  const seen = new Set<string>();
  let storageUnknown = false;
  let sawCopyRow = false;

  const push = (candidate: StrmCandidate): void => {
    const key = `${candidate.storageId}::${candidate.fileId}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };

  for (const seasonId of input.seasonIds) {
    for (const copy of input.copiesBySeasonEp.get(`${seasonId}::${input.episodeCode}`) ?? []) {
      sawCopyRow = true;
      if (copy.fileStatus === "missing_on_drive") continue;
      const storage = input.storagesById.get(copy.storageId);
      if (!storage) continue;
      for (const fileId of copy.fileIds) {
        const id = fileId?.trim();
        if (!id) continue;
        push({
          storageId: storage.id,
          provider: storage.provider,
          fileId: id,
          sizeBytes: copy.sizeBytes,
          recordedAt: copy.recordedAt,
        });
      }
    }
  }

  // Legacy fallback ONLY when there are no `episode_copies` rows at all for this
  // episode. A row tombstoned `missing_on_drive` (or one with no usable fileIds)
  // means the file was explicitly recorded as gone — never resurrect it from the
  // old `episode_states.verifiedFileIds` column.
  if (!sawCopyRow) {
    for (const state of input.group) {
      const episode = state.episodes.find((ep) => ep.episodeCode === input.episodeCode);
      if (!episode?.obtained) continue;
      const verified = episode.verifiedFileIds.map((id) => id?.trim()).filter((id): id is string => Boolean(id));
      if (verified.length === 0) continue;
      const storageId = resolveStorageIdForState(state, input.storages, input.storagesById);
      if (!storageId) {
        storageUnknown = true;
        continue;
      }
      const storage = input.storagesById.get(storageId);
      if (!storage) {
        storageUnknown = true;
        continue;
      }
      for (const fileId of verified) {
        push({
          storageId: storage.id,
          provider: storage.provider,
          fileId,
          sizeBytes: null,
          recordedAt: null,
        });
      }
    }
  }

  return { candidates, storageUnknown };
}

/**
 * Build the full STRM export plan for one account (all of its drives):
 *  - only obtained movies/episodes that have at least one playable fileId;
 *  - one best file per episode/movie (see `pickBestStrmCandidate`);
 *  - matching local subtitles are read and allocated sibling filenames;
 *  - skipped items are reported (never silently dropped) for the settings UI.
 */
export async function buildStrmExportPlan(input: BuildStrmExportPlanInput): Promise<StrmExportPlan> {
  const { repository, accountId, baseUrl, token } = input;
  const readSubtitle: StrmSubtitleReader =
    input.readSubtitleFile ?? ((readerInput) => readLocalSubtitleFile(readerInput));

  const [states, storages] = await Promise.all([
    repository.listTrackedSeasonStates({ accountId, connectedStorageId: null }),
    repository.listConnectedStorages(accountId),
  ]);
  const storagesById = new Map(storages.map((storage) => [storage.id, storage]));

  const seasonIds = [...new Set(states.map((state) => state.season.id))];
  let allCopies: EpisodeCopy[] = [];
  if (seasonIds.length > 0) {
    if (repository.listEpisodeCopiesForSeasons) {
      allCopies = await repository.listEpisodeCopiesForSeasons(seasonIds);
    } else if (repository.listEpisodeCopies) {
      const perSeason = await Promise.all(seasonIds.map((id) => repository.listEpisodeCopies!(id)));
      allCopies = perSeason.flat();
    }
  }
  const copiesBySeasonEp = new Map<string, EpisodeCopy[]>();
  for (const copy of allCopies) {
    const key = `${copy.trackedSeasonId}::${copy.episodeCode}`;
    const list = copiesBySeasonEp.get(key);
    if (list) list.push(copy);
    else copiesBySeasonEp.set(key, [copy]);
  }

  const grouped = new Map<string, TrackedSeasonState[]>();
  for (const state of states) {
    const key = groupKeyOf(state);
    const list = grouped.get(key);
    if (list) list.push(state);
    else grouped.set(key, [state]);
  }

  const skipped: StrmSkippedItem[] = [];
  const planned: PlannedEntry[] = [];
  const usedFolders = new Set<string>();
  const usedEntryPaths = new Set<string>();
  let movieCount = 0;
  let seriesCount = 0;
  let episodeCount = 0;
  let subtitleCount = 0;

  const addEntry = (
    entry: StrmExportEntry,
    meta: { episodeCode: string; isMovie: boolean; movieSubtitleCodes?: Set<string> },
    skipBase: { tmdbId: number; mediaType: MediaType; episodeCode: string },
  ): boolean => {
    const key = entry.relativePath.toLowerCase();
    if (usedEntryPaths.has(key)) {
      skipped.push({
        kind: meta.isMovie ? "movie" : "episode",
        tmdbId: skipBase.tmdbId,
        mediaType: skipBase.mediaType,
        episodeCode: skipBase.episodeCode,
        reason: "生成路径重复，已跳过",
      });
      return false;
    }
    usedEntryPaths.add(key);
    planned.push({ entry, ...meta });
    return true;
  };

  // Stable iteration order: by media type then tmdbId.
  const groups = [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const [, group] of groups) {
    const title = group[0]!.title;
    const groupSeasonIds = [...new Set(group.map((state) => state.season.id))];
    const mediaType = title.type;

    const episodeMap = new Map<string, MergedEpisode>();
    for (const state of group) {
      for (const episode of state.episodes) {
        const code = episode.episodeCode?.trim();
        if (!code) continue;
        const existing = episodeMap.get(code);
        if (existing) {
          existing.obtained = existing.obtained || episode.obtained;
          for (const fileId of episode.verifiedFileIds) {
            const id = fileId?.trim();
            if (id && !existing.verifiedFileIds.includes(id)) existing.verifiedFileIds.push(id);
          }
        } else {
          episodeMap.set(code, {
            episodeCode: code,
            obtained: episode.obtained,
            verifiedFileIds: episode.verifiedFileIds.map((id) => id?.trim()).filter((id): id is string => Boolean(id)),
            seasonNumber: state.season.seasonNumber,
          });
        }
      }
    }

    const subtitleRows: LocalSubtitle[] = repository.listLocalSubtitles
      ? await repository
          .listLocalSubtitles({ accountId, tmdbId: title.tmdbId, mediaType })
          .catch(() => [] as LocalSubtitle[])
      : [];

    const groupPlanned: PlannedEntry[] = [];

    if (mediaType === "movie") {
      const obtainedCodes = [...episodeMap.values()]
        .filter((episode) => episode.obtained)
        .sort((a, b) => compareEpisodeCodes(a.episodeCode, b.episodeCode));
      if (obtainedCodes.length === 0) continue;

      const candidates: Array<StrmCandidate & { episodeCode: string }> = [];
      let storageUnknown = false;
      for (const episode of obtainedCodes) {
        const resolved = collectCandidates({
          group,
          seasonIds: groupSeasonIds,
          episodeCode: episode.episodeCode,
          copiesBySeasonEp,
          storages,
          storagesById,
        });
        storageUnknown = storageUnknown || resolved.storageUnknown;
        for (const candidate of resolved.candidates) {
          candidates.push({ ...candidate, episodeCode: episode.episodeCode });
        }
      }
      const best = pickBestStrmCandidate(candidates);
      if (!best) {
        skipped.push({
          kind: "movie",
          tmdbId: title.tmdbId,
          mediaType,
          reason: storageUnknown
            ? "已获得，但无法确定所在网盘（缺少 storageId 且无法按目录匹配）"
            : "已获得，但缺少可播放的 fileId",
        });
        continue;
      }
      const relativePath = buildLitePanStrmRelativePath({
        mediaType,
        title: title.title,
        originalTitle: title.originalTitle,
        year: title.year,
        tmdbId: title.tmdbId,
      });
      if (!relativePath) {
        skipped.push({ kind: "movie", tmdbId: title.tmdbId, mediaType, reason: "无法生成安全的文件路径" });
        continue;
      }
      const url = buildStrmStreamUrl({
        baseUrl,
        storageId: best.storageId,
        fileId: best.fileId,
        token,
      });
      const movieSubtitleCodes = new Set<string>(["MOVIE", best.episodeCode, "S01E01"]);
      const entry: StrmExportEntry = { relativePath, content: buildStrmFileContent(url), subtitles: [] };
      if (
        addEntry(
          entry,
          { episodeCode: best.episodeCode, isMovie: true, movieSubtitleCodes },
          { tmdbId: title.tmdbId, mediaType, episodeCode: best.episodeCode },
        )
      ) {
        groupPlanned.push(planned[planned.length - 1]!);
        movieCount += 1;
      }
    } else {
      const obtainedCodes = [...episodeMap.values()]
        .filter((episode) => episode.obtained)
        .sort((a, b) => compareEpisodeCodes(a.episodeCode, b.episodeCode));
      let titleHasEpisode = false;
      for (const episode of obtainedCodes) {
        const resolved = collectCandidates({
          group,
          seasonIds: groupSeasonIds,
          episodeCode: episode.episodeCode,
          copiesBySeasonEp,
          storages,
          storagesById,
        });
        const best = pickBestStrmCandidate(resolved.candidates);
        if (!best) {
          skipped.push({
            kind: "episode",
            tmdbId: title.tmdbId,
            mediaType,
            episodeCode: episode.episodeCode,
            reason: resolved.storageUnknown
              ? "已获得，但无法确定所在网盘（缺少 storageId 且无法按目录匹配）"
              : "已获得，但缺少可播放的 fileId",
          });
          continue;
        }
        const episodeParts = parseStrmEpisodeCode(episode.episodeCode);
        const relativePath = buildLitePanStrmRelativePath({
          mediaType,
          title: title.title,
          originalTitle: title.originalTitle,
          year: title.year,
          tmdbId: title.tmdbId,
          seasonNumber: episodeParts?.seasonNumber ?? episode.seasonNumber,
          episodeNumber: episodeParts?.episodeNumber ?? 1,
        });
        if (!relativePath) {
          skipped.push({
            kind: "episode",
            tmdbId: title.tmdbId,
            mediaType,
            episodeCode: episode.episodeCode,
            reason: "无法解析集数编码",
          });
          continue;
        }
        const url = buildStrmStreamUrl({
          baseUrl,
          storageId: best.storageId,
          fileId: best.fileId,
          token,
        });
        const entry: StrmExportEntry = { relativePath, content: buildStrmFileContent(url), subtitles: [] };
        if (
          addEntry(
            entry,
            { episodeCode: episode.episodeCode, isMovie: false },
            { tmdbId: title.tmdbId, mediaType, episodeCode: episode.episodeCode },
          )
        ) {
          groupPlanned.push(planned[planned.length - 1]!);
          titleHasEpisode = true;
          episodeCount += 1;
        }
      }
      if (titleHasEpisode) seriesCount += 1;
    }

    // ── Attach matching local subtitles ──────────────────────────────────────
    if (groupPlanned.length === 0 || subtitleRows.length === 0) continue;
    for (const item of groupPlanned) {
      const matched = subtitleRows.filter((row) =>
        item.isMovie
          ? item.movieSubtitleCodes?.has(row.episodeCode) === true
          : row.episodeCode === item.episodeCode,
      );
      if (matched.length === 0) continue;
      const payloads: Array<{ language: string; ext: string; data: Buffer }> = [];
      for (const row of matched) {
        let data: Buffer | null;
        try {
          data = await readSubtitle({ storageKey: row.storageKey });
        } catch {
          data = null;
        }
        if (!data || data.byteLength === 0) {
          skipped.push({
            kind: "subtitle",
            tmdbId: title.tmdbId,
            mediaType,
            episodeCode: row.episodeCode,
            reason: `本地字幕文件缺失或为空：${row.fileName}`,
          });
          continue;
        }
        payloads.push({ language: row.language, ext: row.ext, data });
      }
      if (payloads.length === 0) continue;
      const paths = allocateStrmSubtitleRelativePaths(
        item.entry.relativePath,
        payloads.map((payload) => ({ language: payload.language, ext: payload.ext })),
      );
      const subtitles: StrmSubtitleFile[] = [];
      payloads.forEach((payload, index) => {
        const relativePath = paths[index];
        if (!relativePath) return;
        subtitles.push({ relativePath, data: payload.data });
      });
      item.entry.subtitles = subtitles;
      subtitleCount += subtitles.length;
    }
  }

  planned.sort((a, b) => a.entry.relativePath.localeCompare(b.entry.relativePath));
  return {
    entries: planned.map((item) => item.entry),
    skipped,
    counts: { movies: movieCount, series: seriesCount, episodes: episodeCount, subtitles: subtitleCount },
  };
}

// ── Export runner + summary persistence ──────────────────────────────────────

export interface RunStrmExportInput {
  repository: WorkflowRepository;
  accountId: string;
  /** Public origin players can reach (see `resolveStrmPublicBaseUrl`). */
  baseUrl: string;
  /** Defaults to `resolveStrmOutputDir()`. */
  outputDir?: string;
  now?: Date;
  readSubtitleFile?: StrmSubtitleReader;
}

export interface StrmExportRunResult {
  ok: boolean;
  message: string;
  summary?: StrmExportSummary;
}

let strmExportInFlight = false;

/** Serialize exports within this process (double-click / two tabs). */
export async function runStrmExport(input: RunStrmExportInput): Promise<StrmExportRunResult> {
  if (strmExportInFlight) {
    return { ok: false, message: "已有 STRM 导出正在进行，请稍候再试。" };
  }
  strmExportInFlight = true;
  try {
    const now = input.now ?? new Date();
    const baseUrl = normalizeStrmPublicBaseUrl(input.baseUrl);
    if (!/^https?:\/\/[^/]+/i.test(baseUrl)) {
      return {
        ok: false,
        message:
          "生成失败：STRM_INVALID_BASE_URL: 播放地址必须以 http:// 或 https:// 开头（请检查 MEDIA_TRACK_PUBLIC_BASE_URL 或当前访问地址）",
      };
    }
    const token = await ensureStrmAccessToken(input.repository, input.accountId);
    const plan = await buildStrmExportPlan({
      repository: input.repository,
      accountId: input.accountId,
      baseUrl,
      token,
      ...(input.readSubtitleFile ? { readSubtitleFile: input.readSubtitleFile } : {}),
    });
    // LitePan-style safety guard: if every library item was skipped (e.g.
    // missing drive/fileId after a partial failure), never let an empty plan
    // wipe the previously valid STRM export.
    if (plan.entries.length === 0 && plan.skipped.length > 0) {
      const previous = await readStrmExportSummary(input.repository, input.accountId);
      if (previous && previous.strmCount > 0) {
        return {
          ok: false,
          message: `生成结果为空：${plan.skipped.length} 项被跳过，已保留现有 ${previous.strmCount} 个 STRM（避免误清空）。`,
        };
      }
    }
    const outputDir = input.outputDir ?? resolveStrmOutputDir();
    const write = await writeStrmExport({ outputDir, entries: plan.entries, now });
    const summary: StrmExportSummary = {
      exportedAt: now.toISOString(),
      strmCount: write.strmCount,
      subtitleCount: write.subtitleCount,
      skippedCount: plan.skipped.length,
      outputDir: write.outputDir,
      baseUrl,
    };
    try {
      await input.repository.setAccountSetting(
        input.accountId,
        STRM_LAST_EXPORT_SETTING_KEY,
        JSON.stringify(summary),
      );
    } catch {
      // Stats persistence is best-effort; the export itself already succeeded.
    }
    const skipNote = plan.skipped.length > 0 ? `，跳过 ${plan.skipped.length} 项` : "";
    return {
      ok: true,
      message: `已生成 ${write.strmCount} 个 STRM、${write.subtitleCount} 个字幕${skipNote}。`,
      summary,
    };
  } catch (error) {
    return {
      ok: false,
      message: `生成失败：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    strmExportInFlight = false;
  }
}

/** Read the last export summary stored per account (null when never exported / corrupt). */
export async function readStrmExportSummary(
  repository: Pick<WorkflowRepository, "getAccountSetting">,
  accountId: string,
): Promise<StrmExportSummary | null> {
  try {
    const raw = await repository.getAccountSetting(accountId, STRM_LAST_EXPORT_SETTING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StrmExportSummary> | null;
    if (!parsed || typeof parsed !== "object" || typeof parsed.exportedAt !== "string") return null;
    return {
      exportedAt: parsed.exportedAt,
      strmCount: typeof parsed.strmCount === "number" ? parsed.strmCount : 0,
      subtitleCount: typeof parsed.subtitleCount === "number" ? parsed.subtitleCount : 0,
      skippedCount: typeof parsed.skippedCount === "number" ? parsed.skippedCount : 0,
      outputDir: typeof parsed.outputDir === "string" ? parsed.outputDir : "",
      baseUrl: typeof parsed.baseUrl === "string" ? parsed.baseUrl : "",
    };
  } catch {
    return null;
  }
}

/** Lightweight counts for the settings panel ("current library" summary). */
export async function countStrmLibrary(
  repository: WorkflowRepository,
  accountId: string,
): Promise<StrmLibraryCounts> {
  try {
    const states = await repository.listTrackedSeasonStates({
      accountId,
      connectedStorageId: null,
    });
    const movies = new Set<number>();
    const series = new Set<string>();
    const episodes = new Set<string>();
    for (const state of states) {
      if (state.title.type === "movie") {
        if (state.episodes.some((episode) => episode.obtained)) movies.add(state.title.tmdbId);
      } else {
        const titleKey = `${state.title.type}::${state.title.tmdbId}`;
        for (const episode of state.episodes) {
          if (!episode.obtained) continue;
          series.add(titleKey);
          episodes.add(`${titleKey}::${episode.episodeCode}`);
        }
      }
    }
    return { movies: movies.size, series: series.size, episodes: episodes.size };
  } catch {
    return { movies: 0, series: 0, episodes: 0 };
  }
}

/** Resolve the absolute default output directory for display in the settings UI. */
export function getStrmOutputDirForDisplay(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return resolveStrmOutputDir(env);
}
