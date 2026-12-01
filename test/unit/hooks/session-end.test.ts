import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeLearnings } from "../../../src/memory/learning-store";
import { loadLearnings } from "../../../src/memory/learnings";
import { hashSessionId } from "../../../src/memory/utils";
import { testCwd, testCwds } from "../../helpers/memory-path";

describe("session-end hook", () => {
  test("exports TRIGGER with session.end", async () => {
    const mod = await import("../../../defaults/system/hooks/session-end.ts");
    expect(mod.TRIGGER).toEqual(["session.end"]);
  });

  test("exports HOOK_VERSION string", async () => {
    const mod = await import("../../../defaults/system/hooks/session-end.ts");
    expect(typeof mod.HOOK_VERSION).toBe("string");
    expect(mod.HOOK_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("does not execute on import (import.meta.main guard)", async () => {
    // If dispatch() ran on import, it would try to read stdin and hang or crash.
    // The fact that this import completes without error proves the guard works.
    const mod = await import("../../../defaults/system/hooks/session-end.ts");
    expect(mod.TRIGGER).toBeDefined();
  });

  test("source file contains import.meta.main guard", async () => {
    const source = await Bun.file("defaults/system/hooks/session-end.ts").text();
    expect(source).toContain("import.meta.main");
  });

  test("source file imports from shaka package", async () => {
    const source = await Bun.file("defaults/system/hooks/session-end.ts").text();
    expect(source).toContain('from "shaka"');
  });

  test("source file uses fail-open pattern (exits 0 on error)", async () => {
    const source = await Bun.file("defaults/system/hooks/session-end.ts").text();
    expect(source).toContain("process.exit(0)");
    expect(source).toContain("catch");
  });

  test("successful dispatch appends worker diagnostics without writing console output", async () => {
    const shakaHome = await mkdtemp(join(tmpdir(), "shaka-session-end-dispatch-"));
    const transcriptPath = join(shakaHome, "empty-pi-transcript.jsonl");
    const memoryDir = join(shakaHome, "memory");
    const workerLogPath = join(memoryDir, ".session-end-worker.log");
    const timingLogPath = join(memoryDir, ".timing-session-end.log");
    const previousLog = "Previous worker finished.\n";
    const sessionId = "session-silent-dispatch";
    const env = {
      ...process.env,
      CLAUDE_AGENT_TYPE: undefined,
      CLAUDE_PROJECT_DIR: undefined,
      SHAKA_CODEX_SUBAGENT: "false",
      SHAKA_HOME: shakaHome,
      SHAKA_OPENCODE_SUBAGENT: "false",
      SHAKA_PI_SUBAGENT: "false",
    };

    try {
      await Bun.write(transcriptPath, "");
      await mkdir(memoryDir);
      await Bun.write(workerLogPath, previousLog);
      if (process.platform !== "win32") await chmod(workerLogPath, 0o644);
      const proc = Bun.spawn(["bun", "defaults/system/hooks/session-end.ts"], {
        cwd: process.cwd(),
        env,
        stdin: new Blob([
          JSON.stringify({
            session_id: sessionId,
            transcript_path: transcriptPath,
            cwd: testCwd("/work/project"),
            provider: "pi",
          }),
        ]),
        stdout: "pipe",
        stderr: "pipe",
      });

      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      expect({ exitCode, stdout, stderr }).toEqual({ exitCode: 0, stdout: "", stderr: "" });

      let workerLog = "";
      const workerDeadline = performance.now() + 10_000;
      while (performance.now() < workerDeadline) {
        workerLog = await Bun.file(workerLogPath).text();
        const timing = Bun.file(timingLogPath);
        if ((await timing.exists()) && (await timing.text()).includes("Session-end worker total")) {
          break;
        }
        await Bun.sleep(25);
      }
      expect(workerLog.startsWith(`${previousLog}Worker started: pi session ${sessionId}\n`)).toBe(
        true,
      );
      expect(workerLog).toContain("Skipping summarization: empty");
      if (process.platform !== "win32") {
        expect((await Bun.file(workerLogPath).stat()).mode & 0o777).toBe(0o600);
      }
    } finally {
      await rm(shakaHome, { recursive: true, force: true });
    }
  }, 15_000);

  test("maintenance timing reports hierarchical generalization", async () => {
    const source = await Bun.file("defaults/system/hooks/session-end.ts").text();

    expect(source).toContain("`generalized=${maintenanceResult.generalized ?? 0}`");
    expect(source).not.toContain("`promoted=${maintenanceResult.promoted");
  });
});

const LOGIN_FIX_SUMMARY =
  "# Fix the login bug\n\n## Summary\nFixed the login bug.\n\n## Decisions\n- Check expiry first.\n\n## Learnings\n\nNone.\n";

describe("session-end capture outcomes", () => {
  let shakaHome: string;

  beforeEach(async () => {
    shakaHome = await mkdtemp(join(tmpdir(), "shaka-session-end-outcome-"));
  });

  afterEach(async () => {
    await rm(shakaHome, { recursive: true, force: true });
  });

  /**
   * A stand-in `claude` CLI at the system boundary. It ignores its input, then
   * either replies or fails the way a revoked token does.
   */
  type StandInClaude = { reply: string } | { error: string };

  /**
   * Run the worker on a handoff and return what it wrote to stderr. PATH holds
   * no real provider CLI, only an optional stand-in `claude`, so no real
   * inference can run.
   */
  async function runWorker(handoff: string | null, claude?: StandInClaude): Promise<string> {
    const handoffPath = join(shakaHome, "handoff.json");
    if (handoff !== null) await Bun.write(handoffPath, handoff);
    const emptyPath = join(shakaHome, "empty-path");
    await mkdir(emptyPath);
    if (claude) {
      const output = join(shakaHome, "claude-output.txt");
      await Bun.write(output, "reply" in claude ? claude.reply : claude.error);
      const respond =
        "reply" in claude ? `/bin/cat '${output}'` : `/bin/cat '${output}' >&2\nexit 1`;
      const shim = join(emptyPath, "claude");
      await Bun.write(shim, `#!/bin/sh\n/bin/cat > /dev/null\n${respond}\n`);
      await chmod(shim, 0o755);
    }

    const worker = Bun.spawn(
      [process.execPath, "defaults/system/hooks/session-end.ts", "--worker", handoffPath],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          CLAUDE_AGENT_TYPE: undefined,
          CLAUDE_PROJECT_DIR: undefined,
          PATH: emptyPath,
          SHAKA_CODEX_SUBAGENT: "false",
          SHAKA_HOME: shakaHome,
          SHAKA_OPENCODE_SUBAGENT: "false",
          SHAKA_PI_SUBAGENT: "false",
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const [stderr] = await Promise.all([new Response(worker.stderr).text(), worker.exited]);
    return stderr;
  }

  async function ledgerText(): Promise<string> {
    const eventsDir = join(shakaHome, "memory", "events");
    const ledgers = await Array.fromAsync(new Bun.Glob("*.jsonl").scan(eventsDir));
    return (await Promise.all(ledgers.map((name) => Bun.file(join(eventsDir, name)).text()))).join(
      "",
    );
  }

  async function recordedEvents(): Promise<unknown[]> {
    return (await ledgerText())
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
  }

  /** Run the worker on a handoff and return every event it recorded. */
  async function workerEvents(handoff: string | null, claude?: StandInClaude): Promise<unknown[]> {
    await runWorker(handoff, claude);
    return recordedEvents();
  }

  /** Write a two-turn Claude session and return its path. */
  async function claudeTranscript(request: string): Promise<string> {
    const transcriptPath = join(shakaHome, "claude.jsonl");
    await Bun.write(
      transcriptPath,
      [
        { type: "user", uuid: "u1", message: { role: "user", content: request } },
        {
          type: "assistant",
          uuid: "a1",
          message: { role: "assistant", content: [{ type: "text", text: "Fixed." }] },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n"),
    );
    return transcriptPath;
  }

  async function sessionSummaries(): Promise<string[]> {
    const sessionsDir = join(shakaHome, "memory", "sessions");
    const names = await Array.fromAsync(new Bun.Glob("*.md").scan(sessionsDir));
    return Promise.all(names.map((name) => Bun.file(join(sessionsDir, name)).text()));
  }

  const handoff = (input: Record<string, unknown>) =>
    JSON.stringify({ cwd: testCwd("/work/project"), ...input });

  test("records an empty transcript as a skipped capture", async () => {
    const transcriptPath = join(shakaHome, "empty.jsonl");
    await Bun.write(transcriptPath, "");

    const events = await workerEvents(
      handoff({ session_id: "session-empty", transcript_path: transcriptPath, provider: "pi" }),
    );

    expect(events).toEqual([
      expect.objectContaining({
        operation: "capture",
        provider: "pi",
        sessionId: "session-empty",
        cwd: testCwd("/work/project"),
        date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        outcome: "skipped",
        reason: "empty",
      }),
    ]);
    // A skip never reaches inference, so it records no attempts.
    expect(events[0]).not.toHaveProperty("attempts");
  });

  test("skips a Codex rollout that another agent delegated", async () => {
    const events = await workerEvents(
      handoff({
        session_id: "session-spawned",
        transcript_path: join(import.meta.dir, "../../fixtures/codex/spawned-child-0.172.0.jsonl"),
        provider: "codex",
      }),
    );

    expect(events).toEqual([
      expect.objectContaining({ provider: "codex", outcome: "skipped", reason: "delegated" }),
    ]);
    expect(events[0]).not.toHaveProperty("attempts");
  });

  test("records a Claude session whose hook input names no transcript", async () => {
    const events = await workerEvents(
      handoff({ session_id: "session-no-path", provider: "claude" }),
    );

    expect(events).toEqual([
      expect.objectContaining({
        provider: "claude",
        outcome: "skipped",
        reason: "missing_transcript",
      }),
    ]);
  });

  test("reads a Codex rollout that Codex has since compressed", async () => {
    const rollout = await Bun.file(
      join(import.meta.dir, "../../fixtures/codex/t3-0.172.0.jsonl"),
    ).bytes();
    const compressedPath = join(shakaHome, "rollout.jsonl.zst");
    await Bun.write(compressedPath, Bun.zstdCompressSync(rollout));

    const events = await workerEvents(
      handoff({ session_id: "session-zst", transcript_path: compressedPath, provider: "codex" }),
    );

    // Eligible, so it reaches inference (which finds no provider here) instead of skipping as empty.
    expect(events).toEqual([
      expect.objectContaining({ provider: "codex", outcome: "failed", stage: "inference" }),
    ]);
  });

  test("resolves a missing Codex rollout path to its compressed sibling", async () => {
    const originalPath = join(shakaHome, "rollout.jsonl");
    await Bun.write(`${originalPath}.zst`, Bun.zstdCompressSync(new Uint8Array()));

    const events = await workerEvents(
      handoff({ session_id: "session-old-path", transcript_path: originalPath, provider: "codex" }),
    );

    expect(events).toEqual([
      expect.objectContaining({ provider: "codex", outcome: "skipped", reason: "empty" }),
    ]);
  });

  test.skipIf(process.platform === "win32")(
    "records a published capture once the summary is written",
    async () => {
      const events = await workerEvents(
        handoff({
          session_id: "session-published",
          transcript_path: await claudeTranscript("Fix the login bug."),
          provider: "claude",
        }),
        { reply: LOGIN_FIX_SUMMARY },
      );

      expect(events).toEqual([
        expect.objectContaining({
          provider: "claude",
          sessionId: "session-published",
          outcome: "published",
          attempts: [expect.objectContaining({ provider: "claude", ok: true })],
        }),
      ]);
      expect(events[0]).not.toHaveProperty("downstreamFailures");
      expect(await sessionSummaries()).toHaveLength(1);
    },
  );

  test.skipIf(process.platform === "win32")(
    "publishes a recovered summary under its capture date without changing the current rollup",
    async () => {
      const date = "2025-01-15";
      const cwd = testCwd("/work/project");
      const events = await workerEvents(
        handoff({
          session_id: "session-old-date",
          transcript_path: await claudeTranscript("Fix the login bug."),
          provider: "claude",
          cwd,
          capture_date: date,
        }),
        { reply: LOGIN_FIX_SUMMARY },
      );

      expect(events).toEqual([expect.objectContaining({ outcome: "published", date })]);
      const summaries = new Bun.Glob(`${date}-*.md`);
      expect(
        await Array.fromAsync(summaries.scan(join(shakaHome, "memory", "sessions"))),
      ).toHaveLength(1);
      await expect(stat(join(shakaHome, "memory", "rollups"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  test.skipIf(process.platform === "win32")(
    "never records what the user or the model said",
    async () => {
      const secret = "sk-sentinel-0d1e2f";

      await runWorker(
        handoff({
          session_id: "session-private",
          transcript_path: await claudeTranscript(`Rotate the key ${secret}.`),
          provider: "claude",
        }),
        { reply: `# Rotate the key\n\n## Summary\nRotated ${secret}.\n\n## Learnings\n\nNone.\n` },
      );

      // The secret reached the summary, so it flowed through the whole capture.
      expect((await sessionSummaries()).join("")).toContain(secret);
      expect(await ledgerText()).not.toContain(secret);
    },
  );

  test.skipIf(process.platform === "win32")(
    "records how a provider failed without recording what it printed",
    async () => {
      const events = await workerEvents(
        handoff({
          session_id: "session-revoked",
          transcript_path: await claudeTranscript("Fix the login bug."),
          provider: "claude",
        }),
        { error: "OAuth token revoked: sk-sentinel-0d1e2f" },
      );

      expect(events).toEqual([
        expect.objectContaining({
          outcome: "failed",
          stage: "inference",
          attempts: [
            expect.objectContaining({ provider: "claude", ok: false, reason: "exit", exitCode: 1 }),
          ],
        }),
      ]);
      expect(JSON.stringify(events)).not.toContain("sentinel");
    },
  );

  test.skipIf(process.platform === "win32")(
    "still writes the summary when the ledger cannot be written",
    async () => {
      // A file where the ledger directory belongs makes every append fail.
      await Bun.write(join(shakaHome, "memory", "events"), "");

      const stderr = await runWorker(
        handoff({
          session_id: "session-no-ledger",
          transcript_path: await claudeTranscript("Fix the login bug."),
          provider: "claude",
        }),
        { reply: LOGIN_FIX_SUMMARY },
      );

      expect(stderr).toContain("Failed to record capture outcome");
      expect(await sessionSummaries()).toHaveLength(1);
    },
  );

  test.skipIf(process.platform === "win32")(
    "records a learnings failure when the reply has no Learnings section",
    async () => {
      const events = await workerEvents(
        handoff({
          session_id: "session-no-learnings",
          transcript_path: await claudeTranscript("Fix the login bug."),
          provider: "claude",
        }),
        { reply: "# Fix the login bug\n\n## Summary\nFixed the login bug." },
      );

      expect(events).toEqual([
        expect.objectContaining({ outcome: "published", downstreamFailures: ["learnings"] }),
      ]);
    },
  );

  test("records a session whose hook input gives a null transcript path as missing one", async () => {
    // Pi sends `transcript_path: null` for a session it never saved.
    expect(
      await workerEvents(
        handoff({ session_id: "pi-unsaved", provider: "pi", transcript_path: null }),
      ),
    ).toEqual([
      expect.objectContaining({
        provider: "pi",
        sessionId: "pi-unsaved",
        outcome: "skipped",
        reason: "missing_transcript",
      }),
    ]);
  });

  const unusableLogTypes = process.platform === "win32" ? ["directory"] : ["directory", "FIFO"];

  test.each(unusableLogTypes)("fails launch when the worker log is a %s", async (type) => {
    const memoryDir = join(shakaHome, "memory");
    const logPath = join(memoryDir, ".session-end-worker.log");
    await mkdir(memoryDir);
    if (type === "FIFO") {
      const fifo = Bun.spawnSync(["mkfifo", logPath]);
      expect(fifo.exitCode, fifo.stderr.toString()).toBe(0);
    } else {
      await mkdir(logPath);
    }

    const hook = Bun.spawn(
      [process.execPath, "defaults/system/hooks/session-end.ts", "--provider", "codex"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          CLAUDE_AGENT_TYPE: undefined,
          PATH: join(shakaHome, "empty-path"),
          SHAKA_CODEX_SUBAGENT: "false",
          SHAKA_HOME: shakaHome,
        },
        stdin: new Blob([
          JSON.stringify({ session_id: "session-no-launch", cwd: testCwd("/work") }),
        ]),
        stdout: "ignore",
        stderr: "ignore",
        timeout: 2_000,
        killSignal: "SIGKILL",
      },
    );
    expect(await hook.exited).toBe(0);

    expect(await recordedEvents()).toEqual([
      expect.objectContaining({
        provider: "codex",
        sessionId: "session-no-launch",
        outcome: "failed",
        stage: "launch",
      }),
    ]);
    const handoffs = new Bun.Glob(".session-end-input-*");
    expect(await Array.fromAsync(handoffs.scan({ cwd: memoryDir, dot: true }))).toEqual([]);
  });

  test("records a failed capture when no inference provider answers", async () => {
    const events = await workerEvents(
      handoff({
        session_id: "session-no-inference",
        transcript_path: join(import.meta.dir, "../../fixtures/codex/t3-0.172.0.jsonl"),
        provider: "codex",
      }),
    );

    expect(events).toEqual([
      expect.objectContaining({
        provider: "codex",
        outcome: "failed",
        stage: "inference",
        attempts: [],
      }),
    ]);
  });

  test.each([
    ["is empty", ""],
    ["is not JSON", "{not json"],
    ["carries a field of the wrong type", JSON.stringify({ session_id: 42 })],
  ])("records an input failure when the hook input %s", async (_case, stdin) => {
    const hook = Bun.spawn(
      [process.execPath, "defaults/system/hooks/session-end.ts", "--provider", "codex"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          CLAUDE_AGENT_TYPE: undefined,
          PATH: join(shakaHome, "empty-path"),
          SHAKA_CODEX_SUBAGENT: "false",
          SHAKA_HOME: shakaHome,
        },
        stdin: new Blob([stdin]),
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    await hook.exited;

    expect(await recordedEvents()).toEqual([
      expect.objectContaining({ operation: "capture", outcome: "failed", stage: "input" }),
    ]);
  });

  test.each([
    ["missing", null],
    ["malformed", "{not json"],
    ["not an object", "null"],
    ["carrying a field of the wrong type", JSON.stringify({ provider: "claude", cwd: 42 })],
  ])("records an input failure when the handoff is %s", async (_case, content) => {
    expect(await workerEvents(content)).toEqual([
      expect.objectContaining({ operation: "capture", outcome: "failed", stage: "input" }),
    ]);
  });
});

describe("session-end learning rewrite", () => {
  let memoryDir: string;

  /** A generated reply whose Learnings section holds `learnings`. */
  const reply = (learnings: string) =>
    `# Session\n\n## Summary\nDid the work.\n\n## Learnings\n\n${learnings}`;

  beforeEach(async () => {
    memoryDir = await mkdtemp(join(tmpdir(), "shaka-session-end-learning-"));
  });

  afterEach(async () => {
    await rm(memoryDir, { recursive: true, force: true });
  });

  test("a valid empty extraction retracts prior ordinary session contributions", async () => {
    const sessionId = "session-valid-empty";
    await writeLearnings(memoryDir, [
      {
        category: "fact",
        cwds: testCwds("/work/project"),
        exposures: [{ date: "2026-07-20", sessionHash: hashSessionId(sessionId) }],
        nonglobal: false,
        title: "Retracted learning",
        body: "This result was superseded.",
      },
    ]);
    const { extractAndWriteLearnings } = await import("../../../defaults/system/hooks/session-end");

    const committed = await extractAndWriteLearnings(
      reply("None."),
      {
        date: "2026-07-21",
        cwd: testCwd("/work/project"),
        provider: "test",
        sessionId,
      },
      memoryDir,
      true,
    );

    expect(committed).toEqual({ maintenanceEligible: 0, failed: false });
    expect(await loadLearnings(memoryDir)).toEqual([]);
  });

  test("malformed extraction preserves prior session contributions and fails the step", async () => {
    const sessionId = "session-malformed";
    const existing = {
      category: "fact" as const,
      cwds: testCwds("/work/project"),
      exposures: [{ date: "2026-07-20", sessionHash: hashSessionId(sessionId) }],
      nonglobal: false,
      title: "Preserved learning",
      body: "Keep this result.",
    };
    const { extractAndWriteLearnings } = await import("../../../defaults/system/hooks/session-end");

    for (const malformedHeading of ["###", "###(pattern) Missing space"]) {
      await writeLearnings(memoryDir, [existing]);
      const committed = await extractAndWriteLearnings(
        reply(`### (fact) Valid-looking draft

Body.

${malformedHeading}`),
        {
          date: "2026-07-21",
          cwd: testCwd("/work/project"),
          provider: "test",
          sessionId,
        },
        memoryDir,
        true,
      );

      expect(committed).toEqual({ maintenanceEligible: 0, failed: true });
      expect(await loadLearnings(memoryDir)).toEqual([existing]);
    }
  });

  test.each([
    ["has no Learnings section", "# Session\n\n## Summary\nDid the work."],
    [
      "quotes a Learnings section only in an example",
      "# Session\n\n## Summary\nDid the work.\n\n## Example\n```markdown\n## Learnings\nNone.\n```",
    ],
  ])(
    "a reply that %s preserves prior session contributions and fails the step",
    async (_case, output) => {
      const sessionId = "session-missing";
      const existing = {
        category: "fact" as const,
        cwds: testCwds("/work/project"),
        exposures: [{ date: "2026-07-20", sessionHash: hashSessionId(sessionId) }],
        nonglobal: false,
        title: "Preserved learning",
        body: "Keep this result.",
      };
      await writeLearnings(memoryDir, [existing]);
      const { extractAndWriteLearnings } = await import(
        "../../../defaults/system/hooks/session-end"
      );

      const committed = await extractAndWriteLearnings(
        output,
        { date: "2026-07-21", cwd: testCwd("/work/project"), provider: "test", sessionId },
        memoryDir,
        true,
      );

      expect(committed).toEqual({ maintenanceEligible: 0, failed: true });
      expect(await loadLearnings(memoryDir)).toEqual([existing]);
    },
  );

  test("readiness failure supplies no titles and disables the final learning write", async () => {
    await Bun.write(join(memoryDir, ".learning-scope-migration-v1.json"), "not-json");
    const { prepareLearningExtraction } = await import(
      "../../../defaults/system/hooks/session-end"
    );

    const result = await prepareLearningExtraction(memoryDir);

    expect(result).toEqual({ existingTitles: [], learningWriteAllowed: false });
    expect(await Bun.file(join(memoryDir, ".learning-scope-migration-v1.json")).text()).toBe(
      "not-json",
    );
  });

  test.each([
    ["with learnings to write", reply("### (fact) Something\n\nBody.")],
    ["even when the output has no Learnings section", "# Session\n\n## Summary\n\nDone."],
  ])(
    "unusable learning storage is reported as a failed learnings step %s",
    async (_case, output) => {
      const { extractAndWriteLearnings } = await import(
        "../../../defaults/system/hooks/session-end"
      );

      const committed = await extractAndWriteLearnings(
        output,
        { date: "2026-07-21", cwd: testCwd("/work/project"), provider: "test", sessionId: "s" },
        memoryDir,
        false,
      );

      expect(committed).toEqual({ maintenanceEligible: 0, failed: true });
    },
  );

  test("early readiness migrates mixed wildcard records before title extraction", async () => {
    const companionCwd = join(memoryDir, "company-a", "project-1");
    await Bun.write(
      join(memoryDir, "learnings.md"),
      `# Learnings

---

<!-- pattern | cwd: *, ${companionCwd} | exposures: 2026-07-20@early000 -->

### Existing legacy title

Body.
`,
    );
    const { prepareLearningExtraction } = await import(
      "../../../defaults/system/hooks/session-end"
    );

    const result = await prepareLearningExtraction(memoryDir);

    expect(result).toEqual({
      existingTitles: ["Existing legacy title"],
      learningWriteAllowed: true,
    });
    expect((await loadLearnings(memoryDir))[0]?.promotionEvidence?.sourceCwds).toEqual([
      companionCwd,
    ]);
  });

  test("invalid rewrite context skips mutation before migration artifacts", async () => {
    const { extractAndWriteLearnings } = await import("../../../defaults/system/hooks/session-end");

    const committed = await extractAndWriteLearnings(
      reply(`### (fact) Valid draft

Body.`),
      {
        date: "2026-02-30",
        cwd: "relative/project",
        provider: "test",
        sessionId: "invalid-context",
      },
      memoryDir,
      true,
    );

    expect(committed).toEqual({ maintenanceEligible: 0, failed: true });
    expect(await Bun.file(join(memoryDir, ".learning-scope-migration-v1.json")).exists()).toBe(
      false,
    );
    expect(await Bun.file(join(memoryDir, "learnings.md")).exists()).toBe(false);
  });
});
