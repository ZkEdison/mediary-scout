import type { NextRequest } from "next/server";
import {
  resolveAccountIdByStrmToken,
  type ConnectedStorage,
  type DriveDownloadLink,
} from "@media-track/workflow";
import {
  createPlaybackExecutorForStorage,
  getWorkflowRepository,
} from "../../../../../../lib/workflow-runtime";

/**
 * Stable STRM playback endpoint:
 *
 *   GET/HEAD /api/strm/stream/<storageId>/<fileId>?token=<strm_access_token>
 *
 * The token is a per-account secret capability stored in `account_settings`
 * (`strm_access_token`) and embedded into every generated `.strm` file. It is
 * validated in constant time; the request is NOT gated by the web session (players
 * never carry the session cookie), which is why `proxy.ts` lists `/api/strm/` as a
 * handler-guarded API prefix.
 *
 * On success the cloud drive's fresh download URL is returned as an HTTP 302 so
 * the player streams directly from the CDN. 115 (the primary target) works this
 * way. Drives whose `getDownloadUrl` reports `supportsRedirect: false` (夸克/UC
 * need cookie/referer-bound Range proxying) are NOT proxied here: we answer 502
 * with a readable message instead of exposing a half-working stream.
 *
 * Note: `nextConfig.cacheComponents` is enabled in this app, so route segment
 * config (`export const dynamic = ...`) is not allowed here. The handler reads
 * `request` (cookies-free, token query) and always answers `Cache-Control: no-store`,
 * which keeps it dynamic.
 */
const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
} as const;

function textResponse(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", ...NO_STORE_HEADERS },
  });
}

async function handle(
  request: NextRequest,
  context: { params: Promise<{ storageId: string; fileId: string }> },
): Promise<Response> {
  const { storageId, fileId } = await context.params;
  const token = request.nextUrl.searchParams.get("token");

  let repository: ReturnType<typeof getWorkflowRepository>;
  try {
    repository = getWorkflowRepository();
  } catch (error) {
    console.warn(
      `[strm] repository unavailable: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    return textResponse("STRM 播放服务暂时不可用（无法连接数据库），请稍后重试。", 503);
  }

  let accountId: string | null = null;
  try {
    accountId = await resolveAccountIdByStrmToken(repository, token);
  } catch (error) {
    console.warn(
      `[strm] token lookup failed: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  }
  if (!accountId) {
    return textResponse("STRM token 无效或已重置，请在设置页重新生成 STRM 文件。", 401);
  }
  if (!storageId || !fileId) {
    return textResponse("缺少 storageId 或 fileId。", 400);
  }

  // Scope the storage lookup to the token's account: a valid token for account A
  // can never resolve a file on account B's drive.
  let storage: ConnectedStorage | null = null;
  try {
    const storages = await repository.listConnectedStorages(accountId);
    storage = storages.find((item) => item.id === storageId) ?? null;
  } catch (error) {
    console.warn(
      `[strm] storage lookup failed storage=${storageId}: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    return textResponse("读取网盘连接信息失败，请稍后重试。", 502);
  }
  if (!storage) {
    return textResponse("未找到对应的已连接网盘，请重新生成 STRM 文件。", 404);
  }

  const userAgent = request.headers.get("user-agent") ?? undefined;
  let link: DriveDownloadLink;
  try {
    const executor = createPlaybackExecutorForStorage(storage);
    if (!executor.getDownloadUrl) {
      return textResponse("当前网盘不支持直接播放。", 502);
    }
    link = await executor.getDownloadUrl({
      fileId,
      ...(userAgent ? { userAgent } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
    });
  } catch (error) {
    // Never log the token or cookie; only ids/provider + error text.
    console.warn(
      `[strm] resolve download url failed storage=${storageId} file=${fileId} provider=${storage.provider}: ${
        error instanceof Error ? error.message : "unknown error"
      }`,
    );
    return textResponse("解析网盘播放直链失败，请检查网盘登录状态后重试。", 502);
  }

  if (!link.supportsRedirect || !link.url) {
    return textResponse(
      "当前网盘需要代理播放（如夸克 / UC），STRM 直链暂仅支持 115 等可直接 302 的网盘；请改用 115 或其他直链网盘。",
      502,
    );
  }

  return new Response(null, {
    status: 302,
    headers: {
      Location: link.url,
      ...NO_STORE_HEADERS,
    },
  });
}

async function dispatch(
  request: NextRequest,
  context: { params: Promise<{ storageId: string; fileId: string }> },
): Promise<Response> {
  try {
    return await handle(request, context);
  } catch (error) {
    console.warn(
      `[strm] unexpected playback error: ${error instanceof Error ? error.message : String(error)}`,
    );
    return textResponse("STRM 播放服务内部错误，请稍后重试。", 500);
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ storageId: string; fileId: string }> },
): Promise<Response> {
  return dispatch(request, context);
}

export async function HEAD(
  request: NextRequest,
  context: { params: Promise<{ storageId: string; fileId: string }> },
): Promise<Response> {
  return dispatch(request, context);
}
