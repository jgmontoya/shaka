import { Database, SQLiteError } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export class CodexCaptureLockTimeoutError extends Error {
  constructor(path: string) {
    super(`Timed out waiting for Codex capture coordination: ${path}`);
    this.name = "CodexCaptureLockTimeoutError";
  }
}

export function codexCaptureLockPath(markerPath: string): string {
  return join(dirname(markerPath), ".codex-capture-locks", basename(markerPath));
}

/** SQLite releases ownership on process exit. Keep the empty per-session file at a stable path. */
export async function withCodexCaptureLock<T>(
  markerPath: string,
  operation: () => Promise<T>,
  timeoutMs = 2_000,
): Promise<T> {
  const path = codexCaptureLockPath(markerPath);
  await mkdir(dirname(path), { recursive: true });
  const db = new Database(path);
  const deadline = performance.now() + timeoutMs;
  try {
    while (true) {
      try {
        db.run("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if (!(error instanceof SQLiteError) || error.code !== "SQLITE_BUSY") throw error;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new CodexCaptureLockTimeoutError(path);
        await Bun.sleep(Math.min(50, remaining));
      }
    }
    return await operation();
  } finally {
    db.close(true);
  }
}
