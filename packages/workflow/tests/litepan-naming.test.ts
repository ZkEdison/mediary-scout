import { describe, expect, it } from "vitest";
import {
  buildLitePanFolderName,
  buildLitePanStrmRelativePath,
  buildLitePanSubtitleFileName,
  buildLitePanVideoFileName,
  detectSubtitleLanguage,
  parseLitePanMediaTags,
} from "../src/litepan-naming.js";

describe("LitePan naming", () => {
  it("builds folder names with year and tmdb id", () => {
    expect(
      buildLitePanFolderName({ title: "新进职员姜会长", year: 2026, tmdbId: 299365, mediaType: "tv" }),
    ).toBe("新进职员姜会长 (2026) {tmdb-299365}");
    expect(
      buildLitePanFolderName({ title: "小猪佩奇", originalTitle: "Peppa Pig", year: 2004, tmdbId: 12225, mediaType: "anime" }),
    ).toBe("小猪佩奇 - Peppa Pig (2004) {tmdb-12225}");
  });

  it("builds TV video names in LitePan order", () => {
    expect(
      buildLitePanVideoFileName({
        title: "新进职员姜会长",
        year: 2026,
        tmdbId: 299365,
        mediaType: "tv",
        seasonNumber: 1,
        episodeNumber: 5,
        originalFileName: "新进职员姜会长.2026.S01E05.第5集.1080p.Viu.WEB-DL.SDR.H.264-XH.mkv",
      }),
    ).toBe("新进职员姜会长 (2026) {tmdb-299365} S01E05 [1080p H264].mkv");
    expect(
      buildLitePanVideoFileName({
        title: "新聊斋",
        year: 2026,
        tmdbId: 284200,
        mediaType: "tv",
        seasonNumber: 1,
        episodeNumber: 1,
        originalFileName: "S01E01.2026.2160p.WEB-DL.DV.H.265.10bit.DDP5.1.mkv",
      }),
    ).toBe("新聊斋 (2026) {tmdb-284200} S01E01 [2160p H265 DDP5.1 6ch].mkv");
  });

  it("builds movie names with bilingual title and no episode code", () => {
    expect(
      buildLitePanVideoFileName({
        title: "爱乐之城",
        originalTitle: "La La Land",
        year: 2016,
        tmdbId: 313369,
        mediaType: "movie",
        originalFileName: "La.La.Land.2016.1080p.BluRay.H264.AAC.mkv",
      }),
    ).toBe("爱乐之城 - La La Land (2016) {tmdb-313369} [1080p H264 AAC].mkv");
  });

  it("parses tags in LitePan order and language suffixes", () => {
    expect(parseLitePanMediaTags("Show.2023.2160p.HEVC.DDP5.1.60fps.mkv")).toEqual([
      "2160p",
      "H265",
      "DDP5.1",
      "6ch",
      "60fps",
    ]);
    expect(detectSubtitleLanguage("Show.Cht.srt")).toBe("zh-Hant");
    expect(detectSubtitleLanguage("Show.chs.ass")).toBe("zh-Hans");
    expect(detectSubtitleLanguage("Show.Eng.srt")).toBe("eng");
    expect(detectSubtitleLanguage("Show.Jpn.srt")).toBe("jpn");
    expect(
      buildLitePanSubtitleFileName(
        "新进职员姜会长 (2026) {tmdb-299365} S01E05 [1080p H264].mkv",
        "zh-Hans",
        "srt",
      ),
    ).toBe("新进职员姜会长 (2026) {tmdb-299365} S01E05 [1080p H264].zh-Hans.srt");
  });

  it("builds STRM paths that mirror the folder and episode naming", () => {
    expect(
      buildLitePanStrmRelativePath({
        title: "新进职员姜会长",
        year: 2026,
        tmdbId: 299365,
        mediaType: "tv",
        seasonNumber: 1,
        episodeNumber: 5,
      }),
    ).toBe("TV/新进职员姜会长 (2026) {tmdb-299365}/Season 01/新进职员姜会长 (2026) {tmdb-299365} S01E05.strm");
  });
});
