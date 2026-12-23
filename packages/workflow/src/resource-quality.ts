/**
 * Deterministic, dependency-free quality scoring for release titles.
 *
 * This module only *ranks* candidates — it never filters. A low-quality release
 * may be the only one covering a missing episode/season, so coverage decisions
 * stay with the agent; the sort merely puts the best-looking releases first.
 *
 * Score design (higher is better; only relative order is meaningful):
 *
 *   Tier (resolution / source family) — a strict ladder, so bonuses can never
 *   promote a lower tier over a clean higher one:
 *     4k      4K | 2160p | UHD | REMUX          +220
 *     1080p   1080p/1080i | BluRay | WEB-DL    +120
 *     720p    720p                              +60
 *     unknown unlabelled                        +0
 *     low     480p/360p/… | SD | 标清/低清      -80
 *   "BluRay"/"WEB-DL"/"WEBRip" without a resolution token count as 1080p-class;
 *   REMUX is treated as top-tier source quality even without a 4K token. An
 *   explicit low-resolution token still wins over the BluRay/WEB-DL implication
 *   (e.g. "480p BluRay" is low tier).
 *
 *   Source bonus (highest applicable only): REMUX +30, BluRay +15, WEB-DL +8,
 *   WEBRip +4, HDTV +2.                          (non-REMUX max source +15)
 *   HDR / HLG                                          +10
 *   Dolby (Vision / Atmos / 杜比 / standalone DV)      +10
 *   Chinese subtitles (中字/中英双字/双语/CHS-ENG…)     +20
 *
 *   Penalties (stackable):
 *     ISO / BDMV / BDISO / 蓝光原盘 / 原盘(without REMUX)  -360
 *     枪版 / 抢先版 / CAM / HDCAM / TC / HDTC / …           -400
 *
 * The gaps are deliberate: the best non-REMUX 1080p (120+15+10+10+20 = 175)
 * still ranks below the plainest 4K (220), the best 720p (60+15+10+10+20 = 115)
 * below the plainest 1080p (120), and the best unlabelled title (HDTV + 2 +
 * 10 + 10 + 20 = 42) below a plain 720p (60). The best disc image (4K BluRay +
 * HDR + Dolby + subs - 360 = -85) ranks below a clean 480p (-80), and cam
 * copies sit at the very bottom. Same score => same rank (callers keep order).
 */

export type ResourceQualityTier = "4k" | "1080p" | "720p" | "low" | "unknown";

export interface ResourceQualityScore {
  /** Higher is better. Only the relative order is meaningful. */
  score: number;
  /** Quality tier (resolution/source family). REMUX counts as top tier even
   *  without a 4K token; BluRay/WEB-DL without a resolution count as 1080p-class. */
  tier: ResourceQualityTier;
  hasChineseSubtitles: boolean;
  hasHdr: boolean;
  hasDolby: boolean;
  isCam: boolean;
  isDiscImage: boolean;
  /** Matched signals in deterministic order (for logs, hints, and tests). */
  signals: string[];
}

export const RESOURCE_QUALITY_WEIGHTS = {
  tier: {
    "4k": 220,
    "1080p": 120,
    "720p": 60,
    unknown: 0,
    low: -80,
  } satisfies Record<ResourceQualityTier, number>,
  source: {
    remux: 30,
    bluray: 15,
    webdl: 8,
    webrip: 4,
    hdtv: 2,
  },
  hdr: 10,
  dolby: 10,
  chineseSubtitles: 20,
  cam: -400,
  discImage: -360,
} as const;

const START = "(?:^|[^A-Z0-9])";
const END = "(?=$|[^A-Z0-9])";

// Resolution. Numeric resolution tokens are allowed to touch a preceding label
// ("BD1080P"); alphabetic ones need a token boundary so words can't match.
const RESOLUTION_4K_RE = new RegExp(`${START}(?:4K|UHD|3840X2160)${END}|2160P?${END}`);
const RESOLUTION_1080_RE = new RegExp(`1080P|1080I|${START}(?:FHD|FULLHD|FULL-HD|全高清)${END}`);
const RESOLUTION_720_RE = /720P/;
const LOW_RESOLUTION_RE = new RegExp(
  `(?:480P|360P|240P|144P)${END}|${START}(?:LOWRES|SD|标清|低清)${END}`,
);

// Source family. "REMUX" also matches "BDRemux"; "蓝光" is Chinese for Blu-ray.
const REMUX_RE = /REMUX/;
const BLURAY_RE = new RegExp(`${START}(?:BLU-?RAY|BDRIP|BRRIP|BD25|BD50)${END}|蓝光|藍光`);
const WEB_DL_RE = new RegExp(`WEB[\\s._-]?DL|${START}WEB${END}`);
const WEB_RIP_RE = /WEB[\s._-]?RIP/;
const HDTV_RE = /HDTV/;

// HDR: HDR10/HDR10+/HDR10Plus/HLG. "HDRip" (a rip source) must NOT count as HDR.
const HDR_RE = new RegExp(`HDR(?:10(?:\\+?|PLUS)?)?${END}|${START}HLG${END}`);
// Dolby: Vision / Atmos / 杜比, or a standalone "DV" token (not DVDRip).
const DOLBY_RE = new RegExp(
  `DOLBY|杜比|ATMOS${END}|DOVI${END}|${START}DV${END}`,
);

// Chinese subtitles: explicit markers only. "中英" needs a subtitle-ish suffix so
// a title like 中英街 doesn't score as bilingual subs; "CHS"/"CHT" need a token
// boundary so e.g. EPOCHS doesn't match.
const CHINESE_SUBTITLE_RE = new RegExp(
  `中字|中文字幕|中英文字幕|内封中字|内嵌中字|外挂中字|官中|简中|簡中|繁中|简繁|簡繁|简体|繁体|簡體|繁體|` +
    `双语|雙語|双字|雙字|中英(?:双字|雙字|字幕|双语|雙語|对照|對照)|` +
    `${START}(?:CHS|CHT)(?:[-_.&+]?(?:ENG|EN))?${END}`,
);

// Cam / telesync family. Standalone "TS" is intentionally absent (too ambiguous);
// explicit "TS版"/"HDTS"/"TELESYNC" still match. "CAM" needs a token boundary.
const CAM_RE = new RegExp(
  `枪版|槍版|抢先版|搶先版|抢鲜版|搶鮮版|${START}(?:(?:HD|HQ)?CAM(?:RIP)?|TC|HDTC|TELECINE|TELESYNC|HDTS|DVDSCR|SCREENER|SCR|TS版)${END}`,
);

// Disc images. ISO/BDMV/BDISO are hard signals; "原盘" is treated as a disc image
// only when the title isn't a REMUX (原盘REMUX is a playable remux, not a folder).
const HARD_DISC_IMAGE_RE = new RegExp(`BD-?MV|BDISO|${START}ISO${END}`);
const SOFT_DISC_IMAGE_RE = /蓝光原盘|藍光原盤|原盘|原盤/;

/** Score one release title. Pure and deterministic; never throws on unknown input. */
export function scoreResourceTitle(title: string | null | undefined): ResourceQualityScore {
  const text = typeof title === "string" ? title.normalize("NFKC").toUpperCase() : "";

  const explicit4k = RESOLUTION_4K_RE.test(text);
  const explicit1080 = RESOLUTION_1080_RE.test(text);
  const explicit720 = RESOLUTION_720_RE.test(text);
  const explicitLow = LOW_RESOLUTION_RE.test(text);

  const hasRemux = REMUX_RE.test(text);
  const hasBluray = BLURAY_RE.test(text);
  const hasWebDl = WEB_DL_RE.test(text);
  const hasWebRip = WEB_RIP_RE.test(text);
  const hasHdtv = HDTV_RE.test(text);

  let tier: ResourceQualityTier;
  if (explicit4k || hasRemux) {
    tier = "4k";
  } else if (explicit1080) {
    tier = "1080p";
  } else if (explicit720) {
    tier = "720p";
  } else if (explicitLow) {
    tier = "low";
  } else if (hasBluray || hasWebDl || hasWebRip) {
    // Release names commonly omit "1080p" for BluRay/WEB-DL; treat them as
    // 1080p-class so they still outrank 720p and unlabelled titles.
    tier = "1080p";
  } else {
    tier = "unknown";
  }

  const sourceCandidates: Array<{ key: string; present: boolean; bonus: number }> = [
    { key: "remux", present: hasRemux, bonus: RESOURCE_QUALITY_WEIGHTS.source.remux },
    { key: "bluray", present: hasBluray, bonus: RESOURCE_QUALITY_WEIGHTS.source.bluray },
    { key: "webdl", present: hasWebDl, bonus: RESOURCE_QUALITY_WEIGHTS.source.webdl },
    { key: "webrip", present: hasWebRip, bonus: RESOURCE_QUALITY_WEIGHTS.source.webrip },
    { key: "hdtv", present: hasHdtv, bonus: RESOURCE_QUALITY_WEIGHTS.source.hdtv },
  ];
  let sourceKey: string | null = null;
  let sourceBonus = 0;
  for (const candidate of sourceCandidates) {
    if (candidate.present && candidate.bonus > sourceBonus) {
      sourceKey = candidate.key;
      sourceBonus = candidate.bonus;
    }
  }

  const hasHdr = HDR_RE.test(text);
  const hasDolby = DOLBY_RE.test(text);
  const hasChineseSubtitles = CHINESE_SUBTITLE_RE.test(text);
  const isCam = CAM_RE.test(text);
  const isDiscImage = HARD_DISC_IMAGE_RE.test(text) || (SOFT_DISC_IMAGE_RE.test(text) && !hasRemux);

  const signals: string[] = [`tier:${tier}`];
  if (sourceKey !== null) signals.push(`source:${sourceKey}`);
  let score = RESOURCE_QUALITY_WEIGHTS.tier[tier] + sourceBonus;
  if (hasHdr) {
    score += RESOURCE_QUALITY_WEIGHTS.hdr;
    signals.push("hdr");
  }
  if (hasDolby) {
    score += RESOURCE_QUALITY_WEIGHTS.dolby;
    signals.push("dolby");
  }
  if (hasChineseSubtitles) {
    score += RESOURCE_QUALITY_WEIGHTS.chineseSubtitles;
    signals.push("zh-subs");
  }
  if (isDiscImage) {
    score += RESOURCE_QUALITY_WEIGHTS.discImage;
    signals.push("disc-image");
  }
  if (isCam) {
    score += RESOURCE_QUALITY_WEIGHTS.cam;
    signals.push("cam");
  }

  return {
    score,
    tier,
    hasChineseSubtitles,
    hasHdr,
    hasDolby,
    isCam,
    isDiscImage,
    signals,
  };
}

/**
 * Comparator for `Array.prototype.sort`: higher quality first, equal scores tie.
 * Use `rankByResourceQuality` for a stable, non-mutating sort.
 */
export function compareResourceQuality(aTitle: string | null | undefined, bTitle: string | null | undefined): number {
  return scoreResourceTitle(bTitle).score - scoreResourceTitle(aTitle).score;
}

/**
 * Rank items carrying a `title` by quality, descending. Returns a new array and
 * keeps every item; equal scores preserve the input order (explicit index
 * tie-break, independent of engine sort stability). The input is not mutated.
 */
export function rankByResourceQuality<T extends { title: string }>(items: readonly T[]): T[] {
  return items
    .map((item, originalIndex) => ({
      item,
      originalIndex,
      score: scoreResourceTitle(item.title).score,
    }))
    .sort((a, b) => b.score - a.score || a.originalIndex - b.originalIndex)
    .map((entry) => entry.item);
}
