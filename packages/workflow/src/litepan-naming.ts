/**
 * LitePan-compatible library naming.
 *
 * Folder:  <Title> (<Year>) {tmdb-<id>}
 * TV file: <Title> (<Year>) {tmdb-<id>} SxxEyy [2160p H265 DDP5.1 6ch 60fps].mkv
 * Movie:   <Chinese - Original> (<Year>) {tmdb-<id>} [1080p H264].mkv
 *
 * `{tmdb-<id>}` is the idempotency marker (same role as LitePan's default
 * "tmdb" rename marker). Subtitles share the video base and add a language
 * suffix: .zh-Hans / .zh-Hant / .eng / .jpn.
 */

export type LitePanMediaType = "movie" | "tv" | "anime";

export interface LitePanNameInput {
  title: string;
  originalTitle?: string | null;
  year?: number | null;
  tmdbId?: number | null;
  mediaType: LitePanMediaType;
}

export function isLatinScript(text: string): boolean {
  let hasLetter = false;
  for (const ch of text) {
    if (/\s|[.,:;'"\-_!?()+/]/.test(ch)) continue;
    if (/[0-9]/.test(ch)) continue;
    if (/[A-Za-z\u00C0-\u024F\u1E00-\u1EFF]/.test(ch)) {
      hasLetter = true;
      continue;
    }
    return false;
  }
  return hasLetter;
}

export function sanitizeLitePanFilename(name: string): string {
  return name
    .replace(/\//g, "")
    .replace(/\\/g, "")
    .replace(/:/g, "：")
    .replace(/[*?"<>|]/g, "")
    .trim();
}

/** LitePan's BuildDisplayTitle: Chinese title + " - Latin original" when the
 *  original name is Latin-script and differs; non-Latin originals stay Chinese. */
export function buildLitePanDisplayTitle(title: string, originalTitle?: string | null): string {
  const cleanTitle = title.trim();
  const original = originalTitle?.trim() ?? "";
  if (!cleanTitle) return "";
  if (!original || original.toLowerCase() === cleanTitle.toLowerCase()) return cleanTitle;
  return isLatinScript(original) ? `${cleanTitle} - ${original}` : cleanTitle;
}

export function buildLitePanFolderName(input: LitePanNameInput): string {
  const display = buildLitePanDisplayTitle(input.title, input.originalTitle);
  if (!display) return "";
  const parts = [display];
  if (input.year && input.year > 0) parts.push(`(${input.year})`);
  if (input.tmdbId && input.tmdbId > 0) parts.push(`{tmdb-${input.tmdbId}}`);
  return sanitizeLitePanFilename(parts.join(" "));
}

export function buildLitePanSeasonFolderName(seasonNumber: number): string {
  return `Season ${String(Math.max(0, Math.trunc(seasonNumber))).padStart(2, "0")}`;
}

/** Extract media tags in LitePan's default order: resolution → video codec →
 *  audio codec → channels → frame rate. Returns the inside of `[...]`. */
export function parseLitePanMediaTags(fileName: string): string[] {
  const source = fileName.normalize("NFKC");
  const tags: string[] = [];
  const resolution =
    /(2160p|1080p|720p|480p|4k)/i.exec(source)?.[1]?.toLowerCase().replace("4k", "2160p") ?? null;
  if (resolution) tags.push(resolution);
  let video: string | null = null;
  if (/h[._ -]?265|hevc|x265/i.test(source)) video = "H265";
  else if (/h[._ -]?264|avc|x264/i.test(source)) video = "H264";
  else if (/\bav1\b/i.test(source)) video = "AV1";
  if (video) tags.push(video);
  let audio: string | null = null;
  if (/ddp\s*5[._]1|eac3\s*5[._]1/i.test(source)) audio = "DDP5.1";
  else if (/ddp\s*7[._]1/i.test(source)) audio = "DDP7.1";
  else if (/\bddp\b|\beac3\b/i.test(source)) audio = "DDP";
  else if (/\bdts[._ -]?hd\b|\bdts\b/i.test(source)) audio = "DTS";
  else if (/\bflac\b/i.test(source)) audio = "FLAC";
  else if (/\baac\b/i.test(source)) audio = "AAC";
  else if (/\bac3\b/i.test(source)) audio = "AC3";
  if (audio) tags.push(audio);
  const channelMatch = /(?:ddp|eac3|dts|aac|ac3|flac)[ ._-]?([257])[._]1/i.exec(source);
  if (channelMatch) {
    const channel = Number(channelMatch[1]);
    tags.push(channel === 5 ? "6ch" : channel === 7 ? "8ch" : channel === 2 ? "2ch" : "");
  }
  const fps = /(\d{2,3})\s*fps|(\d{2,3})\s*帧/i.exec(source);
  if (fps) tags.push(`${fps[1] ?? fps[2]}fps`);
  return tags.filter(Boolean);
}

export function buildLitePanVideoFileName(
  input: LitePanNameInput & {
    seasonNumber?: number | null;
    episodeNumber?: number | null;
    originalFileName: string;
  },
): string {
  const display = buildLitePanDisplayTitle(input.title, input.originalTitle);
  if (!display) return "";
  const extMatch = /\.([A-Za-z0-9]{2,5})$/.exec(input.originalFileName);
  const ext = extMatch ? extMatch[1]!.toLowerCase() : "mkv";
  const parts = [display];
  if (input.year && input.year > 0) parts.push(`(${input.year})`);
  if (input.tmdbId && input.tmdbId > 0) parts.push(`{tmdb-${input.tmdbId}}`);
  if (input.mediaType !== "movie") {
    const season = Math.max(0, Math.trunc(input.seasonNumber ?? 1));
    const episode = Math.max(1, Math.trunc(input.episodeNumber ?? 1));
    parts.push(`S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`);
  }
  const tags = parseLitePanMediaTags(input.originalFileName);
  if (tags.length > 0) parts.push(`[${tags.join(" ")}]`);
  return `${sanitizeLitePanFilename(parts.join(" "))}.${ext}`;
}

export function buildLitePanSubtitleFileName(
  videoFileName: string,
  language: string,
  ext: string,
): string {
  const base = videoFileName.replace(/\.[A-Za-z0-9]{2,5}$/, "");
  const safeLang = language.trim().replace(/[^A-Za-z0-9-]/g, "") || "und";
  return `${base}.${safeLang}.${ext.replace(/^\./, "").toLowerCase()}`;
}

/** STRM path that mirrors the LitePan video naming (without media tags, since
 *  the tracked library does not store per-episode tags yet). */
export function buildLitePanStrmRelativePath(
  input: LitePanNameInput & {
    seasonNumber?: number | null;
    episodeNumber?: number | null;
  },
): string | null {
  const display = buildLitePanDisplayTitle(input.title, input.originalTitle);
  if (!display) return null;
  const folder = buildLitePanFolderName(input);
  if (!folder) return null;
  const baseParts = [display];
  if (input.year && input.year > 0) baseParts.push(`(${input.year})`);
  if (input.tmdbId && input.tmdbId > 0) baseParts.push(`{tmdb-${input.tmdbId}}`);
  if (input.mediaType === "movie") {
    return `Movies/${folder}/${sanitizeLitePanFilename(baseParts.join(" "))}.strm`;
  }
  const season = Math.max(0, Math.trunc(input.seasonNumber ?? 1));
  const episode = Math.max(1, Math.trunc(input.episodeNumber ?? 1));
  const code = `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
  const category = input.mediaType === "anime" ? "Anime" : "TV";
  return `${category}/${folder}/${buildLitePanSeasonFolderName(season)}/${sanitizeLitePanFilename(`${baseParts.join(" ")} ${code}`)}.strm`;
}

/** Map common subtitle tags to the language suffix selected for 巡影. */
export function detectSubtitleLanguage(fileName: string): "zh-Hans" | "zh-Hant" | "eng" | "jpn" | "und" {
  const lower = fileName.toLowerCase();
  if (/cht|zh-hant|zh-tw|繁/.test(lower)) return "zh-Hant";
  if (/chs|zh-hans|zh-cn|简/.test(lower)) return "zh-Hans";
  if (/eng|english/.test(lower)) return "eng";
  if (/jpn|japanese|\bjp\b/.test(lower)) return "jpn";
  return "und";
}
