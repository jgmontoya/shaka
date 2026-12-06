#!/usr/bin/env bun
/**
 * SessionStart hook.
 * Emits the budgeted session context (reasoning core, standing instructions, learnings,
 * knowledge index, recent work, user files) and recovers abandoned capture work.
 * Configurers whose provider loads the standing instructions natively pass `--provider`.
 */

import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  assembleSessionContext,
  discoverAllHooks,
  dispatchCodexMarker,
  isSubagent,
  loadsStandingInstructions,
  resolveShakaHome,
} from "shaka";

/** Hook trigger events - Shaka canonical names (provider configurers handle conversion) */
export const TRIGGER = ["session.start"] as const;
export const HOOK_VERSION = "0.7.0";

/** Discard abandoned worker handoffs. They have no completion state to replay. */
async function cleanupStaleSessionEndInputs(memoryDir: string, oneHourAgo: number): Promise<void> {
  try {
    const glob = new Bun.Glob(".session-end-input-*.json");
    for await (const file of glob.scan({ cwd: memoryDir, dot: true })) {
      try {
        const filePath = join(memoryDir, file);
        const stat = await Bun.file(filePath).stat();
        if (stat && stat.mtimeMs < oneHourAgo) {
          await unlink(filePath).catch(() => {});
        }
      } catch {
        /* file may have been deleted between scan and stat */
      }
    }
  } catch {
    /* memory dir might not exist yet */
  }
}

/** Attempt at most one stale capture per startup, through the effective capture hook. */
export async function recoverStaleCodexMarker(
  shakaHome: string,
  before: number,
): Promise<Bun.Subprocess | undefined> {
  const memoryDir = join(shakaHome, "memory");
  try {
    const markers = new Bun.Glob(".codex-pending-*.json");
    for await (const path of markers.scan({ cwd: memoryDir, dot: true, absolute: true })) {
      const stats = await Bun.file(path)
        .stat()
        .catch(() => null);
      if (!stats || stats.mtimeMs >= before) continue;
      const hook = (await discoverAllHooks(shakaHome, "session-end.ts")).find(
        (entry) => entry.event === "session.end",
      );
      if (!hook) return;
      const workers = await dispatchCodexMarker(path, { before }, [hook]);
      if (workers) return workers[0];
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("Failed to recover a pending Codex capture:", error);
    }
  }
}

async function main() {
  const startedAt = performance.now();

  if (isSubagent()) {
    console.error("🤖 Subagent session - skipping context loading");
    process.exit(0);
  }

  const shakaHome = resolveShakaHome();
  const memoryDir = join(shakaHome, "memory");
  const oneHourAgo = Date.now() - 60 * 60 * 1000;
  await cleanupStaleSessionEndInputs(memoryDir, oneHourAgo);
  await recoverStaleCodexMarker(shakaHome, oneHourAgo);

  const { provider } = parseArgs({ options: { provider: { type: "string" } } }).values;
  const context = await assembleSessionContext({
    shakaHome,
    cwd: process.cwd(),
    now: new Date(),
    nativeInstructions: await loadsStandingInstructions(provider, shakaHome),
  });
  // No trailing newline: the budget covers every byte the provider receives.
  process.stdout.write(context.text);

  const report = context.sections.map(
    ({ id, bytes, included, omitted }) =>
      `  ${id}: ${included} included, ${omitted} omitted (${bytes} bytes)`,
  );
  const total = `  [${Math.round(performance.now() - startedAt)}ms] ${context.bytes} bytes`;
  console.error([...report, total].join("\n"));

  // Diagnostics only: never block or fail the hook on this write.
  const timingPath = join(memoryDir, ".timing-session-start.log");
  Bun.write(timingPath, `${new Date().toISOString()}\n${[...report, total].join("\n")}\n`).catch(
    () => {},
  );
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`❌ Error: ${err.message}`);
    process.exit(1);
  });
}
