import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  cancelCodexCapture,
  dispatchCodexMarker,
  queueCodexCapture,
} from "../../../src/memory/codex-capture";
import { codexCaptureLockPath } from "../../../src/memory/codex-capture-lock";

let memoryDir: string;

beforeEach(async () => {
  memoryDir = await mkdtemp(join(tmpdir(), "shaka-codex-capture-"));
});

afterEach(async () => {
  await rm(memoryDir, { recursive: true, force: true });
});

test("a Stop waits for its lock owner without blocking a different session", async () => {
  const lockPath = codexCaptureLockPath(join(memoryDir, ".codex-pending-waiting.json"));
  await mkdir(dirname(lockPath));
  const owner = Bun.spawn(
    [
      process.execPath,
      "-e",
      'import { Database } from "bun:sqlite"; const db = new Database(process.argv[1]); db.run("BEGIN IMMEDIATE"); console.log("locked"); await Bun.sleep(30_000);',
      lockPath,
    ],
    { stdout: "pipe", stderr: "inherit", timeout: 4_000, killSignal: "SIGKILL" },
  );
  const reader = owner.stdout.getReader();
  const pendingPaths = new Bun.Glob(".codex-pending-*.json");
  let pending: ReturnType<typeof queueCodexCapture> | undefined;
  try {
    expect(new TextDecoder().decode((await reader.read()).value).trim()).toBe("locked");
    pending = queueCodexCapture(memoryDir, { session_id: "waiting" });
    const independent = (await queueCodexCapture(memoryDir, { session_id: "independent" }))!;
    expect(await Bun.file(independent.path).exists()).toBe(true);
    expect(await Array.fromAsync(pendingPaths.scan({ cwd: memoryDir, dot: true }))).toEqual([
      ".codex-pending-independent.json",
    ]);
  } finally {
    reader.releaseLock();
    owner.kill("SIGKILL");
    await owner.exited;
    await pending;
  }
  expect((await Array.fromAsync(pendingPaths.scan({ cwd: memoryDir, dot: true }))).sort()).toEqual([
    ".codex-pending-independent.json",
    ".codex-pending-waiting.json",
  ]);
});

async function cancelWhileBusy(sessionId: string, markerPath: string): Promise<void> {
  const owner = new Database(codexCaptureLockPath(markerPath));
  try {
    owner.run("BEGIN IMMEDIATE");
    await cancelCodexCapture(memoryDir, sessionId);
  } finally {
    owner.close();
  }
}

test("resuming a session cancels a failed capture's retry while coordination is busy", async () => {
  const session_id = "resumed";
  const pending = (await queueCodexCapture(memoryDir, { session_id }))!;
  const hooks = [{ filename: "session-end.ts", path: join(memoryDir, "missing-hook.ts") }];
  expect(
    await dispatchCodexMarker(pending.path, { generation: pending.generation }, hooks),
  ).toEqual([]);
  expect(
    await dispatchCodexMarker(pending.path, { generation: pending.generation }, hooks),
  ).toBeUndefined();

  await cancelWhileBusy(session_id, pending.path);
  expect(await Bun.file(pending.path).exists()).toBe(true);

  const staleAt = new Date(Date.now() - 48 * 60 * 60 * 1000);
  await utimes(pending.path, staleAt, staleAt);
  expect(await dispatchCodexMarker(pending.path, { before: Date.now() }, hooks)).toBeUndefined();
  expect(await Bun.file(pending.path).exists()).toBe(false);
});

test("a later Stop supersedes a cancellation that recovery has not consumed", async () => {
  const session_id = "resumed";
  const old = (await queueCodexCapture(memoryDir, { session_id }))!;
  await cancelWhileBusy(session_id, old.path);
  const newer = (await queueCodexCapture(memoryDir, { session_id }))!;
  expect(await dispatchCodexMarker(old.path, { generation: old.generation }, [])).toBeUndefined();
  expect(await dispatchCodexMarker(newer.path, { generation: newer.generation }, [])).toEqual([]);
  expect(await Bun.file(newer.path).exists()).toBe(false);
});
