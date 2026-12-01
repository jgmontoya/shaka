import { constants, closeSync, fchmodSync, fstatSync, openSync } from "node:fs";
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

interface SessionEndLaunchOptions {
  origin?: CaptureOrigin;
  workerCwd?: string;
}

async function isMissingDirectory(path: string): Promise<boolean> {
  try {
    return !(await stat(path)).isDirectory();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

async function spawnWorker(
  hookPath: string,
  handoff: string,
  memoryDir: string,
  workerCwd?: string,
) {
  const logPath = join(memoryDir, ".session-end-worker.log");
  // On POSIX a FIFO can block at open, before the descriptor can be checked.
  const flags =
    process.platform === "win32"
      ? "a"
      : constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NONBLOCK;
  const stderr = openSync(logPath, flags, 0o600);
  try {
    const log = fstatSync(stderr);
    if (!log.isFile()) throw new Error(`Worker log is not a regular file: ${logPath}`);
    if (process.platform !== "win32" && (log.mode & 0o777) !== 0o600) {
      fchmodSync(stderr, 0o600);
    }
    const shakaHome = dirname(memoryDir);
    const spawn = (cwd?: string) =>
      Bun.spawn([process.execPath, hookPath, "--worker", handoff], {
        cwd,
        env: { ...process.env, SHAKA_HOME: shakaHome },
        detached: true,
        stdin: "ignore",
        stdout: "ignore",
        stderr,
      });

    let worker: Bun.Subprocess;
    try {
      worker = spawn(workerCwd);
    } catch (error) {
      if (workerCwd === undefined || !(await isMissingDirectory(workerCwd))) throw error;
      // The recorded project can be gone while its transcript is still readable.
      worker = spawn(shakaHome);
    }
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
export async function launchSessionEndWorker(
  memoryDir: string,
  hookPath: string,
  input: SessionEndInput,
  { origin, workerCwd }: SessionEndLaunchOptions = {},
): Promise<Bun.Subprocess | undefined> {
  const handoff = join(memoryDir, `.session-end-input-${crypto.randomUUID()}.json`);
  try {
    if (!(await stat(hookPath)).isFile())
      throw new Error(`Hook is not a regular file: ${hookPath}`);
    await mkdir(memoryDir, { recursive: true });
    await Bun.write(handoff, JSON.stringify(input));
    return await spawnWorker(hookPath, handoff, memoryDir, workerCwd);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Failed to launch session-end worker for ${basename(hookPath)}: ${message}`);
    await unlink(handoff).catch(() => {});
    if (origin) await recordCapture(memoryDir, { ...origin, outcome: "failed", stage: "launch" });
  }
}
