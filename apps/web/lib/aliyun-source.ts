import {
  createAliyunQrLogin,
  getAliyunAccountInfo,
  listAliyunFiles,
  pollAliyunQrLogin,
  refreshAliyunToken,
  type AliyunFileItem,
  type AliyunQrSession,
} from "@media-track/workflow";
import { getWorkflowRepository } from "./workflow-runtime";

export type { AliyunFileItem } from "@media-track/workflow";

/**
 * Aliyun Drive as a cross-cloud transfer SOURCE (not a full storage backend).
 * The refresh token is stored in account_settings next to the other per-account
 * credentials; it is never returned to the browser or logged.
 */
export const ALIYUN_REFRESH_TOKEN_KEY = "aliyun_refresh_token";
export const ALIYUN_DRIVE_ID_KEY = "aliyun_drive_id";
export const ALIYUN_USER_ID_KEY = "aliyun_user_id";
export const ALIYUN_DISPLAY_NAME_KEY = "aliyun_display_name";
export const ALIYUN_CONNECTED_AT_KEY = "aliyun_connected_at";

export interface AliyunSourceSummary {
  connected: boolean;
  displayName: string | null;
  driveId: string | null;
  connectedAt: string | null;
}

export interface AliyunQrStart {
  codeContent: string;
  expiresAt: number;
}

export type AliyunQrPoll =
  | { status: "new" | "scanned" | "expired" }
  | { status: "connected"; summary: AliyunSourceSummary }
  | { status: "error"; message: string };

export interface AliyunSourceTestResult {
  ok: boolean;
  message: string;
  summary?: AliyunSourceSummary;
  items?: AliyunFileItem[];
}

type PendingQr = {
  session: AliyunQrSession;
  startedAt: number;
};

const globalAliyun = globalThis as unknown as {
  __aliyunPendingQr?: Map<string, PendingQr>;
};

function pendingQrMap(): Map<string, PendingQr> {
  globalAliyun.__aliyunPendingQr ??= new Map<string, PendingQr>();
  return globalAliyun.__aliyunPendingQr;
}

const QR_TTL_MS = 5 * 60 * 1000;

async function getSetting(accountId: string, key: string): Promise<string | null> {
  return getWorkflowRepository().getAccountSetting(accountId, key);
}

export async function getAliyunSourceSummary(accountId: string): Promise<AliyunSourceSummary> {
  const [refreshToken, driveId, displayName, connectedAt] = await Promise.all([
    getSetting(accountId, ALIYUN_REFRESH_TOKEN_KEY),
    getSetting(accountId, ALIYUN_DRIVE_ID_KEY),
    getSetting(accountId, ALIYUN_DISPLAY_NAME_KEY),
    getSetting(accountId, ALIYUN_CONNECTED_AT_KEY),
  ]);
  return {
    connected: Boolean(refreshToken?.trim()),
    displayName: displayName?.trim() || null,
    driveId: driveId?.trim() || null,
    connectedAt: connectedAt?.trim() || null,
  };
}

async function saveConnection(
  accountId: string,
  input: { refreshToken: string; driveId: string; userId: string | null; displayName: string | null },
): Promise<AliyunSourceSummary> {
  const repository = getWorkflowRepository();
  const now = new Date().toISOString();
  await repository.setAccountSetting(accountId, ALIYUN_REFRESH_TOKEN_KEY, input.refreshToken);
  await repository.setAccountSetting(accountId, ALIYUN_DRIVE_ID_KEY, input.driveId);
  await repository.setAccountSetting(accountId, ALIYUN_USER_ID_KEY, input.userId ?? "");
  await repository.setAccountSetting(accountId, ALIYUN_DISPLAY_NAME_KEY, input.displayName ?? "");
  await repository.setAccountSetting(accountId, ALIYUN_CONNECTED_AT_KEY, now);
  return {
    connected: true,
    displayName: input.displayName,
    driveId: input.driveId,
    connectedAt: now,
  };
}

export async function startAliyunQrLogin(accountId: string): Promise<AliyunQrStart> {
  const session = await createAliyunQrLogin();
  const startedAt = Date.now();
  pendingQrMap().set(accountId, { session, startedAt });
  return { codeContent: session.codeContent, expiresAt: startedAt + QR_TTL_MS };
}

export async function pollAliyunQrLoginForAccount(accountId: string): Promise<AliyunQrPoll> {
  const pending = pendingQrMap().get(accountId);
  if (!pending) return { status: "expired" };
  if (Date.now() - pending.startedAt > QR_TTL_MS) {
    pendingQrMap().delete(accountId);
    return { status: "expired" };
  }
  try {
    const result = await pollAliyunQrLogin(pending.session);
    if (result.status !== "confirmed") {
      if (result.status === "expired") pendingQrMap().delete(accountId);
      return { status: result.status };
    }
    pendingQrMap().delete(accountId);
    const tokens = await refreshAliyunToken(result.refreshToken);
    const info = await getAliyunAccountInfo(tokens.accessToken);
    const summary = await saveConnection(accountId, {
      refreshToken: tokens.refreshToken,
      driveId: info.driveId,
      userId: info.userId,
      displayName: info.displayName,
    });
    return { status: "connected", summary };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

export async function disconnectAliyunSource(accountId: string): Promise<void> {
  pendingQrMap().delete(accountId);
  const repository = getWorkflowRepository();
  await Promise.all([
    repository.setAccountSetting(accountId, ALIYUN_REFRESH_TOKEN_KEY, ""),
    repository.setAccountSetting(accountId, ALIYUN_DRIVE_ID_KEY, ""),
    repository.setAccountSetting(accountId, ALIYUN_USER_ID_KEY, ""),
    repository.setAccountSetting(accountId, ALIYUN_DISPLAY_NAME_KEY, ""),
    repository.setAccountSetting(accountId, ALIYUN_CONNECTED_AT_KEY, ""),
  ]);
}

/**
 * Refresh the access token, rotate the stored refresh token, and return the
 * access token + drive id. Callers must never return these tokens to the UI.
 */
export async function getAliyunAccess(accountId: string): Promise<{
  accessToken: string;
  driveId: string;
  summary: AliyunSourceSummary;
}> {
  const repository = getWorkflowRepository();
  const refreshToken = (await repository.getAccountSetting(accountId, ALIYUN_REFRESH_TOKEN_KEY))?.trim();
  if (!refreshToken) throw new Error("尚未连接阿里云盘");
  const tokens = await refreshAliyunToken(refreshToken);
  const existingDriveId = (await repository.getAccountSetting(accountId, ALIYUN_DRIVE_ID_KEY))?.trim() ?? "";
  let info = { driveId: existingDriveId, userId: null as string | null, displayName: null as string | null };
  if (!existingDriveId) {
    info = await getAliyunAccountInfo(tokens.accessToken);
    await repository.setAccountSetting(accountId, ALIYUN_DRIVE_ID_KEY, info.driveId);
    if (info.userId) await repository.setAccountSetting(accountId, ALIYUN_USER_ID_KEY, info.userId);
    if (info.displayName) await repository.setAccountSetting(accountId, ALIYUN_DISPLAY_NAME_KEY, info.displayName);
  }
  await repository.setAccountSetting(accountId, ALIYUN_REFRESH_TOKEN_KEY, tokens.refreshToken);
  const summary = await getAliyunSourceSummary(accountId);
  return { accessToken: tokens.accessToken, driveId: info.driveId, summary };
}

/** Read-only connection test: list the root of the user's own Aliyun Drive. */
export async function testAliyunSource(accountId: string): Promise<AliyunSourceTestResult> {
  try {
    const access = await getAliyunAccess(accountId);
    // The account root often contains only a single "来自：..." folder. Walk a
    // few levels so the connection test actually shows files (and SHA1) instead
    // of stopping at that one folder. Keep the fan-out tiny to respect limits.
    const queue: Array<{ id: string; prefix: string }> = [{ id: "root", prefix: "" }];
    const visited = new Set<string>();
    const items: AliyunFileItem[] = [];
    let dirsVisited = 0;
    while (queue.length > 0 && dirsVisited < 4 && items.length < 80) {
      const current = queue.shift()!;
      if (visited.has(current.id)) continue;
      visited.add(current.id);
      const page = await listAliyunFiles(access.accessToken, access.driveId, current.id);
      dirsVisited += 1;
      for (const item of page.items) {
        const prefixed = current.prefix ? `${current.prefix}/${item.name}` : item.name;
        items.push({ ...item, name: prefixed });
        if (item.isDir && queue.length < 8) {
          queue.push({ id: item.fileId, prefix: prefixed });
        }
      }
    }
    const fileCount = items.filter((item) => !item.isDir).length;
    const withHash = items.filter((item) => !item.isDir && item.sha1).length;
    return {
      ok: true,
      message: `已连接阿里云盘，读取 ${dirsVisited} 个目录、${fileCount} 个文件，其中 ${withHash} 个文件带 SHA1。`,
      summary: access.summary,
      items: items.slice(0, 20),
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
