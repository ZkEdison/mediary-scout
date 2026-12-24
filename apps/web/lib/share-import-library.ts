import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import {
  Pan115CookieClient,
  createEpisodeStates,
  createTmdbMetadataProvider,
  createTmdbSearchProvider,
  detectSubtitleLanguage,
  movieAnchorSeason,
  prepareMovieTarget,
  prepareSeriesTarget,
  resolveLocalSubtitleFilePath,
  resolveLocalSubtitlesRootDir,
  type EpisodeCopy,
  type EpisodeState,
  type LocalSubtitle,
  type LocalSubtitleCodec,
  type LocalSubtitleExt,
  type MediaTitle,
  type TrackedSeason,
  type WorkflowRun,
} from "@media-track/workflow";
import { getAccountScopedSettings, getTmdbAccesses, getWorkflowRepository } from "./workflow-runtime";
import type { ShareImportJob } from "./share-import";

export interface ImportedSubtitleFile {
  name: string;
  data: Buffer;
}

/**
 * Persist subtitles that came with a share import into the local subtitle
 * library so the next STRM export copies them beside the matching episode.
 */
export async function landImportedSubtitles(input: {
  accountId: string;
  tmdbId: number;
  mediaType: "tv" | "movie" | "anime";
  seasonNumber: number | null;
  subtitles: readonly ImportedSubtitleFile[];
}): Promise<number> {
  const repository = getWorkflowRepository();
  if (!repository.upsertLocalSubtitle || input.subtitles.length === 0) return 0;
  const rootDir = resolveLocalSubtitlesRootDir();
  const accountHash = createHash("sha256").update(input.accountId).digest("hex").slice(0, 12);
  const mediaType = input.mediaType;
  const seasonNumber = mediaType === "movie" ? 0 : Math.max(1, Math.trunc(input.seasonNumber ?? 1));
  const existingRows = repository.listLocalSubtitles
    ? await repository.listLocalSubtitles({ accountId: input.accountId, tmdbId: input.tmdbId, mediaType }).catch(() => [])
    : [];
  let landed = 0;
  for (const subtitle of input.subtitles) {
    const extMatch = /\.(srt|ass|ssa|vtt|sup)$/i.exec(subtitle.name);
    if (!extMatch) continue;
    const ext = extMatch[1]!.toLowerCase() as LocalSubtitleExt;
    const codec: LocalSubtitleCodec =
      ext === "srt" ? "subrip" : ext === "ass" ? "ass" : ext === "ssa" ? "ssa" : ext === "vtt" ? "vtt" : "pgssub";
    const epMatch = /S(\d{1,2})E(\d{1,3})/i.exec(subtitle.name);
    const episodeCode = mediaType === "movie" ? "MOVIE" : epMatch
      ? `S${epMatch[1]!.padStart(2, "0")}E${epMatch[2]!.padStart(2, "0")}`
      : null;
    if (!episodeCode) continue;
    const language = detectSubtitleLanguage(subtitle.name);
    const title =
      language === "zh-Hant"
        ? "繁体中文"
        : language === "zh-Hans"
          ? "简体中文"
          : language === "eng"
            ? "English"
            : language === "jpn"
              ? "日本語"
              : "外挂字幕";
    // Reuse an existing row for the same episode/language/ext so re-scanning a
    // 115 folder heals missing local files without creating duplicate subtitle
    // entries.
    const existing = existingRows.find(
      (row) => row.episodeCode === episodeCode && row.language === language && row.ext === ext,
    );
    const id = existing?.id ?? `share_${randomUUID()}`;
    const seasonSeg = `s${String(seasonNumber).padStart(2, "0")}`;
    const storageKey = existing?.storageKey ?? `${accountHash}/${mediaType}_${input.tmdbId}/${seasonSeg}/${id}.${ext}`;
    const dest = resolveLocalSubtitleFilePath(rootDir, storageKey);
    await mkdir(dest.slice(0, Math.max(dest.lastIndexOf("/"), dest.lastIndexOf("\\"))), { recursive: true });
    await writeFile(dest, subtitle.data);
    const sha256 = createHash("sha256").update(subtitle.data).digest("hex");
    const record: LocalSubtitle = {
      id,
      accountId: input.accountId,
      tmdbId: input.tmdbId,
      mediaType,
      seasonNumber,
      episodeCode,
      fileName: subtitle.name.replace(/[\\/]/g, "_").slice(0, 180),
      storageKey,
      ext,
      codec,
      language,
      title,
      isForced: false,
      isHearingImpaired: false,
      sizeBytes: subtitle.data.byteLength,
      sha256,
      source: "upload",
      sourceRef: "share-import",
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    await repository.upsertLocalSubtitle(record);
    landed += 1;
  }
  return landed;
}

export interface BackfillShareLibraryResult {
  ok: boolean;
  message: string;
  added: string[];
  skipped: string[];
  failed: Array<{ title: string; error: string }>;
}

async function listPan115FilesRecursiveForBackfill(
  client: Pan115CookieClient,
  directoryId: string,
  depth = 0,
): Promise<Array<{ name: string; fid: string; size: number }>> {
  if (depth > 4) return [];
  const items = await client.listItems({ directoryId });
  const files: Array<{ name: string; fid: string; size: number }> = [];
  for (const item of items) {
    const fid = item.fid ?? item.id ?? item.file_id;
    const name = item.name ?? item.n ?? "";
    if (fid) files.push({ name, fid: String(fid), size: Number(item.s) || 0 });
    else if (item.cid) files.push(...(await listPan115FilesRecursiveForBackfill(client, String(item.cid), depth + 1)));
  }
  return files;
}

/**
 * Scan the 115 library roots for title folders that are not tracked yet and
 * register them (used to backfill imports made before the library integration
 * existed). Existing tracked titles are skipped, never overwritten.
 */
export async function backfillShareLibraryFrom115(
  accountId: string,
  storageId?: string,
): Promise<BackfillShareLibraryResult> {
  const repository = getWorkflowRepository();
  const storages = await repository.listConnectedStorages(accountId);
  const storage = storages.find((item) => item.id === storageId) ?? storages.find((item) => item.provider === "pan115" && item.status === "active");
  const cookie = typeof (storage?.payload as { cookie?: unknown } | null)?.cookie === "string"
    ? String((storage!.payload as { cookie: string }).cookie).trim()
    : "";
  if (!storage || !cookie) return { ok: false, message: "没有可用的 115 连接", added: [], skipped: [], failed: [] };
  const client = new Pan115CookieClient({ cookie });
  const tracked = await repository.listTrackedSeasonStates();
  const trackedKeys = new Set(tracked.map((state) => `${normalizeTitle(state.title.title)}|${state.title.year}`));
  const roots: Array<{ cid: string | null | undefined; mediaType: "tv" | "anime" | "movie" }> = [
    { cid: storage.tvCid, mediaType: "tv" },
    { cid: storage.animeCid, mediaType: "anime" },
    { cid: storage.moviesCid, mediaType: "movie" },
  ];
  const added: string[] = [];
  const skipped: string[] = [];
  const failed: Array<{ title: string; error: string }> = [];
  for (const root of roots) {
    if (!root.cid) continue;
    let items: Awaited<ReturnType<Pan115CookieClient["listItems"]>>;
    try {
      items = await client.listItems({ directoryId: root.cid });
    } catch (error) {
      failed.push({ title: `根目录 ${root.mediaType}`, error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    for (const item of items) {
      if (item.fid) continue; // only directories
      const folderName = item.name ?? item.n ?? "";
      const match = /^(.+?)\s*\((\d{4})\)/.exec(folderName);
      if (!match || !item.cid) continue;
      const title = match[1]!.trim();
      const year = Number(match[2]);
      if (trackedKeys.has(`${normalizeTitle(title)}|${year}`)) {
        skipped.push(folderName);
        continue;
      }
      try {
        const files = await listPan115FilesRecursiveForBackfill(client, String(item.cid));
        if (files.length === 0) {
          skipped.push(folderName);
          continue;
        }
        const now = new Date().toISOString();
        const job: ShareImportJob = {
          id: `backfill_${Date.now().toString(36)}`,
          status: "done",
          stage: "补登记",
          total: files.length,
          done: files.length,
          results: files.map((file) => ({
            name: file.name,
            size: file.size,
            status: "received" as const,
            fileId: file.fid,
          })),
          strmFiles: [],
          message: "",
          startedAt: now,
          finishedAt: now,
        };
        const result = await registerShareImportInLibrary({
          accountId,
          storageId: storage.id,
          job,
          title,
          year,
          mediaType: root.mediaType,
          seasonNumber: 1,
          shareName: folderName,
        });
        if (result.ok) added.push(result.title ?? folderName);
        else failed.push({ title: folderName, error: result.message });
      } catch (error) {
        failed.push({ title: folderName, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return {
    ok: true,
    message: `补登记完成：新增/合并 ${added.length} 部，跳过 ${skipped.length} 部，失败 ${failed.length} 部`,
    added,
    skipped,
    failed,
  };
}

export interface RegisterShareImportInput {
  accountId: string;
  storageId: string;
  job: ShareImportJob;
  title: string;
  year: number | null;
  mediaType: "tv" | "movie" | "anime";
  seasonNumber: number | null;
  shareName?: string | undefined;
}

export interface RegisterShareImportResult {
  ok: boolean;
  message: string;
  tmdbId?: number;
  title?: string;
}

function normalizeTitle(value: string): string {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

function parseTmdbId(value: string | undefined): number | null {
  if (!value) return null;
  const match = /(?:tmdb[-_\s]*)(\d+)/i.exec(value);
  return match ? Number(match[1]) : null;
}

function parseEpisodeCode(fileName: string): { season: number; episode: number } | null {
  const match = /S(\d{1,2})E(\d{1,3})/i.exec(fileName);
  if (!match) return null;
  return { season: Number(match[1]), episode: Number(match[2]) };
}

/**
 * Make a share-imported title visible in the app's "我的媒体库".
 *
 * Share import is independent of the search agent, so without this step it
 * only writes 115 files + STRM and the library wall (which reads tracked
 * seasons) stays unchanged. This registers a completed tracked season, marks
 * the imported episodes as obtained, and records physical episode copies.
 */
export async function registerShareImportInLibrary(input: RegisterShareImportInput): Promise<RegisterShareImportResult> {
  const repository = getWorkflowRepository();
  const settings = getAccountScopedSettings(input.accountId);
  const accesses = await getTmdbAccesses(settings);
  if (accesses.length === 0) {
    return { ok: false, message: "未配置 TMDB，无法登记到媒体库" };
  }
  const metadataProvider = createTmdbMetadataProvider(accesses);
  const targetType = input.mediaType === "movie" ? "movie" : "tv";
  let tmdbId = parseTmdbId(input.shareName) ?? parseTmdbId(input.title);
  if (!tmdbId) {
    const search = createTmdbSearchProvider(accesses);
    const wantedTitle = normalizeTitle(input.title);
    const year = input.year;
    // TMDB's multi-search dislikes appending a year for some CJK titles
    // (e.g. "新聊斋志异" → its TMDB entry is titled "聊斋" 2005). Try the bare
    // title first, then the title+year form, and accept a year-matched entry.
    const searchQueries = [
      input.title,
      `${input.title} ${year ?? ""}`.trim(),
      // Common Chinese-title variants: drop a leading 新 or trailing 志异
      // (e.g. 新聊斋志异 → TMDB's 聊斋志异 / 聊斋 2005).
      input.title.replace(/^新/, ""),
      input.title.replace(/志异$/, ""),
      input.title.replace(/^新/, "").replace(/志异$/, ""),
    ].filter((query, index, all) => query.length > 0 && all.indexOf(query) === index);
    for (const query of searchQueries) {
      const candidates = await search.searchMedia({ query });
      const typed = candidates.filter((candidate) => candidate.mediaType === targetType);
      const exact = typed.find(
        (candidate) =>
          (!year || Math.abs(candidate.year - year) <= 1) &&
          (normalizeTitle(candidate.title) === wantedTitle || normalizeTitle(candidate.originalTitle) === wantedTitle),
      );
      tmdbId = exact?.tmdbId ?? typed.find((candidate) => !year || Math.abs(candidate.year - year) <= 1)?.tmdbId ?? null;
      if (tmdbId) break;
    }
  }
  if (!tmdbId) {
    return { ok: false, message: "TMDB 未匹配到该作品，未登记到媒体库" };
  }

  const seasonNumber = Math.max(1, Math.trunc(input.seasonNumber ?? 1));
  let title: MediaTitle;
  let season: TrackedSeason;
  if (targetType === "movie") {
    const prepared = await prepareMovieTarget({ tmdbId, qualityPreference: "1080P", metadataProvider });
    title = prepared.title;
    season = movieAnchorSeason({ titleId: title.id, qualityPreference: "1080P", storageDirectoryId: "" });
  } else {
    const prepared = await prepareSeriesTarget({ tmdbId, qualityPreference: "1080P", metadataProvider });
    title = prepared.title;
    const targetSeason = prepared.seasons.find((item) => item.seasonNumber === seasonNumber) ?? prepared.seasons[0];
    const imported = collectImportedEpisodes(input.job);
    const maxEpisode = Math.max(0, ...imported.map((item) => item.episode));
    const totalEpisodes = Math.max(targetSeason?.totalEpisodes ?? 0, maxEpisode, 1);
    const latestAiredEpisode = Math.max(targetSeason?.latestAiredEpisode ?? 0, maxEpisode, 1);
    season = {
      id: `${title.id}_s${seasonNumber}`,
      mediaTitleId: title.id,
      seasonNumber,
      status: "completed",
      qualityPreference: "1080P",
      storageDirectoryId: "",
      totalEpisodes,
      latestAiredEpisode,
      latestAiredSource: "metadata",
    };
  }

  const existing = await repository.listTrackedSeasonStates();
  const existingState = existing.find(
    (state) => state.title.tmdbId === tmdbId && state.season.seasonNumber === seasonNumber,
  );

  const imported = collectImportedEpisodes(input.job);
  const runId = `share_import_${input.job.id}`;
  const finishedAt = input.job.finishedAt ?? new Date().toISOString();
  const baseEpisodes =
    targetType === "movie"
      ? createEpisodeStates({
          trackedSeasonId: season.id,
          seasonNumber: 1,
          totalEpisodes: 1,
          latestAiredEpisode: 1,
        })
      : createEpisodeStates({
          trackedSeasonId: season.id,
          seasonNumber,
          totalEpisodes: season.totalEpisodes,
          latestAiredEpisode: season.latestAiredEpisode,
        });

  const importedByCode = new Map<string, { episode: number; fileIds: string[]; size: number }>();
  for (const item of imported) {
    const episode = targetType === "movie" ? 1 : item.episode;
    const code = `S${String(seasonNumber).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
    const current = importedByCode.get(code);
    importedByCode.set(code, {
      episode,
      fileIds: [...(current?.fileIds ?? []), ...item.fileIds],
      size: (current?.size ?? 0) + item.size,
    });
  }

  const episodes: EpisodeState[] = baseEpisodes.map((episode) => {
    const hit = importedByCode.get(episode.episodeCode);
    if (!hit) return episode;
    return {
      ...episode,
      title: `第${hit.episode}集`,
      airStatus: "aired",
      obtained: true,
      metadataStatus: "confirmed",
      verifiedFileIds: hit.fileIds,
    };
  });

  let saveTitle = title;
  let saveSeason = season;
  let saveEpisodes = episodes;
  if (existingState) {
    saveTitle = existingState.title;
    saveSeason = existingState.season;
    const merged: EpisodeState[] = existingState.episodes.map((episode) => {
      const hit = importedByCode.get(episode.episodeCode);
      if (!hit) return episode;
      return {
        ...episode,
        title: episode.title || `第${hit.episode}集`,
        airStatus: "aired",
        obtained: true,
        metadataStatus: "confirmed",
        verifiedFileIds: [...new Set([...episode.verifiedFileIds, ...hit.fileIds])],
      };
    });
    for (const [code, hit] of importedByCode) {
      if (merged.some((episode) => episode.episodeCode === code)) continue;
      merged.push({
        trackedSeasonId: saveSeason.id,
        episodeCode: code,
        airDate: null,
        title: `第${hit.episode}集`,
        airStatus: "aired",
        obtained: true,
        metadataStatus: "confirmed",
        verifiedFileIds: hit.fileIds,
      });
    }
    saveEpisodes = merged;
  }

  const workflowRun: WorkflowRun = {
    id: runId,
    kind: targetType === "movie" ? "movie_init" : "type1_package_init",
    status: "succeeded",
    trackedSeasonId: saveSeason.id,
    startedAt: input.job.startedAt,
    finishedAt,
    auditEvents: [
      {
        type: "share_import",
        message: `分享链接入库：${saveTitle.title}`,
        data: { jobId: input.job.id, files: imported.length },
      },
    ],
  };

  await repository.saveWorkflowRunSnapshot({
    accountId: input.accountId,
    connectedStorageId: input.storageId,
    title: saveTitle,
    season: saveSeason,
    workflowRun,
    episodes: saveEpisodes,
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });

  if (repository.upsertEpisodeCopies) {
    const copies: EpisodeCopy[] = [];
    for (const [code, hit] of importedByCode) {
      if (hit.fileIds.length === 0) continue;
      copies.push({
        trackedSeasonId: saveSeason.id,
        episodeCode: code,
        storageId: input.storageId,
        fileIds: hit.fileIds,
        sizeBytes: hit.size > 0 ? hit.size : null,
        quality: null,
        runId,
        recordedAt: finishedAt,
        fileStatus: "present",
        verifiedAt: finishedAt,
      });
    }
    if (copies.length > 0) await repository.upsertEpisodeCopies(copies);
  }

  return {
    ok: true,
    message: existingState
      ? `已合并补充 ${importedByCode.size} 集到媒体库：${saveTitle.title}`
      : `已登记到媒体库：${saveTitle.title}`,
    tmdbId,
    title: saveTitle.title,
  };
}

function collectImportedEpisodes(job: ShareImportJob): Array<{ episode: number; fileIds: string[]; size: number }> {
  const byEpisode = new Map<number, { episode: number; fileIds: string[]; size: number }>();
  for (const result of job.results) {
    if (result.status !== "rapid" && result.status !== "received" && result.status !== "skipped") continue;
    if (result.status === "skipped" && !result.fileId) continue;
    if (/\.(srt|ass|ssa|vtt|sub|doc|docx|txt|nfo|jpg|jpeg|png|webp)$/i.test(result.name)) continue;
    const parsed = parseEpisodeCode(result.name);
    const episode = parsed?.episode ?? 1;
    const current = byEpisode.get(episode);
    const fileIds = result.fileId ? [result.fileId] : [];
    byEpisode.set(episode, {
      episode,
      fileIds: [...(current?.fileIds ?? []), ...fileIds],
      size: (current?.size ?? 0) + result.size,
    });
  }
  return [...byEpisode.values()];
}
