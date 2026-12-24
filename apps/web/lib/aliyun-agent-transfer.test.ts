import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rapidHit: true,
  tokenArgs: [] as Array<{ shareId: string; sharePwd: string }>,
  deletedOwn: [] as string[],
  deleted115: [] as string[],
  listItems: [
    { fid: "115-file-1", name: "E01.mkv", n: "E01.mkv", size: 10 },
  ] as Array<Record<string, unknown>>,
}));

vi.mock("./aliyun-source", () => ({
  getAliyunAccess: async () => ({ accessToken: "access", driveId: "drive" }),
}));

vi.mock("@media-track/workflow", () => {
  class Pan115CookieClient {
    async listItems() {
      return state.listItems;
    }
    async deleteItems(input: { fileIds: string[] }) {
      state.deleted115.push(...input.fileIds);
      return { deleted: input.fileIds };
    }
  }
  return {
    Pan115CookieClient,
    parseAliyunShareId: (url: string) =>
      /(?:alipan|aliyundrive)\.com\/s\/([A-Za-z0-9]+)/i.exec(url)?.[1] ?? null,
    getAliyunShareToken: async (shareId: string, sharePwd: string) => {
      state.tokenArgs.push({ shareId, sharePwd });
      return { shareToken: "share-token", expiresIn: 3600 };
    },
    listAliyunShareFiles: async () => ({
      items: [{ fileId: "share-folder", name: "Season 1", isDir: true, size: 0, sha1: null }],
      nextMarker: null,
    }),
    saveAliyunShareFile: async () => ({ driveId: "drive", fileId: "own-folder" }),
    listAliyunFiles: async (_token: string, _driveId: string, parent: string) => {
      if (parent === "root") {
        return { items: [{ fileId: "own-folder", name: "Season 1", isDir: true, size: 0, sha1: null }] };
      }
      return {
        items: [
          {
            fileId: "own-video",
            name: "E01.mkv",
            isDir: false,
            size: 10,
            sha1: "0123456789ABCDEF0123456789ABCDEF01234567",
          },
        ],
      };
    },
    getAliyunDownloadUrl: async () => "https://download.test/e01",
    rapidUploadPan115ByHash: async () => ({ hit: state.rapidHit, pickcode: "pick-1", status: "ok" }),
    deleteAliyunFile: async (_token: string, _driveId: string, fileId: string) => {
      state.deletedOwn.push(fileId);
    },
    trashAliyunFile: async () => ({ asyncTaskId: "" }),
  };
});

import { transferAliyunShareTo115 } from "./aliyun-agent-transfer";

describe("Aliyun Drive Agent candidate bridge", () => {
  beforeEach(() => {
    state.rapidHit = true;
    state.tokenArgs = [];
    state.deletedOwn = [];
    state.deleted115 = [];
    state.listItems = [{ fid: "115-file-1", name: "E01.mkv", n: "E01.mkv", size: 10 }];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        status: 206,
        ok: true,
        arrayBuffer: async () => new TextEncoder().encode("0123456789").buffer,
      })),
    );
  });

  it("saves the Aliyun share, rapid-uploads into the 115 staging dir, maps ids, and cleans up", async () => {
    const result = await transferAliyunShareTo115({
      accountId: "acct_default",
      cookie: "115-cookie",
      candidateId: "cand-1",
      url: "https://www.alipan.com/s/ShareABC?password=fromurl",
      password: "pwd123",
      intoDirectoryId: "staging-cid",
      targetStorageId: "cs_115",
    });
    expect(result).toEqual({
      status: "succeeded",
      materializedFileIds: ["115-file-1"],
      providerMessage: "",
    });
    expect(state.tokenArgs).toEqual([{ shareId: "ShareABC", sharePwd: "pwd123" }]);
    expect(state.deletedOwn).toEqual(["own-folder"]);
    expect(state.deleted115).toEqual([]);
  });

  it("falls back to the share URL password when the provider payload has none", async () => {
    const result = await transferAliyunShareTo115({
      accountId: "acct_default",
      cookie: "115-cookie",
      candidateId: "cand-1",
      url: "https://www.aliyundrive.com/s/ShareXYZ?password=urlpwd",
      intoDirectoryId: "staging-cid",
      targetStorageId: "cs_115",
    });
    expect(result.status).toBe("succeeded");
    expect(state.tokenArgs[0]?.sharePwd).toBe("urlpwd");
  });

  it("fails loud and cleans the Aliyun temp folder when 115 rapid-upload misses", async () => {
    state.rapidHit = false;
    const result = await transferAliyunShareTo115({
      accountId: "acct_default",
      cookie: "115-cookie",
      candidateId: "cand-1",
      url: "https://www.alipan.com/s/ShareABC",
      intoDirectoryId: "staging-cid",
      targetStorageId: "cs_115",
    });
    expect(result.status).toBe("failed");
    expect(result.materializedFileIds).toEqual([]);
    expect(result.providerMessage).toContain("115 未命中秒传");
    expect(state.deletedOwn).toEqual(["own-folder"]);
  });
});
