import { createHash } from "node:crypto";
import { stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CodexCaptureLockTimeoutError, withCodexCaptureLock } from "./codex-capture-lock";
import type { CaptureOrigin } from "./events";
import { replaceFileAtomically } from "./learning-file";
import { type SessionEndInput, launchSessionEndWorker } from "./session-end-launch";

interface CodexMarker {
  session_id: string;
  transcript_path?: string;
  cwd?: string;
  timestamp?: number;
  generation?: string;
  retryScheduled?: boolean;
}

export interface CodexCaptureHook {
  path: string;
  filename: string;
}

type MarkerEligibility = { generation: string } | { before: number };

function markerPath(memoryDir: string, sessionId: unknown): string | undefined {
  if (typeof sessionId !== "string" || !sessionId.trim()) return;
  return join(memoryDir, `.codex-pending-${encodeURIComponent(sessionId.trim())}.json`);
}

function cancellationPath(memoryDir: string, marker: CodexMarker): string {
  const key = createHash("sha256")
    .update(marker.session_id)
    .update("\0")
    .update(markerGeneration(marker));
  return join(memoryDir, `.codex-cancelled-${key.digest("hex")}`);
}

function ignoreMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
}

async function unlinkIfPresent(path: string): Promise<void> {
  await unlink(path).catch(ignoreMissing);
}

function readMarkerText(path: string): Promise<string | undefined> {
  return Bun.file(path).text().catch(ignoreMissing);
}

export async function queueCodexCapture(
  memoryDir: string,
  input: unknown,
): Promise<{ path: string; generation: string } | undefined> {
  if (typeof input !== "object" || input === null) return;
  const fields = input as Record<string, unknown>;
  const path = markerPath(memoryDir, fields.session_id);
  if (!path || typeof fields.session_id !== "string") return;

  const generation = crypto.randomUUID();
  const marker: CodexMarker = {
    session_id: fields.session_id,
    transcript_path:
      typeof fields.transcript_path === "string" ? fields.transcript_path : undefined,
    cwd: typeof fields.cwd === "string" ? fields.cwd : undefined,
    timestamp: Date.now(),
    generation,
  };
  await withCodexCaptureLock(path, async () => {
    const previous = decodeMarker(await readMarkerText(path));
    await replaceFileAtomically(path, JSON.stringify(marker));
    if (previous) await unlinkIfPresent(cancellationPath(memoryDir, previous));
  });
  return { path, generation };
}

export async function cancelCodexCapture(memoryDir: string, sessionId: unknown): Promise<void> {
  const path = markerPath(memoryDir, sessionId);
  if (!path) return;
  const text = await readMarkerText(path);
  if (text === undefined) return;
  const marker = decodeMarker(text);
  const cancellation = marker && cancellationPath(memoryDir, marker);
  const matches = (current: string | undefined) => {
    if (current === text) return true;
    const pending = decodeMarker(current);
    return pending && cancellation === cancellationPath(memoryDir, pending);
  };

  try {
    await withCodexCaptureLock(
      path,
      async () => {
        if (matches(await readMarkerText(path))) await unlinkIfPresent(path);
        if (cancellation) await unlinkIfPresent(cancellation);
      },
      0,
    );
  } catch (error) {
    if (!(error instanceof CodexCaptureLockTimeoutError)) throw error;
    if (!cancellation) return;
    // A receipt targets one Stop, including its retries, without waiting for launch I/O.
    await Bun.write(cancellation, "");
    if (!matches(await readMarkerText(path))) await unlinkIfPresent(cancellation);
  }
}

function decodeMarker(text: string | undefined): CodexMarker | undefined {
  if (text === undefined) return;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return;
  }
  if (typeof raw !== "object" || raw === null) return;
  const fields = raw as Record<string, unknown>;
  if (typeof fields.session_id !== "string" || !fields.session_id.trim()) return;
  return {
    session_id: fields.session_id,
    cwd: typeof fields.cwd === "string" ? fields.cwd : undefined,
    transcript_path:
      typeof fields.transcript_path === "string" ? fields.transcript_path : undefined,
    generation: typeof fields.generation === "string" ? fields.generation : undefined,
    retryScheduled: fields.retryScheduled === true,
    timestamp:
      typeof fields.timestamp === "number" && Number.isFinite(new Date(fields.timestamp).getTime())
        ? fields.timestamp
        : undefined,
  };
}

/** Serialize claim, launch and cleanup. Undefined means no capture was attempted. */
export async function dispatchCodexMarker(
  path: string,
  eligibility: MarkerEligibility,
  hooks: readonly CodexCaptureHook[],
): Promise<Bun.Subprocess[] | undefined> {
  const memoryDir = dirname(path);
  return withCodexCaptureLock(path, async () => {
    const stats = await stat(path).catch(ignoreMissing);
    if (!stats || ("before" in eligibility && stats.mtimeMs >= eligibility.before)) return;

    const marker = decodeMarker(await readMarkerText(path));
    if (!marker) {
      await unlinkIfPresent(path);
      return;
    }
    const cancellation = cancellationPath(memoryDir, marker);
    if (await Bun.file(cancellation).exists()) {
      await unlinkIfPresent(path);
      await unlinkIfPresent(cancellation);
      return;
    }
    if (!matchesGeneration(marker, eligibility)) return;

    const timestamp = captureTimestamp(marker.timestamp, stats.mtimeMs);
    const origin: CaptureOrigin = {
      sessionId: marker.session_id,
      cwd: marker.cwd ?? process.cwd(),
      provider: "codex",
      date: new Date(timestamp).toISOString().slice(0, 10),
    };
    const input: SessionEndInput = {
      session_id: origin.sessionId,
      transcript_path: marker.transcript_path,
      cwd: marker.cwd,
      provider: origin.provider,
      capture_date: origin.date,
    };
    const { retry, workers } = await launchCodexHooks(memoryDir, hooks, input, origin);
    if (retry && !(await Bun.file(cancellation).exists())) {
      // Refresh the retry delay while keeping the Stop's identity and original date.
      await replaceFileAtomically(
        path,
        JSON.stringify({
          ...marker,
          timestamp,
          generation: markerGeneration(marker),
          retryScheduled: true,
        }),
      );
    } else {
      // Spawn hands the input to the worker. Recovery only retries uncancelled launch failures.
      await unlinkIfPresent(path);
      await unlinkIfPresent(cancellation);
    }
    return workers;
  });
}

function captureTimestamp(stored: number | undefined, mtimeMs: number): number {
  if (stored === undefined) return mtimeMs;
  const year = new Date(stored).getUTCFullYear();
  return year >= 0 && year <= 9999 ? stored : mtimeMs;
}

function markerGeneration(marker: CodexMarker): string {
  return marker.generation ?? String(marker.timestamp);
}

function matchesGeneration(marker: CodexMarker, eligibility: MarkerEligibility): boolean {
  return (
    "before" in eligibility ||
    (!marker.retryScheduled && eligibility.generation === markerGeneration(marker))
  );
}

async function launchCodexHooks(
  memoryDir: string,
  hooks: readonly CodexCaptureHook[],
  input: SessionEndInput,
  origin: CaptureOrigin,
) {
  const workers: Bun.Subprocess[] = [];
  let retry = false;
  for (const hook of hooks) {
    const capture = hook.filename === "session-end.ts";
    const worker = await launchSessionEndWorker(memoryDir, hook.path, input, {
      origin: capture ? origin : undefined,
      workerCwd: input.cwd,
    });
    if (worker) workers.push(worker);
    else if (capture) retry = true;
  }
  return { retry, workers };
}
