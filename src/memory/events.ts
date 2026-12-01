/**
 * Append-only ledger of memory pipeline outcomes.
 *
 * The memory hooks fail open, so a broken parser or inference backend used to
 * surface nowhere. Every capture attempt and prompt classification now records
 * one event in `memory/events/<YYYY-MM>.jsonl`, keyed by UTC month so the
 * ledger rotates without rewriting. Events never hold prompts, model output,
 * stderr or credentials.
 */

import { appendFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { InferenceAttemptOutcome } from "../inference";
import type { ProviderName } from "../providers/types";

/** Why a session produced no summary although its capture ran. */
export type CaptureSkipReason =
  | "delegated"
  | "empty"
  | "no_human_turn"
  | "missing_transcript"
  | "unreadable_transcript"
  | "export_failed";

/**
 * The capture step that failed before a summary was written: `launch` when the
 * worker could not be started, `internal` for an unexpected error.
 */
export type CaptureFailureStage = "launch" | "inference" | "parse_output" | "internal";

/** Fail-open steps that run after a summary is written. */
export type DownstreamStage = "learnings" | "rollups" | "maintenance" | "knowledge";

/** How one capture attempt ended. */
export type CaptureResult = {
  readonly attempts?: readonly InferenceAttemptOutcome[];
} & (
  | { readonly outcome: "published"; readonly downstreamFailures?: readonly DownstreamStage[] }
  | { readonly outcome: "skipped"; readonly reason: CaptureSkipReason }
  | { readonly outcome: "failed"; readonly stage: CaptureFailureStage; readonly artifact?: string }
);

/** The session a capture attempt belongs to. */
export interface CaptureOrigin {
  readonly provider: ProviderName;
  readonly sessionId: string;
  readonly cwd: string;
  /** The UTC date the capture files its summary under. */
  readonly date: string;
}

/**
 * A capture attempt's outcome, or the failure to read the hook's input or its
 * handoff to the worker, which leaves the session unknown.
 */
export type CaptureRecord =
  | (CaptureOrigin & CaptureResult)
  | { readonly outcome: "failed"; readonly stage: "input" };

interface EventBase {
  readonly v: 1;
  /** UTC ISO timestamp. */
  readonly at: string;
}

export type CaptureEvent = EventBase & { readonly operation: "capture" } & CaptureRecord;

export type ClassifyEvent = EventBase & {
  readonly operation: "classify";
  readonly outcome: "ok" | "fallback_used";
  readonly attempts?: readonly InferenceAttemptOutcome[];
  readonly sessionId?: string;
  readonly cwd?: string;
};

export type MemoryEvent = CaptureEvent | ClassifyEvent;

const LEDGER_NAME = /^\d{4}-\d{2}\.jsonl$/;

/** Ledger months kept: the current UTC month and the two before it, about 90 days. */
const RETAINED_MONTHS = 3;

/**
 * Append one event to its month's ledger, then delete ledgers past retention,
 * so the ledger stays bounded whichever hook writes to it. The event is
 * recorded once written, so a failed deletion is reported, not raised.
 */
export async function appendMemoryEvent(memoryDir: string, event: MemoryEvent): Promise<void> {
  const eventsDir = join(memoryDir, "events");
  await mkdir(eventsDir, { recursive: true });
  const ledger = join(eventsDir, `${event.at.slice(0, 7)}.jsonl`);
  await appendFile(ledger, `${JSON.stringify(event)}\n`, { mode: 0o600 });
  await pruneMemoryEvents(memoryDir, new Date(event.at)).catch((err: unknown) => {
    console.error(
      `Failed to delete expired memory events: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

/** Record how a capture ended and report any ledger error on stderr. */
export async function recordCapture(memoryDir: string, record: CaptureRecord): Promise<void> {
  try {
    await appendMemoryEvent(memoryDir, {
      v: 1,
      at: new Date().toISOString(),
      operation: "capture",
      ...record,
    });
  } catch (err) {
    console.error(
      `Failed to record capture outcome: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Delete the ledgers of months older than the retention window ending at `now`. */
export async function pruneMemoryEvents(memoryDir: string, now = new Date()): Promise<void> {
  const oldestKept = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (RETAINED_MONTHS - 1), 1),
  )
    .toISOString()
    .slice(0, 7);
  const eventsDir = join(memoryDir, "events");
  const names = await readdir(eventsDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const expired = names.filter((name) => LEDGER_NAME.test(name) && name.slice(0, 7) < oldestKept);
  // Concurrent workers may expire the same ledger; one already removed is fine.
  await Promise.all(expired.map((name) => rm(join(eventsDir, name), { force: true })));
}
