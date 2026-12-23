import { describe, expect, it } from "vitest";
import {
  createAliyunQrLogin,
  getAliyunAccountInfo,
  getAliyunShareInfo,
  getAliyunShareToken,
  listAliyunFiles,
  listAliyunShareFiles,
  parseAliyunShareId,
  pollAliyunQrLogin,
  refreshAliyunToken,
  saveAliyunShareFile,
} from "./aliyun-drive-client.js";

function jsonResponse(body: unknown, setCookies: string[] = []): Response {
  const headers = new Headers({ "content-type": "application/json" });
  for (const cookie of setCookies) headers.append("set-cookie", cookie);
  return new Response(JSON.stringify(body), { status: 200, headers });
}

describe("Aliyun Drive web QR client", () => {
  it("creates a QR session and carries cookies from auth + generate into polling", async () => {
    const calls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.startsWith("https://auth.aliyundrive.com/v2/oauth/authorize")) {
        return new Response("", { status: 302, headers: { "set-cookie": "_tb_token_=auth-token; Path=/" } });
      }
      if (url.includes("/newlogin/qrcode/generate.do")) {
        return jsonResponse(
          {
            content: {
              data: {
                t: 1797918446252,
                ck: "ck-123",
                codeContent: "https://passport.aliyundrive.com/qrcodeCheck.htm?lgToken=abc",
                resultCode: 100,
                processFinished: true,
              },
            },
          },
          ["SESSIONID=session-123; HttpOnly; Path=/"],
        );
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof fetch;

    const session = await createAliyunQrLogin(fakeFetch);
    expect(session.codeContent).toContain("qrcodeCheck.htm");
    expect(session.cookie).toContain("_tb_token_=auth-token");
    expect(session.cookie).toContain("SESSIONID=session-123");
    expect(session.pollData).toMatchObject({ t: "1797918446252", ck: "ck-123" });
    expect(calls).toHaveLength(2);
  });

  it("polls NEW / SCANED and decodes CONFIRMED bizExt refreshToken", async () => {
    const bizExt = Buffer.from(
      JSON.stringify({ pds_login_result: { refreshToken: "refresh-from-qr" } }),
      "utf8",
    ).toString("base64");
    let pollCount = 0;
    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      expect(body).toContain("t=1797918446252");
      expect(body).toContain("ck=ck-123");
      expect(new Headers(init?.headers).get("cookie")).toContain("SESSIONID=session-123");
      pollCount += 1;
      if (pollCount === 1) return jsonResponse({ content: { data: { qrCodeStatus: "NEW" } } });
      if (pollCount === 2) return jsonResponse({ content: { data: { qrCodeStatus: "SCANED" } } });
      return jsonResponse({ content: { data: { qrCodeStatus: "CONFIRMED", bizExt } } });
    }) as typeof fetch;
    const session = {
      codeContent: "qr",
      cookie: "_tb_token_=auth-token; SESSIONID=session-123",
      pollData: { t: "1797918446252", ck: "ck-123" },
      userAgent: "test-ua",
    };
    expect(await pollAliyunQrLogin(session, fakeFetch)).toEqual({ status: "new" });
    expect(await pollAliyunQrLogin(session, fakeFetch)).toEqual({ status: "scanned" });
    expect(await pollAliyunQrLogin(session, fakeFetch)).toEqual({
      status: "confirmed",
      refreshToken: "refresh-from-qr",
    });
  });

  it("maps a non-confirmed status to expired", async () => {
    const fakeFetch = (async () =>
      jsonResponse({ content: { data: { qrCodeStatus: "EXPIRED" } } })) as typeof fetch;
    expect(
      await pollAliyunQrLogin(
        { codeContent: "qr", cookie: "", pollData: { t: "1", ck: "2" }, userAgent: "ua" },
        fakeFetch,
      ),
    ).toEqual({ status: "expired" });
  });

  it("refreshes token and preserves rotated refresh token", async () => {
    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      expect(body).toEqual({ refresh_token: "old-refresh", grant_type: "refresh_token" });
      return jsonResponse({
        access_token: "access-1",
        refresh_token: "new-refresh",
        expires_in: 7200,
      });
    }) as typeof fetch;
    await expect(refreshAliyunToken("old-refresh", fakeFetch)).resolves.toEqual({
      accessToken: "access-1",
      refreshToken: "new-refresh",
      expiresIn: 7200,
    });
  });

  it("reads drive info and lists files with SHA1 content_hash", async () => {
    const calls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer access-1");
      if (url.endsWith("/v2/user/get")) {
        return jsonResponse({ nick_name: "测试账号", user_id: "user-1" });
      }
      if (url.endsWith("/v2/drive/get_default_drive")) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body["user_id"]).toBe("user-1");
        return jsonResponse({ drive_id: "drive-1", drive_name: "我的阿里云盘" });
      }
      if (url.includes("/adrive/v3/file/list")) {
        expect(url).toContain("content_hash");
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body["drive_id"]).toBe("drive-1");
        return jsonResponse({
          items: [
            {
              file_id: "f1",
              name: "电影.mkv",
              type: "file",
              size: 123456,
              content_hash: "A".repeat(40),
              content_hash_name: "sha1",
              updated_at: "2026-01-01T00:00:00Z",
            },
            { file_id: "d1", name: "文件夹", type: "folder", size: 0 },
          ],
          next_marker: "",
        });
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof fetch;

    const info = await getAliyunAccountInfo("access-1", fakeFetch);
    expect(info).toEqual({ driveId: "drive-1", userId: "user-1", displayName: "测试账号" });
    const result = await listAliyunFiles("access-1", "drive-1", "root", fakeFetch);
    expect(result.nextMarker).toBeNull();
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({
      fileId: "f1",
      name: "电影.mkv",
      isDir: false,
      size: 123456,
      sha1: "A".repeat(40),
    });
    expect(result.items[1]).toMatchObject({ fileId: "d1", isDir: true, sha1: null });
    expect(calls).toHaveLength(3);
  });

  it("parses share URLs and runs share token → list → save", async () => {
    expect(parseAliyunShareId("https://www.alipan.com/s/Jj3555EpX6i")).toBe("Jj3555EpX6i");
    expect(parseAliyunShareId("https://www.aliyundrive.com/s/abc123")).toBe("abc123");
    expect(parseAliyunShareId("https://example.com/s/abc")).toBeNull();
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v2/share_link/get_share_token")) {
        expect(JSON.parse(String(init?.body))).toEqual({ share_id: "Jj3555EpX6i", share_pwd: "" });
        return jsonResponse({ share_token: "share-token", expires_in: 7200 });
      }
      if (url.endsWith("/adrive/v2/share_link/get_share_by_anonymous")) {
        return jsonResponse({ share_name: "测试分享", file_count: 3, has_pwd: false });
      }
      if (url.includes("/adrive/v3/file/list")) {
        expect(new Headers(init?.headers).get("x-share-token")).toBe("share-token");
        return jsonResponse({
          items: [
            { file_id: "f1", name: "S01E01.mkv", type: "file", size: 100, content_hash: "A".repeat(40), content_hash_name: "sha1" },
            { file_id: "d1", name: "Season 1", type: "folder" },
          ],
        });
      }
      if (url.endsWith("/v2/file/copy")) {
        expect(new Headers(init?.headers).get("x-share-token")).toBe("share-token");
        return jsonResponse({ drive_id: "drive-1", file_id: "saved-1" });
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof fetch;

    expect(await getAliyunShareInfo("Jj3555EpX6i", fakeFetch)).toEqual({
      shareId: "Jj3555EpX6i",
      shareName: "测试分享",
      fileCount: 3,
      hasPassword: false,
    });
    expect(await getAliyunShareToken("Jj3555EpX6i", "", fakeFetch)).toEqual({ shareToken: "share-token", expiresIn: 7200 });
    const listed = await listAliyunShareFiles({ shareId: "Jj3555EpX6i", shareToken: "share-token" }, fakeFetch);
    // Share listings do not expose SHA1; the own-drive listing does.
    expect(listed.items[0]).toMatchObject({ fileId: "f1", sha1: null, isDir: false });
    expect(listed.items[1]).toMatchObject({ fileId: "d1", isDir: true });
    expect(
      await saveAliyunShareFile({
        accessToken: "access-1",
        driveId: "drive-1",
        shareId: "Jj3555EpX6i",
        shareToken: "share-token",
        fileId: "f1",
        fetchImpl: fakeFetch,
      }),
    ).toEqual({ driveId: "drive-1", fileId: "saved-1" });
  });
});
