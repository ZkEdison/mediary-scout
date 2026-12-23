import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  DEFAULT_ACCOUNT_ID,
  InMemoryWorkflowRepository,
  ensureStrmAccessToken,
  type ConnectedStorage,
} from "@media-track/workflow";

vi.mock("../../../../../../lib/workflow-runtime", () => ({
  getWorkflowRepository: vi.fn(),
  createPlaybackExecutorForStorage: vi.fn(),
}));

import { GET, HEAD } from "./route";
import {
  createPlaybackExecutorForStorage,
  getWorkflowRepository,
} from "../../../../../../lib/workflow-runtime";

const repo = new InMemoryWorkflowRepository();
await repo.createAccount({
  id: "acct_other",
  username: "other",
  passwordHash: "x",
  groupId: null,
  isOwner: false,
  createdAt: "2026-01-01T00:00:00.000Z",
});
let token = "";
const getDownloadUrl = vi.fn();
const otherToken = "b".repeat(48);

function drive(over: Partial<ConnectedStorage> = {}): ConnectedStorage {
  return {
    id: "cs_115",
    accountId: DEFAULT_ACCOUNT_ID,
    provider: "pan115",
    providerUid: "u115",
    label: "主 115",
    payload: { cookie: "UID=secret-cookie" },
    rootCid: "r",
    moviesCid: "m",
    tvCid: "t",
    animeCid: "a",
    status: "active",
    frozenReason: null,
    frozenAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function req(opts: { token?: string | null; method?: string; userAgent?: string; storageId?: string; fileId?: string } = {}) {
  const storageId = opts.storageId ?? "cs_115";
  const fileId = opts.fileId ?? "f_1";
  const query = opts.token === null ? "" : `?token=${encodeURIComponent(opts.token ?? token)}`;
  const headers: Record<string, string> = {};
  if (opts.userAgent) headers["user-agent"] = opts.userAgent;
  return new NextRequest(`http://localhost:3300/api/strm/stream/${storageId}/${fileId}${query}`, {
    method: opts.method ?? "GET",
    headers,
  });
}

const ctx = (storageId = "cs_115", fileId = "f_1") => ({
  params: Promise.resolve({ storageId, fileId }),
});

beforeEach(async () => {
  vi.clearAllMocks();
  await repo.upsertConnectedStorage(drive());
  await repo.upsertConnectedStorage(
    drive({ id: "cs_other", accountId: "acct_other", providerUid: "u-other" }),
  );
  token = await ensureStrmAccessToken(repo, DEFAULT_ACCOUNT_ID);
  await repo.setAccountSetting("acct_other", "strm_access_token", otherToken);
  getDownloadUrl.mockResolvedValue({
    url: "https://cdn.example.com/media/f_1?sign=abc",
    headers: { "User-Agent": "Infuse/8" },
    supportsRedirect: true,
    userAgentBound: true,
  });
  vi.mocked(getWorkflowRepository).mockReturnValue(repo);
  vi.mocked(createPlaybackExecutorForStorage).mockReturnValue({
    getDownloadUrl,
  } as unknown as ReturnType<typeof createPlaybackExecutorForStorage>);
});

describe("GET/HEAD /api/strm/stream/[storageId]/[fileId]", () => {
  it("rejects a missing or invalid token with 401 and never resolves a link", async () => {
    for (const bad of [null, "", "wrong-token"]) {
      const res = await GET(req({ token: bad }), ctx());
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(getDownloadUrl).not.toHaveBeenCalled();
  });

  it("302-redirects to the resolved CDN URL for a valid token and scoped storage", async () => {
    const res = await GET(req({ userAgent: "Infuse/8" }), ctx());
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://cdn.example.com/media/f_1?sign=abc");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(createPlaybackExecutorForStorage).toHaveBeenCalledWith(
      expect.objectContaining({ id: "cs_115", provider: "pan115" }),
    );
    expect(getDownloadUrl).toHaveBeenCalledWith(
      expect.objectContaining({ fileId: "f_1", userAgent: "Infuse/8" }),
    );
  });

  it("HEAD returns the same 302 Location without a body", async () => {
    const res = await HEAD(req({ method: "HEAD" }), ctx());
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://cdn.example.com/media/f_1?sign=abc");
    expect(res.body).toBeNull();
  });

  it("404s a storage that is not owned by the token's account", async () => {
    const res = await GET(req({ token, storageId: "cs_other", fileId: "f_1" }), ctx("cs_other", "f_1"));
    expect(res.status).toBe(404);
    expect(getDownloadUrl).not.toHaveBeenCalled();

    // The other account's own token can use it, but its token cannot be used by acct_default's.
    const otherRes = await GET(
      req({ token: otherToken, storageId: "cs_other", fileId: "f_1" }),
      ctx("cs_other", "f_1"),
    );
    expect(otherRes.status).toBe(302);
  });

  it("502s with a readable hint when the drive requires proxying (supportsRedirect=false)", async () => {
    getDownloadUrl.mockResolvedValue({
      url: "https://proxy.example.com/f_1",
      headers: { Cookie: "secret" },
      supportsRedirect: false,
    });
    const res = await GET(req(), ctx());
    expect(res.status).toBe(502);
    const body = await res.text();
    expect(body).toContain("115");
    expect(body).not.toContain("secret");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("502s without leaking the token or cookies when link resolution throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      getDownloadUrl.mockRejectedValue(new Error("upstream failed cookie=UID=secret-cookie"));
      const res = await GET(req(), ctx());
      expect(res.status).toBe(502);
      const body = await res.text();
      expect(body).not.toContain(token);
      expect(body).not.toContain("secret-cookie");
      expect(body).toContain("解析网盘播放直链失败");
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
