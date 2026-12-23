import Link from "next/link";
import { Film, RefreshCw, Search, TriangleAlert } from "lucide-react";
import {
  getPlatformRanking,
  KIND_LABELS,
  RANK_PLATFORM_META,
  RANK_PLATFORM_ORDER,
  type RankPlatform,
} from "../lib/platform-rankings";
import { TRENDING_KIND_ORDER, type TrendingKind } from "../lib/trending";

/** Build the URL for a platform/kind pill. TMDB (the default) keeps the old
 *  `?trending=<kind>` shape so existing links keep working; other platforms add
 *  `?rank=<platform>&trending=<kind>`. `basePath` is `/` or `/w/<id>` and never
 *  carries a query, so `?` is always the correct separator. */
function rankingHref(basePath: string, platform: RankPlatform, kind: TrendingKind): string {
  const params = new URLSearchParams();
  if (platform !== "tmdb") params.set("rank", platform);
  params.set("trending", kind);
  return `${basePath}?${params.toString()}`;
}

/** The search page's empty-state discovery block: 多平台热榜（TMDB / 爱奇艺 /
 *  优酷 / 腾讯视频 / Netflix），每个平台支持 电影/剧集/动漫 切换。
 *
 *  - `?trending=movie|tv|anime` (old contract) picks the kind; `?rank=` picks the
 *    platform and defaults to `tmdb`.
 *  - All items the platform returned are shown (no 12-item cut).
 *  - A platform fetch that fails / is empty / has no such chart (Netflix 动漫)
 *    degrades to TMDB 热门 with a short notice instead of failing the page.
 *  - If even TMDB has nothing, fall back to the original 「输入目标名称」 placeholder.
 *  - Every card still navigates to `?q=<title>` so the pick lands in the normal
 *    search results flow where the user explicitly chooses 获取. */
export async function TrendingRow({
  activeKind,
  activePlatform = "tmdb",
  basePath,
}: {
  activeKind: TrendingKind;
  activePlatform?: RankPlatform;
  basePath: string;
}) {
  const view = await getPlatformRanking(activePlatform, activeKind);
  if (view.items.length === 0) {
    return (
      <div className="quiet-state">
        <Search size={24} aria-hidden />
        <strong>输入目标名称</strong>
        <span>{view.notice ?? "搜索后才会请求元数据。"}</span>
      </div>
    );
  }
  const hasLandscapeArt = view.items.some((item) => item.posterShape === "landscape");
  const kindLabel = KIND_LABELS[activeKind];
  return (
    <section className="trending" aria-label="热门榜单">
      <div className="trending-head">
        <div className="trending-tabs">
          <h2>热门榜单</h2>
          <div className="trending-platforms" role="group" aria-label="榜单平台">
            {RANK_PLATFORM_ORDER.map((platform) => {
              const active = platform === activePlatform;
              return (
                <Link
                  key={platform}
                  className={`filter-pill ${active ? "is-active" : ""}`}
                  href={rankingHref(basePath, platform, activeKind)}
                  aria-current={active ? "page" : undefined}
                >
                  {RANK_PLATFORM_META[platform].label}
                </Link>
              );
            })}
          </div>
        </div>
        <span className="trending-note">
          <RefreshCw size={12} aria-hidden /> {view.sourceNote}
        </span>
      </div>
      <div className="trending-kinds" role="group" aria-label="榜单分类">
        <span className="trending-kinds-label">分类</span>
        {TRENDING_KIND_ORDER.map((kind) => {
          const active = kind === activeKind;
          return (
            <Link
              key={kind}
              className={`filter-pill ${active ? "is-active" : ""}`}
              href={rankingHref(basePath, activePlatform, kind)}
              aria-current={active ? "page" : undefined}
            >
              {KIND_LABELS[kind]}
            </Link>
          );
        })}
        <span className="trending-count">共 {view.items.length} 条</span>
      </div>
      {view.degraded && view.notice ? (
        <p className="trending-notice" role="status">
          <TriangleAlert size={13} aria-hidden /> {view.notice}
        </p>
      ) : null}
      <div className={`trending-grid${hasLandscapeArt ? " is-wide" : ""}`}>
        {view.items.map((item, index) => (
          <Link
            key={`${item.rank}_${item.title}_${index}`}
            className="trending-card"
            href={`${basePath}?q=${encodeURIComponent(item.title)}`}
            title={item.note ?? undefined}
          >
            <div
              className={`trending-poster${item.posterShape === "landscape" ? " is-landscape" : ""}`}
            >
              {item.posterUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={item.posterUrl}
                  alt=""
                  loading="lazy"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <Film size={24} aria-hidden />
              )}
              <span className="trending-rank">#{item.rank}</span>
            </div>
            <span className="trending-title">{item.title}</span>
            <span className="trending-meta">
              {item.year !== null ? `${item.year} · ${kindLabel}` : kindLabel}
            </span>
          </Link>
        ))}
      </div>
    </section>
  );
}
