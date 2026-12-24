import { randomUUID } from "node:crypto";
import {
  DriveIndexScanner,
  createBootstrapPan115CookieStorageExecutor,
  type DriveIndexEntry,
  type WorkflowRepository,
} from "@media-track/workflow";

export interface RealtimeIndexResult {
  ok: boolean;
  indexed: number;
  directories: number;
  error?: string;
}

/**
 * Refresh the 115 file index for the managed media library right after files
 * were acquired, renamed or had subtitles landed. This is the incremental
 * real-time path; the 03:30 job remains the full-account consistency scan and
 * reconciles deleted/moved rows with markMissingDriveIndexEntries.
 *
 * We scan only the storage's managed root CID (Mediary Scout/{Movies,TV,Anime})
 * instead of the whole 115 account, so a normal acquisition only costs a few
 * directory listings. Entries carry a synthetic realtime run id; the next full
 * scan overwrites lastSyncRunId with its own run id and preserves the rows.
 */
export async function refreshDriveIndexFor115Library(input: {
  repository: WorkflowRepository;
  accountId: string;
}): Promise<RealtimeIndexResult> {
  try {
    const storages = await input.repository.listConnectedStorages(input.accountId);
    const storage = storages.find(
      (s) => s.provider === "pan115" && s.status === "active" && typeof (s.payload as { cookie?: unknown } | null)?.cookie === "string" && String((s.payload as { cookie: string }).cookie).trim().length > 0,
    );
    if (!storage || !storage.rootCid) {
      return { ok: true, indexed: 0, directories: 0 };
    }
    const cookie = String((storage.payload as { cookie: string }).cookie).trim();
    const executor = createBootstrapPan115CookieStorageExecutor({ cookie });
    const lister = (directoryId: string) => executor.listDirectoryEntries(directoryId);

    // Resolve the managed library folder's display name (normally "Mediary Scout").
    // Its path prefix must match the full index, which starts at account root "0".
    const accountRoot = await lister("0");
    const rootEntry = accountRoot.find((item) => String(item.id) === String(storage.rootCid));
    if (!rootEntry || !rootEntry.name) {
      return { ok: true, indexed: 0, directories: 0 };
    }
    const rootCid = String(storage.rootCid);
    const rootName = rootEntry.name;
    const now = new Date().toISOString();
    const runId = `realtime_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const scanner = new DriveIndexScanner({
      accountId: input.accountId,
      storageId: storage.id,
      runId,
      lister,
      queue: [{ id: rootCid, path: rootName, parentId: "0", depth: 1 }],
      now: () => now,
    });
    const entries: DriveIndexEntry[] = [
      {
        accountId: input.accountId,
        storageId: storage.id,
        fileId: rootCid,
        parentId: "0",
        name: rootName,
        path: rootName,
        isDir: true,
        sizeBytes: 0,
        ext: "",
        isVideo: false,
        isSubtitle: false,
        episodeCode: null,
        firstSeenAt: now,
        lastSeenAt: now,
        lastSyncRunId: runId,
        missingAt: null,
      },
    ];
    const seen = new Set<string>([`${rootCid}`]);
    let directories = 0;
    for (let guard = 0; guard < 500; guard += 1) {
      const scanned = await scanner.scanNext();
      if (!scanned) break;
      directories += 1;
      for (const entry of scanned.entries) {
        if (seen.has(entry.fileId)) continue;
        seen.add(entry.fileId);
        entries.push(entry);
      }
    }
    const indexed = await input.repository.upsertDriveIndexEntries(entries);
    return { ok: true, indexed, directories };
  } catch (error) {
    return { ok: false, indexed: 0, directories: 0, error: error instanceof Error ? error.message : String(error) };
  }
}
