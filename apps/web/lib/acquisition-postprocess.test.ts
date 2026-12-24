import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowRepository } from "@media-track/workflow";

const mocks = vi.hoisted(() => ({
  normalizeLibraryNaming: vi.fn(),
  runStrmExport: vi.fn(),
  readStrmExportSummary: vi.fn(),
  listRecentNotificationsWithAccount: vi.fn(),
}));

vi.mock("./library-normalize", () => ({
  normalizeLibraryNaming: mocks.normalizeLibraryNaming,
}));
vi.mock("./strm-export", () => ({
  readStrmExportSummary: mocks.readStrmExportSummary,
  runStrmExport: mocks.runStrmExport,
}));

import { finalizeAcquisitionRuns } from "./acquisition-postprocess";

describe("finalizeAcquisitionRuns account resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.normalizeLibraryNaming.mockResolvedValue({
      ok: true,
      message: "ok",
      renames: 0,
      subtitlesLanded: 0,
      errors: [],
    });
    mocks.readStrmExportSummary.mockResolvedValue({ baseUrl: "http://example.test:3010" });
    mocks.runStrmExport.mockResolvedValue({ ok: true, message: "已生成 1 个 STRM" });
  });

  it("maps a type1 package parent run to the account via its _sN season notification", async () => {
    mocks.listRecentNotificationsWithAccount.mockResolvedValue([
      {
        accountId: "acct_default",
        connectedStorageId: null,
        notification: { workflowRunId: "package-parent_s1" },
      },
    ]);
    const repository = {
      listRecentNotificationsWithAccount: mocks.listRecentNotificationsWithAccount,
    } as unknown as WorkflowRepository;

    await finalizeAcquisitionRuns({
      repository,
      since: "2026-12-24T15:16:00.000Z",
      workflowRunIds: ["package-parent"],
    });

    expect(mocks.normalizeLibraryNaming).toHaveBeenCalledWith("acct_default", { apply: true });
    expect(mocks.runStrmExport).toHaveBeenCalledTimes(1);
  });

  it("ignores unrelated run notifications", async () => {
    mocks.listRecentNotificationsWithAccount.mockResolvedValue([
      {
        accountId: "acct_default",
        connectedStorageId: null,
        notification: { workflowRunId: "other-run" },
      },
    ]);
    const repository = {
      listRecentNotificationsWithAccount: mocks.listRecentNotificationsWithAccount,
    } as unknown as WorkflowRepository;

    await finalizeAcquisitionRuns({
      repository,
      since: "2026-12-24T15:16:00.000Z",
      workflowRunIds: ["package-parent"],
    });

    expect(mocks.normalizeLibraryNaming).not.toHaveBeenCalled();
    expect(mocks.runStrmExport).not.toHaveBeenCalled();
  });
});
