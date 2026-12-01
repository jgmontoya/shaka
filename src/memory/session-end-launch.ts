import { closeSync, fchmodSync, fstatSync, openSync } from "node:fs";
import { mkdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type CaptureOrigin, recordCapture } from "./events";

export interface SessionEndInput {
  session_id?: string;
  transcript_path?: string;
  reason?: string;
  cwd?: string;
  provider?: string;
  capture_date?: string;
}

export function captureOrigin(input: SessionEndInput): CaptureOrigin {
  const { provider } = input;
  return {
    date: input.capture_date ?? new Date().toISOString().slice(0, 10),
    cwd: input.cwd ?? process.cwd(),
    provider:
      provider === "claude" || provider === "codex" || provider === "pi" ? provider : "opencode",
    sessionId: input.session_id ?? "unknown",
  };
}

function spawnWorker(hookPath: string, handoff: string, memoryDir: string, cwd?: string) {
  const logPath = join(memoryDir, ".session-end-worker.log");
  const stderr = openSync(logPath, "a", 0o600);
  try {
    const log = fstatSync(stderr);
    if (!log.isFile()) throw new Error(`Worker log is not a regular file: ${logPath}`);
    if (process.platform !== "win32" && (log.mode & 0o777) !== 0o600) {
      fchmodSync(stderr, 0o600);
    }
    const worker = Bun.spawn([process.execPath, hookPath, "--worker", handoff], {
      cwd,
      env: { ...process.env, SHAKA_HOME: dirname(memoryDir) },
      detached: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr,
    });
    worker.unref();
    return worker;
  } finally {
    try {
      closeSync(stderr);
    } catch (error) {
      console.error("Failed to close worker log:", error);
    }
  }
}

/** Return the detached worker, which owns the handoff file after launch. */
export async function launchSessionEndHook(
  memoryDir: string,
  hookPath: string,
  input: SessionEndInput,
  origin?: CaptureOrigin,
  cwd?: string,
): Promise<Bun.Subprocess | undefined> {
  const handoff = join(memoryDir, `.session-end-input-${crypto.randomUUID()}.json`);
  try {
    if (!(await stat(hookPath)).isFile())
      throw new Error(`Hook is not a regular file: ${hookPath}`);
    await mkdir(memoryDir, { recursive: true });
    await Bun.write(handoff, JSON.stringify(input));
    return spawnWorker(hookPath, handoff, memoryDir, cwd);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Failed to launch session-end worker for ${basename(hookPath)}: ${message}`);
    await unlink(handoff).catch(() => {});
    if (origin) await recordCapture(memoryDir, { ...origin, outcome: "failed", stage: "launch" });
  }
}
