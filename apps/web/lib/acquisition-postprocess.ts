import { isRunOrItsSeasonRecord, type WorkflowRepository } from "@media-track/workflow";

/**
 * Post-processing for Agent acquisitions, independent of push notifications.
 *
 * Share imports already run normalize + STRM export inside share-import.ts.
 * Agent runs (queued acquisitions, replace requests, daily patrol) used to stop
 * after markObtained: the file landed but kept its original name and never got a
 * STRM. This module closes that gap on the worker path:
 *
 *   normalize 115 names + scan/land sidecar subtitles
 *   → re-export STRM (using the last known public base URL)
 *
 * pushNotificationsSince() still runs afterwards, so configured media servers
 * are refreshed only after the new STRM file exists.
 */

let tail: Promise<void> = Promise.resolve();

function serialize(work: () => Promise<void>): Promise<void> {
  const next = tail.then(work, work);
  tail = next.catch(() => undefined);
  return next;
}

export async function finalizeAcquisitionRuns(input: {
  repository: WorkflowRepository;
  since: string;
  workflowRunIds: readonly string[];
}): Promise<void> {
  const runIds = new Set(input.workflowRunIds.filter(Boolean));
  if (runIds.size === 0) return;
  await serialize(async () => {
    const recent = await input.repository
      .listRecentNotificationsWithAccount({ since: input.since, limit: 2000 })
      .catch(() => []);
    const accountIds = new Set<string>();
    for (const entry of recent) {
      // Notifications for a parent run can be tagged with a per-season child id:
      // type1_package_init (full-series pack) returns the parent run id, while
      // its series_initialized notification is written under `<parent>_s1`.
      // Reuse the same parent→season matching the notification pusher uses.
      for (const runId of runIds) {
        if (isRunOrItsSeasonRecord(entry.notification.workflowRunId, runId)) {
          accountIds.add(entry.accountId);
          break;
        }
      }
    }
    if (accountIds.size === 0) {
      console.warn(`[acquisition-postprocess] no notification/account found for run(s) ${[...runIds].join(",")}`);
      return;
    }
    const { normalizeLibraryNaming } = await import("./library-normalize");
    const { readStrmExportSummary, runStrmExport } = await import("./strm-export");
    for (const accountId of accountIds) {
      try {
        const normalized = await normalizeLibraryNaming(accountId, { apply: true });
        if (!normalized.ok) {
          console.warn(`[acquisition-postprocess] normalize ${accountId}: ${normalized.message}`);
        }
        for (const error of normalized.errors.slice(0, 3)) {
          console.warn(`[acquisition-postprocess] normalize detail: ${error}`);
        }
        const last = await readStrmExportSummary(input.repository, accountId);
        const baseUrl =
          process.env.MEDIA_TRACK_PUBLIC_BASE_URL?.trim() || last?.baseUrl?.trim() || "";
        if (!baseUrl) {
          console.warn(
            `[acquisition-postprocess] account ${accountId}: no MEDIA_TRACK_PUBLIC_BASE_URL / previous export base URL; skipped STRM export`,
          );
          continue;
        }
        const sync = await runStrmExport({
          repository: input.repository,
          accountId,
          baseUrl,
        });
        if (!sync.ok) {
          console.warn(`[acquisition-postprocess] STRM sync ${accountId}: ${sync.message}`);
        } else {
          console.log(
            `[acquisition-postprocess] account ${accountId}: renamed ${normalized.renames}, subtitles +${normalized.subtitlesLanded}; ${sync.message}`,
          );
        }
      } catch (error) {
        console.warn(
          `[acquisition-postprocess] account ${accountId} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  });
}
