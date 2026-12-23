import { describe, expect, it, vi } from "vitest";
import {
  decodeHtmlEntities,
  decodeJsSingleQuotedString,
  KIND_LABELS,
  normalizeRankPlatform,
  parseIqiyiHotList,
  parseNetflixGraphql,
  parseNetflixRanking,
  parseNetflixTable,
  parseTencentHotList,
  parseYoukuSearchData,
  RANK_PLATFORM_META,
  RANK_PLATFORM_ORDER,
  resolvePlatformRanking,
  tmdbRankingItems,
  unwrapYoukuJsonp,
  youkuMtopSign,
  type RankingItem,
  type RankingLoaders,
  type RankPlatform,
} from "./platform-rankings";
import type { TrendingCard, TrendingKind } from "./trending";

// ---------------------------------------------------------------------------
// Fixtures（固定样例，全部来自真实接口/页面的字段形状；测试不发任何网络请求）
// ---------------------------------------------------------------------------

const IQIYI_FIXTURE = {
  hotQuery: [
    {
      title: "热搜",
      items: [
        { title: "热搜噪声", image: "https://pic.iqiyipic.com/noise.jpg", tag: "电视剧 / 2026年 / 演员", qipuId: 9 },
      ],
    },
    {
      title: "电视剧",
      items: [
        {
          title: "心诉",
          image: "https://pic6.iqiyipic.com/image/a.jpg",
          tag: "2026年 / 王阳 孙千",
          qipuId: 2832146796149801,
        },
        {
          title: "两京十五日",
          image: "http://pic9.iqiyipic.com/image/b.jpg",
          tag: "2026年 / 成毅 王和",
          qipuId: 3190714930072901,
        },
        { title: "心诉", image: "https://pic.dup.jpg", tag: "重复项", qipuId: 2 },
        { title: "   ", image: "https://pic.empty.jpg", tag: "", qipuId: 3 },
        { title: "无 id 运营词", image: "https://pic.ad.jpg", tag: "推广", qipuId: 0 },
        { title: "无图剧", image: "", tag: "9.1分", qipuId: 4 },
      ],
    },
    {
      title: "电影",
      items: [
        {
          title: "欢迎来龙餐馆",
          image: "https://pic8.iqiyipic.com/image/c.jpg",
          tag: "9.2分 / 沈腾 蒋奇明",
          qipuId: 5322069590536500,
        },
        {
          title: "复仇者联盟4：终局之战",
          image: "https://pic4.iqiyipic.com/image/d.jpg",
          tag: "9.0分 / 美国 / 小罗伯特·唐尼",
          qipuId: 732638100,
        },
      ],
    },
    {
      title: "动漫",
      items: [
        {
          title: "大主宰年番",
          image: "https://pic4.iqiyipic.com/image/e.jpg",
          tag: "7.6分 / 圣品之上 当为主宰",
          qipuId: 5305224104606401,
        },
        {
          title: "航海王",
          image: "https://pic8.iqiyipic.com/image/f.jpg",
          tag: "9.5分 / 日本 / 草帽路飞伟大冒险",
          qipuId: 202861101,
        },
      ],
    },
  ],
};

const TENCENT_FIXTURE = {
  data: {
    ErrCode: 0,
    ErrMsg: "",
    Results: [
      {
        ChannelID: "1",
        ChannelName: "电影",
        Result: {
          ListInfo: [
            {
              Query: "复仇者联盟4：终局之战",
              SecondTitle: "重返终局之战！",
              HzImgURL: "https://vcover-hz-pic.puui.qpic.cn/vcover_hz_pic/0/a/0",
              HotLevel: 26180,
            },
            {
              Query: "欢迎来龙餐馆",
              SecondTitle: "",
              HzImgURL: "http://puui.qpic.cn/vcover_hz_pic/0/b/0",
              HotLevel: 25727,
            },
            { Query: "复仇者联盟4：终局之战", SecondTitle: "重复", HzImgURL: "", HotLevel: 1 },
            { Query: "", SecondTitle: "无标题", HzImgURL: "", HotLevel: 2 },
          ],
        },
      },
      {
        ChannelID: "2",
        ChannelName: "电视剧",
        Result: {
          ListInfo: [
            {
              Query: "新聊斋",
              SecondTitle: "奇谈志怪百态人心",
              HzImgURL: "https://vcover-hz-pic.puui.qpic.cn/vcover_hz_pic/0/c/0",
              HotLevel: 79448,
            },
          ],
        },
      },
      {
        ChannelID: "3",
        ChannelName: "动漫",
        Result: {
          ListInfo: [
            {
              Query: "仙逆",
              SecondTitle: "我辈修士，何惜一战",
              HzImgURL: "https://vcover-hz-pic.puui.qpic.cn/vcover_hz_pic/0/d/0",
              HotLevel: 77665,
            },
          ],
        },
      },
    ],
  },
};

function youkuNode(data: Record<string, unknown>, children: unknown[] = []) {
  return { data, nodes: children };
}

function youkuTab(items: Record<string, unknown>[]) {
  // 真实形状：tab.nodes[0].nodes[i].data（再套一层 1040 容器）。
  return { nodes: [youkuNode({}, items.map((item) => youkuNode(item)))] };
}

const YOUKU_TAB_DATA_MAP = {
  "热门搜索": youkuTab([{ keyword: "综合热词", videoInfo: "电影·剧情", showId: "0", searchIndexValue: "1w" }]),
  电影: youkuTab([
    {
      keyword: "复仇者联盟5",
      title: "复仇者联盟5",
      videoInfo: "电影·动作·科幻·冒险",
      posterImage: "http://m.ykimg.com/052600006B08059F?x-oss-process=image/format,webp",
      showId: "594293",
      searchIndexValue: "40.0w",
    },
    {
      keyword: "少儿噪声",
      title: "少儿噪声",
      videoInfo: "少儿·动画",
      posterImage: "https://m.ykimg.com/noise.jpg",
      showId: "1",
      searchIndexValue: "9.0w",
    },
    {
      keyword: "无指数",
      title: "无指数",
      videoInfo: "电影·剧情",
      posterImage: "",
      showId: "2",
      searchIndexValue: "",
    },
    {
      keyword: "无 showId",
      title: "无 showId",
      videoInfo: "电影·剧情",
      posterImage: "",
      showId: "",
      searchIndexValue: "2.0w",
    },
    {
      keyword: "复仇者联盟5",
      title: "重复项",
      videoInfo: "电影·动作",
      posterImage: "",
      showId: "3",
      searchIndexValue: "3.0w",
    },
    {
      keyword: "",
      title: "只有 title",
      videoInfo: "电影·剧情",
      posterImage: "",
      showId: "4",
      searchIndexValue: "4.0w",
    },
  ]),
  电视剧: youkuTab([
    {
      keyword: "藏海传",
      title: "藏海传",
      videoInfo: "电视剧·古装·悬疑",
      posterImage: "https://m.ykimg.com/tv.jpg",
      showId: "7",
      searchIndexValue: "33.4w",
    },
  ]),
  动漫: youkuTab([
    {
      keyword: "沧元图",
      title: "沧元图",
      videoInfo: "动漫·热血·奇幻",
      posterImage: "https://m.ykimg.com/anime.jpg",
      showId: "8",
      searchIndexValue: "19.1w",
    },
  ]),
};

// 真实响应里 tabDataMap 埋在 data.nodes[].nodes[].data 下。
const YOUKU_RESPONSE = {
  api: "mtop.youku.soku.yksearch",
  ret: ["SUCCESS::调用成功"],
  v: "2.0",
  data: { nodes: [{ nodes: [{ data: { tabDataMap: YOUKU_TAB_DATA_MAP } }] }] },
};

// --- Netflix fixtures -------------------------------------------------------

type NetflixEntity = {
  __typename: "PulseTop10ItemEntity";
  top10: Record<string, unknown>;
  artwork?: Record<string, unknown>;
  top10Video: Record<string, unknown>;
};

function netflixEntity(overrides: {
  rank: number;
  videoId: number;
  category: string;
  title: string;
  parentTitle?: string;
  releaseYear?: number;
  synopsis?: string;
  posterUrl?: string | null;
}): NetflixEntity {
  const artwork =
    overrides.posterUrl === null
      ? undefined
      : {
          __typename: "Top10PulseImages",
          sdpArt: {
            __typename: "Top10PulseImage",
            'urlsSized({"sizes":{"height":219,"width":390}})': [
              {
                __typename: "PulseImageSizeResult",
                url: overrides.posterUrl ?? `https://dnm.nflximg.net/${overrides.videoId}.jpg?r=6c2`,
              },
            ],
          },
        };
  return {
    __typename: "PulseTop10ItemEntity",
    top10: {
      __typename: "Top10Data",
      weekEndDate: "2026-12-13",
      category: overrides.category,
      weeklyRank: overrides.rank,
      videoId: overrides.videoId,
    },
    ...(artwork ? { artwork } : {}),
    top10Video: {
      __typename: "Top10PulseVideo",
      title: overrides.title,
      videoId: overrides.videoId,
      shortSynopsis: overrides.synopsis ?? `简介 ${overrides.title}`,
      releaseYear: overrides.releaseYear ?? 2026,
      ...(overrides.parentTitle
        ? { parentShow: { __typename: "Top10PulseVideo", title: overrides.parentTitle } }
        : {}),
    },
  };
}

function netflixState(entities: unknown[]) {
  return {
    data: Object.fromEntries(entities.map((entity, index) => [`PulseTop10ItemEntity:test-${index}`, entity])),
  };
}

const NETFLIX_MOVIE_STATE = netflixState([
  netflixEntity({ rank: 2, videoId: 80996790, category: "ENGLISH_MOVIES", title: "Dr. Seuss' The Grinch", releaseYear: 2018 }),
  netflixEntity({ rank: 1, videoId: 81481306, category: "ENGLISH_MOVIES", title: "Bad Day", releaseYear: 2026 }),
  // 同一部片在两个板块各出现一次 → 按 videoId 去重。
  netflixEntity({ rank: 1, videoId: 81481306, category: "ENGLISH_MOVIES", title: "Bad Day", releaseYear: 2026 }),
  netflixEntity({ rank: 3, videoId: 81901411, category: "ENGLISH_MOVIES", title: "In a Holidaze", posterUrl: null }),
  // 剧集页的实体混进来时必须被忽略。
  netflixEntity({ rank: 1, videoId: 81696436, category: "ENGLISH_SERIES", title: "Trinity: Season 1", parentTitle: "Trinity" }),
]);

const NETFLIX_TV_STATE = netflixState([
  netflixEntity({
    rank: 2,
    videoId: 81983579,
    category: "ENGLISH_SERIES",
    title: "The Body: Season 1",
    releaseYear: 2026,
  }),
  netflixEntity({
    rank: 1,
    videoId: 81696436,
    category: "ENGLISH_SERIES",
    title: "Trinity: Season 1",
    parentTitle: "Trinity",
    releaseYear: 2026,
  }),
  netflixEntity({
    rank: 3,
    videoId: 81737966,
    category: "ENGLISH_SERIES",
    title: "Pride and Prejudice: Limited Series",
    parentTitle: "Pride and Prejudice",
    releaseYear: 2026,
  }),
  netflixEntity({ rank: 1, videoId: 81481306, category: "ENGLISH_MOVIES", title: "Bad Day" }),
]);

/** 复刻真实页面：内嵌 graphql state 是 JS 单引号字符串里的 JSON。 */
function netflixHtml(state: unknown, tableHtml = ""): string {
  const json = JSON.stringify(state).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  return `<!doctype html><html><body>${tableHtml}<script>netflix.reactContext.models.graphql = JSON.parse('${json}');</script></body></html>`;
}

function netflixTableRow(rank: string, titleHtml: string, poster: string): string {
  return (
    `<tr><td class="title" data-uia="top10-table-row-title"><span class="rank">${rank}</span>` +
    `<img class="desktop-only" src="${poster}" alt="" aria-hidden="true"/><button>${titleHtml}</button></td>` +
    `<td data-uia="top10-table-row-weeks">1</td></tr>`
  );
}

function netflixTableHtml(rows: string[]): string {
  return `<table><thead><tr><th>Ranking</th></tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

const NETFLIX_MOVIE_TABLE = netflixTableHtml([
  netflixTableRow("01", "Bad Day", "https://dnm.nflximg.net/bad-day.jpg?r=6c2"),
  netflixTableRow("02", "Dr. Seuss&#x27; The Grinch", "https://dnm.nflximg.net/grinch.jpg?r=19c"),
  netflixTableRow("03", "In a Holidaze", "https://dnm.nflximg.net/holidaze.jpg?r=2f1"),
]);

const NETFLIX_TV_TABLE = netflixTableHtml([
  netflixTableRow("01", "Trinity: Season 1", "https://dnm.nflximg.net/trinity.jpg"),
  netflixTableRow("02", "The Hunting Wives: Season 2", "https://dnm.nflximg.net/wives.jpg"),
  netflixTableRow("03", "The Hunting Wives: Season 1", "https://dnm.nflximg.net/wives.jpg"),
  netflixTableRow("04", "Pride and Prejudice: Limited Series", "https://dnm.nflximg.net/pride.jpg"),
]);

// ---------------------------------------------------------------------------
// 平台元数据 / 参数归一化
// ---------------------------------------------------------------------------

describe("rank platform metadata", () => {
  it("exposes the five platforms in UI order with tmdb first", () => {
    expect([...RANK_PLATFORM_ORDER]).toEqual(["tmdb", "iqiyi", "youku", "tencent", "netflix"]);
  });

  it("Netflix is the only platform without an anime chart", () => {
    expect(RANK_PLATFORM_META.netflix.kinds).toEqual(["movie", "tv"]);
    for (const platform of ["tmdb", "iqiyi", "youku", "tencent"] as const) {
      expect(RANK_PLATFORM_META[platform].kinds).toEqual(["movie", "tv", "anime"]);
    }
  });

  it("normalizeRankPlatform keeps known values and maps missing/unknown to tmdb", () => {
    for (const platform of RANK_PLATFORM_ORDER) {
      expect(normalizeRankPlatform(platform)).toBe(platform);
    }
    expect(normalizeRankPlatform(undefined)).toBe("tmdb");
    expect(normalizeRankPlatform("")).toBe("tmdb");
    expect(normalizeRankPlatform("bilibili")).toBe("tmdb");
    expect(normalizeRankPlatform(["iqiyi"])).toBe("tmdb");
  });

  it("kind labels cover the three library categories", () => {
    expect(KIND_LABELS).toEqual({ movie: "电影", tv: "剧集", anime: "动漫" });
  });
});

// ---------------------------------------------------------------------------
// 爱奇艺
// ---------------------------------------------------------------------------

describe("parseIqiyiHotList", () => {
  it("maps the 电视剧 group (tv): year from tag, https poster, rank order, note", () => {
    const items = parseIqiyiHotList(IQIYI_FIXTURE, "tv");
    expect(items.map((item) => item.title)).toEqual(["心诉", "两京十五日", "无图剧"]);
    expect(items.map((item) => item.year)).toEqual([2026, 2026, null]);
    expect(items.map((item) => item.rank)).toEqual([1, 2, 3]);
    expect(items[0]).toEqual({
      title: "心诉",
      year: 2026,
      posterUrl: "https://pic6.iqiyipic.com/image/a.jpg",
      posterShape: "portrait",
      rank: 1,
      note: "2026年 / 王阳 孙千",
    });
    // http:// 海报升级为 https，避免混合内容。
    expect(items[1]?.posterUrl).toBe("https://pic9.iqiyipic.com/image/b.jpg");
    expect(items[2]?.posterUrl).toBeNull();
    // 评分里的数字不会被误当成「年」。
    expect(items[2]?.year).toBeNull();
  });

  it("maps the 电影 group (movie) and 动漫 group (anime) without leaking other groups", () => {
    expect(parseIqiyiHotList(IQIYI_FIXTURE, "movie").map((item) => item.title)).toEqual([
      "欢迎来龙餐馆",
      "复仇者联盟4：终局之战",
    ]);
    expect(parseIqiyiHotList(IQIYI_FIXTURE, "anime").map((item) => item.title)).toEqual([
      "大主宰年番",
      "航海王",
    ]);
    // 热搜综合榜/其他分类不会混进结果。
    const all = parseIqiyiHotList(IQIYI_FIXTURE, "movie").map((item) => item.title);
    expect(all).not.toContain("热搜噪声");
  });

  it("drops duplicates, blank titles, zero qipuId and non-http image URLs", () => {
    const items = parseIqiyiHotList(IQIYI_FIXTURE, "tv");
    expect(items).toHaveLength(3);
    expect(items.map((item) => item.title)).not.toContain("无 id 运营词");
    const unsafe = parseIqiyiHotList(
      {
        hotQuery: [
          {
            title: "电影",
            items: [
              { title: "XSS 图", image: "javascript:alert(1)", tag: "", qipuId: 1 },
              { title: "缺图字段", tag: "", qipuId: 2 },
            ],
          },
        ],
      },
      "movie",
    );
    expect(unsafe.map((item) => item.posterUrl)).toEqual([null, null]);
  });

  it("returns [] for malformed payloads instead of throwing", () => {
    expect(parseIqiyiHotList(null, "movie")).toEqual([]);
    expect(parseIqiyiHotList(undefined, "movie")).toEqual([]);
    expect(parseIqiyiHotList({}, "movie")).toEqual([]);
    expect(parseIqiyiHotList({ hotQuery: "oops" }, "movie")).toEqual([]);
    expect(parseIqiyiHotList({ hotQuery: [{ title: "电影", items: "oops" }] }, "movie")).toEqual([]);
    expect(parseIqiyiHotList({ hotQuery: [{ title: "电影", items: [null, 42, "x"] }] }, "movie")).toEqual([]);
    expect(parseIqiyiHotList({ hotQuery: [{ title: "综艺", items: [{ title: "A", qipuId: 1 }] }] }, "movie")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 腾讯视频
// ---------------------------------------------------------------------------

describe("parseTencentHotList", () => {
  it("maps the 电影 channel (ChannelID 1) only, with https poster and tagline", () => {
    const items = parseTencentHotList(TENCENT_FIXTURE, "movie");
    expect(items).toEqual([
      {
        title: "复仇者联盟4：终局之战",
        year: null,
        posterUrl: "https://vcover-hz-pic.puui.qpic.cn/vcover_hz_pic/0/a/0",
        posterShape: "portrait",
        rank: 1,
        note: "重返终局之战！",
      },
      {
        title: "欢迎来龙餐馆",
        year: null,
        posterUrl: "https://puui.qpic.cn/vcover_hz_pic/0/b/0",
        posterShape: "portrait",
        rank: 2,
        note: null,
      },
    ]);
  });

  it("selects 电视剧 (2) and 动漫 (3) by ChannelID, not by position", () => {
    expect(parseTencentHotList(TENCENT_FIXTURE, "tv").map((item) => item.title)).toEqual(["新聊斋"]);
    expect(parseTencentHotList(TENCENT_FIXTURE, "tv")[0]?.note).toBe("奇谈志怪百态人心");
    expect(parseTencentHotList(TENCENT_FIXTURE, "anime").map((item) => item.title)).toEqual(["仙逆"]);
  });

  it("falls back to the single returned chart when the API ignores ChannelID", () => {
    const ignored = {
      data: {
        ErrCode: 0,
        Results: [
          {
            ChannelID: "99",
            ChannelName: "未知",
            Result: { ListInfo: [{ Query: "单榜兜底", SecondTitle: "", HzImgURL: "" }] },
          },
        ],
      },
    };
    expect(parseTencentHotList(ignored, "movie").map((item) => item.title)).toEqual(["单榜兜底"]);
    // 多个不匹配的榜单时不敢猜，返回空让上层降级。
    const mismatched = {
      data: {
        ErrCode: 0,
        Results: [
          { ChannelID: "2", Result: { ListInfo: [{ Query: "剧A" }] } },
          { ChannelID: "3", Result: { ListInfo: [{ Query: "动漫A" }] } },
        ],
      },
    };
    expect(parseTencentHotList(mismatched, "movie")).toEqual([]);
  });

  it("returns [] on API errors or malformed payloads", () => {
    expect(parseTencentHotList(null, "movie")).toEqual([]);
    expect(parseTencentHotList({}, "movie")).toEqual([]);
    expect(parseTencentHotList({ data: { ErrCode: -1, Results: [] } }, "movie")).toEqual([]);
    expect(parseTencentHotList({ data: { ErrCode: 0, Results: "oops" } }, "movie")).toEqual([]);
    expect(parseTencentHotList({ data: { ErrCode: 0, Results: [{ ChannelID: "1" }] } }, "movie")).toEqual([]);
    expect(
      parseTencentHotList({ data: { ErrCode: 0, Results: [{ ChannelID: "1", Result: { ListInfo: [null, 7] } }] } }, "movie"),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 优酷
// ---------------------------------------------------------------------------

describe("youkuMtopSign / unwrapYoukuJsonp", () => {
  it("signs md5(token&t&appKey&data) exactly like the Go reference", () => {
    // md5("abc&1700000000000&23774304&{}")
    expect(youkuMtopSign("abc", "1700000000000", "{}")).toBe("c7e62cddf96abea1c6deba6d4e7f1326");
    // md5('tok&1700000000000&23774304&{"utdId":"x"}')
    expect(youkuMtopSign("tok", "1700000000000", '{"utdId":"x"}')).toBe(
      "83e02cea4e258648cb02b79628df6e5e",
    );
  });

  it("unwraps mtop JSONP and plain JSON; rejects garbage", () => {
    expect(unwrapYoukuJsonp('mtopjsonpsoukuheaderSearch1({"ret":["SUCCESS::调用成功"],"data":{}})')).toEqual({
      ret: ["SUCCESS::调用成功"],
      data: {},
    });
    expect(unwrapYoukuJsonp('{"a":1}')).toEqual({ a: 1 });
    expect(unwrapYoukuJsonp('cb({"a":"x)y"})')).toEqual({ a: "x)y" });
    expect(unwrapYoukuJsonp("")).toBeNull();
    expect(unwrapYoukuJsonp("not json at all")).toBeNull();
    expect(unwrapYoukuJsonp("cb({broken json})")).toBeNull();
  });
});

describe("parseYoukuSearchData", () => {
  it("extracts the 电影 tab: keyword as searchable title, https poster, genre note, rank", () => {
    const items = parseYoukuSearchData(YOUKU_RESPONSE, "movie");
    expect(items).toEqual([
      {
        title: "复仇者联盟5",
        year: null,
        posterUrl: "https://m.ykimg.com/052600006B08059F?x-oss-process=image/format,webp",
        posterShape: "portrait",
        rank: 1,
        note: "电影·动作·科幻·冒险",
      },
      {
        title: "只有 title",
        year: null,
        posterUrl: null,
        posterShape: "portrait",
        rank: 2,
        note: "电影·剧情",
      },
    ]);
  });

  it("filters non-video noise, missing showId/searchIndex and duplicates", () => {
    const titles = parseYoukuSearchData(YOUKU_RESPONSE, "movie").map((item) => item.title);
    expect(titles).not.toContain("少儿噪声");
    expect(titles).not.toContain("无指数");
    expect(titles).not.toContain("无 showId");
    expect(titles.filter((title) => title === "复仇者联盟5")).toHaveLength(1);
  });

  it("reads 电视剧 and 动漫 tabs, and returns [] for an unknown tab", () => {
    expect(parseYoukuSearchData(YOUKU_RESPONSE, "tv").map((item) => item.title)).toEqual(["藏海传"]);
    expect(parseYoukuSearchData(YOUKU_RESPONSE, "anime").map((item) => item.title)).toEqual(["沧元图"]);
    expect(parseYoukuSearchData({ data: { tabDataMap: {} } }, "movie")).toEqual([]);
  });

  it("finds tabDataMap regardless of nesting depth (response vs data-only payload)", () => {
    const dataOnly = { nodes: [{ nodes: [{ data: { tabDataMap: YOUKU_TAB_DATA_MAP } }] }] };
    expect(parseYoukuSearchData(dataOnly, "movie")).toHaveLength(2);
    const direct = { tabDataMap: YOUKU_TAB_DATA_MAP };
    expect(parseYoukuSearchData(direct, "anime").map((item) => item.title)).toEqual(["沧元图"]);
  });

  it("returns [] for malformed payloads instead of throwing", () => {
    expect(parseYoukuSearchData(null, "movie")).toEqual([]);
    expect(parseYoukuSearchData({}, "movie")).toEqual([]);
    expect(parseYoukuSearchData({ data: { tabDataMap: "oops" } }, "movie")).toEqual([]);
    expect(parseYoukuSearchData({ data: { tabDataMap: { 电影: "oops" } } }, "movie")).toEqual([]);
    expect(parseYoukuSearchData({ data: { tabDataMap: { 电影: { nodes: [null, 1, "x"] } } } }, "movie")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Netflix
// ---------------------------------------------------------------------------

describe("decodeHtmlEntities / decodeJsSingleQuotedString", () => {
  it("decodes the entities Netflix HTML actually emits", () => {
    expect(decodeHtmlEntities("Dr. Seuss&#x27; The Grinch &amp; &quot;friends&quot; &#39;x&#39; a&nbsp;b")).toBe(
      "Dr. Seuss' The Grinch & \"friends\" 'x' a b",
    );
    expect(decodeHtmlEntities("Tom &amp; Jerry &lt;3")).toBe("Tom & Jerry <3");
    expect(decodeHtmlEntities("no entities here")).toBe("no entities here");
  });

  it("round-trips the JS single-quoted JSON string used by the graphql state", () => {
    const state = { data: { key: "it's a \"quoted\" \\ value\nline2" } };
    const literal = JSON.stringify(state).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    expect(decodeJsSingleQuotedString(literal)).toBe(JSON.stringify(state));
    expect(JSON.parse(decodeJsSingleQuotedString(literal))).toEqual(state);
    expect(decodeJsSingleQuotedString("a\\x41\\u0042\\n")).toBe("aAB\n");
  });
});

describe("parseNetflixGraphql", () => {
  it("reads PulseTop10ItemEntity: sorts by weeklyRank, dedupes by videoId, keeps year/poster/synopsis", () => {
    const items = parseNetflixGraphql(netflixHtml(NETFLIX_MOVIE_STATE), "movie");
    expect(items.map((item) => item.title)).toEqual([
      "Bad Day",
      "Dr. Seuss' The Grinch",
      "In a Holidaze",
    ]);
    expect(items.map((item) => item.rank)).toEqual([1, 2, 3]);
    expect(items.map((item) => item.year)).toEqual([2026, 2018, 2026]);
    expect(items[0]?.posterUrl).toBe("https://dnm.nflximg.net/81481306.jpg?r=6c2");
    expect(items[0]?.posterShape).toBe("landscape");
    expect(items[0]?.note).toBe("简介 Bad Day");
    // 没有 artwork 的条目保留为 null 海报，不丢条目。
    expect(items[2]?.posterUrl).toBeNull();
  });

  it("uses the show name (parentShow.title) for series and strips season suffixes as fallback", () => {
    const items = parseNetflixGraphql(netflixHtml(NETFLIX_TV_STATE), "tv");
    expect(items.map((item) => item.title)).toEqual(["Trinity", "The Body", "Pride and Prejudice"]);
    expect(items[0]?.year).toBe(2026);
    expect(items[0]?.posterShape).toBe("landscape");
  });

  it("ignores entities of the other page's category and malformed entities", () => {
    // 电影 state 里的 ENGLISH_SERIES 不会出现在电影榜里。
    expect(parseNetflixGraphql(netflixHtml(NETFLIX_MOVIE_STATE), "movie").map((item) => item.title)).not.toContain(
      "Trinity",
    );
    // 剧集 state 里的 ENGLISH_MOVIES 不会出现在剧集榜里。
    expect(parseNetflixGraphql(netflixHtml(NETFLIX_TV_STATE), "tv").map((item) => item.title)).not.toContain("Bad Day");
    // 页面对不上分类 → 空（不能把剧集当电影，反之亦然）。
    const seriesOnly = netflixState([
      netflixEntity({ rank: 1, videoId: 81696436, category: "ENGLISH_SERIES", title: "Trinity: Season 1", parentTitle: "Trinity" }),
    ]);
    const moviesOnly = netflixState([
      netflixEntity({ rank: 1, videoId: 81481306, category: "ENGLISH_MOVIES", title: "Bad Day" }),
    ]);
    expect(parseNetflixGraphql(netflixHtml(seriesOnly), "movie")).toEqual([]);
    expect(parseNetflixGraphql(netflixHtml(moviesOnly), "tv")).toEqual([]);

    const broken = netflixState([
      { __typename: "PulseTop10ItemEntity", top10: null, top10Video: null },
      { __typename: "PulseTop10ItemEntity", top10: { category: "ENGLISH_MOVIES", weeklyRank: 0 }, top10Video: { title: "X" } },
      { __typename: "PulseTop10ItemEntity", top10: { category: "ENGLISH_MOVIES", weeklyRank: 1 }, top10Video: {} },
      { __typename: "SomethingElse", top10: { category: "ENGLISH_MOVIES", weeklyRank: 1 }, top10Video: { title: "Y" } },
    ]);
    expect(parseNetflixGraphql(netflixHtml(broken), "movie")).toEqual([]);
  });

  it("returns [] when the state script is missing, truncated or invalid JSON", () => {
    expect(parseNetflixGraphql("", "movie")).toEqual([]);
    expect(parseNetflixGraphql("<html><body>Not Available</body></html>", "movie")).toEqual([]);
    expect(parseNetflixGraphql(netflixHtml(NETFLIX_MOVIE_STATE).slice(0, 300), "movie")).toEqual([]);
    expect(
      parseNetflixGraphql(
        "<script>netflix.reactContext.models.graphql = JSON.parse('{not valid json');</script>",
        "movie",
      ),
    ).toEqual([]);
  });
});

describe("parseNetflixTable", () => {
  it("parses SSR table rows: rank, title entity decoding, poster, landscape shape", () => {
    const items = parseNetflixTable(NETFLIX_MOVIE_TABLE, "movie");
    expect(items).toEqual([
      {
        title: "Bad Day",
        year: null,
        posterUrl: "https://dnm.nflximg.net/bad-day.jpg?r=6c2",
        posterShape: "landscape",
        rank: 1,
        note: null,
      },
      {
        title: "Dr. Seuss' The Grinch",
        year: null,
        posterUrl: "https://dnm.nflximg.net/grinch.jpg?r=19c",
        posterShape: "landscape",
        rank: 2,
        note: null,
      },
      {
        title: "In a Holidaze",
        year: null,
        posterUrl: "https://dnm.nflximg.net/holidaze.jpg?r=2f1",
        posterShape: "landscape",
        rank: 3,
        note: null,
      },
    ]);
  });

  it("keeps two seasons of the same show as separate rows, but shows the clean show name", () => {
    const items = parseNetflixTable(NETFLIX_TV_TABLE, "tv");
    expect(items.map((item) => item.title)).toEqual([
      "Trinity",
      "The Hunting Wives",
      "The Hunting Wives",
      "Pride and Prejudice",
    ]);
    expect(items.map((item) => item.rank)).toEqual([1, 2, 3, 4]);
  });

  it("returns [] for a page without the top10 table or with malformed rows", () => {
    expect(parseNetflixTable("", "movie")).toEqual([]);
    expect(parseNetflixTable("<html><body>Not Available</body></html>", "movie")).toEqual([]);
    expect(
      parseNetflixTable(
        '<table><tr><td data-uia="top10-table-row-title"><span class="rank">01</span><button>  </button></td></tr></table>',
        "movie",
      ),
    ).toEqual([]);
  });
});

describe("parseNetflixRanking", () => {
  it("prefers the embedded graphql state when present", () => {
    const html = netflixHtml(NETFLIX_MOVIE_STATE, NETFLIX_MOVIE_TABLE);
    const items = parseNetflixRanking(html, "movie");
    // graphql 带年份；表格兜底没有年份 → 证明用的是 state。
    expect(items.map((item) => item.year)).toEqual([2026, 2018, 2026]);
    expect(items).toHaveLength(3);
  });

  it("falls back to the SSR table when the state script is absent or broken", () => {
    expect(parseNetflixRanking(NETFLIX_MOVIE_TABLE, "movie").map((item) => item.title)).toEqual([
      "Bad Day",
      "Dr. Seuss' The Grinch",
      "In a Holidaze",
    ]);
    const brokenStatePlusTable = `<html><body>${NETFLIX_MOVIE_TABLE}<script>netflix.reactContext.models.graphql = JSON.parse('{broken');</script></body></html>`;
    const items = parseNetflixRanking(brokenStatePlusTable, "movie");
    expect(items.map((item) => item.title)).toEqual(["Bad Day", "Dr. Seuss' The Grinch", "In a Holidaze"]);
    expect(items[0]?.year).toBeNull();
  });

  it("returns [] when the response is a block page / unrelated HTML", () => {
    expect(parseNetflixRanking("Not Available", "movie")).toEqual([]);
    expect(parseNetflixRanking("<html><body>Not Available</body></html>", "tv")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// TMDB 转换 + 降级编排
// ---------------------------------------------------------------------------

const TMDB_CARDS: TrendingCard[] = [
  { tmdbId: 1, title: "盗梦空间", year: 2010, posterPath: "/abc.jpg", mediaType: "movie" },
  { tmdbId: 2, title: "无海报电影", year: null, posterPath: null, mediaType: "movie" },
];

describe("tmdbRankingItems", () => {
  it("maps TMDB cards to ranking items with the cached image endpoint and no truncation", () => {
    const items = tmdbRankingItems(TMDB_CARDS, "movie");
    expect(items).toEqual([
      {
        title: "盗梦空间",
        year: 2010,
        posterUrl: "/api/tmdb-image/w342/abc.jpg",
        posterShape: "portrait",
        rank: 1,
        note: null,
      },
      {
        title: "无海报电影",
        year: null,
        posterUrl: null,
        posterShape: "portrait",
        rank: 2,
        note: null,
      },
    ]);
  });

  it("keeps every card it is given (20 from TMDB's page, not 12)", () => {
    const many: TrendingCard[] = Array.from({ length: 20 }, (_, index) => ({
      tmdbId: index + 1,
      title: `片 ${index + 1}`,
      year: 2026,
      posterPath: `/p${index + 1}.jpg`,
      mediaType: "movie",
    }));
    const items = tmdbRankingItems(many, "movie");
    expect(items).toHaveLength(20);
    expect(items[19]?.rank).toBe(20);
    expect(items[19]?.title).toBe("片 20");
  });
});

function makeItem(title: string, rank = 1): RankingItem {
  return { title, year: 2026, posterUrl: null, posterShape: "portrait", rank, note: null };
}

function fakeLoaders(overrides: Partial<RankingLoaders> = {}) {
  return {
    iqiyi: vi.fn(async (_kind: TrendingKind): Promise<RankingItem[]> => [makeItem("爱奇艺条目")]),
    youku: vi.fn(async (_kind: TrendingKind): Promise<RankingItem[]> => [makeItem("优酷条目")]),
    tencent: vi.fn(async (_kind: TrendingKind): Promise<RankingItem[]> => [makeItem("腾讯条目")]),
    netflix: vi.fn(async (_kind: TrendingKind): Promise<RankingItem[]> => [makeItem("Netflix条目")]),
    tmdb: vi.fn(async (_kind: TrendingKind): Promise<RankingItem[]> => [makeItem("TMDB条目")]),
    ...overrides,
  };
}

describe("resolvePlatformRanking (failure isolation + TMDB fallback)", () => {
  it("returns the platform's items untouched when the fetch succeeds", async () => {
    const loaders = fakeLoaders();
    const view = await resolvePlatformRanking("tencent", "anime", loaders);
    expect(view).toMatchObject({
      platform: "tencent",
      kind: "anime",
      degraded: false,
      notice: null,
      sourceLabel: "腾讯视频",
    });
    expect(view.items.map((item) => item.title)).toEqual(["腾讯条目"]);
    expect(loaders.tencent).toHaveBeenCalledWith("anime");
    expect(loaders.tmdb).not.toHaveBeenCalled();
  });

  it("falls back to TMDB 热门 with a short notice when the platform fetch throws", async () => {
    const loaders = fakeLoaders({
      iqiyi: vi.fn(async (): Promise<RankingItem[]> => {
        throw new Error("network down");
      }),
    });
    const view = await resolvePlatformRanking("iqiyi", "movie", loaders);
    expect(view.platform).toBe("iqiyi");
    expect(view.items.map((item) => item.title)).toEqual(["TMDB条目"]);
    expect(view.degraded).toBe(true);
    expect(view.notice).toBe("爱奇艺 榜单暂时不可用，已显示 TMDB 热门电影。");
    // 来源说明跟着实际数据走，不能还写「来自爱奇艺」。
    expect(view.sourceLabel).toBe("TMDB");
    expect(view.sourceNote).toBe(RANK_PLATFORM_META.tmdb.sourceNote);
    expect(loaders.tmdb).toHaveBeenCalledWith("movie");
  });

  it("falls back to TMDB when the platform returns an empty list", async () => {
    const loaders = fakeLoaders({
      youku: vi.fn(async (): Promise<RankingItem[]> => []),
    });
    const view = await resolvePlatformRanking("youku", "tv", loaders);
    expect(view.items.map((item) => item.title)).toEqual(["TMDB条目"]);
    expect(view.degraded).toBe(true);
    expect(view.notice).toBe("优酷 榜单暂无剧集数据，已显示 TMDB 热门剧集。");
    expect(view.sourceLabel).toBe("TMDB");
  });

  it("never throws when both the platform and the TMDB fallback fail", async () => {
    const loaders = fakeLoaders({
      iqiyi: vi.fn(async (): Promise<RankingItem[]> => {
        throw new Error("platform down");
      }),
      tmdb: vi.fn(async (): Promise<RankingItem[]> => {
        throw new Error("tmdb down");
      }),
    });
    const view = await resolvePlatformRanking("iqiyi", "movie", loaders);
    expect(view.items).toEqual([]);
    expect(view.degraded).toBe(true);
    expect(view.notice).toBe("爱奇艺 榜单暂时不可用，TMDB 热门也暂时不可用，请稍后重试。");
    expect(view.sourceLabel).toBe("TMDB");
  });

  it("treats Netflix + anime as unsupported: TMDB fallback without calling Netflix", async () => {
    const loaders = fakeLoaders();
    const view = await resolvePlatformRanking("netflix", "anime", loaders);
    expect(loaders.netflix).not.toHaveBeenCalled();
    expect(loaders.tmdb).toHaveBeenCalledWith("anime");
    expect(view.platform).toBe("netflix");
    expect(view.items.map((item) => item.title)).toEqual(["TMDB条目"]);
    expect(view.degraded).toBe(true);
    expect(view.notice).toBe("Netflix 暂无动漫榜，已显示 TMDB 热门动漫。");
    expect(view.sourceLabel).toBe("TMDB");
  });

  it("serves TMDB directly for ?rank=tmdb without a degraded notice", async () => {
    const loaders = fakeLoaders();
    const view = await resolvePlatformRanking("tmdb", "tv", loaders);
    expect(view.items.map((item) => item.title)).toEqual(["TMDB条目"]);
    expect(view.degraded).toBe(false);
    expect(view.notice).toBeNull();
    expect(view.sourceLabel).toBe("TMDB");
    expect(loaders.tmdb).toHaveBeenCalledWith("tv");
    expect(loaders.iqiyi).not.toHaveBeenCalled();
  });

  it("treats an unknown platform value as TMDB (old links keep working)", async () => {
    const loaders = fakeLoaders();
    const view = await resolvePlatformRanking("bilibili" as RankPlatform, "movie", loaders);
    expect(view.platform).toBe("tmdb");
    expect(view.degraded).toBe(false);
    expect(view.notice).toBeNull();
    expect(loaders.tmdb).toHaveBeenCalledWith("movie");
    expect(loaders.iqiyi).not.toHaveBeenCalled();
  });

  it("does not throw when TMDB itself rejects on the direct TMDB path", async () => {
    const loaders = fakeLoaders({
      tmdb: vi.fn(async (): Promise<RankingItem[]> => {
        throw new Error("tmdb down");
      }),
    });
    const view = await resolvePlatformRanking("tmdb", "movie", loaders);
    expect(view.items).toEqual([]);
    expect(view.degraded).toBe(false);
    expect(view.notice).toBeNull();
  });
});
