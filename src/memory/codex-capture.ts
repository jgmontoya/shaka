import { mkdir, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CaptureOrigin } from "./events";
import { replaceFileAtomically } from "./learning-file";
import { withDirectoryLock } from "./lock";
import { type SessionEndInput, launchSessionEndWorker } from "./session-end-launch";

interface CodexMarker {
  session_id: string;
  transcript_path?: string;
  cwd?: string;
  timestamp?: number;
  generation?: string;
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

function withMarkerLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  return withDirectoryLock(`${path}.lock`, operation, { timeoutMs: 2_000 });
}

async function removeMarker(path: string): Promise<void> {
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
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
  await mkdir(memoryDir, { recursive: true });
  await withMarkerLock(path, () => replaceFileAtomically(path, JSON.stringify(marker)));
  return { path, generation };
}

export async function cancelCodexCapture(memoryDir: string, sessionId: unknown): Promise<void> {
  const path = markerPath(memoryDir, sessionId);
  if (!path) return;
  await withMarkerLock(path, () => removeMarker(path)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

function decodeMarker(text: string): CodexMarker | undefined {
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
  return withMarkerLock(path, async () => {
    const stats = await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stats || ("before" in eligibility && stats.mtimeMs >= eligibility.before)) return;

    const marker = decodeMarker(await Bun.file(path).text());
    if (!marker) {
      await removeMarker(path);
      return;
    }
    if ("generation" in eligibility && eligibility.generation !== markerGeneration(marker)) {
      return;
    }

    const timestamp = marker.timestamp ?? stats.mtimeMs;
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
    const { retry, workers } = await launchCodexHooks(dirname(path), hooks, input, origin);
    if (retry) {
      // Update mtime for the retry delay while retaining the original capture date.
      await replaceFileAtomically(
        path,
        JSON.stringify({ ...marker, timestamp, generation: crypto.randomUUID() }),
      );
    } else {
      // Spawn hands the input to the worker. Recovery only retries launch failures.
      await removeMarker(path);
    }
    return workers;
  });
}

function markerGeneration(marker: CodexMarker): string {
  return marker.generation ?? String(marker.timestamp);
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
