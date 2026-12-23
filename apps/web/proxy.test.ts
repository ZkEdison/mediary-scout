import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { proxy } from "./proxy";
import type { NextRequest } from "next/server";

/**
 * proxy 门禁判定的全组合覆盖。
 *
 * 这是「远程要登录、局域网免登录」的 Edge 侧实现。它只做 UX 层的重定向（权威判定在
 * 服务端 getCurrentAccountId()），但判错方向仍有代价：
 *  - 远程 + 无 session 却放行 → 用户看到空数据页而不是登录页（体验坏）
 *  - 局域网被误判成需登录 → 本地用户凭空多一道门（回归）
 *
 * 现行规则只有两个输入：是否 (多用户 || 远程)，以及有没有 session。
 * proxy 不再读 `mt_auth_required`，「有没有设过密码」不参与任何门禁判定。
 *
 * 内置虚拟 Emby 已下线：`/emby`、`/mediabrowser`、`/jellyfin` 以及 Emby/Jellyfin 根
 * 路径 API 段不再被重写或豁免门禁，全部按普通页面处理（远程要登录，最终 404）。
 * 新增的 `/api/strm/` 播放端点由 STRM token 自守，因此列在 handler-guarded 前缀里。
 */

// 本套件断言的是单用户行为。必须显式关掉多用户开关：若被 runner 设置或从
// 别的测试文件泄漏进来，proxy 会走「处处门禁」分支，断言就在悄悄测另一件事。
const prevMultiUser = process.env.MEDIA_TRACK_MULTI_USER;
beforeAll(() => {
  delete process.env.MEDIA_TRACK_MULTI_USER;
});
afterAll(() => {
  if (prevMultiUser !== undefined) {
    process.env.MEDIA_TRACK_MULTI_USER = prevMultiUser;
  } else {
    delete process.env.MEDIA_TRACK_MULTI_USER;
  }
});

const makeRequest = (opts: {
  path?: string;
  cf?: boolean;
  staleAuthCookie?: boolean;
  session?: boolean;
}): NextRequest => {
  const headers = new Headers();
  if (opts.cf) headers.set("cf-ray", "8f3abc-LAX");
  const cookies = new Map<string, { name: string; value: string }>();
  // `mt_auth_required` is no longer written by anything and no longer read by
  // proxy — the gate is (multi-user || remote) + session, full stop. It is kept
  // here ONLY as a representative stale cookie, to pin that a leftover cookie on
  // a long-lived browser cannot change a gate decision in either direction.
  // Setting it does NOT mean "a password is set"; proxy has no notion of that.
  if (opts.staleAuthCookie)
    cookies.set("mt_auth_required", { name: "mt_auth_required", value: "1" });
  if (opts.session) cookies.set("mt_session", { name: "mt_session", value: "sess.sig" });
  const path = opts.path ?? "/";
  const url = new URL(`http://localhost:3000${path}`);
  return {
    url: `http://localhost:3000${path}`,
    headers,
    cookies: { get: (name: string) => cookies.get(name) },
    nextUrl: {
      pathname: path.split("?")[0] ?? "/",
      clone: () => new URL(url.toString()),
      search: url.search,
    },
  } as unknown as NextRequest;
};

/** 判定结果：是否被重定向到 /login。 */
const redirectsToLogin = (req: NextRequest): boolean => {
  const res = proxy(req);
  return res.status >= 300 && res.status < 400 && (res.headers.get("location") ?? "").includes("/login");
};

const rewriteTarget = (req: NextRequest): string | null => {
  const res = proxy(req);
  return res.headers.get("x-middleware-rewrite");
};

/** 旧 Virtual Emby 入口（带前缀与根路径别名）——现在都必须走普通门禁且不再被重写。 */
const RETIRED_EMBY_PATHS = [
  "/emby",
  "/emby/System/Info/Public",
  "/emby/Users/AuthenticateByName",
  "/emby/Videos/mov_550/stream",
  "/System/Info/Public",
  "/system/ping",
  "/Users/AuthenticateByName",
  "/Users",
  "/Items?ParentId=lib_movies&Limit=20",
  "/Shows/tv_1399/Episodes?Season=1",
  "/Videos/mov_550/stream?Static=true",
  "/Library/MediaFolders",
  "/Search/Hints?SearchTerm=dune",
  "/Genres",
  "/mediabrowser/System/Info/Public",
  "/jellyfin/System/Info/Public",
  "/EMBY/System/Info/Public",
];

describe("proxy gate — single-user mode (multi-user off)", () => {
  it("局域网（无 CF 头）→ 直通，零摩擦（任何 cookie 状态下都一样）", () => {
    expect(redirectsToLogin(makeRequest({}))).toBe(false);
    // 局域网直通与 cookie 无关：带一个残留 cookie 也不得凭空多出一道门。
    expect(redirectsToLogin(makeRequest({ staleAuthCookie: true }))).toBe(false);
  });

  it("未设密码 + 远程 → 仍要重定向到 /login（那里给的是设置密码表单）", () => {
    // 旧规则是 passwordSet && isRemote，未设密码的实例对公网匿名访客直接放行。
    // 服务端修复后会返回 acct_unauthenticated，若 proxy 还放行，远程站主只会
    // 看到一个没有出口的空页面。两侧同规则：远程一律要 session。
    expect(redirectsToLogin(makeRequest({ cf: true }))).toBe(true);
  });

  it("远程 + 无 session → 重定向到登录（残留 cookie 不得放行）", () => {
    expect(redirectsToLogin(makeRequest({ staleAuthCookie: true, cf: true }))).toBe(true);
  });

  it("远程 + 有 session → 直通（残留 cookie 不影响）", () => {
    expect(redirectsToLogin(makeRequest({ staleAuthCookie: true, cf: true, session: true }))).toBe(
      false,
    );
  });

  it("远程 + 有 session → 直通（session 才是唯一判据）", () => {
    expect(redirectsToLogin(makeRequest({ cf: true, session: true }))).toBe(false);
  });

  it("三个 CF 头任一存在都算远程", () => {
    for (const header of ["cf-ray", "cdn-loop", "cf-connecting-ip"]) {
      const req = makeRequest({});
      req.headers.set(header, "x");
      expect(redirectsToLogin(req)).toBe(true);
    }
  });

  it("handler 自守的 API 前缀不被重定向（否则会把 JSON 端点变成 HTML 跳转）", () => {
    for (const path of [
      "/api/health",
      "/api/workflows/run",
      "/api/agent/step",
      "/api/update/busy",
      "/api/update/hold",
      // STRM 播放端点：播放器不带 session cookie，由路由自己校验 token（无效 → 401）。
      "/api/strm/stream/cs_115/f_1?token=abc",
    ]) {
      expect(redirectsToLogin(makeRequest({ cf: true, path }))).toBe(false);
    }
    // Path boundary check: similar-looking non-guarded paths must still be gated.
    for (const path of ["/api/strm-other", "/api/subtitles", "/api/strm"]) {
      expect(redirectsToLogin(makeRequest({ cf: true, path }))).toBe(true);
    }
  });

  it("已下线的 Emby 入口不再被内部重写，远程无 session 时按普通页面重定向到 /login", () => {
    for (const path of RETIRED_EMBY_PATHS) {
      // LAN: no rewrite to /emby/... anymore — the request falls through to Next (404).
      expect(rewriteTarget(makeRequest({ path }))).toBeNull();
      expect(redirectsToLogin(makeRequest({ path }))).toBe(false);
      // Remote without a session: treated like any other page → /login.
      expect(rewriteTarget(makeRequest({ cf: true, path }))).toBeNull();
      expect(redirectsToLogin(makeRequest({ cf: true, path }))).toBe(true);
      // Remote with a session: passes through to Next (404), never rewritten.
      expect(rewriteTarget(makeRequest({ cf: true, session: true, path }))).toBeNull();
      expect(redirectsToLogin(makeRequest({ cf: true, session: true, path }))).toBe(false);
    }
  });
});

describe("proxy gate — multi-user mode", () => {
  it("多用户：无 session 一律重定向，与来源和任何残留 cookie 无关", () => {
    process.env.MEDIA_TRACK_MULTI_USER = "1";
    try {
      expect(redirectsToLogin(makeRequest({}))).toBe(true); // LAN 也要登录
      expect(redirectsToLogin(makeRequest({ cf: true }))).toBe(true);
      expect(redirectsToLogin(makeRequest({ staleAuthCookie: true }))).toBe(true);
      expect(redirectsToLogin(makeRequest({ session: true }))).toBe(false);
      // Former root Emby routes are no longer rewritten or exempted.
      expect(rewriteTarget(makeRequest({ path: "/System/Info/Public" }))).toBeNull();
      expect(redirectsToLogin(makeRequest({ path: "/System/Info/Public" }))).toBe(true);
    } finally {
      delete process.env.MEDIA_TRACK_MULTI_USER;
    }
  });

  it("多用户、无 session：/api/update/busy 与 /api/update/hold 放行，/api/update/status 仍重定向", () => {
    process.env.MEDIA_TRACK_MULTI_USER = "1";
    try {
      expect(redirectsToLogin(makeRequest({ path: "/api/update/busy" }))).toBe(false);
      expect(redirectsToLogin(makeRequest({ path: "/api/update/hold" }))).toBe(false);
      expect(redirectsToLogin(makeRequest({ path: "/api/update/status" }))).toBe(true);
    } finally {
      delete process.env.MEDIA_TRACK_MULTI_USER;
    }
  });

  it("多用户、无 session：STRM 播放端点仍放行给路由自守", () => {
    process.env.MEDIA_TRACK_MULTI_USER = "1";
    try {
      expect(redirectsToLogin(makeRequest({ path: "/api/strm/stream/cs_115/f_1?token=abc" }))).toBe(false);
    } finally {
      delete process.env.MEDIA_TRACK_MULTI_USER;
    }
  });
});
