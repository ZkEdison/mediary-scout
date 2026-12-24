/**
 * Minimal Aliyun Drive (阿里云盘) client for the cross-cloud rapid-transfer
 * source side.
 *
 * Login uses the same web QR flow as the official web client (and OpenList):
 *   1. start an OAuth web session
 *   2. generate a passport QR code
 *   3. poll until the phone confirms, then decode the refresh token from bizExt
 *   4. exchange the refresh token for an access token
 *
 * Only read-only file metadata is requested here. Download URLs are fetched
 * lazily later by the range reader used for 115 rapid-upload verification.
 */

export const ALIYUN_OAUTH_AUTHORIZE_URL = "https://auth.aliyundrive.com/v2/oauth/authorize";
export const ALIYUN_PASSPORT_BASE_URL = "https://passport.aliyundrive.com";
// api.aliyundrive.com is reset/blocked from some NAS networks; api.alipan.com
// serves the same web-token endpoints (verified from the target fnOS host).
export const ALIYUN_WEB_API_BASE_URL = "https://api.alipan.com";

/** Public web-client id used by the Aliyun Drive web sign-in flow. */
const ALIYUN_WEB_CLIENT_ID = "25dzX3vbYqktVxyX";
const ALIYUN_WEB_REDIRECT_URI = "https://www.aliyundrive.com/sign/callback";
const ALIYUN_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
// get_download_url only returns a usable URL with the mobile-app headers
// (OpenList/aligo use the same x-canary / x-device-id / x-signature set).
const ALIYUN_APP_USER_AGENT =
  "AliApp(AYSD/5.8.0) com.alicloud.databox/37029260 Channel/36176927979800@rimet_android_5.8.0 language/zh-CN /Android Mobile/Xiaomi Redmi";
const ALIYUN_X_SIGNATURE =
  "f4b7bed5d8524a04051bd2da876dd79afe922b8205226d65855d02b267422adb1e0d8a816b021eaf5c36d101892180f79df655c5712b348c2a540ca136e6b22001";

export type AliyunFetch = typeof fetch;

export interface AliyunQrSession {
  codeContent: string;
  cookie: string;
  pollData: Record<string, string>;
  userAgent: string;
}

export type AliyunQrPollResult =
  | { status: "new" }
  | { status: "scanned" }
  | { status: "confirmed"; refreshToken: string }
  | { status: "expired" };

export interface AliyunTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export interface AliyunAccountInfo {
  userId: string | null;
  displayName: string | null;
  driveId: string;
}

export interface AliyunFileItem {
  fileId: string;
  name: string;
  isDir: boolean;
  size: number;
  /** Aliyun content_hash when the API returns SHA1; null means not exposed. */
  sha1: string | null;
  updatedAt: string | null;
}

function setCookieLines(headers: Headers): string[] {
  const withGetter = headers as unknown as { getSetCookie?: () => string[] };
  if (typeof withGetter.getSetCookie === "function") {
    return withGetter.getSetCookie();
  }
  const raw = headers.get("set-cookie");
  if (!raw) return [];
  // Fallback for runtimes without getSetCookie(). Expires attributes contain
  // commas, so split on commas followed by a cookie-name token only.
  return raw.split(/,(?=\s*[^;,\s]+=)/).map((part) => part.trim());
}

function mergeCookies(existing: Map<string, string>, headers: Headers): void {
  for (const line of setCookieLines(headers)) {
    const first = line.split(";", 1)[0] ?? "";
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (name) existing.set(name, value);
  }
}

function cookieHeader(cookies: Map<string, string>): string {
  return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

function errorMessage(json: unknown, fallback: string): string {
  if (json && typeof json === "object") {
    const record = json as Record<string, unknown>;
    for (const key of ["message", "msg", "error_description", "error"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return fallback;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Step 1+2: create a pending Aliyun Drive QR login session. */
export async function createAliyunQrLogin(
  fetchImpl: AliyunFetch = fetch,
): Promise<AliyunQrSession> {
  const authorize = new URL(ALIYUN_OAUTH_AUTHORIZE_URL);
  authorize.searchParams.set("login_type", "custom");
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("redirect_uri", ALIYUN_WEB_REDIRECT_URI);
  authorize.searchParams.set("client_id", ALIYUN_WEB_CLIENT_ID);
  authorize.searchParams.set("state", JSON.stringify({ origin: "https://www.aliyundrive.com" }));

  const cookies = new Map<string, string>();
  const authResponse = await fetchImpl(authorize.toString(), {
    method: "GET",
    redirect: "manual",
    headers: {
      "User-Agent": ALIYUN_USER_AGENT,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
  });
  mergeCookies(cookies, authResponse.headers);

  const generateUrl = `${ALIYUN_PASSPORT_BASE_URL}/newlogin/qrcode/generate.do?appName=aliyun_drive`;
  const generateResponse = await fetchImpl(generateUrl, {
    method: "GET",
    headers: {
      "User-Agent": ALIYUN_USER_AGENT,
      Referer: "https://www.aliyundrive.com/",
      Cookie: cookieHeader(cookies),
    },
  });
  mergeCookies(cookies, generateResponse.headers);
  const generated = await readJson(generateResponse);
  if (!generateResponse.ok) {
    throw new Error(`阿里云盘二维码生成失败：${errorMessage(generated, `HTTP ${generateResponse.status}`)}`);
  }
  const generatedData = (generated as { content?: { data?: Record<string, unknown> } } | null)?.content?.data;
  const codeContent = typeof generatedData?.["codeContent"] === "string" ? generatedData["codeContent"] : "";
  const t = generatedData?.["t"];
  const ck = generatedData?.["ck"];
  if (!generatedData || !codeContent || t === undefined || ck === undefined) {
    throw new Error("阿里云盘二维码响应缺少 codeContent / t / ck");
  }

  const pollData: Record<string, string> = {};
  for (const [key, value] of Object.entries(generatedData)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      pollData[key] = String(value);
    }
  }
  return {
    codeContent,
    cookie: cookieHeader(cookies),
    pollData,
    userAgent: ALIYUN_USER_AGENT,
  };
}

function decodeAliyunBizExt(bizExt: unknown): string | null {
  if (typeof bizExt !== "string" || !bizExt) return null;
  try {
    const decoded = Buffer.from(bizExt, "base64").toString("utf8");
    const parsed = JSON.parse(decoded) as {
      pds_login_result?: { refreshToken?: unknown; refresh_token?: unknown };
    };
    const token = parsed.pds_login_result?.refreshToken ?? parsed.pds_login_result?.refresh_token;
    return typeof token === "string" && token.trim() ? token.trim() : null;
  } catch {
    return null;
  }
}

/** Step 3: poll the QR login. Caller owns the pending session cookie. */
export async function pollAliyunQrLogin(
  session: AliyunQrSession,
  fetchImpl: AliyunFetch = fetch,
): Promise<AliyunQrPollResult> {
  const body = new URLSearchParams(session.pollData).toString();
  const response = await fetchImpl(
    `${ALIYUN_PASSPORT_BASE_URL}/newlogin/qrcode/query.do?appName=aliyun_drive`,
    {
      method: "POST",
      headers: {
        "User-Agent": session.userAgent,
        Referer: "https://www.aliyundrive.com/",
        Cookie: session.cookie,
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      },
      body,
    },
  );
  const json = await readJson(response);
  const data = (json as { content?: { data?: Record<string, unknown> } } | null)?.content?.data;
  const status = typeof data?.["qrCodeStatus"] === "string" ? data["qrCodeStatus"] : "";
  if (status === "CONFIRMED") {
    const refreshToken = decodeAliyunBizExt(data?.["bizExt"]);
    if (!refreshToken) {
      throw new Error("阿里云盘已确认登录，但响应中没有 refreshToken");
    }
    return { status: "confirmed", refreshToken };
  }
  if (status === "SCANED") return { status: "scanned" };
  if (status === "NEW") return { status: "new" };
  return { status: "expired" };
}

/** Step 4: exchange a refresh token for an access token. */
export async function refreshAliyunToken(
  refreshToken: string,
  fetchImpl: AliyunFetch = fetch,
): Promise<AliyunTokens> {
  const token = refreshToken.trim();
  if (!token) throw new Error("缺少阿里云盘 refresh_token");
  const response = await fetchImpl(`${ALIYUN_WEB_API_BASE_URL}/v2/account/token`, {
    method: "POST",
    signal: AbortSignal.timeout(45_000),
    headers: {
      "User-Agent": ALIYUN_USER_AGENT,
      "Content-Type": "application/json;charset=UTF-8",
      Accept: "application/json, text/plain, */*",
    },
    body: JSON.stringify({ refresh_token: token, grant_type: "refresh_token" }),
  });
  const json = await readJson(response);
  const record = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const accessToken = typeof record["access_token"] === "string" ? record["access_token"] : "";
  const nextRefresh = typeof record["refresh_token"] === "string" ? record["refresh_token"] : "";
  if (!response.ok || !accessToken || !nextRefresh) {
    throw new Error(`阿里云盘 token 刷新失败：${errorMessage(json, `HTTP ${response.status}`)}`);
  }
  return {
    accessToken,
    refreshToken: nextRefresh,
    expiresIn: Number(record["expires_in"]) || 0,
  };
}

function authHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    "User-Agent": ALIYUN_USER_AGENT,
    Accept: "application/json, text/plain, */*",
    "Content-Type": "application/json;charset=UTF-8",
  };
}

/** Resolve the account's default drive + display name. */
export async function getAliyunAccountInfo(
  accessToken: string,
  fetchImpl: AliyunFetch = fetch,
): Promise<AliyunAccountInfo> {
  // Web-token API: /v2/user/get + /v2/drive/get_default_drive. The Open API
  // endpoint /adrive/v1.0/user/getDriveInfo is NOT available to web tokens
  // (it answers "uri(/v1.0/user/getDriveInfo) not exist").
  const userResponse = await fetchImpl(`${ALIYUN_WEB_API_BASE_URL}/v2/user/get`, {
    method: "POST",
    headers: authHeaders(accessToken),
    body: "{}",
  });
  const userJson = await readJson(userResponse);
  const userRecord = (userJson && typeof userJson === "object" ? userJson : {}) as Record<string, unknown>;
  const userId = typeof userRecord["user_id"] === "string" ? userRecord["user_id"] : "";
  if (!userResponse.ok || !userId) {
    throw new Error(`阿里云盘获取用户信息失败：${errorMessage(userJson, `HTTP ${userResponse.status}`)}`);
  }
  const candidateName = userRecord["nick_name"] ?? userRecord["user_name"] ?? userRecord["name"];
  const displayName = typeof candidateName === "string" && candidateName.trim() ? candidateName.trim() : null;

  const driveResponse = await fetchImpl(`${ALIYUN_WEB_API_BASE_URL}/v2/drive/get_default_drive`, {
    method: "POST",
    headers: authHeaders(accessToken),
    body: JSON.stringify({ user_id: userId }),
  });
  const driveJson = await readJson(driveResponse);
  const driveRecord = (driveJson && typeof driveJson === "object" ? driveJson : {}) as Record<string, unknown>;
  const driveId = String(driveRecord["drive_id"] ?? driveRecord["default_drive_id"] ?? "").trim();
  if (!driveResponse.ok || !driveId) {
    throw new Error(`阿里云盘获取默认网盘失败：${errorMessage(driveJson, `HTTP ${driveResponse.status}`)}`);
  }
  const driveName = typeof driveRecord["drive_name"] === "string" && driveRecord["drive_name"].trim()
    ? driveRecord["drive_name"].trim()
    : null;
  return { userId, displayName: displayName ?? driveName, driveId };
}

/** List one directory. SHA1 is exposed as `sha1` when content_hash is SHA1. */
export async function listAliyunFiles(
  accessToken: string,
  driveId: string,
  parentFileId = "root",
  fetchImpl: AliyunFetch = fetch,
): Promise<{ items: AliyunFileItem[]; nextMarker: string | null }> {
  // Explicitly request content_hash (the web default field mask omits it).
  const jsonmask =
    "next_marker,items(name,file_id,drive_id,type,size,created_at,updated_at,category,file_extension,parent_file_id,mime_type,content_hash,content_hash_name)";
  const response = await fetchImpl(
    `${ALIYUN_WEB_API_BASE_URL}/adrive/v3/file/list?jsonmask=${encodeURIComponent(jsonmask)}`,
    {
    method: "POST",
    signal: AbortSignal.timeout(45_000),
    headers: authHeaders(accessToken),
    body: JSON.stringify({
      drive_id: driveId,
      parent_file_id: parentFileId,
      limit: 100,
      marker: "",
      order_by: "name",
      order_direction: "ASC",
      fields: "*",
    }),
    },
  );
  const json = await readJson(response);
  const record = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(`阿里云盘列目录失败：${errorMessage(json, `HTTP ${response.status}`)}`);
  }
  const rawItems = Array.isArray(record["items"]) ? record["items"] : [];
  const items: AliyunFileItem[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const fileId = String(item["file_id"] ?? "").trim();
    const name = String(item["name"] ?? "").trim();
    if (!fileId || !name) continue;
    const rawHash = typeof item["content_hash"] === "string" ? item["content_hash"].trim() : "";
    const hashName = String(item["content_hash_name"] ?? "").toLowerCase();
    const sha1 = rawHash && (hashName === "sha1" || rawHash.length === 40) ? rawHash : null;
    items.push({
      fileId,
      name,
      isDir: item["type"] === "folder",
      size: Number(item["size"]) || 0,
      sha1,
      updatedAt: typeof item["updated_at"] === "string" ? item["updated_at"] : null,
    });
  }
  const nextMarker = typeof record["next_marker"] === "string" && record["next_marker"] ? record["next_marker"] : null;
  return { items, nextMarker };
}

/** Download URL for a file (used later by the source range reader). */
export async function getAliyunDownloadUrl(
  accessToken: string,
  driveId: string,
  fileId: string,
  fetchImpl: AliyunFetch = fetch,
): Promise<string> {
  const response = await fetchImpl(`${ALIYUN_WEB_API_BASE_URL}/v2/file/get_download_url`, {
    method: "POST",
    signal: AbortSignal.timeout(45_000),
    headers: {
      ...authHeaders(accessToken),
      "User-Agent": ALIYUN_APP_USER_AGENT,
      Referer: "https://aliyundrive.com",
      "x-canary": "client=Android,app=adrive,version=v5.8.0",
      "x-device-id": randomUUID().replace(/-/g, ""),
      "x-signature": ALIYUN_X_SIGNATURE,
    },
    body: JSON.stringify({ drive_id: driveId, file_id: fileId, expire_sec: 600 }),
  });
  const json = await readJson(response);
  const record = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const url = typeof record["url"] === "string" ? record["url"] : "";
  if (!response.ok || !url) {
    throw new Error(`阿里云盘获取下载地址失败：${errorMessage(json, `HTTP ${response.status}`)}`);
  }
  return url;
}

// ── Share links ─────────────────────────────────────────────────────────────

/** Extract the share id from an alipan.com / aliyundrive.com share URL. */
export function parseAliyunShareId(input: string): string | null {
  const trimmed = input.trim();
  // Anchor at the start: a lookalike host such as evilalipan.com must not be
  // accepted as an Aliyun share (it would otherwise pass the candidate filter
  // and fail only at transfer time).
  const match = /^(?:https?:\/\/)?(?:www\.)?(?:alipan|aliyundrive)\.com\/s\/([A-Za-z0-9]+)/i.exec(trimmed);
  return match?.[1] ?? null;
}

export interface AliyunShareInfo {
  shareId: string;
  shareName: string;
  fileCount: number;
  hasPassword: boolean;
}

/** Anonymous share metadata (no login needed). */
export async function getAliyunShareInfo(
  shareId: string,
  fetchImpl: AliyunFetch = fetch,
): Promise<AliyunShareInfo> {
  const response = await fetchImpl(`${ALIYUN_WEB_API_BASE_URL}/adrive/v2/share_link/get_share_by_anonymous`, {
    method: "POST",
    headers: {
      "User-Agent": ALIYUN_USER_AGENT,
      "Content-Type": "application/json;charset=UTF-8",
      Accept: "application/json, text/plain, */*",
    },
    body: JSON.stringify({ share_id: shareId }),
  });
  const json = await readJson(response);
  const record = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(`阿里云盘分享信息获取失败：${errorMessage(json, `HTTP ${response.status}`)}`);
  }
  const shareName = String(record["share_name"] ?? record["display_name"] ?? record["share_title"] ?? "").trim();
  return {
    shareId,
    shareName,
    fileCount: Number(record["file_count"]) || 0,
    hasPassword: record["has_pwd"] === true,
  };
}

/** Exchange a share id (+ optional password) for the short-lived share token. */
export async function getAliyunShareToken(
  shareId: string,
  sharePwd = "",
  fetchImpl: AliyunFetch = fetch,
): Promise<{ shareToken: string; expiresIn: number }> {
  const response = await fetchImpl(`${ALIYUN_WEB_API_BASE_URL}/v2/share_link/get_share_token`, {
    method: "POST",
    signal: AbortSignal.timeout(45_000),
    headers: {
      "User-Agent": ALIYUN_USER_AGENT,
      "Content-Type": "application/json;charset=UTF-8",
      Accept: "application/json, text/plain, */*",
    },
    body: JSON.stringify({ share_id: shareId, share_pwd: sharePwd }),
  });
  const json = await readJson(response);
  const record = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const shareToken = typeof record["share_token"] === "string" ? record["share_token"] : "";
  if (!response.ok || !shareToken) {
    throw new Error(`阿里云盘分享提取失败：${errorMessage(json, `HTTP ${response.status}`)}`);
  }
  return { shareToken, expiresIn: Number(record["expires_in"]) || 0 };
}

/** List one directory inside a share. Share listings do NOT expose SHA1. */
export async function listAliyunShareFiles(
  input: {
    shareId: string;
    shareToken: string;
    parentFileId?: string;
    accessToken?: string;
  },
  fetchImpl: AliyunFetch = fetch,
): Promise<{ items: AliyunFileItem[]; nextMarker: string | null }> {
  const jsonmask =
    "next_marker,items(name,file_id,drive_id,type,size,created_at,updated_at,category,file_extension,parent_file_id,mime_type,content_hash,content_hash_name)";
  const response = await fetchImpl(
    `${ALIYUN_WEB_API_BASE_URL}/adrive/v3/file/list?jsonmask=${encodeURIComponent(jsonmask)}`,
    {
      method: "POST",
      signal: AbortSignal.timeout(45_000),
      headers: {
        ...(input.accessToken ? authHeaders(input.accessToken) : { "User-Agent": ALIYUN_USER_AGENT, Accept: "application/json, text/plain, */*" }),
        "x-share-token": input.shareToken,
      },
      body: JSON.stringify({
        share_id: input.shareId,
        parent_file_id: input.parentFileId ?? "root",
        limit: 100,
        marker: "",
        order_by: "name",
        order_direction: "ASC",
        fields: "*",
      }),
    },
  );
  const json = await readJson(response);
  const record = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(`阿里云盘分享列目录失败：${errorMessage(json, `HTTP ${response.status}`)}`);
  }
  const items: AliyunFileItem[] = [];
  for (const raw of Array.isArray(record["items"]) ? record["items"] : []) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const fileId = String(item["file_id"] ?? "").trim();
    const name = String(item["name"] ?? "").trim();
    if (!fileId || !name) continue;
    items.push({
      fileId,
      name,
      isDir: item["type"] === "folder",
      size: Number(item["size"]) || 0,
      sha1: null,
      updatedAt: typeof item["updated_at"] === "string" ? item["updated_at"] : null,
    });
  }
  const nextMarker = typeof record["next_marker"] === "string" && record["next_marker"] ? record["next_marker"] : null;
  return { items, nextMarker };
}

/** Save a share file/folder into the user's own Aliyun Drive. */
export async function saveAliyunShareFile(input: {
  accessToken: string;
  driveId: string;
  shareId: string;
  shareToken: string;
  fileId: string;
  toParentFileId?: string;
  autoRename?: boolean;
  fetchImpl?: AliyunFetch;
}): Promise<{ driveId: string; fileId: string }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const response = await fetchImpl(`${ALIYUN_WEB_API_BASE_URL}/v2/file/copy`, {
    method: "POST",
    signal: AbortSignal.timeout(45_000),
    headers: { ...authHeaders(input.accessToken), "x-share-token": input.shareToken },
    body: JSON.stringify({
      share_id: input.shareId,
      file_id: input.fileId,
      to_parent_file_id: input.toParentFileId ?? "root",
      to_drive_id: input.driveId,
      auto_rename: input.autoRename !== false,
    }),
  });
  const json = await readJson(response);
  const record = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const fileId = String(record["file_id"] ?? "").trim();
  if (!response.ok || !fileId) {
    throw new Error(`阿里云盘分享转存失败：${errorMessage(json, `HTTP ${response.status}`)}`);
  }
  return { driveId: String(record["drive_id"] ?? input.driveId), fileId };
}

/** Move one own-drive file/folder to the Aliyun recycle bin (used to clean up
 *  the intermediate copy after a verified 115 rapid upload). */
export async function trashAliyunFile(
  accessToken: string,
  driveId: string,
  fileId: string,
  fetchImpl: AliyunFetch = fetch,
): Promise<{ asyncTaskId: string }> {
  const response = await fetchImpl(`${ALIYUN_WEB_API_BASE_URL}/v2/recyclebin/trash`, {
    method: "POST",
    headers: authHeaders(accessToken),
    body: JSON.stringify({ drive_id: driveId, file_id: fileId }),
  });
  const json = await readJson(response);
  const record = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(`阿里云盘清理中转文件失败：${errorMessage(json, `HTTP ${response.status}`)}`);
  }
  return { asyncTaskId: typeof record["async_task_id"] === "string" ? record["async_task_id"] : "" };
}

/** Permanently delete an own-drive file/folder. Used for intermediate copies
 *  after a verified 115 hit, so they do not keep occupying the 100GB quota via
 *  the recycle bin. */
export async function deleteAliyunFile(
  accessToken: string,
  driveId: string,
  fileId: string,
  fetchImpl: AliyunFetch = fetch,
): Promise<void> {
  const response = await fetchImpl(`${ALIYUN_WEB_API_BASE_URL}/v2/file/delete`, {
    method: "POST",
    signal: AbortSignal.timeout(45_000),
    headers: authHeaders(accessToken),
    body: JSON.stringify({ drive_id: driveId, file_id: fileId }),
  });
  if (!response.ok) {
    const json = await readJson(response);
    throw new Error(`阿里云盘彻底删除中转文件失败：${errorMessage(json, `HTTP ${response.status}`)}`);
  }
}
import { randomUUID } from "node:crypto";
