import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ACCOUNT_ID,
  InMemoryWorkflowRepository,
  STRM_ACCESS_TOKEN_SETTING_KEY,
  STRM_MANIFEST_FILE,
  allocateStrmSubtitleRelativePaths,
  assertSafeStrmOutputDir,
  assertSafeStrmRelativePath,
  buildStrmFileContent,
  buildStrmRelativePath,
  buildStrmStreamUrl,
  constantTimeTokenEquals,
  ensureStrmAccessToken,
  generateStrmAccessToken,
  pickBestStrmCandidate,
  rankStrmCandidates,
  regenerateStrmAccessToken,
  resolveAccountIdByStrmToken,
  resolveStrmOutputDir,
  sanitizeStrmPathSegment,
  writeStrmExport,
  type StrmCandidate,
  type StrmExportEntry,
} from "../src/index.js";

const tmpDirs: string[] = [];

async function makeTempDir(prefix = "mediary-strm-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("resolveStrmOutputDir", () => {
  it("prefers MEDIA_TRACK_STRM_DIR", () => {
    const dir = resolveStrmOutputDir({
      MEDIA_TRACK_STRM_DIR: "/media/strm",
      MEDIA_TRACK_DATA_DIR: "/data",
    });
    expect(dir).toBe(path.resolve("/media/strm"));
  });

  it("defaults to <MEDIA_TRACK_DATA_DIR>/strm", () => {
    const dir = resolveStrmOutputDir({ MEDIA_TRACK_DATA_DIR: "/data/mediary" });
    expect(dir).toBe(path.resolve("/data/mediary", "strm"));
  });

  it("falls back to <cwd>/.mediary-data/strm", () => {
    const dir = resolveStrmOutputDir({});
    expect(dir).toBe(path.resolve(process.cwd(), ".mediary-data", "strm"));
  });
});

describe("sanitizeStrmPathSegment", () => {
  it("strips characters illegal on Windows/POSIX and collapses whitespace", () => {
    expect(sanitizeStrmPathSegment('  A:B/C\\D*E?F"G<H>I|J  ')).toBe("A B C D E F G H I J");
  });

  it("defuses traversal and leading/trailing dots", () => {
    expect(sanitizeStrmPathSegment("../../etc/passwd")).toBe("etc passwd");
    expect(sanitizeStrmPathSegment("..")).toBe("Untitled");
    expect(sanitizeStrmPathSegment(" . . ")).toBe("Untitled");
  });

  it("suffixes Windows reserved device names", () => {
    expect(sanitizeStrmPathSegment("CON")).toBe("CON_");
    expect(sanitizeStrmPathSegment("nul")).toBe("nul_");
    expect(sanitizeStrmPathSegment("COM1")).toBe("COM1_");
  });

  it("keeps CJK characters and falls back when empty", () => {
    expect(sanitizeStrmPathSegment("三体：黑暗森林")).toBe("三体：黑暗森林");
    expect(sanitizeStrmPathSegment("   ")).toBe("Untitled");
    expect(sanitizeStrmPathSegment("", "Fallback")).toBe("Fallback");
  });

  it("caps very long names", () => {
    expect(sanitizeStrmPathSegment("a".repeat(300)).length).toBeLessThanOrEqual(120);
  });
});

describe("buildStrmRelativePath", () => {
  it("builds a movie path: Movies/<Title (Year)>/<Title (Year)>.strm", () => {
    expect(
      buildStrmRelativePath({ mediaType: "movie", title: "Dune", year: 2021, episodeCode: "S01E01" }),
    ).toBe("Movies/Dune (2021)/Dune (2021).strm");
  });

  it("builds TV and Anime episode paths", () => {
    expect(
      buildStrmRelativePath({ mediaType: "tv", title: "Breaking Bad", year: 2008, episodeCode: "S01E01" }),
    ).toBe("TV/Breaking Bad (2008)/Season 01/Breaking Bad S01E01.strm");
    expect(
      buildStrmRelativePath({ mediaType: "anime", title: "Frieren", year: 2023, episodeCode: "S02E12" }),
    ).toBe("Anime/Frieren (2023)/Season 02/Frieren S02E12.strm");
  });

  it("pads multi-digit seasons/episodes and tolerates lowercase codes", () => {
    expect(
      buildStrmRelativePath({ mediaType: "tv", title: "Show", year: 2024, episodeCode: "s12e103" }),
    ).toBe("TV/Show (2024)/Season 12/Show S12E103.strm");
  });

  it("falls back to explicit season/episode numbers when the code is missing", () => {
    expect(
      buildStrmRelativePath({ mediaType: "tv", title: "Show", year: 2024, seasonNumber: 3, episodeNumber: 7 }),
    ).toBe("TV/Show (2024)/Season 03/Show S03E07.strm");
  });

  it("returns null for TV/anime without a resolvable episode", () => {
    expect(buildStrmRelativePath({ mediaType: "tv", title: "Show", year: 2024 })).toBeNull();
    expect(buildStrmRelativePath({ mediaType: "tv", title: "Show", year: 2024, episodeCode: "MOVIE" })).toBeNull();
    expect(
      buildStrmRelativePath({ mediaType: "tv", title: "Show", year: 2024, episodeCode: "S01E00" }),
    ).toBeNull();
  });

  it("omits the year when unknown/zero and sanitizes illegal characters", () => {
    expect(buildStrmRelativePath({ mediaType: "movie", title: "A/B: C?", year: 0 })).toBe(
      "Movies/A B C/A B C.strm",
    );
  });

  it("appends a collision-breaker to the folder only", () => {
    expect(
      buildStrmRelativePath({
        mediaType: "tv",
        title: "Show",
        year: 2024,
        episodeCode: "S01E01",
        disambiguator: "42",
      }),
    ).toBe("TV/Show (2024) [tmdb-42]/Season 01/Show S01E01.strm");
  });
});

describe("allocateStrmSubtitleRelativePaths", () => {
  const strm = "TV/Show (2024)/Season 01/Show S01E01.strm";

  it("names subtitles <base>.<language>.<ext> next to the STRM", () => {
    expect(
      allocateStrmSubtitleRelativePaths(strm, [
        { language: "chi", ext: "srt" },
        { language: "eng", ext: "ass" },
      ]),
    ).toEqual([
      "TV/Show (2024)/Season 01/Show S01E01.chi.srt",
      "TV/Show (2024)/Season 01/Show S01E01.eng.ass",
    ]);
  });

  it("adds an incrementing sequence number on duplicate language+ext (case-insensitive)", () => {
    expect(
      allocateStrmSubtitleRelativePaths(strm, [
        { language: "chi", ext: "srt" },
        { language: "CHI", ext: "SRT" },
        { language: "chi", ext: "srt" },
      ]),
    ).toEqual([
      "TV/Show (2024)/Season 01/Show S01E01.chi.srt",
      "TV/Show (2024)/Season 01/Show S01E01.chi.2.srt",
      "TV/Show (2024)/Season 01/Show S01E01.chi.3.srt",
    ]);
  });

  it("falls back to und/srt for missing or unsafe metadata", () => {
    expect(allocateStrmSubtitleRelativePaths(strm, [{ language: "", ext: "" }])).toEqual([
      "TV/Show (2024)/Season 01/Show S01E01.und.srt",
    ]);
    expect(allocateStrmSubtitleRelativePaths(strm, [{ language: "../evil", ext: ".srt" }])).toEqual([
      "TV/Show (2024)/Season 01/Show S01E01.evil.srt",
    ]);
  });
});

describe("buildStrmStreamUrl / buildStrmFileContent", () => {
  it("builds the stable playback URL and strips trailing slashes from the base", () => {
    const url = buildStrmStreamUrl({
      baseUrl: "http://192.168.1.10:3300/",
      storageId: "cs_115",
      fileId: "f_115_fc",
      token: "abc123",
    });
    expect(url).toBe("http://192.168.1.10:3300/api/strm/stream/cs_115/f_115_fc?token=abc123");
    expect(buildStrmFileContent(url)).toBe(`${url}\n`);
  });

  it("URL-encodes path segments and the token", () => {
    const url = buildStrmStreamUrl({
      baseUrl: "https://nas.example.com",
      storageId: "cs/1",
      fileId: "a b?c",
      token: "t&k=1",
    });
    expect(url).toBe("https://nas.example.com/api/strm/stream/cs%2F1/a%20b%3Fc?token=t%26k%3D1");
  });

  it("normalizes a scheme-less base and rejects empty/invalid inputs", () => {
    expect(
      buildStrmStreamUrl({ baseUrl: "nas.local:3300", storageId: "s", fileId: "f", token: "t" }),
    ).toBe("http://nas.local:3300/api/strm/stream/s/f?token=t");
    expect(() =>
      buildStrmStreamUrl({ baseUrl: "ftp://nas", storageId: "s", fileId: "f", token: "t" }),
    ).toThrow(/STRM_INVALID_BASE_URL/);
    expect(() =>
      buildStrmStreamUrl({ baseUrl: "http://nas", storageId: "s", fileId: "f", token: " " }),
    ).toThrow(/STRM_INVALID_URL_INPUT/);
  });
});

describe("pickBestStrmCandidate", () => {
  const candidate = (over: Partial<StrmCandidate>): StrmCandidate => ({
    storageId: "cs_115",
    provider: "pan115",
    fileId: "f1",
    sizeBytes: 100,
    recordedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  });

  it("prefers pan115 over any larger non-115 copy", () => {
    const best = pickBestStrmCandidate([
      candidate({ storageId: "cs_qk", provider: "quark", fileId: "f_qk", sizeBytes: 99_000 }),
      candidate({ storageId: "cs_115", provider: "pan115", fileId: "f_115", sizeBytes: 1_000 }),
    ]);
    expect(best?.fileId).toBe("f_115");
  });

  it("prefers the largest file among pan115 copies", () => {
    const best = pickBestStrmCandidate([
      candidate({ fileId: "small", sizeBytes: 1_000 }),
      candidate({ fileId: "big", sizeBytes: 9_000 }),
      candidate({ fileId: "mid", sizeBytes: 5_000 }),
    ]);
    expect(best?.fileId).toBe("big");
  });

  it("prefers other direct-redirect providers over proxy-only providers", () => {
    const ranked = rankStrmCandidates([
      candidate({ storageId: "cs_qk", provider: "quark", fileId: "q", sizeBytes: 50_000 }),
      candidate({ storageId: "cs_123", provider: "pan123", fileId: "p", sizeBytes: 1_000 }),
      candidate({ storageId: "cs_gy", provider: "guangya", fileId: "g", sizeBytes: 2_000 }),
    ]);
    expect(ranked.map((c) => c.fileId)).toEqual(["g", "p", "q"]);
  });

  it("treats missing sizes as smallest and breaks ties deterministically", () => {
    const ranked = rankStrmCandidates([
      candidate({ fileId: "no-size", sizeBytes: null }),
      candidate({ fileId: "zero", sizeBytes: 0 }),
      candidate({ fileId: "tie-b", storageId: "cs_b", recordedAt: "2026-01-02T00:00:00.000Z" }),
      candidate({ fileId: "tie-a", storageId: "cs_a", recordedAt: "2026-01-02T00:00:00.000Z" }),
    ]);
    expect(ranked.map((c) => c.fileId)).toEqual(["tie-a", "tie-b", "zero", "no-size"]);
  });

  it("returns null for an empty candidate list", () => {
    expect(pickBestStrmCandidate([])).toBeNull();
  });
});

describe("access token helpers", () => {
  it("generates 48 hex chars and compares in constant time semantics", () => {
    const token = generateStrmAccessToken();
    expect(token).toMatch(/^[0-9a-f]{48}$/);
    expect(constantTimeTokenEquals(token, token)).toBe(true);
    expect(constantTimeTokenEquals(token, `${token.slice(0, -1)}0`)).toBe(false);
    expect(constantTimeTokenEquals(token, token.slice(0, 10))).toBe(false);
    expect(constantTimeTokenEquals(null, token)).toBe(false);
    expect(constantTimeTokenEquals("", "")).toBe(false);
    expect(constantTimeTokenEquals(token, undefined)).toBe(false);
  });

  it("ensures, resolves, regenerates per account and invalidates the old token", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.createAccount({
      id: "acct_a",
      username: "a",
      passwordHash: "x",
      groupId: null,
      isOwner: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    await repo.createAccount({
      id: "acct_b",
      username: "b",
      passwordHash: "x",
      groupId: null,
      isOwner: false,
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const tokenA = await ensureStrmAccessToken(repo, "acct_a");
    expect(tokenA).toMatch(/^[0-9a-f]{48}$/);
    expect(await ensureStrmAccessToken(repo, "acct_a")).toBe(tokenA);
    const tokenB = await ensureStrmAccessToken(repo, "acct_b");
    expect(tokenB).not.toBe(tokenA);

    expect(await resolveAccountIdByStrmToken(repo, tokenA)).toBe("acct_a");
    expect(await resolveAccountIdByStrmToken(repo, tokenB)).toBe("acct_b");
    expect(await resolveAccountIdByStrmToken(repo, "wrong")).toBeNull();
    expect(await resolveAccountIdByStrmToken(repo, null)).toBeNull();
    expect(await resolveAccountIdByStrmToken(repo, "")).toBeNull();

    const rotated = await regenerateStrmAccessToken(repo, "acct_a");
    expect(rotated).not.toBe(tokenA);
    expect(await resolveAccountIdByStrmToken(repo, tokenA)).toBeNull();
    expect(await resolveAccountIdByStrmToken(repo, rotated)).toBe("acct_a");
    // The other account's token is untouched.
    expect(await resolveAccountIdByStrmToken(repo, tokenB)).toBe("acct_b");
  });

  it("resolves acct_default even when the accounts table has no row (single-user / fakes)", async () => {
    const repo = new InMemoryWorkflowRepository();
    const token = await ensureStrmAccessToken(repo, DEFAULT_ACCOUNT_ID);
    expect(await resolveAccountIdByStrmToken(repo, token)).toBe(DEFAULT_ACCOUNT_ID);
    expect(await repo.getAccountSetting(DEFAULT_ACCOUNT_ID, STRM_ACCESS_TOKEN_SETTING_KEY)).toBe(token);
  });

  it("still accepts a legacy instance-global token", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.setSetting(STRM_ACCESS_TOKEN_SETTING_KEY, "legacy-global-token");
    expect(await resolveAccountIdByStrmToken(repo, "legacy-global-token")).toBe(DEFAULT_ACCOUNT_ID);
    expect(await resolveAccountIdByStrmToken(repo, "other")).toBeNull();
  });
});

describe("assertSafeStrmRelativePath / assertSafeStrmOutputDir", () => {
  it("rejects traversal, absolute, backslash and drive-letter paths", () => {
    for (const bad of [
      "",
      "../evil.strm",
      "Movies/../../evil.strm",
      "/etc/passwd",
      "C:\\Windows\\evil.strm",
      "Movies\\evil.strm",
      "Movies//evil.strm",
      "Movies/./evil.strm",
      "Movies/evil.strm/",
      "Movies/\u0000evil.strm",
    ]) {
      expect(() => assertSafeStrmRelativePath(bad)).toThrow(/STRM_INVALID_PATH/);
    }
    expect(assertSafeStrmRelativePath("Movies/Dune (2021)/Dune (2021).strm")).toBe(
      "Movies/Dune (2021)/Dune (2021).strm",
    );
  });

  it("refuses filesystem roots and the working directory", () => {
    expect(() => assertSafeStrmOutputDir(path.parse(process.cwd()).root)).toThrow(/STRM_UNSAFE_OUTPUT_DIR/);
    expect(() => assertSafeStrmOutputDir(process.cwd())).toThrow(/STRM_UNSAFE_OUTPUT_DIR/);
    const tmp = path.join(os.tmpdir(), "mediary-strm-safe-check");
    expect(assertSafeStrmOutputDir(tmp)).toBe(path.resolve(tmp));
  });
});

describe("writeStrmExport", () => {
  const entry = (over: Partial<StrmExportEntry> = {}): StrmExportEntry => ({
    relativePath: "Movies/Dune (2021)/Dune (2021).strm",
    content: "http://nas:3300/api/strm/stream/cs_115/f1?token=t\n",
    subtitles: [],
    ...over,
  });

  it("writes STRM files and sibling subtitles byte-for-byte and records a manifest", async () => {
    const root = await makeTempDir();
    const outputDir = path.join(root, "strm");
    const subtitleBytes = new Uint8Array(Buffer.from("1\n00:00:01,000 --> 00:00:02,000\n你好\n", "utf8"));
    const result = await writeStrmExport({
      outputDir,
      entries: [
        entry({
          subtitles: [
            { relativePath: "Movies/Dune (2021)/Dune (2021).chi.srt", data: subtitleBytes },
          ],
        }),
      ],
      now: new Date("2026-12-01T00:00:00.000Z"),
    });
    expect(result).toMatchObject({ strmCount: 1, subtitleCount: 1, outputDir: path.resolve(outputDir) });
    expect(await readFile(path.join(outputDir, "Movies/Dune (2021)/Dune (2021).strm"), "utf8")).toBe(
      "http://nas:3300/api/strm/stream/cs_115/f1?token=t\n",
    );
    expect(
      new Uint8Array(await readFile(path.join(outputDir, "Movies/Dune (2021)/Dune (2021).chi.srt"))),
    ).toEqual(subtitleBytes);
    const manifest = JSON.parse(await readFile(path.join(outputDir, STRM_MANIFEST_FILE), "utf8")) as {
      version: number;
      generatedAt: string;
      files: string[];
    };
    expect(manifest.version).toBe(1);
    expect(manifest.generatedAt).toBe("2026-12-01T00:00:00.000Z");
    expect(manifest.files.sort()).toEqual([
      "Movies/Dune (2021)/Dune (2021).chi.srt",
      "Movies/Dune (2021)/Dune (2021).strm",
    ]);
    // Staging directories are cleaned up.
    expect((await readdir(root)).sort()).toEqual(["strm"]);
  });

  it("removes stale generated files and empty dirs on re-export, but keeps unrelated files", async () => {
    const root = await makeTempDir();
    const outputDir = path.join(root, "strm");
    const userFile = path.join(outputDir, "my-own-notes.txt");
    const outsideFile = path.join(root, "outside.txt");

    await writeStrmExport({
      outputDir,
      entries: [
        entry(),
        entry({ relativePath: "TV/Show (2024)/Season 01/Show S01E01.strm", content: "http://nas/e1\n" }),
        entry({
          relativePath: "TV/Show (2024)/Season 01/Show S01E02.strm",
          content: "http://nas/e2\n",
          subtitles: [
            {
              relativePath: "TV/Show (2024)/Season 01/Show S01E02.chi.srt",
              data: new Uint8Array(Buffer.from("sub2")),
            },
          ],
        }),
      ],
    });
    // A file the user put into the output directory themselves must survive.
    await writeFile(userFile, "keep me", "utf8");
    await writeFile(outsideFile, "outside", "utf8");

    // Re-export with only the first two files; S01E02 + its subtitle become stale.
    const second = await writeStrmExport({
      outputDir,
      entries: [
        entry(),
        entry({ relativePath: "TV/Show (2024)/Season 01/Show S01E01.strm", content: "http://nas/e1-new\n" }),
      ],
    });
    expect(second.strmCount).toBe(2);
    expect(second.subtitleCount).toBe(0);

    const remaining: string[] = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      for (const child of await readdir(dir, { withFileTypes: true })) {
        const childRel = rel ? `${rel}/${child.name}` : child.name;
        if (child.isDirectory()) await walk(path.join(dir, child.name), childRel);
        else remaining.push(childRel);
      }
    };
    await walk(outputDir, "");
    expect(remaining.sort()).toEqual([
      STRM_MANIFEST_FILE,
      "Movies/Dune (2021)/Dune (2021).strm",
      "TV/Show (2024)/Season 01/Show S01E01.strm",
      "my-own-notes.txt",
    ]);
    expect(await readFile(userFile, "utf8")).toBe("keep me");
    expect(await readFile(outsideFile, "utf8")).toBe("outside");
    expect(await readFile(path.join(outputDir, "TV/Show (2024)/Season 01/Show S01E01.strm"), "utf8")).toBe(
      "http://nas/e1-new\n",
    );
  });

  it("an empty plan removes previously generated files but leaves unrelated ones", async () => {
    const root = await makeTempDir();
    const outputDir = path.join(root, "strm");
    await writeStrmExport({ outputDir, entries: [entry()] });
    await mkdir(path.join(outputDir, "Movies/Dune (2021)"), { recursive: true });
    await writeFile(path.join(outputDir, "Movies/Dune (2021)/poster.jpg"), "img", "utf8");

    const result = await writeStrmExport({ outputDir, entries: [] });
    expect(result).toMatchObject({ strmCount: 0, subtitleCount: 0 });
    expect((await readdir(outputDir)).sort()).toEqual([STRM_MANIFEST_FILE, "Movies"]);
    expect(await readFile(path.join(outputDir, "Movies/Dune (2021)/poster.jpg"), "utf8")).toBe("img");
  });

  it("rejects traversal / non-strm / duplicate entries before touching the output directory", async () => {
    const root = await makeTempDir();
    const outputDir = path.join(root, "strm");
    const evilTarget = path.join(root, "evil.strm");

    await expect(
      writeStrmExport({ outputDir, entries: [entry({ relativePath: "../evil.strm" })] }),
    ).rejects.toThrow(/STRM_INVALID_PATH/);
    await expect(
      writeStrmExport({
        outputDir,
        entries: [entry({ relativePath: "Movies/not-a-strm.txt" })],
      }),
    ).rejects.toThrow(/STRM_INVALID_ENTRY/);
    await expect(
      writeStrmExport({ outputDir, entries: [entry(), entry()] }),
    ).rejects.toThrow(/STRM_DUPLICATE_PATH/);
    await expect(
      writeStrmExport({
        outputDir,
        entries: [
          entry({
            subtitles: [
              { relativePath: "Movies/Dune (2021)/Dune (2021).strm", data: new Uint8Array([1]) },
            ],
          }),
        ],
      }),
    ).rejects.toThrow(/STRM_DUPLICATE_PATH/);
    // Nothing escaped, and no partial export directory was created.
    await expect(readFile(evilTarget, "utf8")).rejects.toThrow();
    await expect(readdir(outputDir)).rejects.toThrow();
  });
});
