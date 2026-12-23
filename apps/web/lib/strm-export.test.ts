import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ACCOUNT_ID,
  InMemoryWorkflowRepository,
  STRM_LAST_EXPORT_SETTING_KEY,
  ensureStrmAccessToken,
  type EpisodeCopy,
  type EpisodeState,
  type LocalSubtitle,
  type MediaTitle,
  type TrackedSeason,
  type UpsertConnectedStorageInput,
} from "@media-track/workflow";
import {
  buildStrmExportPlan,
  countStrmLibrary,
  readStrmExportSummary,
  resolveStrmPublicBaseUrl,
  runStrmExport,
  type StrmSubtitleReader,
} from "./strm-export";

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mediary-web-strm-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

const BASE_URL = "http://192.168.1.10:3300";
const TOKEN = "a".repeat(48);

function storage(over: Partial<UpsertConnectedStorageInput>): UpsertConnectedStorageInput {
  return {
    id: "cs_115",
    accountId: DEFAULT_ACCOUNT_ID,
    provider: "pan115",
    providerUid: "u115",
    label: "主 115",
    payload: { cookie: "UID=1_A1_1" },
    rootCid: "root-dir",
    moviesCid: "movies-dir",
    tvCid: "tv-dir",
    animeCid: "anime-dir",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function title(over: Partial<MediaTitle> & Pick<MediaTitle, "tmdbId" | "type" | "title">): MediaTitle {
  return {
    id: `tmdb_${over.type}_${over.tmdbId}`,
    originalTitle: over.title,
    year: 2024,
    aliases: [],
    ...over,
  };
}

function season(over: Partial<TrackedSeason> & Pick<TrackedSeason, "id" | "mediaTitleId">): TrackedSeason {
  return {
    seasonNumber: 1,
    status: "active",
    qualityPreference: "1080p",
    storageDirectoryId: "dir",
    totalEpisodes: 10,
    latestAiredEpisode: 10,
    latestAiredSource: "metadata",
    ...over,
  };
}

function episode(
  trackedSeasonId: string,
  episodeCode: string,
  over: Partial<EpisodeState> = {},
): EpisodeState {
  return {
    trackedSeasonId,
    episodeCode,
    airDate: "2024-01-01",
    title: episodeCode,
    airStatus: "aired",
    obtained: true,
    metadataStatus: "confirmed",
    verifiedFileIds: [],
    ...over,
  };
}

async function seedState(
  repo: InMemoryWorkflowRepository,
  input: {
    title: MediaTitle;
    season: TrackedSeason;
    episodes: EpisodeState[];
    connectedStorageId?: string | null;
    runId: string;
    startedAt?: string;
  },
): Promise<void> {
  await repo.saveWorkflowRunSnapshot({
    accountId: DEFAULT_ACCOUNT_ID,
    connectedStorageId: input.connectedStorageId === undefined ? "cs_115" : input.connectedStorageId,
    title: input.title,
    season: input.season,
    workflowRun: {
      id: input.runId,
      kind: input.title.type === "movie" ? "movie_init" : "type2_init",
      status: "succeeded",
      trackedSeasonId: input.season.id,
      startedAt: input.startedAt ?? "2026-11-20T00:00:00.000Z",
      finishedAt: "2026-11-20T00:01:00.000Z",
      auditEvents: [],
    },
    episodes: input.episodes,
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
}

function copy(over: Partial<EpisodeCopy> & Pick<EpisodeCopy, "trackedSeasonId" | "episodeCode" | "storageId">): EpisodeCopy {
  return {
    fileIds: [`f_${over.storageId}_${over.episodeCode}`],
    sizeBytes: 1_000_000_000,
    quality: "1080p",
    runId: "run",
    recordedAt: "2026-11-20T00:01:00.000Z",
    ...over,
  };
}

function subtitle(
  over: Partial<LocalSubtitle> & Pick<LocalSubtitle, "tmdbId" | "mediaType" | "episodeCode">,
): LocalSubtitle {
  return {
    id: `lsub_${over.episodeCode}_${over.language ?? "chi"}_${over.ext ?? "srt"}`,
    accountId: DEFAULT_ACCOUNT_ID,
    seasonNumber: over.mediaType === "movie" ? 0 : 1,
    fileName: `sub.${over.ext ?? "srt"}`,
    storageKey: `key/${over.tmdbId}/${over.episodeCode}.${over.ext ?? "srt"}`,
    ext: "srt",
    codec: "subrip",
    language: "chi",
    title: "简体中文",
    isForced: false,
    isHearingImpaired: false,
    sizeBytes: 10,
    sha256: "x".repeat(64),
    source: "assrt",
    createdAt: "2026-11-20T00:02:00.000Z",
    ...over,
  };
}

const fakeReader: StrmSubtitleReader = async ({ storageKey }) =>
  Buffer.from(`subtitle:${storageKey}`, "utf8");

describe("resolveStrmPublicBaseUrl", () => {
  it("prefers MEDIA_TRACK_PUBLIC_BASE_URL", () => {
    expect(
      resolveStrmPublicBaseUrl({
        env: { MEDIA_TRACK_PUBLIC_BASE_URL: "https://media.example.com/" },
        requestHeaders: new Headers({ host: "localhost:3300" }),
      }),
    ).toBe("https://media.example.com");
  });

  it("adds a scheme to a bare configured host", () => {
    expect(
      resolveStrmPublicBaseUrl({ env: { MEDIA_TRACK_PUBLIC_BASE_URL: "nas.local:3300" } }),
    ).toBe("http://nas.local:3300");
  });

  it("falls back to the request origin (forwarded host/proto first, then Host)", () => {
    expect(
      resolveStrmPublicBaseUrl({
        env: {},
        requestHeaders: new Headers({ host: "192.168.1.10:3300" }),
      }),
    ).toBe("http://192.168.1.10:3300");
    expect(
      resolveStrmPublicBaseUrl({
        env: {},
        requestHeaders: new Headers({
          host: "127.0.0.1:3300",
          "x-forwarded-host": "media.example.com",
          "x-forwarded-proto": "https",
        }),
      }),
    ).toBe("https://media.example.com");
  });
});

describe("buildStrmExportPlan", () => {
  it("builds a movie entry preferring pan115, and attaches MOVIE + S01E01 subtitles", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.upsertConnectedStorage(storage({}));
    await repo.upsertConnectedStorage(
      storage({ id: "cs_quark", provider: "quark", providerUid: "uq", label: "夸克", createdAt: "2026-01-02T00:00:00.000Z" }),
    );
    const movie = title({ tmdbId: 550, type: "movie", title: "搏击俱乐部", year: 1999 });
    const movieSeason = season({ id: "movie_s", mediaTitleId: movie.id, seasonNumber: 1, totalEpisodes: 1, latestAiredEpisode: 1 });
    await seedState(repo, {
      title: movie,
      season: movieSeason,
      episodes: [episode(movieSeason.id, "S01E01", { verifiedFileIds: ["f_115_movie"] })],
      runId: "r_movie",
    });
    await repo.upsertEpisodeCopies([
      copy({
        trackedSeasonId: movieSeason.id,
        episodeCode: "S01E01",
        storageId: "cs_quark",
        fileIds: ["f_qk_movie"],
        sizeBytes: 90_000_000_000,
      }),
      copy({
        trackedSeasonId: movieSeason.id,
        episodeCode: "S01E01",
        storageId: "cs_115",
        fileIds: ["f_115_movie"],
        sizeBytes: 50_000_000_000,
      }),
    ]);
    await repo.upsertLocalSubtitle(subtitle({ tmdbId: 550, mediaType: "movie", episodeCode: "MOVIE", language: "chi", ext: "srt", storageKey: "movie/chi.srt" }));
    await repo.upsertLocalSubtitle(subtitle({ tmdbId: 550, mediaType: "movie", episodeCode: "S01E01", language: "eng", ext: "ass", storageKey: "movie/eng.ass" }));

    const plan = await buildStrmExportPlan({
      repository: repo,
      accountId: DEFAULT_ACCOUNT_ID,
      baseUrl: BASE_URL,
      token: TOKEN,
      readSubtitleFile: fakeReader,
    });

    expect(plan.skipped).toEqual([]);
    expect(plan.entries).toHaveLength(1);
    const entry = plan.entries[0]!;
    expect(entry.relativePath).toBe("Movies/搏击俱乐部 (1999) {tmdb-550}/搏击俱乐部 (1999) {tmdb-550}.strm");
    expect(entry.content).toBe(
      `${BASE_URL}/api/strm/stream/cs_115/f_115_movie?token=${TOKEN}\n`,
    );
    expect(entry.subtitles.map((s) => s.relativePath)).toEqual([
      "Movies/搏击俱乐部 (1999) {tmdb-550}/搏击俱乐部 (1999) {tmdb-550}.chi.srt",
      "Movies/搏击俱乐部 (1999) {tmdb-550}/搏击俱乐部 (1999) {tmdb-550}.eng.ass",
    ]);
    expect(Buffer.from(entry.subtitles[0]!.data).toString("utf8")).toBe("subtitle:movie/chi.srt");
    expect(plan.counts).toMatchObject({ movies: 1, series: 0, episodes: 0, subtitles: 2 });
  });

  it("supports a movie whose obtained episode is coded MOVIE and skips unobtained movies silently", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.upsertConnectedStorage(storage({}));
    const obtained = title({ tmdbId: 1, type: "movie", title: "Obtained", year: 2020 });
    const s1 = season({ id: "m1", mediaTitleId: obtained.id, seasonNumber: 1 });
    await seedState(repo, {
      title: obtained,
      season: s1,
      episodes: [episode(s1.id, "MOVIE", { verifiedFileIds: ["f_movie_1"] })],
      runId: "r1",
    });
    const missing = title({ tmdbId: 2, type: "movie", title: "Not Yet", year: 2021 });
    const s2 = season({ id: "m2", mediaTitleId: missing.id, seasonNumber: 1 });
    await seedState(repo, {
      title: missing,
      season: s2,
      episodes: [episode(s2.id, "S01E01", { obtained: false, verifiedFileIds: [] })],
      runId: "r2",
    });

    const plan = await buildStrmExportPlan({
      repository: repo,
      accountId: DEFAULT_ACCOUNT_ID,
      baseUrl: BASE_URL,
      token: TOKEN,
      readSubtitleFile: fakeReader,
    });
    expect(plan.entries.map((e) => e.relativePath)).toEqual([
      "Movies/Obtained (2020) {tmdb-1}/Obtained (2020) {tmdb-1}.strm",
    ]);
    expect(plan.entries[0]!.content).toContain("/api/strm/stream/cs_115/f_movie_1?token=");
    expect(plan.skipped).toEqual([]);
    expect(plan.counts).toMatchObject({ movies: 1, series: 0, episodes: 0 });
  });

  it("builds TV/anime episodes from copies, falls back to verifiedFileIds, and reports skips", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.upsertConnectedStorage(storage({}));
    await repo.upsertConnectedStorage(
      storage({ id: "cs_quark", provider: "quark", providerUid: "uq", label: "夸克", createdAt: "2026-01-02T00:00:00.000Z" }),
    );
    const show = title({ tmdbId: 1399, type: "tv", title: "权力的游戏", year: 2011 });
    const s1 = season({ id: "tv_s1", mediaTitleId: show.id, seasonNumber: 1 });
    await seedState(repo, {
      title: show,
      season: s1,
      episodes: [
        episode(s1.id, "S01E01", { verifiedFileIds: ["f_115_S01E01"] }),
        // Obtained with no copies → legacy verifiedFileIds + connectedStorageId fallback.
        episode(s1.id, "S01E02", { verifiedFileIds: ["f_legacy_S01E02"] }),
        // Not obtained → excluded entirely (not counted as skipped).
        episode(s1.id, "S01E03", { obtained: false, verifiedFileIds: [] }),
        // Obtained but only a tombstoned copy exists → skipped, never resurrected from verifiedFileIds.
        episode(s1.id, "S01E04", { verifiedFileIds: ["f_should_not_be_used"] }),
      ],
      runId: "r_tv",
    });
    await repo.upsertEpisodeCopies([
      copy({
        trackedSeasonId: s1.id,
        episodeCode: "S01E01",
        storageId: "cs_quark",
        fileIds: ["f_qk_S01E01"],
        sizeBytes: 9_000_000_000,
      }),
      copy({
        trackedSeasonId: s1.id,
        episodeCode: "S01E01",
        storageId: "cs_115",
        fileIds: ["f_115_S01E01"],
        sizeBytes: 3_000_000_000,
      }),
      // Tombstoned copy must be ignored.
      copy({
        trackedSeasonId: s1.id,
        episodeCode: "S01E04",
        storageId: "cs_115",
        fileIds: ["f_gone"],
        fileStatus: "missing_on_drive",
      }),
    ]);
    await repo.upsertLocalSubtitle(subtitle({ tmdbId: 1399, mediaType: "tv", episodeCode: "S01E01", language: "chi", storageKey: "tv/e1.chi.srt" }));
    await repo.upsertLocalSubtitle(subtitle({ tmdbId: 1399, mediaType: "tv", episodeCode: "S01E02", language: "chi", storageKey: "tv/e2.missing.srt" }));

    const plan = await buildStrmExportPlan({
      repository: repo,
      accountId: DEFAULT_ACCOUNT_ID,
      baseUrl: BASE_URL,
      token: TOKEN,
      readSubtitleFile: async ({ storageKey }) =>
        storageKey === "tv/e2.missing.srt" ? null : Buffer.from(`subtitle:${storageKey}`, "utf8"),
    });

    expect(plan.entries.map((e) => e.relativePath)).toEqual([
      "TV/权力的游戏 (2011) {tmdb-1399}/Season 01/权力的游戏 (2011) {tmdb-1399} S01E01.strm",
      "TV/权力的游戏 (2011) {tmdb-1399}/Season 01/权力的游戏 (2011) {tmdb-1399} S01E02.strm",
    ]);
    const [e1, e2] = plan.entries;
    expect(e1!.content).toBe(`${BASE_URL}/api/strm/stream/cs_115/f_115_S01E01?token=${TOKEN}\n`);
    expect(e1!.subtitles.map((s) => s.relativePath)).toEqual([
      "TV/权力的游戏 (2011) {tmdb-1399}/Season 01/权力的游戏 (2011) {tmdb-1399} S01E01.chi.srt",
    ]);
    // Fallback entry uses the tracked season's connectedStorageId.
    expect(e2!.content).toBe(`${BASE_URL}/api/strm/stream/cs_115/f_legacy_S01E02?token=${TOKEN}\n`);
    expect(e2!.subtitles).toEqual([]);
    expect(plan.skipped.map((s) => `${s.kind}:${s.episodeCode ?? ""}`)).toEqual([
      "episode:S01E04",
      "subtitle:S01E02",
    ]);
    expect(plan.skipped[0]!.reason).toContain("缺少可播放的 fileId");
    expect(JSON.stringify(plan)).not.toContain("f_should_not_be_used");
    expect(plan.counts).toMatchObject({ movies: 0, series: 1, episodes: 2, subtitles: 1 });
  });

  it("matches a legacy season's storage by storageDirectoryId when connectedStorageId is null", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.upsertConnectedStorage(storage({}));
    const anime = title({ tmdbId: 209867, type: "anime", title: "葬送的芙莉莲", year: 2023 });
    const s1 = season({
      id: "anime_s1",
      mediaTitleId: anime.id,
      seasonNumber: 1,
      storageDirectoryId: "anime-dir",
    });
    await seedState(repo, {
      title: anime,
      season: s1,
      connectedStorageId: null,
      episodes: [episode(s1.id, "S01E01", { verifiedFileIds: ["f_anime_1"] })],
      runId: "r_anime",
    });
    const plan = await buildStrmExportPlan({
      repository: repo,
      accountId: DEFAULT_ACCOUNT_ID,
      baseUrl: BASE_URL,
      token: TOKEN,
      readSubtitleFile: fakeReader,
    });
    expect(plan.entries.map((e) => e.relativePath)).toEqual([
      "Anime/葬送的芙莉莲 (2023) {tmdb-209867}/Season 01/葬送的芙莉莲 (2023) {tmdb-209867} S01E01.strm",
    ]);
    expect(plan.entries[0]!.content).toContain("/api/strm/stream/cs_115/f_anime_1?token=");
    expect(plan.skipped).toEqual([]);
  });

  it("skips a legacy verifiedFileIds episode when no storage can be resolved", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.upsertConnectedStorage(storage({}));
    const show = title({ tmdbId: 5, type: "tv", title: "Orphan", year: 2022 });
    const s1 = season({ id: "orphan_s1", mediaTitleId: show.id, seasonNumber: 1, storageDirectoryId: "unknown-dir" });
    await seedState(repo, {
      title: show,
      season: s1,
      connectedStorageId: null,
      episodes: [episode(s1.id, "S01E01", { verifiedFileIds: ["f_orphan"] })],
      runId: "r_orphan",
    });
    const plan = await buildStrmExportPlan({
      repository: repo,
      accountId: DEFAULT_ACCOUNT_ID,
      baseUrl: BASE_URL,
      token: TOKEN,
      readSubtitleFile: fakeReader,
    });
    expect(plan.entries).toEqual([]);
    expect(plan.skipped).toHaveLength(1);
    expect(plan.skipped[0]).toMatchObject({ kind: "episode", episodeCode: "S01E01" });
    expect(plan.skipped[0]!.reason).toContain("无法确定所在网盘");
  });

  it("disambiguates identical title+year folders for different TMDB entries", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.upsertConnectedStorage(storage({}));
    const a = title({ tmdbId: 100, type: "movie", title: "Dune", year: 2021 });
    const b = title({ tmdbId: 200, type: "movie", title: "Dune", year: 2021 });
    const sa = season({ id: "sa", mediaTitleId: a.id, seasonNumber: 1 });
    const sb = season({ id: "sb", mediaTitleId: b.id, seasonNumber: 1 });
    await seedState(repo, { title: a, season: sa, episodes: [episode(sa.id, "S01E01", { verifiedFileIds: ["fa"] })], runId: "ra" });
    await seedState(repo, { title: b, season: sb, episodes: [episode(sb.id, "S01E01", { verifiedFileIds: ["fb"] })], runId: "rb" });
    const plan = await buildStrmExportPlan({
      repository: repo,
      accountId: DEFAULT_ACCOUNT_ID,
      baseUrl: BASE_URL,
      token: TOKEN,
      readSubtitleFile: fakeReader,
    });
    expect(plan.entries.map((e) => e.relativePath)).toEqual([
      "Movies/Dune (2021) {tmdb-100}/Dune (2021) {tmdb-100}.strm",
      "Movies/Dune (2021) {tmdb-200}/Dune (2021) {tmdb-200}.strm",
    ]);
  });
});

describe("runStrmExport + summary persistence", () => {
  it("writes files to the output dir, stores the last-export summary, and replaces stale output", async () => {
    const root = await makeTempDir();
    const outputDir = path.join(root, "strm");
    const repo = new InMemoryWorkflowRepository();
    await repo.upsertConnectedStorage(storage({}));
    const movie = title({ tmdbId: 550, type: "movie", title: "Fight Club", year: 1999 });
    const movieSeason = season({ id: "m_s", mediaTitleId: movie.id, seasonNumber: 1, totalEpisodes: 1 });
    await seedState(repo, {
      title: movie,
      season: movieSeason,
      episodes: [episode(movieSeason.id, "S01E01", { verifiedFileIds: ["f_fc"] })],
      runId: "r_fc",
    });
    await repo.upsertLocalSubtitle(
      subtitle({ tmdbId: 550, mediaType: "movie", episodeCode: "MOVIE", language: "chi", ext: "srt", storageKey: "fc/chi.srt" }),
    );

    const first = await runStrmExport({
      repository: repo,
      accountId: DEFAULT_ACCOUNT_ID,
      baseUrl: BASE_URL,
      outputDir,
      now: new Date("2026-12-01T10:00:00.000Z"),
      readSubtitleFile: fakeReader,
    });
    expect(first.ok).toBe(true);
    expect(first.message).toContain("已生成 1 个 STRM、1 个字幕");
    expect(first.summary).toMatchObject({
      exportedAt: "2026-12-01T10:00:00.000Z",
      strmCount: 1,
      subtitleCount: 1,
      skippedCount: 0,
      outputDir: path.resolve(outputDir),
      baseUrl: BASE_URL,
    });

    const token = await ensureStrmAccessToken(repo, DEFAULT_ACCOUNT_ID);
    expect(
      await readFile(
        path.join(outputDir, "Movies/Fight Club (1999) {tmdb-550}/Fight Club (1999) {tmdb-550}.strm"),
        "utf8",
      ),
    ).toBe(
      `${BASE_URL}/api/strm/stream/cs_115/f_fc?token=${token}\n`,
    );
    expect(
      await readFile(
        path.join(outputDir, "Movies/Fight Club (1999) {tmdb-550}/Fight Club (1999) {tmdb-550}.chi.srt"),
        "utf8",
      ),
    ).toBe(
      "subtitle:fc/chi.srt",
    );
    expect(await readStrmExportSummary(repo, DEFAULT_ACCOUNT_ID)).toEqual(first.summary);
    const storedSummary = JSON.parse(
      (await repo.getAccountSetting(DEFAULT_ACCOUNT_ID, STRM_LAST_EXPORT_SETTING_KEY)) ?? "null",
    ) as { exportedAt?: string; strmCount?: number };
    expect(storedSummary).toMatchObject({ exportedAt: "2026-12-01T10:00:00.000Z", strmCount: 1 });

    // Second export: the movie is no longer tracked → its generated files are cleaned up.
    const repo2 = new InMemoryWorkflowRepository();
    await repo2.upsertConnectedStorage(storage({}));
    const empty = await runStrmExport({
      repository: repo2,
      accountId: DEFAULT_ACCOUNT_ID,
      baseUrl: BASE_URL,
      outputDir,
      now: new Date("2026-12-02T10:00:00.000Z"),
      readSubtitleFile: fakeReader,
    });
    expect(empty.ok).toBe(true);
    expect(empty.summary).toMatchObject({ strmCount: 0, subtitleCount: 0 });
    await expect(
      readFile(path.join(outputDir, "Movies/Fight Club (1999)/Fight Club (1999).strm"), "utf8"),
    ).rejects.toThrow();
  });

  it("returns ok:false with a readable message on an unsafe output dir or invalid base URL", async () => {
    const repo = new InMemoryWorkflowRepository();
    const badDir = await runStrmExport({
      repository: repo,
      accountId: DEFAULT_ACCOUNT_ID,
      baseUrl: BASE_URL,
      outputDir: process.cwd(),
    });
    expect(badDir.ok).toBe(false);
    expect(badDir.message).toContain("生成失败");

    const badUrl = await runStrmExport({
      repository: repo,
      accountId: DEFAULT_ACCOUNT_ID,
      baseUrl: "ftp://nas",
      outputDir: path.join(await makeTempDir(), "strm"),
    });
    expect(badUrl.ok).toBe(false);
    expect(badUrl.message).toContain("STRM_INVALID_BASE_URL");
  });
});

describe("countStrmLibrary", () => {
  it("counts distinct obtained movies/series and episodes", async () => {
    const repo = new InMemoryWorkflowRepository();
    const movie = title({ tmdbId: 550, type: "movie", title: "Fight Club", year: 1999 });
    const ms = season({ id: "m_s", mediaTitleId: movie.id, seasonNumber: 1, totalEpisodes: 1 });
    await seedState(repo, { title: movie, season: ms, episodes: [episode(ms.id, "S01E01", { verifiedFileIds: ["f1"] })], runId: "r1" });
    const show = title({ tmdbId: 1399, type: "tv", title: "GoT", year: 2011 });
    const s1 = season({ id: "tv_s1", mediaTitleId: show.id, seasonNumber: 1 });
    await seedState(repo, {
      title: show,
      season: s1,
      episodes: [
        episode(s1.id, "S01E01", { verifiedFileIds: ["f2"] }),
        episode(s1.id, "S01E02", { obtained: false }),
      ],
      runId: "r2",
    });
    expect(await countStrmLibrary(repo, DEFAULT_ACCOUNT_ID)).toEqual({ movies: 1, series: 1, episodes: 1 });
  });
});
