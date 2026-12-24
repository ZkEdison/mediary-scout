import {
  Pan115CookieClient,
  buildLitePanFolderName,
  buildLitePanSeasonFolderName,
  buildLitePanSubtitleFileName,
  buildLitePanVideoFileName,
  detectSubtitleLanguage,
  type ConnectedStorage,
  type EpisodeCopy,
  type MediaTitle,
  type Pan115Item,
  type TrackedSeasonState,
} from "@media-track/workflow";
import { landImportedSubtitles } from "./share-import-library";
import { refreshDriveIndexFor115Library } from "./drive-index-realtime";
import { getWorkflowRepository } from "./workflow-runtime";

const UA = "Mozilla/5.0 115disk/36.0.1 115Browser/36.0.1 115wangpan_android/36.0.1";
const SUBTITLE_RE = /\.(srt|ass|ssa|vtt|sup)$/i;

export interface NormalizeRename {
  kind: "title-folder" | "season-folder" | "video" | "subtitle";
  fileId: string;
  from: string;
  to: string;
  title: string;
  episodeCode?: string;
}

interface SubtitleCandidate {
  fileId: string;
  to: string;
  title: string;
  tmdbId: number;
  mediaType: "tv" | "anime" | "movie";
  seasonNumber: number;
  episodeCode: string;
}

export interface NormalizeLibraryResult {
  ok: boolean;
  message: string;
  titles: number;
  renames: number;
  subtitlesLanded: number;
  skippedTitles: string[];
  errors: string[];
  plan: NormalizeRename[];
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

function parseEpisodeCode(name: string): { season: number; episode: number } | null {
  const match = /S(\d{1,2})E(\d{1,3})/i.exec(name);
  return match ? { season: Number(match[1]), episode: Number(match[2]) } : null;
}

function extOf(name: string): string {
  return /\.([A-Za-z0-9]{2,5})$/.exec(name)?.[1]?.toLowerCase() ?? "";
}

function isFolder(item: Pan115Item): boolean {
  return !item.fid;
}

function itemId(item: Pan115Item): string {
  return String(item.fid ?? item.id ?? item.file_id ?? item.cid ?? "");
}

function itemName(item: Pan115Item): string {
  return String(item.name ?? item.n ?? "");
}

function findTitleFolder(
  items: Awaited<ReturnType<Pan115CookieClient["listItems"]>>,
  title: MediaTitle,
): (typeof items)[number] | null {
  const names = [title.title, title.originalTitle].filter(Boolean).map(normalizeText);
  const tmdb = `tmdb-${title.tmdbId}`.toLowerCase();
  const folders = items.filter((item) => isFolder(item));
  return (
    folders.find((item) => itemName(item).toLowerCase().includes(tmdb)) ??
    folders.find((item) => names.some((name) => name.length > 1 && normalizeText(itemName(item)).includes(name))) ??
    null
  );
}

async function listAll(client: Pan115CookieClient, directoryId: string) {
  return client.listItems({ directoryId });
}

/**
 * Rename the tracked 115 library to LitePan's naming convention and land all
 * sidecar subtitles found in the library folders into the local subtitle store.
 * fileIds are stable across 115 rename, so episode copies and STRM links keep
 * working.
 */
export async function normalizeLibraryNaming(
  accountId: string,
  options: { apply?: boolean } = {},
): Promise<NormalizeLibraryResult> {
  const repository = getWorkflowRepository();
  const storages = await repository.listConnectedStorages(accountId);
  const storage = storages.find((item) => item.provider === "pan115" && item.status === "active");
  const cookie = typeof (storage?.payload as { cookie?: unknown } | null)?.cookie === "string"
    ? String((storage!.payload as { cookie: string }).cookie).trim()
    : "";
  if (!storage || !cookie) {
    return { ok: false, message: "没有可用的 115 连接", titles: 0, renames: 0, subtitlesLanded: 0, skippedTitles: [], errors: [], plan: [] };
  }
  const client = new Pan115CookieClient({ cookie });
  const states = await repository.listTrackedSeasonStates();
  const byTitle = new Map<string, TrackedSeasonState[]>();
  for (const state of states) {
    const list = byTitle.get(state.title.id) ?? [];
    list.push(state);
    byTitle.set(state.title.id, list);
  }
  const roots: Record<"movie" | "tv" | "anime", { cid: string | null | undefined; label: string }> = {
    movie: { cid: storage.moviesCid, label: "Movies" },
    tv: { cid: storage.tvCid, label: "TV" },
    anime: { cid: storage.animeCid, label: "Anime" },
  };
  const plan: NormalizeRename[] = [];
  const skippedTitles: string[] = [];
  const errors: string[] = [];
  const subtitleCandidates: SubtitleCandidate[] = [];
  let subtitlesLanded = 0;
  let titlesTouched = 0;

  for (const [, titleStates] of byTitle) {
    const title = titleStates[0]!.title;
    const root = roots[title.type];
    if (!root.cid) {
      skippedTitles.push(`${title.title}（无媒体库根目录）`);
      continue;
    }
    try {
      const rootItems = await listAll(client, root.cid);
      const titleFolder = findTitleFolder(rootItems, title);
      if (!titleFolder || !itemId(titleFolder)) {
        skippedTitles.push(title.title);
        continue;
      }
      titlesTouched += 1;
      const titleCid = itemId(titleFolder);
      const targetTitleFolder = buildLitePanFolderName({
        title: title.title,
        originalTitle: title.originalTitle,
        year: title.year,
        tmdbId: title.tmdbId,
        mediaType: title.type,
      });
      const currentTitleFolder = itemName(titleFolder);
      if (targetTitleFolder && currentTitleFolder !== targetTitleFolder) {
        plan.push({
          kind: "title-folder",
          fileId: titleCid,
          from: currentTitleFolder,
          to: targetTitleFolder,
          title: title.title,
        });
      }
      const titleChildren = title.type === "movie" ? [] : await listAll(client, titleCid);

      for (const state of titleStates) {
        const seasonNumber = state.season.seasonNumber;
        let seasonCid = titleCid;
        let seasonItems = title.type === "movie" ? await listAll(client, titleCid) : [];
        if (title.type !== "movie") {
          const seasonFolder = titleChildren.find(
            (item) => isFolder(item) && /^Season\s*0*\d+$/i.test(itemName(item)) && Number(itemName(item).replace(/\D/g, "")) === seasonNumber,
          );
          if (!seasonFolder || !itemId(seasonFolder)) {
            skippedTitles.push(`${title.title} S${seasonNumber}`);
            continue;
          }
          seasonCid = itemId(seasonFolder);
          const targetSeason = buildLitePanSeasonFolderName(seasonNumber);
          if (itemName(seasonFolder) !== targetSeason) {
            plan.push({
              kind: "season-folder",
              fileId: seasonCid,
              from: itemName(seasonFolder),
              to: targetSeason,
              title: title.title,
            });
          }
          seasonItems = await listAll(client, seasonCid);
        }
        const copies: EpisodeCopy[] = (await repository.listEpisodeCopies?.(state.season.id)) ?? [];
        const videoFileIds = new Set(copies.flatMap((copy) => copy.fileIds));
        const targetVideoByEpisode = new Map<string, string>();
        const plannedSubtitleTargets = new Set<string>();
        for (const copy of copies) {
          const parsed = parseEpisodeCode(copy.episodeCode);
          const episodeNumber = parsed?.episode ?? (title.type === "movie" ? 1 : null);
          if (episodeNumber == null) continue;
          const candidates = copy.fileIds
            .map((fileId) => seasonItems.find((candidate) => itemId(candidate) === fileId))
            .filter((item): item is Pan115Item => Boolean(item));
          if (candidates.length === 0) continue;
          const score = (item: Pan115Item): number => {
            const name = itemName(item);
            const size = Number((item as { s?: number; size?: number }).s ?? (item as { size?: number }).size ?? 0);
            if (/\(\d+\)\.[^.]+$/.test(name)) return size - 1e15;
            return size + (/\[/.test(name) ? 1e12 : 0);
          };
          const best = [...candidates].sort((left, right) => score(right) - score(left))[0]!;
          if (candidates.length > 1) {
            skippedTitles.push(`${title.title} ${copy.episodeCode} 重复视频 ${candidates.length - 1} 个（保留 ${itemName(best)}）`);
          }
          const from = itemName(best);
          const to = buildLitePanVideoFileName({
            title: title.title,
            originalTitle: title.originalTitle,
            year: title.year,
            tmdbId: title.tmdbId,
            mediaType: title.type,
            seasonNumber,
            episodeNumber,
            originalFileName: from,
          });
          targetVideoByEpisode.set(copy.episodeCode, to);
          if (to && from !== to) {
            plan.push({ kind: "video", fileId: itemId(best), from, to, title: title.title, episodeCode: copy.episodeCode });
          }
        }
        // Subtitles in the same season/movie folder.
        for (const item of seasonItems) {
          if (videoFileIds.has(itemId(item)) || !SUBTITLE_RE.test(itemName(item))) continue;
          const parsed = parseEpisodeCode(itemName(item));
          const code = title.type === "movie"
            ? "MOVIE"
            : parsed
              ? `S${String(parsed.season).padStart(2, "0")}E${String(parsed.episode).padStart(2, "0")}`
              : null;
          if (!code) continue;
          const videoTarget = targetVideoByEpisode.get(code);
          if (!videoTarget) continue;
          const ext = extOf(itemName(item));
          const language = detectSubtitleLanguage(itemName(item));
          const to = buildLitePanSubtitleFileName(videoTarget, language, ext);
          const targetKey = `${title.id}|${seasonNumber}|${to.toLowerCase()}`;
          if (plannedSubtitleTargets.has(targetKey)) {
            skippedTitles.push(`${title.title} ${code} 重复字幕（${itemName(item)}），已跳过`);
            continue;
          }
          plannedSubtitleTargets.add(targetKey);
          subtitleCandidates.push({
            fileId: itemId(item),
            to,
            title: title.title,
            tmdbId: title.tmdbId,
            mediaType: title.type,
            seasonNumber,
            episodeCode: code,
          });
          if (itemName(item) !== to) {
            plan.push({ kind: "subtitle", fileId: itemId(item), from: itemName(item), to, title: title.title, episodeCode: code });
          }
        }
      }
    } catch (error) {
      errors.push(`${title.title}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (options.apply === false) {
    const folders = plan.filter((item) => item.kind === "title-folder" || item.kind === "season-folder").length;
    const videos = plan.filter((item) => item.kind === "video").length;
    const subtitles = plan.filter((item) => item.kind === "subtitle").length;
    return {
      ok: errors.length === 0,
      message: `命名预览：${titlesTouched} 部作品，待整理 ${plan.length} 项（目录 ${folders}、视频 ${videos}、字幕 ${subtitles}），未匹配/跳过 ${skippedTitles.length} 项${errors.length ? `，错误 ${errors.length} 项` : ""}；尚未改动任何文件`,
      titles: titlesTouched,
      renames: 0,
      subtitlesLanded: 0,
      skippedTitles,
      errors,
      plan,
    };
  }

  // Apply renames in batches (title folders first, then everything else).
  const ordered = [
    ...plan.filter((item) => item.kind === "title-folder" || item.kind === "season-folder"),
    ...plan.filter((item) => item.kind === "video" || item.kind === "subtitle"),
  ];
  const applied: NormalizeRename[] = [];
  for (let i = 0; i < ordered.length; i += 40) {
    const batch = ordered.slice(i, i + 40);
    try {
      const result = await client.renameFiles(batch.map((item) => ({ fileId: item.fileId, newName: item.to })));
      if (!result.ok) {
        errors.push(`rename batch: ${result.message}`);
      } else {
        applied.push(...batch);
      }
    } catch (error) {
      errors.push(`rename batch: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Download + register subtitles (using the target name, which carries SxxEyy
  // and the zh-Hans/zh-Hant/eng/jpn suffix).
  for (const candidate of subtitleCandidates) {
    try {
      const link = await client.getDownloadUrl({ fileId: candidate.fileId, userAgent: UA });
      const response = await fetch(link.url, { headers: link.headers, signal: AbortSignal.timeout(45_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = Buffer.from(await response.arrayBuffer());
      const state = states.find((entry) => entry.title.title === candidate.title);
      if (!state) continue;
      const landed = await landImportedSubtitles({
        accountId,
        tmdbId: candidate.tmdbId,
        mediaType: candidate.mediaType,
        seasonNumber: candidate.seasonNumber,
        subtitles: [{ name: candidate.to, data }],
      });
      subtitlesLanded += landed;
    } catch (error) {
      errors.push(`subtitle ${candidate.to}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Real-time 115 index refresh (incremental): new/renamed files and landed
  // subtitles should be searchable immediately after acquisition/import. The
  // 03:30 scheduled job remains the full-account consistency scan.
  try {
    const indexed = await refreshDriveIndexFor115Library({ repository, accountId });
    if (!indexed.ok) {
      console.warn(`[drive-index-realtime] refresh skipped: ${indexed.error ?? "unknown error"}`);
    } else {
      console.log(
        `[drive-index-realtime] refreshed ${indexed.indexed} entries from ${indexed.directories} directories`,
      );
    }
  } catch (error) {
    console.warn(
      `[drive-index-realtime] refresh failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return {
    ok: errors.length === 0,
    message: `LitePan 命名整理：${titlesTouched} 部作品，计划 ${plan.length} 项，已执行 ${applied.length} 项，字幕入库 ${subtitlesLanded} 个${errors.length ? `，失败 ${errors.length} 项` : ""}`,
    titles: titlesTouched,
    renames: applied.length,
    subtitlesLanded,
    skippedTitles,
    errors,
    plan,
  };
}
