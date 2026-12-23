import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID,
  InMemoryWorkflowRepository,
  resolveAccountIdByStrmToken,
  type EpisodeState,
  type MediaTitle,
  type TrackedSeason,
} from "@media-track/workflow";

const state = {
  isOwner: true,
  accountId: DEFAULT_ACCOUNT_ID,
  headers: new Headers({ host: "192.168.1.10:3300" }),
};
let repo: InMemoryWorkflowRepository;
const tmpDirs: string[] = [];

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => state.headers }));
vi.mock("../lib/settings-attention-server", () => ({
  resolveCurrentIsOwner: async () => state.isOwner,
}));
vi.mock("../lib/workflow-runtime", () => ({
  queueCandidateSeries: vi.fn(),
  queueCandidateTracking: vi.fn(),
  reserveCandidate: vi.fn(),
  getWorkflowRepository: () => repo,
  requireAuthenticatedAccountId: async () => state.accountId,
}));

import { exportStrmAction, regenerateStrmTokenAction } from "./actions";

const MOVIE: MediaTitle = {
  id: "tmdb_movie_550",
  tmdbId: 550,
  type: "movie",
  title: "Fight Club",
  originalTitle: "Fight Club",
  year: 1999,
  aliases: [],
};
const MOVIE_SEASON: TrackedSeason = {
  id: "tmdb_movie_550_movie",
  mediaTitleId: MOVIE.id,
  seasonNumber: 1,
  status: "completed",
  qualityPreference: "1080p",
  storageDirectoryId: "dir_m",
  totalEpisodes: 1,
  latestAiredEpisode: 1,
  latestAiredSource: "manual",
};
const MOVIE_EPISODE: EpisodeState = {
  trackedSeasonId: MOVIE_SEASON.id,
  episodeCode: "S01E01",
  airDate: "1999-10-15",
  title: "Fight Club",
  airStatus: "aired",
  obtained: true,
  metadataStatus: "confirmed",
  verifiedFileIds: ["f_115_fc"],
};

async function seedRepo(): Promise<void> {
  repo = new InMemoryWorkflowRepository();
  await repo.upsertConnectedStorage({
    id: "cs_115",
    accountId: DEFAULT_ACCOUNT_ID,
    provider: "pan115",
    providerUid: "u115",
    label: "主 115",
    payload: { cookie: "UID=1_A1_1" },
    rootCid: "r",
    moviesCid: "m",
    tvCid: "t",
    animeCid: "a",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  await repo.saveWorkflowRunSnapshot({
    accountId: DEFAULT_ACCOUNT_ID,
    connectedStorageId: "cs_115",
    title: MOVIE,
    season: MOVIE_SEASON,
    workflowRun: {
      id: "run_movie",
      kind: "movie_init",
      status: "succeeded",
      trackedSeasonId: MOVIE_SEASON.id,
      startedAt: "2026-11-20T00:00:00.000Z",
      finishedAt: "2026-11-20T00:01:00.000Z",
      auditEvents: [],
    },
    episodes: [MOVIE_EPISODE],
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
  await repo.upsertEpisodeCopies([
    {
      trackedSeasonId: MOVIE_SEASON.id,
      episodeCode: "S01E01",
      storageId: "cs_115",
      fileIds: ["f_115_fc"],
      sizeBytes: 12_000_000_000,
      quality: "4K",
      runId: "run_movie",
      recordedAt: "2026-11-20T00:01:00.000Z",
    },
  ]);
  await repo.upsertLocalSubtitle({
    id: "lsub_fc_chi",
    accountId: DEFAULT_ACCOUNT_ID,
    tmdbId: 550,
    mediaType: "movie",
    seasonNumber: 0,
    episodeCode: "MOVIE",
    fileName: "Fight.Club.chs.srt",
    storageKey: "movie/chi.srt",
    ext: "srt",
    codec: "subrip",
    language: "chi",
    title: "简体中文",
    isForced: false,
    isHearingImpaired: false,
    sizeBytes: 20,
    sha256: "x".repeat(64),
    source: "assrt",
    createdAt: "2026-11-20T00:02:00.000Z",
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  state.isOwner = true;
  state.accountId = DEFAULT_ACCOUNT_ID;
  state.headers = new Headers({ host: "192.168.1.10:3300" });
  const dir = await mkdtemp(path.join(os.tmpdir(), "mediary-strm-action-"));
  tmpDirs.push(dir);
  await mkdir(path.join(dir, "subtitles", "movie"), { recursive: true });
  await writeFile(path.join(dir, "subtitles", "movie", "chi.srt"), "1\n00:00:01,000 --> 00:00:02,000\nhello\n", "utf8");
  vi.stubEnv("MEDIA_TRACK_DATA_DIR", dir);
  vi.stubEnv("MEDIA_TRACK_STRM_DIR", "");
  vi.stubEnv("MEDIA_TRACK_PUBLIC_BASE_URL", "");
  await seedRepo();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("exportStrmAction", () => {
  it("rejects non-owners without writing anything", async () => {
    state.isOwner = false;
    const res = await exportStrmAction();
    expect(res.ok).toBe(false);
    expect(res.message).toContain("只有站主");
    expect(res.summary).toBeUndefined();
  });

  it("writes STRM + subtitle to <MEDIA_TRACK_DATA_DIR>/strm and returns a summary", async () => {
    const res = await exportStrmAction();
    expect(res.ok).toBe(true);
    expect(res.summary).toMatchObject({
      strmCount: 1,
      subtitleCount: 1,
      skippedCount: 0,
      baseUrl: "http://192.168.1.10:3300",
    });
    const outputDir = res.summary!.outputDir;
    expect(outputDir).toBe(path.resolve(process.env.MEDIA_TRACK_DATA_DIR!, "strm"));

    const token = await repo.getAccountSetting(DEFAULT_ACCOUNT_ID, "strm_access_token");
    expect(token).toMatch(/^[0-9a-f]{48}$/);
    const strmPath = path.join(outputDir, "Movies/Fight Club (1999)/Fight Club (1999).strm");
    expect(await readFile(strmPath, "utf8")).toBe(
      `http://192.168.1.10:3300/api/strm/stream/cs_115/f_115_fc?token=${token}\n`,
    );
    expect(await readFile(path.join(outputDir, "Movies/Fight Club (1999)/Fight Club (1999).chi.srt"), "utf8")).toContain(
      "hello",
    );
    // The exported URL's token resolves back to the exporting account.
    expect(await resolveAccountIdByStrmToken(repo, token)).toBe(DEFAULT_ACCOUNT_ID);
  });

  it("uses MEDIA_TRACK_PUBLIC_BASE_URL when configured (NAS-reachable origin wins over Host)", async () => {
    vi.stubEnv("MEDIA_TRACK_PUBLIC_BASE_URL", "https://media.example.com/");
    const res = await exportStrmAction();
    expect(res.ok).toBe(true);
    expect(res.summary?.baseUrl).toBe("https://media.example.com");
    const strm = await readFile(
      path.join(res.summary!.outputDir, "Movies/Fight Club (1999)/Fight Club (1999).strm"),
      "utf8",
    );
    expect(strm.startsWith("https://media.example.com/api/strm/stream/cs_115/f_115_fc?token=")).toBe(true);
  });

  it("honours MEDIA_TRACK_STRM_DIR as the container-side output directory override", async () => {
    const customDir = path.join(tmpDirs[0]!, "custom-strm");
    vi.stubEnv("MEDIA_TRACK_STRM_DIR", customDir);
    const res = await exportStrmAction();
    expect(res.ok).toBe(true);
    expect(res.summary?.outputDir).toBe(path.resolve(customDir));
    expect(await readFile(path.join(customDir, "Movies/Fight Club (1999)/Fight Club (1999).strm"), "utf8")).toContain(
      "/api/strm/stream/cs_115/f_115_fc?token=",
    );
  });
});

describe("regenerateStrmTokenAction", () => {
  it("rotates the token for the owner and invalidates the previous one", async () => {
    const first = await exportStrmAction();
    expect(first.ok).toBe(true);
    const oldToken = await repo.getAccountSetting(DEFAULT_ACCOUNT_ID, "strm_access_token");

    const rotated = await regenerateStrmTokenAction();
    expect(rotated.ok).toBe(true);
    expect(rotated.token).toMatch(/^[0-9a-f]{48}$/);
    expect(rotated.token).not.toBe(oldToken);
    expect(await resolveAccountIdByStrmToken(repo, oldToken)).toBeNull();
    expect(await resolveAccountIdByStrmToken(repo, rotated.token!)).toBe(DEFAULT_ACCOUNT_ID);
  });

  it("refuses non-owners and leaves the token untouched", async () => {
    const first = await exportStrmAction();
    expect(first.ok).toBe(true);
    const before = await repo.getAccountSetting(DEFAULT_ACCOUNT_ID, "strm_access_token");
    state.isOwner = false;
    const res = await regenerateStrmTokenAction();
    expect(res.ok).toBe(false);
    expect(await repo.getAccountSetting(DEFAULT_ACCOUNT_ID, "strm_access_token")).toBe(before);
  });
});
