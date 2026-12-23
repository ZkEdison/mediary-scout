/**
 * 多平台热榜：TMDB + 爱奇艺 / 优酷 / 腾讯视频 / Netflix。
 *
 * 这个模块只跑在服务端（Server Component 调用）。结构分三层：
 *  1. 纯解析函数（parseIqiyiHotList / parseTencentHotList / parseYoukuSearchData /
 *     parseNetflixGraphql / parseNetflixTable）——不发请求，fixtures 可单测；
 *  2. 抓取函数（fetchXxxRanking）——全部带 AbortSignal.timeout，任何 HTTP/解析/空结果
 *     都抛错，由上层统一降级；放在 `"use cache"` 作用域里，用 cacheLife 控制
 *     30 分钟后台刷新（Next 16 开启 cacheComponents 后，fetch 的 next.revalidate
 *     不再生效，缓存生命周期改由 `"use cache"` + `cacheLife` 声明）；
 *  3. 编排（resolvePlatformRanking）——平台失败/为空/不支持该分类时回退 TMDB，
 *     返回带 degraded + notice 的视图；永不向页面抛错。
 *
 * 卡片点击仍走 `?q=<title>` 搜索流程，所以 title 必须是「适合搜索的词」：
 * 优酷用 keyword（不是缩略 title），腾讯用 Query，Netflix 剧集用 parentShow.title
 * （去掉 ": Season 1" 之类后缀）。
 */
import { createHash } from "node:crypto";
import { cacheLife } from "next/cache";
import { getTrending, type TrendingCard, type TrendingKind } from "./trending";
import { tmdbImageUrl } from "./tmdb-image-url";

export type RankPlatform = "tmdb" | "iqiyi" | "youku" | "tencent" | "netflix";

export const RANK_PLATFORM_ORDER: readonly RankPlatform[] = [
  "tmdb",
  "iqiyi",
  "youku",
  "tencent",
  "netflix",
];

export const KIND_LABELS: Record<TrendingKind, string> = {
  movie: "电影",
  tv: "剧集",
  anime: "动漫",
};

export interface RankPlatformMeta {
  /** 平台短名，用于按钮和降级提示。 */
  label: string;
  /** 来源说明（标题右侧那行小字）。 */
  sourceNote: string;
  /** 平台原生支持的分类；不支持时直接降级 TMDB（Netflix 没有动漫榜）。 */
  kinds: readonly TrendingKind[];
}

export const RANK_PLATFORM_META: Record<RankPlatform, RankPlatformMeta> = {
  tmdb: {
    label: "TMDB",
    sourceNote: "来自 TMDB 每周趋势 · 每日更新",
    kinds: ["movie", "tv", "anime"],
  },
  iqiyi: {
    label: "爱奇艺",
    sourceNote: "来自爱奇艺热搜榜 · 约 30 分钟更新",
    kinds: ["movie", "tv", "anime"],
  },
  youku: {
    label: "优酷",
    sourceNote: "来自优酷热搜榜 · 约 30 分钟更新",
    kinds: ["movie", "tv", "anime"],
  },
  tencent: {
    label: "腾讯视频",
    sourceNote: "来自腾讯视频热搜榜 · 约 30 分钟更新",
    kinds: ["movie", "tv", "anime"],
  },
  netflix: {
    label: "Netflix",
    sourceNote: "来自 Netflix 全球 Top 10（英语榜）· 每周更新",
    kinds: ["movie", "tv"],
  },
};

/** 30 分钟后台刷新、1 天过期；stale 控制在 5 分钟内，避免进静态预渲染。 */
const RANKING_CACHE_LIFE = { stale: 60, revalidate: 1800, expire: 86400 } as const;
const RANKING_TIMEOUT_MS = 8_000;
const NETFLIX_TIMEOUT_MS = 12_000;
const YOUKU_TIMEOUT_MS = 12_000;

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export type PosterShape = "portrait" | "landscape";

/** 统一后的榜单条目（所有平台共用一种卡片形状）。 */
export interface RankingItem {
  /** 展示标题，同时也是 `?q=` 的搜索词。 */
  title: string;
  year: number | null;
  posterUrl: string | null;
  /** Netflix 的榜单配图是 16:9 横图，其余平台是竖版海报。 */
  posterShape: PosterShape;
  /** 从 1 开始的展示名次（去重/过滤后重排）。 */
  rank: number;
  /** 平台附带的副标题/简介，仅作为卡片 tooltip，不参与布局。 */
  note: string | null;
}

export interface RankingView {
  platform: RankPlatform;
  kind: TrendingKind;
  items: RankingItem[];
  /** true = 请求的平台不可用/为空/不支持该分类，当前展示的是 TMDB 回退结果。 */
  degraded: boolean;
  /** 降级时给用户看的一句短提示；正常为 null。 */
  notice: string | null;
  sourceLabel: string;
  sourceNote: string;
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** 从 "2026年 / 王阳 孙千" 之类的 tag 里取年份；没有就 null（不猜）。 */
function yearFromText(text: string): number | null {
  const match = /((?:19|20)\d{2})\s*年/.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  return Number.isFinite(year) ? year : null;
}

/** 平台海报只接受 http(s)；`http://` 升级为 https，其余（javascript: 等）丢弃。 */
function safeImageUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url = value.trim();
  if (!url) return null;
  if (url.startsWith("//")) url = `https:${url}`;
  else if (url.startsWith("http://")) url = `https://${url.slice("http://".length)}`;
  if (!/^https:\/\/[^\s"'<>]+$/i.test(url)) return null;
  return url;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** 解码 Netflix HTML 文本里的实体（`&#x27;` / `&amp;` / `&nbsp;` …）。 */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[body] ?? match;
  });
}

function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

/** 未知/非法的 ?rank= 一律当默认 TMDB（保持旧链接行为）。 */
export function normalizeRankPlatform(value: unknown): RankPlatform {
  return typeof value === "string" && (RANK_PLATFORM_ORDER as readonly string[]).includes(value)
    ? (value as RankPlatform)
    : "tmdb";
}

// ---------------------------------------------------------------------------
// 爱奇艺：GET mesh.if.iqiyi.com/portal/lw/search/keywords/hotList?v=...
// hotQuery: [{ title: "电视剧"|"电影"|"动漫"|..., items: [{ title, image, tag, qipuId }] }]
// ---------------------------------------------------------------------------

const IQIYI_HOT_LIST_URL =
  "https://mesh.if.iqiyi.com/portal/lw/search/keywords/hotList?v=17.041.24982";
const IQIYI_GROUP_TITLES: Record<TrendingKind, string> = {
  movie: "电影",
  tv: "电视剧",
  anime: "动漫",
};

export function parseIqiyiHotList(raw: unknown, kind: TrendingKind): RankingItem[] {
  if (!isRecord(raw) || !Array.isArray(raw.hotQuery)) return [];
  const groupTitle = IQIYI_GROUP_TITLES[kind];
  const items: RankingItem[] = [];
  const seen = new Set<string>();
  for (const group of raw.hotQuery) {
    if (!isRecord(group) || group.title !== groupTitle || !Array.isArray(group.items)) continue;
    for (const entry of group.items) {
      if (!isRecord(entry)) continue;
      const title = asTrimmedString(entry.title);
      const qipuId = asFiniteNumber(entry.qipuId) ?? 0;
      // 没有 qipuId 的是运营词/广告位，不是可检索的影视条目。
      if (!title || qipuId <= 0 || seen.has(title)) continue;
      seen.add(title);
      const tag = asTrimmedString(entry.tag);
      items.push({
        title,
        year: yearFromText(tag),
        posterUrl: safeImageUrl(entry.image),
        posterShape: "portrait",
        rank: items.length + 1,
        note: tag || null,
      });
    }
  }
  return items;
}

async function fetchIqiyiRanking(kind: TrendingKind): Promise<RankingItem[]> {
  const response = await fetch(IQIYI_HOT_LIST_URL, {
    headers: { Accept: "application/json", "User-Agent": BROWSER_UA, Referer: "https://www.iqiyi.com/" },
    signal: AbortSignal.timeout(RANKING_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`iQiyi hot list HTTP ${response.status}`);
  const items = parseIqiyiHotList((await response.json()) as unknown, kind);
  if (items.length === 0) throw new Error("iQiyi hot list empty");
  return items;
}

// ---------------------------------------------------------------------------
// 腾讯视频：GET pbaccess.video.qq.com/.../getSearchHotListHttp
// ChannelID 1=电影 2=电视剧 3=动漫；需要 Referer + 浏览器 UA。
// data.Results[].Result.ListInfo[]: { Query, SecondTitle, HzImgURL, ... }
// ---------------------------------------------------------------------------

const TENCENT_HOT_LIST_URL =
  "https://pbaccess.video.qq.com/trpc.tencentvideohotlistdata.hotlistdata.DoSearchHotListHttp/getSearchHotListHttp";
const TENCENT_REFERER = "https://v.qq.com/ranks/pages/index.html?t=hotsearch";
const TENCENT_CHANNELS: Record<TrendingKind, string> = { movie: "1", tv: "2", anime: "3" };
// The endpoint reports TotalNum≈150 per category and accepts PageSize up to that:
// ask for the WHOLE hot list in one request (50 left ~100 entries unseen).
const TENCENT_PAGE_SIZE = 150;

export function parseTencentHotList(raw: unknown, kind: TrendingKind): RankingItem[] {
  if (!isRecord(raw) || !isRecord(raw.data)) return [];
  const data = raw.data;
  const errCode = asFiniteNumber(data.ErrCode);
  if (errCode !== null && errCode !== 0) return [];
  if (!Array.isArray(data.Results)) return [];
  const results = data.Results.filter(isRecord);
  const channelId = TENCENT_CHANNELS[kind];
  let targets = results.filter((result) => String(result.ChannelID ?? "") === channelId);
  // 接口偶尔忽略 ChannelID：只有单个榜单返回时才敢当成本分类用，避免串类。
  if (targets.length === 0 && results.length === 1) targets = results;

  const items: RankingItem[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const result = isRecord(target.Result) ? target.Result : null;
    if (!result || !Array.isArray(result.ListInfo)) continue;
    for (const entry of result.ListInfo) {
      if (!isRecord(entry)) continue;
      const title = asTrimmedString(entry.Query);
      if (!title || seen.has(title)) continue;
      seen.add(title);
      const tagline = asTrimmedString(entry.SecondTitle);
      items.push({
        title,
        year: null,
        posterUrl: safeImageUrl(entry.HzImgURL),
        posterShape: "portrait",
        rank: items.length + 1,
        note: tagline || null,
      });
    }
  }
  return items;
}

async function fetchTencentRanking(kind: TrendingKind): Promise<RankingItem[]> {
  const query = new URLSearchParams({
    ChannelID: TENCENT_CHANNELS[kind],
    PageSize: String(TENCENT_PAGE_SIZE),
    PageNum: "0",
    SceneID: "2",
  });
  const response = await fetch(`${TENCENT_HOT_LIST_URL}?${query.toString()}`, {
    headers: {
      Accept: "application/json",
      "User-Agent": BROWSER_UA,
      Referer: TENCENT_REFERER,
    },
    signal: AbortSignal.timeout(RANKING_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Tencent hot list HTTP ${response.status}`);
  const items = parseTencentHotList((await response.json()) as unknown, kind);
  if (items.length === 0) throw new Error("Tencent hot list empty");
  return items;
}

// ---------------------------------------------------------------------------
// 优酷：so.youku.com 首页拿 cookie → 空 sign 调 mtop 拿 _m_h5_tk token →
// md5(token&t&appKey&data) 签名再调一次 → JSONP 里的 tabDataMap 榜单。
// ---------------------------------------------------------------------------

const YOUKU_SEARCH_APP_KEY = "23774304";
const YOUKU_DEFAULT_UTDID = "homepage_empty_cna";
const YOUKU_MTOP_BASE = "https://acs.youku.com/h5/mtop.youku.soku.yksearch/2.0/";
const YOUKU_HOME_URL = "https://so.youku.com/search/q_";
const YOUKU_TAB_TITLES: Record<TrendingKind, string> = {
  movie: "电影",
  tv: "电视剧",
  anime: "动漫",
};
const YOUKU_VIDEO_KINDS = new Set(["电影", "电视剧", "综艺", "动漫"]);

/** 优酷 mtop 签名：md5(token + "&" + t + "&" + appKey + "&" + data)。 */
export function youkuMtopSign(
  token: string,
  timestamp: string,
  data: string,
  appKey: string = YOUKU_SEARCH_APP_KEY,
): string {
  return createHash("md5").update(`${token}&${timestamp}&${appKey}&${data}`, "utf8").digest("hex");
}

/** 优酷接口返回 JSONP（`mtopjsonp...({...})`）；也容忍纯 JSON。解析失败 → null。 */
export function unwrapYoukuJsonp(body: string): unknown {
  if (typeof body !== "string") return null;
  const trimmed = body.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    // not plain JSON — fall through to JSONP unwrap
  }
  const start = trimmed.indexOf("(");
  const end = trimmed.lastIndexOf(")");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(trimmed.slice(start + 1, end)) as unknown;
  } catch {
    return null;
  }
}

/** 深度优先找响应里的某个字段（tabDataMap 埋在 data.nodes[].nodes[].data 下，层级可能变）。 */
function findJsonSection(raw: unknown, key: string, depth = 0): unknown {
  if (!raw || typeof raw !== "object" || depth > 24) return null;
  if (!Array.isArray(raw) && Object.prototype.hasOwnProperty.call(raw, key)) {
    return (raw as Record<string, unknown>)[key];
  }
  const children: unknown[] = Array.isArray(raw) ? raw : Object.values(raw);
  for (const child of children) {
    if (!child || typeof child !== "object") continue;
    const found = findJsonSection(child, key, depth + 1);
    if (found !== null && found !== undefined) return found;
  }
  return null;
}

/**
 * 从优酷 yksearch 响应里取指定 tab 的影视热词。
 * 每个条目是一个 node：node.data = { keyword, title, videoInfo, posterImage, showId,
 * searchIndexValue, ... }，子节点在 node.nodes。只有「有 showId + 搜索指数 + 影视
 * 类目」的条目才算数（过滤广告位/短剧/少儿等）。
 */
export function parseYoukuSearchData(raw: unknown, kind: TrendingKind): RankingItem[] {
  const tabDataMap = findJsonSection(raw, "tabDataMap");
  if (!isRecord(tabDataMap)) return [];
  const tab = tabDataMap[YOUKU_TAB_TITLES[kind]];
  if (!isRecord(tab)) return [];

  const items: RankingItem[] = [];
  const seen = new Set<string>();
  const walk = (node: unknown, depth: number): void => {
    if (!isRecord(node) || depth > 16) return;
    const data = isRecord(node.data) ? node.data : null;
    if (data) {
      const videoInfo = asTrimmedString(data.videoInfo);
      const videoKind = (videoInfo.split("·")[0] ?? "").trim();
      const title = asTrimmedString(data.keyword) || asTrimmedString(data.title);
      const showId = asTrimmedString(data.showId);
      const searchIndex = asTrimmedString(data.searchIndexValue);
      if (
        title &&
        showId &&
        searchIndex &&
        YOUKU_VIDEO_KINDS.has(videoKind) &&
        !seen.has(title)
      ) {
        seen.add(title);
        items.push({
          title,
          year: yearFromText(videoInfo),
          posterUrl: safeImageUrl(data.posterImage),
          posterShape: "portrait",
          rank: items.length + 1,
          note: videoInfo || null,
        });
      }
    }
    if (Array.isArray(node.nodes)) {
      for (const child of node.nodes) walk(child, depth + 1);
    }
  };
  walk(tab, 0);
  return items;
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(response: Response): void {
    const headers = response.headers as Headers & { getSetCookie?: () => string[] };
    const rawList =
      typeof headers.getSetCookie === "function"
        ? headers.getSetCookie()
        : splitSetCookieHeader(response.headers.get("set-cookie"));
    for (const raw of rawList) {
      const pair = raw.split(";", 1)[0] ?? "";
      const separator = pair.indexOf("=");
      if (separator > 0) {
        this.cookies.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
      }
    }
  }

  get(name: string): string | undefined {
    return this.cookies.get(name);
  }

  header(): string {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

/** 没有 getSetCookie 的运行时兜底：按「逗号 + 下一个 cookie 名=」切分。 */
function splitSetCookieHeader(header: string | null): string[] {
  if (!header) return [];
  return header
    .split(/,(?=\s*[A-Za-z0-9_-]+=)/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function youkuSearchPayload(utdId: string | null): string {
  return JSON.stringify({
    pg: "1",
    pz: "10",
    appScene: "default_page",
    appCaller: "youku-search-sdk",
    searchFrom: "home",
    utdId,
    ykPid: "",
  });
}

function youkuMtopUrl(timestamp: string, sign: string, data: string): string {
  const query = new URLSearchParams({
    jsv: "2.7.5",
    appKey: YOUKU_SEARCH_APP_KEY,
    t: timestamp,
    sign,
    api: "mtop.youku.soku.yksearch",
    type: "jsonp",
    v: "2.0",
    ecode: "1",
    dataType: "jsonp",
    jsonpIncPrefix: "soukuheaderSearch",
    callback: "mtopjsonpsoukuheaderSearch1",
    data,
  });
  return `${YOUKU_MTOP_BASE}?${query.toString()}`;
}

async function discardBody(response: Response): Promise<void> {
  try {
    if (response.body) await response.body.cancel();
  } catch {
    // body already consumed/closed — nothing to release
  }
}

async function fetchYoukuRanking(kind: TrendingKind): Promise<RankingItem[]> {
  // 三步共用同一个 12s 预算：任何一步超时都会让整条链路尽快失败并降级。
  const signal = AbortSignal.timeout(YOUKU_TIMEOUT_MS);
  const jar = new CookieJar();
  const mtopHeaders = () => ({
    Accept: "application/json, text/plain, */*",
    "User-Agent": BROWSER_UA,
    Referer: YOUKU_HOME_URL,
    Origin: "https://so.youku.com",
    Cookie: jar.header(),
  });

  // 1) 首页拿 cna（拿不到也没关系，用默认 utdid 仍可走通）。
  try {
    const home = await fetch(YOUKU_HOME_URL, {
      headers: {
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9",
        "User-Agent": BROWSER_UA,
      },
      redirect: "follow",
      signal,
    });
    jar.absorb(home);
    await discardBody(home);
  } catch {
    // best-effort: cna is optional
  }
  const utdId = jar.get("cna")?.trim() || YOUKU_DEFAULT_UTDID;

  // 2) 空 sign 调一次 yksearch，只为从 Set-Cookie 里拿 _m_h5_tk=<token>_<expire>。
  const boot = await fetch(youkuMtopUrl(String(Date.now()), "", youkuSearchPayload(null)), {
    headers: mtopHeaders(),
    signal,
  });
  jar.absorb(boot);
  await discardBody(boot);
  const token = (jar.get("_m_h5_tk") ?? "").split("_")[0] ?? "";
  if (!token) throw new Error("Youku mtop token missing");

  // 3) 带 utdId（必须是字符串）+ md5 签名再调一次，拿 tabDataMap。
  const data = youkuSearchPayload(utdId);
  const timestamp = String(Date.now());
  const sign = youkuMtopSign(token, timestamp, data);
  const response = await fetch(youkuMtopUrl(timestamp, sign, data), {
    headers: mtopHeaders(),
    signal,
  });
  if (!response.ok) throw new Error(`Youku search HTTP ${response.status}`);
  const payload = unwrapYoukuJsonp(await response.text());
  const ret = isRecord(payload) && Array.isArray(payload.ret) ? payload.ret : [];
  const succeeded = ret.some((entry) => typeof entry === "string" && entry.startsWith("SUCCESS"));
  if (!succeeded) throw new Error("Youku search rejected");
  const items = parseYoukuSearchData(payload, kind);
  if (items.length === 0) throw new Error("Youku hot list empty");
  return items;
}

// ---------------------------------------------------------------------------
// Netflix：GET netflix.com/tudum/top10（电影）或 /tudum/top10/tv（剧集）。
// 页面是 ~800KB 的 SSR HTML，榜单数据有两份：
//   A. <script>netflix.reactContext.models.graphql = JSON.parse('...')</script>
//      里的 PulseTop10ItemEntity（标题/年份/海报/排名/简介最全，首选）；
//   B. 渲染好的表格 <td data-uia="top10-table-row-title">（兜底，无年份）。
// 只解析、不把整页 HTML 落盘或打日志。页面默认是 Global「英语榜」。
// ---------------------------------------------------------------------------

const NETFLIX_TOP10_URLS: Record<"movie" | "tv", string> = {
  movie: "https://www.netflix.com/tudum/top10",
  tv: "https://www.netflix.com/tudum/top10/tv",
};
const NETFLIX_GRAPHQL_MARKER = "netflix.reactContext.models.graphql = JSON.parse('";
const NETFLIX_GRAPHQL_END = "');</script>";

/** 把 JS 单引号字符串字面量的内容还原成字符串（只处理转义，不执行任何代码）。 */
export function decodeJsSingleQuotedString(source: string): string {
  let out = "";
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = source[index + 1];
    if (next === undefined) break;
    index += 1;
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "v":
        out += "\v";
        break;
      case "0":
        out += "\0";
        break;
      case "x": {
        const hex = source.slice(index + 1, index + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          index += 2;
        } else {
          out += "x";
        }
        break;
      }
      case "u": {
        const hex = source.slice(index + 1, index + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          index += 4;
        } else {
          out += "u";
        }
        break;
      }
      case "\n":
        break;
      default:
        out += next;
    }
  }
  return out;
}

/** artwork.sdpArt 的 key 是 `urlsSized({"sizes":...})`，取里面第一个 url。 */
function firstImageUrlFromArt(node: unknown): string | null {
  if (!isRecord(node)) return null;
  for (const value of Object.values(node)) {
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      if (isRecord(entry)) {
        const url = safeImageUrl(entry.url);
        if (url) return url;
      }
    }
  }
  return null;
}

interface NetflixRow {
  title: string;
  rank: number;
  year: number | null;
  posterUrl: string | null;
  note: string | null;
}

function finalizeNetflixRows(rows: NetflixRow[]): RankingItem[] {
  return rows
    .sort((left, right) => left.rank - right.rank || left.title.localeCompare(right.title))
    .map((row, index) => ({
      title: row.title,
      year: row.year,
      posterUrl: row.posterUrl,
      posterShape: "landscape" as const,
      rank: index + 1,
      note: row.note,
    }));
}

/** 首选解析：内嵌 graphql state 里的 PulseTop10ItemEntity（按 weeklyRank 排序去重）。 */
export function parseNetflixGraphql(html: string, kind: "movie" | "tv"): RankingItem[] {
  if (typeof html !== "string" || html.length === 0) return [];
  const markerIndex = html.indexOf(NETFLIX_GRAPHQL_MARKER);
  if (markerIndex < 0) return [];
  const contentStart = markerIndex + NETFLIX_GRAPHQL_MARKER.length;
  const contentEnd = html.indexOf(NETFLIX_GRAPHQL_END, contentStart);
  if (contentEnd <= contentStart) return [];
  let state: unknown;
  try {
    state = JSON.parse(decodeJsSingleQuotedString(html.slice(contentStart, contentEnd))) as unknown;
  } catch {
    return [];
  }
  if (!isRecord(state) || !isRecord(state.data)) return [];
  const categorySuffix = kind === "movie" ? "_MOVIES" : "_SERIES";
  const rows: NetflixRow[] = [];
  const seen = new Set<string>();
  for (const value of Object.values(state.data)) {
    if (!isRecord(value) || value.__typename !== "PulseTop10ItemEntity") continue;
    const top10 = isRecord(value.top10) ? value.top10 : null;
    const video = isRecord(value.top10Video) ? value.top10Video : null;
    if (!top10 || !video) continue;
    // 只收本页对应的大类（电影页 ENGLISH_MOVIES / 剧集页 ENGLISH_SERIES）；
    // 若某天页面把 Non-English 也内嵌进来，同样匹配 *_MOVIES / *_SERIES。
    const category = asTrimmedString(top10.category);
    if (category && !category.endsWith(categorySuffix)) continue;
    const weeklyRank = asFiniteNumber(top10.weeklyRank);
    if (weeklyRank === null || weeklyRank <= 0) continue;
    const parentShow = isRecord(video.parentShow) ? video.parentShow : null;
    const rawTitle = asTrimmedString(video.title);
    const parentTitle = parentShow ? asTrimmedString(parentShow.title) : "";
    // 剧集用剧名（"Trinity"），不用 "Trinity: Season 1"——搜索流程按剧名找更准。
    // 没有 parentShow 时退回清理掉季/限定剧后缀的标题。
    const title = kind === "tv" ? parentTitle || cleanNetflixSeriesTitle(rawTitle) : rawTitle;
    if (!title) continue;
    // 同一份 state 里同一部片会出现两次（Global / 另一板块），按 videoId 去重。
    const videoId = asFiniteNumber(top10.videoId);
    const dedupeKey = videoId !== null ? `id:${videoId}` : `title:${title}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const artwork = isRecord(value.artwork) ? value.artwork : null;
    const posterUrl =
      firstImageUrlFromArt(artwork?.sdpArt) ?? firstImageUrlFromArt(artwork?.storyArt);
    const releaseYear = asFiniteNumber(video.releaseYear);
    const synopsis = asTrimmedString(video.shortSynopsis);
    rows.push({
      title,
      rank: weeklyRank,
      year: releaseYear,
      posterUrl,
      note: synopsis || null,
    });
  }
  return finalizeNetflixRows(rows);
}

/** 兜底解析：直接读 SSR 表格行（`<td data-uia="top10-table-row-title">`）。 */
export function parseNetflixTable(html: string, kind: "movie" | "tv"): RankingItem[] {
  if (typeof html !== "string" || html.length === 0) return [];
  const rows: NetflixRow[] = [];
  const seen = new Set<string>();
  const rowPattern = /<tr\b[^>]*>[\s\S]*?<\/tr>/g;
  let match: RegExpExecArray | null;
  while ((match = rowPattern.exec(html)) !== null) {
    const row = match[0];
    if (!row.includes('data-uia="top10-table-row-title"')) continue;
    const titleHtml = /<button\b[^>]*>([\s\S]*?)<\/button>/.exec(row)?.[1];
    const rawTitle = titleHtml ? decodeHtmlEntities(stripTags(titleHtml)) : "";
    // 按原始行标题去重：同一部剧的两季（"X: Season 1" / "X: Season 2"）是两条榜单条目。
    if (!rawTitle || seen.has(rawTitle)) continue;
    seen.add(rawTitle);
    const title = kind === "tv" ? cleanNetflixSeriesTitle(rawTitle) : rawTitle;
    if (!title) continue;
    const rankHtml = /<span[^>]*class="[^"]*\brank\b[^"]*"[^>]*>([\s\S]*?)<\/span>/.exec(row)?.[1];
    const parsedRank = rankHtml ? Number.parseInt(stripTags(rankHtml), 10) : Number.NaN;
    const imageSrc = /<img\b[^>]*\bsrc="([^"]+)"/.exec(row)?.[1];
    rows.push({
      title,
      rank: Number.isFinite(parsedRank) && parsedRank > 0 ? parsedRank : rows.length + 1,
      year: null,
      posterUrl: imageSrc ? safeImageUrl(decodeHtmlEntities(imageSrc)) : null,
      note: null,
    });
  }
  return finalizeNetflixRows(rows);
}

/** 表格兜底时把 "Trinity: Season 1" / "Pride and Prejudice: Limited Series" 还原成剧名。 */
function cleanNetflixSeriesTitle(title: string): string {
  return title
    .replace(/:\s*Season\s+\d+\s*$/i, "")
    .replace(/:\s*Limited Series\s*$/i, "")
    .replace(/:\s*The Complete Series\s*$/i, "")
    .replace(/:\s*Part\s+\d+\s*$/i, "")
    .trim();
}

/** Netflix HTML → 榜单条目：优先内嵌 state，解析不到再退表格。 */
export function parseNetflixRanking(html: string, kind: "movie" | "tv"): RankingItem[] {
  const fromState = parseNetflixGraphql(html, kind);
  if (fromState.length > 0) return fromState;
  return parseNetflixTable(html, kind);
}

async function fetchNetflixRanking(kind: "movie" | "tv"): Promise<RankingItem[]> {
  const response = await fetch(NETFLIX_TOP10_URLS[kind], {
    headers: {
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      "User-Agent": BROWSER_UA,
    },
    signal: AbortSignal.timeout(NETFLIX_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Netflix Top 10 HTTP ${response.status}`);
  const html = await response.text();
  const items = parseNetflixRanking(html, kind);
  if (items.length === 0) throw new Error("Netflix Top 10 empty");
  return items;
}

// ---------------------------------------------------------------------------
// TMDB 转换 + 缓存加载 + 降级编排
// ---------------------------------------------------------------------------

/** TMDB 热门卡 → 统一榜单条目（海报走站内 /api/tmdb-image 缓存）。 */
export function tmdbRankingItems(cards: TrendingCard[], _kind: TrendingKind): RankingItem[] {
  return cards.map((card, index) => ({
    title: card.title,
    year: card.year,
    posterUrl: tmdbImageUrl(card.posterPath, "w342"),
    posterShape: "portrait",
    rank: index + 1,
    note: null,
  }));
}

/**
 * 平台抓取（带 Next 缓存）。放在 `"use cache"` 里：同 (platform, kind) 的结果
 * 复用 30 分钟再后台刷新；抛错/空结果不会被缓存，下次请求会重新尝试。
 */
async function loadPlatformRanking(
  platform: Exclude<RankPlatform, "tmdb">,
  kind: TrendingKind,
): Promise<RankingItem[]> {
  "use cache";
  cacheLife(RANKING_CACHE_LIFE);
  switch (platform) {
    case "iqiyi":
      return fetchIqiyiRanking(kind);
    case "youku":
      return fetchYoukuRanking(kind);
    case "tencent":
      return fetchTencentRanking(kind);
    case "netflix":
      return kind === "anime" ? [] : fetchNetflixRanking(kind);
  }
}

export interface RankingLoaders {
  iqiyi: (kind: TrendingKind) => Promise<RankingItem[]>;
  youku: (kind: TrendingKind) => Promise<RankingItem[]>;
  tencent: (kind: TrendingKind) => Promise<RankingItem[]>;
  netflix: (kind: TrendingKind) => Promise<RankingItem[]>;
  tmdb: (kind: TrendingKind) => Promise<RankingItem[]>;
}

/** 线上默认依赖：平台走缓存加载，TMDB 走既有 getTrending（不再截断 12 条）。 */
export const DEFAULT_RANKING_LOADERS: RankingLoaders = {
  iqiyi: (kind) => loadPlatformRanking("iqiyi", kind),
  youku: (kind) => loadPlatformRanking("youku", kind),
  tencent: (kind) => loadPlatformRanking("tencent", kind),
  netflix: (kind) => loadPlatformRanking("netflix", kind),
  tmdb: async (kind) => tmdbRankingItems(await getTrending(kind), kind),
};

async function loadTmdbSafely(loaders: RankingLoaders, kind: TrendingKind): Promise<RankingItem[]> {
  try {
    const items = await loaders.tmdb(kind);
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

/**
 * 纯编排（依赖注入，可单测）：请求的平台失败/为空/不支持该分类 → 回退 TMDB，
 * `degraded=true` 并带一句 notice；TMDB 也失败时返回空列表（页面显示原始空态），
 * 永远不抛错。
 */
export async function resolvePlatformRanking(
  platform: RankPlatform,
  kind: TrendingKind,
  loaders: RankingLoaders = DEFAULT_RANKING_LOADERS,
): Promise<RankingView> {
  const resolvedPlatform = normalizeRankPlatform(platform);
  const meta = RANK_PLATFORM_META[resolvedPlatform];
  const base = {
    platform: resolvedPlatform,
    kind,
    sourceLabel: meta.label,
    sourceNote: meta.sourceNote,
  };
  // 降级后实际展示的是 TMDB 数据，来源说明必须跟着变（不能还写「来自爱奇艺」）。
  const tmdbSource = {
    sourceLabel: RANK_PLATFORM_META.tmdb.label,
    sourceNote: RANK_PLATFORM_META.tmdb.sourceNote,
  };
  const kindLabel = KIND_LABELS[kind];

  if (resolvedPlatform === "tmdb") {
    return { ...base, items: await loadTmdbSafely(loaders, kind), degraded: false, notice: null };
  }

  // Netflix 只有电影/剧集榜：动漫分类直接回退 TMDB 热门动漫。
  if (!meta.kinds.includes(kind)) {
    const items = await loadTmdbSafely(loaders, kind);
    return {
      ...base,
      ...tmdbSource,
      items,
      degraded: true,
      notice: `Netflix 暂无${kindLabel}榜，已显示 TMDB 热门${kindLabel}。`,
    };
  }

  let items: RankingItem[] = [];
  let failure: "error" | "empty" | null = null;
  try {
    const loaded = await loaders[resolvedPlatform](kind);
    if (Array.isArray(loaded) && loaded.length > 0) {
      items = loaded;
    } else {
      failure = "empty";
    }
  } catch {
    failure = "error";
  }
  if (failure === null) {
    return { ...base, items, degraded: false, notice: null };
  }

  const fallback = await loadTmdbSafely(loaders, kind);
  const failureText = failure === "empty" ? `暂无${kindLabel}数据` : "暂时不可用";
  const notice =
    fallback.length > 0
      ? `${meta.label} 榜单${failureText}，已显示 TMDB 热门${kindLabel}。`
      : `${meta.label} 榜单${failureText}，TMDB 热门也暂时不可用，请稍后重试。`;
  return { ...base, ...tmdbSource, items: fallback, degraded: true, notice };
}

/** 页面入口：查询参数已由调用方归一化，这里再兜一层，永不抛错。 */
export async function getPlatformRanking(
  platform: RankPlatform,
  kind: TrendingKind,
): Promise<RankingView> {
  try {
    return await resolvePlatformRanking(normalizeRankPlatform(platform), kind);
  } catch {
    const meta = RANK_PLATFORM_META.tmdb;
    return {
      platform: "tmdb",
      kind,
      items: [],
      degraded: false,
      notice: null,
      sourceLabel: meta.label,
      sourceNote: meta.sourceNote,
    };
  }
}
