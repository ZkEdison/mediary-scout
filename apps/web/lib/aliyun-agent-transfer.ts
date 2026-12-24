import { createHash } from "node:crypto";
import {
  Pan115CookieClient,
  deleteAliyunFile,
  getAliyunDownloadUrl,
  getAliyunShareToken,
  listAliyunFiles,
  listAliyunShareFiles,
  parseAliyunShareId,
  rapidUploadPan115ByHash,
  saveAliyunShareFile,
  trashAliyunFile,
  type AliyunFileItem,
} from "@media-track/workflow";
import { getAliyunAccess } from "./aliyun-source";

export interface AliyunAgentTransferResult {
  status: "succeeded" | "failed";
  materializedFileIds: string[];
  providerMessage?: string;
}

const ALIYUN_DOWNLOAD_HEADERS = {
  Referer: "https://www.alipan.com/",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function withRetry<T>(work: () => Promise<T>, attempts: number, delayMs: number): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await work();
    } catch (error) {
      last = error;
      if (i + 1 < attempts) await sleep(delayMs);
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

async function waitForOwnRootItem(
  accessToken: string,
  driveId: string,
  savedId: string,
): Promise<AliyunFileItem | null> {
  for (let i = 0; i < 25; i += 1) {
    const listed = await listAliyunFiles(accessToken, driveId, "root");
    const found = listed.items.find((item) => item.fileId === savedId);
    if (found) return found;
    await sleep(1500);
  }
  return null;
}

async function collectOwnFiles(
  accessToken: string,
  driveId: string,
  parentFileId: string,
  out: AliyunFileItem[],
  depth = 0,
): Promise<void> {
  if (depth > 6) return;
  // A freshly copied folder can be listed before its children materialize.
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const listed = await listAliyunFiles(accessToken, driveId, parentFileId);
    if (listed.items.length > 0 || attempt === 11) {
      for (const item of listed.items) {
        if (item.isDir) {
          await collectOwnFiles(accessToken, driveId, item.fileId, out, depth + 1);
        } else {
          out.push(item);
        }
      }
      return;
    }
    await sleep(1500);
  }
}

async function waitFor115File(
  client: Pan115CookieClient,
  directoryId: string,
  name: string,
): Promise<string | null> {
  for (let i = 0; i < 10; i += 1) {
    const items = await client.listItems({ directoryId });
    const found = items.find((item) => (item.name ?? item.n) === name);
    const fid = found?.fid ?? found?.id ?? found?.file_id;
    if (fid) return String(fid);
    await sleep(1000);
  }
  return null;
}

/**
 * Agent candidate bridge: Aliyun Drive share → user's own Aliyun Drive →
 * 115 rapid-upload into the Agent staging directory → delete Aliyun temporary.
 * Mirrors the manual share-import Aliyun path, but works for a single candidate
 * chosen by the agent (movie / single episode / season pack).
 */
export async function transferAliyunShareTo115(input: {
  accountId: string;
  cookie: string;
  candidateId: string;
  url: string;
  password?: string;
  intoDirectoryId: string;
  targetStorageId: string;
}): Promise<AliyunAgentTransferResult> {
  const cookie = input.cookie.trim();
  if (!cookie) {
    return { status: "failed", materializedFileIds: [], providerMessage: "115 连接缺少 Cookie，无法秒传阿里云盘资源" };
  }
  const shareId = parseAliyunShareId(input.url);
  if (!shareId) {
    return { status: "failed", materializedFileIds: [], providerMessage: "无法识别的阿里云盘分享链接" };
  }
  let password = input.password?.trim() ?? "";
  if (!password) {
    try {
      password = new URL(input.url).searchParams.get("password") ?? "";
    } catch {
      password = "";
    }
  }
  let access: Awaited<ReturnType<typeof getAliyunAccess>>;
  try {
    access = await getAliyunAccess(input.accountId);
  } catch (error) {
    return {
      status: "failed",
      materializedFileIds: [],
      providerMessage: `阿里云盘未连接或授权失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  let shareToken = "";
  try {
    shareToken = (await getAliyunShareToken(shareId, password)).shareToken;
  } catch (error) {
    return {
      status: "failed",
      materializedFileIds: [],
      providerMessage: `阿里云盘分享提取失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  let rootItems: AliyunFileItem[] = [];
  try {
    rootItems = (await listAliyunShareFiles({ shareId, shareToken, parentFileId: "root" })).items;
  } catch (error) {
    return {
      status: "failed",
      materializedFileIds: [],
      providerMessage: `阿里云盘分享浏览失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (rootItems.length === 0) {
    return { status: "failed", materializedFileIds: [], providerMessage: "阿里云盘分享为空或已失效" };
  }

  const client = new Pan115CookieClient({ cookie });
  const savedTopIds: string[] = [];
  const uploadedFileIds: string[] = [];
  try {
    const ownFiles: AliyunFileItem[] = [];
    for (const item of rootItems) {
      const saved = await withRetry(
        () =>
          saveAliyunShareFile({
            accessToken: access.accessToken,
            driveId: access.driveId,
            shareId,
            shareToken,
            fileId: item.fileId,
            toParentFileId: "root",
          }),
        3,
        2500,
      );
      savedTopIds.push(saved.fileId);
      const own = await waitForOwnRootItem(access.accessToken, access.driveId, saved.fileId);
      if (!own) throw new Error(`阿里云盘中转后未找到「${item.name}」`);
      // A folder copy can appear before every child exposes its SHA1; re-list
      // until all leaf files carry content_hash (needed for 115 rapid upload).
      let gotCompleteSet = false;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const batch: AliyunFileItem[] = [];
        if (own.isDir) {
          await collectOwnFiles(access.accessToken, access.driveId, own.fileId, batch);
        } else {
          batch.push(own);
        }
        if (batch.length > 0 && batch.every((file) => typeof file.sha1 === "string" && file.sha1.length > 0)) {
          ownFiles.push(...batch);
          gotCompleteSet = true;
          break;
        }
        if (attempt === 7) {
          ownFiles.push(...batch);
        } else {
          await sleep(1500);
        }
      }
      if (!gotCompleteSet && ownFiles.length === 0) {
        throw new Error(`阿里云盘中转后未拿到可用文件：${item.name}`);
      }
    }
    if (ownFiles.length === 0) throw new Error("阿里云盘中转后没有可秒传的文件");

    for (const own of ownFiles) {
      if (!own.sha1) throw new Error(`阿里云盘中转文件缺少 SHA1：${own.name}`);
      if (own.size <= 0) continue;
      const downloadUrl = await getAliyunDownloadUrl(access.accessToken, access.driveId, own.fileId);
      const readRange = async (start: number, length: number): Promise<Uint8Array> => {
        const expectedLength = Math.max(0, Math.min(length, own.size - start));
        if (expectedLength === 0) return new Uint8Array();
        const response = await fetch(downloadUrl, {
          signal: AbortSignal.timeout(60_000),
          headers: {
            Range: `bytes=${start}-${start + length - 1}`,
            ...ALIYUN_DOWNLOAD_HEADERS,
          },
        });
        if (response.status !== 206 && response.status !== 200) {
          throw new Error(`阿里云盘区间读取失败：HTTP ${response.status}`);
        }
        const data = Buffer.from(await response.arrayBuffer());
        if (data.length !== expectedLength) {
          throw new Error(`阿里云盘区间长度异常：${data.length} != ${expectedLength}`);
        }
        return data;
      };
      const preidLength = Math.min(128 * 1024, own.size);
      const preid = createHash("sha1").update(await readRange(0, preidLength)).digest("hex").toUpperCase();
      const rapid = await rapidUploadPan115ByHash({
        cookie,
        dirId: input.intoDirectoryId,
        fileName: own.name,
        fileSize: own.size,
        sha1: own.sha1,
        preid,
        rangeReader: readRange,
      });
      if (!rapid.hit) {
        throw new Error(`115 未命中秒传（${own.name}，status ${rapid.status}）`);
      }
      const fid = await waitFor115File(client, input.intoDirectoryId, own.name);
      if (!fid) throw new Error(`115 秒传后未找到文件：${own.name}`);
      uploadedFileIds.push(fid);
    }
    return { status: "succeeded", materializedFileIds: uploadedFileIds, providerMessage: "" };
  } catch (error) {
    if (uploadedFileIds.length > 0) {
      await client.deleteItems({ fileIds: uploadedFileIds }).catch(() => undefined);
    }
    return {
      status: "failed",
      materializedFileIds: [],
      providerMessage: error instanceof Error ? error.message : String(error),
    };
  } finally {
    for (const fileId of savedTopIds) {
      try {
        await deleteAliyunFile(access.accessToken, access.driveId, fileId);
      } catch {
        try {
          await trashAliyunFile(access.accessToken, access.driveId, fileId);
        } catch {
          // best-effort cleanup; leave for manual maintenance if Aliyun is unreachable
        }
      }
    }
  }
}
