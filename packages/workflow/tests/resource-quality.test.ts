import { describe, expect, it } from "vitest";
import {
  compareResourceQuality,
  rankByResourceQuality,
  RESOURCE_QUALITY_WEIGHTS,
  scoreResourceTitle,
} from "../src/resource-quality.js";

const score = (title: string): number => scoreResourceTitle(title).score;

describe("scoreResourceTitle — tier ladder", () => {
  it("orders 4K/2160p/UHD/REMUX > 1080p/BluRay/WEB-DL > 720p > unlabelled > low-res", () => {
    const titles = ["示例 480p", "示例", "示例 720p", "示例 1080p", "示例 2160p"];
    const scores = titles.map(score);
    for (let i = 1; i < scores.length; i += 1) {
      expect(scores[i]!).toBeGreaterThan(scores[i - 1]!);
    }
    expect(scoreResourceTitle("示例 2160p").tier).toBe("4k");
    expect(scoreResourceTitle("示例 1080p").tier).toBe("1080p");
    expect(scoreResourceTitle("示例 720p").tier).toBe("720p");
    expect(scoreResourceTitle("示例").tier).toBe("unknown");
    expect(scoreResourceTitle("示例 480p").tier).toBe("low");
  });

  it.each([
    ["示例 4K", "4k"],
    ["示例 2160p", "4k"],
    ["示例 UHD", "4k"],
    ["示例 REMUX", "4k"],
    ["示例 4K REMUX", "4k"],
    ["示例 1080p", "1080p"],
    ["示例 BluRay", "1080p"],
    ["示例 WEB-DL", "1080p"],
    ["示例 720p", "720p"],
    ["示例", "unknown"],
    ["示例 480p", "low"],
    ["示例 360p", "low"],
    ["示例 低清", "low"],
  ])("classifies %s as tier %s", (title, tier) => {
    expect(scoreResourceTitle(title).tier).toBe(tier);
  });

  it("treats REMUX as top-tier source and BluRay/WEB-DL without a resolution token as 1080p-class", () => {
    expect(score("示例 REMUX")).toBeGreaterThan(score("示例 1080p BluRay"));
    expect(score("示例 1080p REMUX")).toBeGreaterThan(score("示例 4K WEB-DL"));
    expect(score("示例 4K REMUX")).toBeGreaterThan(score("示例 4K WEB-DL"));
    expect(score("示例 4K WEB-DL")).toBeGreaterThan(score("示例 4K"));
    expect(score("示例 4K")).toBeGreaterThan(score("示例 1080p BluRay"));
    expect(score("示例 BluRay")).toBeGreaterThan(score("示例 720p BluRay"));
    expect(score("示例 WEB-DL")).toBeGreaterThan(score("示例 720p WEB-DL"));
  });

  it("ranks sources inside one tier: REMUX > BluRay > WEB-DL > WEBRip > HDTV > plain", () => {
    const ordered = [
      "示例 1080p HDTV",
      "示例 1080p WEBRip",
      "示例 1080p WEB-DL",
      "示例 1080p BluRay",
    ];
    const scores = ordered.map(score);
    for (let i = 1; i < scores.length; i += 1) {
      expect(scores[i]!).toBeGreaterThan(scores[i - 1]!);
    }
    expect(score("示例 1080p HDTV")).toBeGreaterThan(score("示例 1080p"));
  });

  it("lets an explicit low-resolution token beat the implied 1080p class of BluRay/WEB-DL", () => {
    expect(scoreResourceTitle("示例 480p BluRay").tier).toBe("low");
    expect(scoreResourceTitle("示例 720p WEB-DL").tier).toBe("720p");
    expect(score("示例 720p WEB-DL")).toBeGreaterThan(score("示例 480p BluRay"));
  });

  it("keeps every bonus from overturning a tier boundary", () => {
    // Best-in-tier with all positive bonuses still sits below the plainest next tier.
    expect(score("示例 HDTV 中字 HDR 杜比")).toBeLessThan(score("示例 720p"));
    expect(score("示例 720p BluRay HDR 杜比 中字")).toBeLessThan(score("示例 1080p"));
    expect(score("示例 1080p BluRay HDR 杜比 中字")).toBeLessThan(score("示例 4K"));
  });
});

describe("scoreResourceTitle — HDR / Dolby bonuses", () => {
  it("adds HDR for HDR / HDR10 / HDR10+ / HDR10Plus / HLG", () => {
    for (const token of ["HDR", "HDR10", "HDR10+", "HDR10Plus", "HLG"]) {
      const result = scoreResourceTitle(`示例 2160p ${token}`);
      expect(result.hasHdr, token).toBe(true);
      expect(result.score).toBe(score("示例 2160p") + RESOURCE_QUALITY_WEIGHTS.hdr);
      expect(result.signals).toContain("hdr");
    }
  });

  it("adds Dolby for Vision / Atmos / 杜比 / standalone DV", () => {
    for (const token of ["Dolby Vision", "Dolby Atmos", "杜比视界", "杜比全景声", "DV"]) {
      const result = scoreResourceTitle(`示例 2160p ${token}`);
      expect(result.hasDolby, token).toBe(true);
      expect(result.score).toBe(score("示例 2160p") + RESOURCE_QUALITY_WEIGHTS.dolby);
      expect(result.signals).toContain("dolby");
    }
  });

  it("stacks HDR and Dolby, but does not let HDRip/DVDRip masquerade as HDR/Dolby", () => {
    expect(score("示例 2160p HDR10 杜比视界")).toBe(
      score("示例 2160p") + RESOURCE_QUALITY_WEIGHTS.hdr + RESOURCE_QUALITY_WEIGHTS.dolby,
    );
    expect(scoreResourceTitle("示例 1080p HDRip").hasHdr).toBe(false);
    expect(scoreResourceTitle("示例 1080p DVDRip").hasDolby).toBe(false);
  });
});

describe("scoreResourceTitle — Chinese subtitles bonus", () => {
  it.each([
    "示例 1080p 中字",
    "示例 1080p 中文字幕",
    "示例 1080p 中英文字幕",
    "示例 1080p 中英双字",
    "示例 1080p 中英字幕",
    "示例 1080p 双语",
    "示例 1080p 内封中字",
    "示例 1080p 简繁中字",
    "示例 1080p 简中",
    "示例 1080p 简体",
    "示例 1080p CHS-ENG",
    "示例 1080p CHS&ENG",
    "示例 1080p CHT",
  ])("detects Chinese subtitles in %s", (title) => {
    const result = scoreResourceTitle(title);
    expect(result.hasChineseSubtitles).toBe(true);
    expect(result.score).toBe(score("示例 1080p") + RESOURCE_QUALITY_WEIGHTS.chineseSubtitles);
    expect(result.signals).toContain("zh-subs");
  });

  it("counts the subtitle bonus only once no matter how many markers appear", () => {
    expect(score("示例 1080p 中字 双语 简繁 CHS-ENG")).toBe(score("示例 1080p 中字"));
  });

  it("does not flag titles that merely contain the Latin letters CHS or the word 中英", () => {
    expect(scoreResourceTitle("EPOCHS 1080p").hasChineseSubtitles).toBe(false);
    expect(scoreResourceTitle("中英街 1080p").hasChineseSubtitles).toBe(false);
  });
});

describe("scoreResourceTitle — cam and disc-image penalties", () => {
  const camTitles = [
    "示例 4K HDR 中字 枪版",
    "示例 4K HDR 中字 HDCAM",
    "示例 4K HDR 中字 HDCAMRIP",
    "示例 4K HDR 中字 TC",
    "示例 4K HDR 中字 TC版",
    "示例 4K HDR 中字 HDTC",
    "示例 4K HDR 中字 抢先版",
  ];

  it.each(camTitles)("flags cam copy: %s", (title) => {
    const result = scoreResourceTitle(title);
    expect(result.isCam).toBe(true);
    expect(result.signals).toContain("cam");
    expect(result.score).toBe(
      score("示例 4K HDR 中字") + RESOURCE_QUALITY_WEIGHTS.cam,
    );
  });

  it("ranks every cam copy — even 4K HDR with subtitles — below a clean 480p release", () => {
    for (const title of camTitles) {
      expect(score(title), title).toBeLessThan(score("示例 480p"));
    }
  });

  it("does not misread TC inside ordinary words as a cam copy", () => {
    expect(scoreResourceTitle("Detective 1080p").isCam).toBe(false);
    expect(scoreResourceTitle("The Kitchen 1080p").isCam).toBe(false);
    expect(scoreResourceTitle("示例 1080p 中字").isCam).toBe(false);
  });

  const discTitles = [
    "示例 4K HDR 杜比 中字 ISO",
    "示例 4K BluRay HDR 杜比 中字 ISO",
    "示例 4K HDR 杜比 中字 BDMV",
    "示例 4K HDR 杜比 中字 BluRay.iso",
    "示例 4K HDR 杜比 中字 蓝光原盘",
    "示例 4K HDR 杜比 中字 原盘",
  ];

  it.each(discTitles)("flags disc image: %s", (title) => {
    const result = scoreResourceTitle(title);
    expect(result.isDiscImage).toBe(true);
    expect(result.signals).toContain("disc-image");
  });

  it("ranks disc images below clean low-resolution playable files", () => {
    for (const title of discTitles) {
      expect(score(title), title).toBeLessThan(score("示例 480p"));
    }
  });

  it("does not penalise a remux that mentions 原盘, and does not flag Isolation as ISO", () => {
    const remux = scoreResourceTitle("示例 4K 原盘REMUX HDR 中字");
    expect(remux.isDiscImage).toBe(false);
    expect(remux.tier).toBe("4k");
    expect(scoreResourceTitle("示例 1080p Isolation").isDiscImage).toBe(false);
  });

  it("keeps cam copies below disc images when both penalties apply", () => {
    expect(score("示例 4K HDCAM ISO")).toBeLessThan(score("示例 4K ISO"));
  });
});

describe("rankByResourceQuality", () => {
  it("sorts descending, keeps every item, preserves tie order, and does not mutate the input", () => {
    const input = [
      { id: "a", title: "示例" },
      { id: "b", title: "示例 1080p" },
      { id: "c", title: "示例 1080p" },
      { id: "d", title: "示例 4K REMUX" },
      { id: "e", title: "示例 720p" },
      { id: "f", title: "示例 4K 枪版" },
      { id: "g", title: "示例 1080p 中字" },
    ];
    const snapshot = input.map((item) => ({ ...item }));

    const ranked = rankByResourceQuality(input);

    expect(ranked.map((item) => item.id)).toEqual(["d", "g", "b", "c", "e", "a", "f"]);
    expect(ranked).toHaveLength(input.length);
    expect(ranked).not.toBe(input);
    // Input untouched, original objects kept (no cloning/filtering).
    expect(input).toEqual(snapshot);
    expect(ranked.find((item) => item.id === "b")).toBe(input[1]);
  });

  it("handles empty and single-item input", () => {
    expect(rankByResourceQuality([])).toEqual([]);
    const one = [{ title: "示例 720p" }];
    expect(rankByResourceQuality(one)).toEqual(one);
  });
});

describe("compareResourceQuality / scoreResourceTitle edge cases", () => {
  it("returns a descending comparator: negative means a ranks before b", () => {
    expect(compareResourceQuality("示例 4K", "示例 1080p")).toBeLessThan(0);
    expect(compareResourceQuality("示例 1080p", "示例 4K")).toBeGreaterThan(0);
    expect(compareResourceQuality("示例 1080p", "Demo 1080p")).toBe(0);
  });

  it("is deterministic and normalises full-width characters (４Ｋ → 4K)", () => {
    expect(scoreResourceTitle("示例 ４Ｋ 中字")).toEqual(scoreResourceTitle("示例 4K 中字"));
    expect(scoreResourceTitle("示例 1080p").tier).toBe("1080p");
    expect(scoreResourceTitle("示例 1080p")).toEqual(scoreResourceTitle("示例 1080p"));
  });

  it("scores empty / missing titles as a neutral unknown without throwing", () => {
    for (const title of ["", "   ", null, undefined]) {
      const result = scoreResourceTitle(title);
      expect(result).toEqual({
        score: 0,
        tier: "unknown",
        hasChineseSubtitles: false,
        hasHdr: false,
        hasDolby: false,
        isCam: false,
        isDiscImage: false,
        signals: ["tier:unknown"],
      });
    }
  });
});
