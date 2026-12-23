import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, rmdir, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverStaleCodexMarker } from "../../../defaults/system/hooks/session-start";
import type { ShakaConfig } from "../../../src/domain/config";
import { writeSummary } from "../../../src/memory/storage";
import { ClaudeProviderConfigurer } from "../../../src/providers/claude/configurer";
import { renderUserTemplate } from "../../../src/services/init-service";

const repoRoot = join(import.meta.dir, "../../..");
const defaultsDir = join(repoRoot, "defaults");
const hookPath = join(defaultsDir, "system/hooks/session-start.ts");

test("exports TRIGGER with session.start", async () => {
  const mod = await import("../../../defaults/system/hooks/session-start.ts");
  expect(mod.TRIGGER).toEqual(["session.start"]);
});

describe("emitted session context", () => {
  let testDir: string;
  let shakaHome: string;
  let projectDir: string;
  const workers: Bun.Subprocess[] = [];

  async function writeConfig(
    reasoning: ShakaConfig["reasoning"] = { enabled: true },
  ): Promise<void> {
    await Bun.write(
      join(shakaHome, "config.json"),
      JSON.stringify({
        version: "0.15.0",
        reasoning,
        permissions: { managed: true },
        providers: { claude: { enabled: false }, opencode: { enabled: false } },
        assistant: { name: "TestBot" },
        principal: { name: "Tester" },
      }),
    );
  }

  beforeEach(async () => {
    testDir = await realpath(await mkdtemp(join(tmpdir(), "shaka-test-session-start-")));
    shakaHome = join(testDir, "shaka");
    projectDir = join(testDir, "project");
    await mkdir(shakaHome, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await symlink(join(defaultsDir, "system"), join(shakaHome, "system"), "junction");
    await writeConfig();
  });

  afterEach(async () => {
    for (const worker of workers) {
      if (worker.exitCode === null) worker.kill("SIGKILL");
    }
    await Promise.all(workers.splice(0).map((worker) => worker.exited));
    await rm(testDir, { recursive: true, force: true });
  });

  async function recoverWorker() {
    const before = Date.now() - 60 * 60 * 1000;
    const worker = await recoverStaleCodexMarker(shakaHome, before);
    if (worker) workers.push(worker);
    return worker;
  }

  const userHome = () => join(testDir, "user-home");

  async function runHook(args: string[] = []): Promise<string> {
    const proc = Bun.spawn([process.execPath, hookPath, ...args], {
      cwd: projectDir,
      env: {
        ...process.env,
        SHAKA_HOME: shakaHome,
        HOME: userHome(),
        USERPROFILE: userHome(),
        XDG_CONFIG_HOME: join(userHome(), ".config"),
        CLAUDE_CONFIG_DIR: join(userHome(), ".claude"),
        CODEX_HOME: join(userHome(), ".codex"),
        PI_CODING_AGENT_DIR: join(userHome(), ".pi", "agent"),
        CLAUDE_AGENT_TYPE: undefined,
        CLAUDE_PROJECT_DIR: undefined,
        SHAKA_OPENCODE_SUBAGENT: undefined,
        SHAKA_CODEX_SUBAGENT: undefined,
        SHAKA_PI_SUBAGENT: undefined,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
      killSignal: "SIGKILL",
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode, stderr).toBe(0);
    return stdout;
  }

  test("session start removes stale handoffs and keeps recent ones", async () => {
    const memoryDir = join(shakaHome, "memory");
    await mkdir(memoryDir);
    const stalePath = join(memoryDir, ".session-end-input-stale.json");
    const recentPath = join(memoryDir, ".session-end-input-recent.json");
    await Promise.all([Bun.write(stalePath, "{}"), Bun.write(recentPath, "{}")]);
    const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(stalePath, staleAt, staleAt);

    await runHook();

    expect(await Bun.file(stalePath).exists()).toBe(false);
    expect(await Bun.file(recentPath).exists()).toBe(true);
  });

  test("failed Codex recovery records the launch failure and keeps the marker for retry", async () => {
    const memoryDir = join(shakaHome, "memory");
    await mkdir(join(memoryDir, ".session-end-worker.log"), { recursive: true });
    const sessionId = "stale-codex-session";
    const markerPath = join(memoryDir, `.codex-pending-${sessionId}.json`);
    const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await Bun.write(
      markerPath,
      JSON.stringify({
        session_id: sessionId,
        transcript_path: join(projectDir, "rollout.jsonl"),
        cwd: projectDir,
        timestamp: staleAt.getTime(),
      }),
    );
    await utimes(markerPath, staleAt, staleAt);

    await runHook();

    expect(await Bun.file(markerPath).exists()).toBe(true);
    expect((await Bun.file(markerPath).stat()).mtimeMs).toBeGreaterThan(staleAt.getTime());
    const handoffs = new Bun.Glob(".session-end-input-*");
    expect(await Array.fromAsync(handoffs.scan({ cwd: memoryDir, dot: true }))).toEqual([]);
    const eventsDir = join(memoryDir, "events");
    const ledgers = await Array.fromAsync(new Bun.Glob("*.jsonl").scan(eventsDir));
    expect(ledgers).toHaveLength(1);
    const ledger = await Bun.file(join(eventsDir, ledgers[0]!)).text();
    expect(
      ledger
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([
      expect.objectContaining({
        operation: "capture",
        outcome: "failed",
        stage: "launch",
        provider: "codex",
        sessionId,
        cwd: projectDir,
      }),
    ]);
  });

  test("stale Codex recovery invokes the session-end override selected by hook discovery", async () => {
    const memoryDir = join(shakaHome, "memory");
    const overrideDir = join(shakaHome, "customizations", "hooks");
    await mkdir(overrideDir, { recursive: true });
    const captureDir = join(testDir, "capture-project");
    await mkdir(captureDir);
    const overrideOutput = join(projectDir, "override-handoff.json");
    await Bun.write(
      join(overrideDir, "session-end.ts"),
      `import { unlink } from "node:fs/promises";
export const TRIGGER = ["session.end"] as const;
if (import.meta.main) {
  const handoff = process.argv[3];
  const input = await Bun.file(handoff).json();
  await unlink(handoff);
  await Bun.write(${JSON.stringify(overrideOutput)}, JSON.stringify({ ...input, worker_cwd: process.cwd() }));
}`,
    );
    await mkdir(memoryDir);
    const transcript = join(projectDir, "empty.jsonl");
    await Bun.write(transcript, "");
    const marker = join(memoryDir, ".codex-pending-override.json");
    const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await Bun.write(
      marker,
      JSON.stringify({ session_id: "override", transcript_path: transcript, cwd: captureDir }),
    );
    await utimes(marker, staleAt, staleAt);

    const worker = await recoverWorker();
    expect(await worker?.exited).toBe(0);
    expect(await Bun.file(overrideOutput).json()).toMatchObject({
      session_id: "override",
      transcript_path: transcript,
      provider: "codex",
      cwd: captureDir,
      worker_cwd: captureDir,
    });
  });

  test("recovers a Codex capture after its worktree is removed", async () => {
    const memoryDir = join(shakaHome, "memory");
    await mkdir(memoryDir);
    const removedWorktree = join(testDir, "removed-worktree");
    await mkdir(removedWorktree);
    await rmdir(removedWorktree);
    const transcript = join(projectDir, "rollout.jsonl");
    await Bun.write(transcript, "");
    const sessionId = "removed-worktree-session";
    const markerPath = join(memoryDir, `.codex-pending-${sessionId}.json`);
    const staleAt = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await Bun.write(
      markerPath,
      JSON.stringify({ session_id: sessionId, transcript_path: transcript, cwd: removedWorktree }),
    );
    await utimes(markerPath, staleAt, staleAt);

    const worker = await recoverWorker();
    expect(await worker?.exited).toBe(0);
    expect(await Bun.file(markerPath).exists()).toBe(false);
    const eventsDir = join(memoryDir, "events");
    const ledgers = await Array.fromAsync(new Bun.Glob("*.jsonl").scan(eventsDir));
    expect(ledgers).toHaveLength(1);
    expect(await Bun.file(join(eventsDir, ledgers[0]!)).json()).toMatchObject({
      operation: "capture",
      outcome: "skipped",
      reason: "empty",
      provider: "codex",
      sessionId,
      cwd: removedWorktree,
      date: staleAt.toISOString().slice(0, 10),
    });
  });

  test("uses the marker date when a stored timestamp is outside the capture date range", async () => {
    const memoryDir = join(shakaHome, "memory");
    await mkdir(memoryDir);
    const transcript = join(projectDir, "rollout.jsonl");
    await Bun.write(transcript, "");
    const sessionId = "out-of-range-date";
    const marker = join(memoryDir, `.codex-pending-${sessionId}.json`);
    const staleAt = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await Bun.write(
      marker,
      JSON.stringify({
        session_id: sessionId,
        cwd: projectDir,
        transcript_path: transcript,
        timestamp: Date.UTC(10_000, 0, 1),
      }),
    );
    await utimes(marker, staleAt, staleAt);

    const worker = await recoverWorker();
    expect(await worker?.exited).toBe(0);
    const eventsDir = join(memoryDir, "events");
    const ledgers = await Array.fromAsync(new Bun.Glob("*.jsonl").scan(eventsDir));
    expect(ledgers).toHaveLength(1);
    expect(await Bun.file(join(eventsDir, ledgers[0]!)).json()).toMatchObject({
      operation: "capture",
      outcome: "skipped",
      reason: "empty",
      sessionId,
      date: staleAt.toISOString().slice(0, 10),
    });
  });

  test("budgets one stale capture per startup and keeps its original date", async () => {
    const memoryDir = join(shakaHome, "memory");
    await mkdir(memoryDir);
    const transcript = join(projectDir, "empty.jsonl");
    await Bun.write(transcript, "");
    const staleAt = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const sessions = ["same-ids-one", "same-ids-two"];
    for (const sessionId of [...sessions, "recent"]) {
      const path = join(memoryDir, `.codex-pending-${sessionId}.json`);
      await Bun.write(
        path,
        JSON.stringify({ session_id: sessionId, transcript_path: transcript, cwd: projectDir }),
      );
      if (sessionId !== "recent") await utimes(path, staleAt, staleAt);
    }
    const logPath = join(memoryDir, ".session-end-worker.log");
    const previousLog = "Previous worker finished.\n";
    await Bun.write(logPath, previousLog);

    const markers = new Bun.Glob(".codex-pending-*.json");
    const pending = () => Array.fromAsync(markers.scan({ cwd: memoryDir, dot: true }));
    const first = await recoverWorker();
    expect(first).toBeDefined();
    expect(await pending()).toHaveLength(2);
    expect(await pending()).toContain(".codex-pending-recent.json");
    // Multiple startup hooks may encounter the same last stale marker.
    const concurrent = (await Promise.all([recoverWorker(), recoverWorker()])).filter(Boolean);
    expect(concurrent).toHaveLength(1);
    expect(await pending()).toEqual([".codex-pending-recent.json"]);

    expect(await Promise.all(workers.map((worker) => worker.exited))).toEqual([0, 0]);

    const workerLog = await Bun.file(logPath).text();
    expect(workerLog.startsWith(previousLog)).toBe(true);
    const eventsDir = join(memoryDir, "events");
    const ledgerFiles = await Array.fromAsync(new Bun.Glob("*.jsonl").scan(eventsDir));
    const events = (
      await Promise.all(
        ledgerFiles.map(async (file) =>
          (
            await Bun.file(join(eventsDir, file)).text()
          )
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line)),
        ),
      )
    ).flat();
    expect(events.sort((a, b) => a.sessionId.localeCompare(b.sessionId))).toEqual(
      sessions.map((sessionId) =>
        expect.objectContaining({
          sessionId,
          provider: "codex",
          outcome: "skipped",
          reason: "empty",
          date: staleAt.toISOString().slice(0, 10),
        }),
      ),
    );
  }, 10_000);

  async function writeUserFiles(files: Record<string, string>): Promise<void> {
    for (const [name, content] of Object.entries(files)) {
      await Bun.write(join(shakaHome, "user", name), content);
    }
  }

  async function writeSession(session: {
    title: string;
    body: string;
    date: string;
    cwd?: string;
  }): Promise<void> {
    await writeSummary(join(shakaHome, "memory"), {
      metadata: {
        date: session.date,
        cwd: session.cwd ?? projectDir,
        provider: "claude",
        sessionId: session.title,
      },
      tags: [],
      title: session.title,
      body: session.body,
    });
  }

  test("delivers the shipped reasoning core and memory protocol within the byte budget", async () => {
    const core = await Bun.file(join(defaultsDir, "system/reasoning-core.md")).text();
    const protocol = await Bun.file(join(defaultsDir, "system/memory-protocol.md")).text();

    const context = await runHook();

    expect(context).toContain(core.trim());
    expect(context).toContain(protocol.trim());
    expect(context).toContain(join(shakaHome, "system/base-reasoning-framework.md"));
    expect(Buffer.byteLength(context, "utf8")).toBeLessThanOrEqual(9_000);
  }, 15_000);

  describe("under Claude, whose user rules can carry the standing instructions", () => {
    const protocolText = async () =>
      (await Bun.file(join(defaultsDir, "system/memory-protocol.md")).text()).trim();

    async function installClaudeRules(): Promise<void> {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: join(userHome(), ".claude") });
      const installed = await configurer.install({ shakaHome });
      expect(installed.ok).toBe(true);
    }

    test("leaves the memory protocol to the rules when they are current", async () => {
      await installClaudeRules();

      expect(await runHook(["--provider", "claude"])).not.toContain(await protocolText());
      expect(await runHook()).toContain(await protocolText());
    }, 15_000);

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "still delivers everything when the rules can't be read",
      async () => {
        await installClaudeRules();
        await chmod(join(userHome(), ".claude/rules/shaka/shaka.md"), 0o000);

        expect(await runHook(["--provider", "claude"])).toContain(await protocolText());
      },
      15_000,
    );

    test("still delivers the instructions when the rules are out of date", async () => {
      await installClaudeRules();
      await Bun.write(
        join(shakaHome, "user/standing-orders.md"),
        "# Standing orders\n\n- NEW-ORDER",
      );

      const context = await runHook(["--provider", "claude"]);

      expect(context).toContain(await protocolText());
      expect(context).toContain("- NEW-ORDER");
    }, 15_000);
  });

  test("direct replies keep the same criteria and evidence without prescribing phases", async () => {
    const structured = await Bun.file(join(defaultsDir, "system/reasoning-core.md")).text();
    const checks = structured.slice(structured.indexOf("## ISC")).trim();
    expect(checks).toContain("## Evidence");
    await writeConfig({ enabled: true, presentation: "direct" });

    const context = await runHook();

    expect(context).toContain(checks);
    expect(context).not.toContain("## FULL format");
    expect(context).not.toContain("base-reasoning-framework.md");
    expect(context).toContain("## Using memory");
    expect(Buffer.byteLength(context)).toBeLessThanOrEqual(9_000);
  });

  test("direct presentation preserves user rules unless a direct override replaces them", async () => {
    await writeConfig({ enabled: true, presentation: "direct" });
    await Bun.write(join(shakaHome, "customizations/reasoning-core.md"), "SHARED_RULES");
    await Bun.write(join(shakaHome, "customizations/base-reasoning-framework.md"), "PHASES");

    const shared = await runHook();
    expect(shared).toContain("SHARED_RULES");
    expect(shared).not.toContain("# Shaka Reasoning Core");
    expect(shared).not.toContain("base-reasoning-framework.md");

    const override = join(shakaHome, "customizations/reasoning-core-direct.md");
    await Bun.write(override, "DIRECT_RULES");
    const direct = await runHook();
    expect(direct).toContain("DIRECT_RULES");
    expect(direct).not.toContain("SHARED_RULES");

    await Bun.write(override, "");
    const empty = await runHook();
    expect(empty).not.toContain("SHARED_RULES");
    expect(empty).not.toContain("# Shaka Reasoning Core");
  }, 15_000);

  test("disabling reasoning keeps identity and memory instructions without the core or reference", async () => {
    await writeConfig({ enabled: false, presentation: "direct" });
    await Bun.write(join(shakaHome, "customizations/reasoning-core.md"), "CUSTOM_CORE_CONTEXT");

    const context = await runHook();

    expect(context).toContain("TestBot");
    expect(context).toContain("## Using memory");
    expect(context).not.toContain("CUSTOM_CORE_CONTEXT");
    expect(context).not.toContain("Shaka Reasoning Core");
    expect(context).not.toContain("base-reasoning-framework.md");
  });

  test("a customized reasoning core replaces the shipped core", async () => {
    const customCore = "# Project reasoning\n\nCUSTOM_CORE_CONTEXT";
    await Bun.write(join(shakaHome, "customizations/reasoning-core.md"), customCore);

    const context = await runHook();
    expect(context).toContain(customCore);
    expect(context).not.toContain("# Shaka Reasoning Core");
  }, 15_000);

  test("an empty reasoning-core override suppresses the shipped core", async () => {
    await Bun.write(join(shakaHome, "customizations/reasoning-core.md"), "");

    const context = await runHook();
    expect(context).not.toContain("# Shaka Reasoning Core");
  }, 15_000);

  test("skips unmodified plain-markdown user templates", async () => {
    const files: Record<string, string> = {};
    for (const name of ["goals.md", "missions.md", "projects.md", "tech-stack.md"]) {
      files[name] = await Bun.file(join(defaultsDir, "user", name)).text();
    }
    await writeUserFiles({ ...files, "notes.md": "CUSTOM_USER_CONTEXT" });

    const context = await runHook();
    expect(context).toContain("CUSTOM_USER_CONTEXT");
    for (const content of Object.values(files)) {
      expect(context).not.toContain(content.trim());
    }
  }, 15_000);

  test("includes customized goals", async () => {
    const goals = "# Goals\n\nShip Shaka v1.0";
    await writeUserFiles({ "goals.md": goals });

    expect(await runHook()).toContain(goals);
  }, 15_000);

  test("loads top-level user content without nested reference files", async () => {
    await writeUserFiles({
      "notes.md": "TOP_LEVEL_USER_CONTEXT",
      "references/notes.md": "NESTED_REFERENCE_CONTEXT",
    });

    const context = await runHook();
    expect(context).toContain("TOP_LEVEL_USER_CONTEXT");
    expect(context).not.toContain("NESTED_REFERENCE_CONTEXT");
  }, 15_000);

  test("includes rendered user identity even when unmodified", async () => {
    const template = await Bun.file(join(defaultsDir, "user/user.md.eta")).text();
    const identity = renderUserTemplate(template, {
      principalName: "Tester",
      assistantName: "TestBot",
    });
    await writeUserFiles({ "user.md": identity });

    expect(await runHook()).toContain(identity);
  }, 15_000);

  test("includes this directory's sessions, not nested or unrelated ones", async () => {
    await writeSession({
      title: "Current project session",
      body: "CURRENT_PROJECT_SESSION_CONTEXT",
      date: "2026-10-19",
    });
    await writeSession({
      title: "Nested project session",
      body: "NESTED_PROJECT_SESSION_CONTEXT",
      date: "2026-10-18",
      cwd: join(projectDir, "nested"),
    });
    await writeSession({
      title: "Unrelated project session",
      body: "UNRELATED_PROJECT_SESSION_CONTEXT",
      date: "2026-10-20",
      cwd: join(testDir, "unrelated-project"),
    });

    const context = await runHook();
    expect(context).toContain("Current project session");
    expect(context).not.toContain("Nested project session");
    expect(context).not.toContain("Unrelated project session");
  }, 15_000);

  test("stdout stays within 9,000 bytes when memory is oversized", async () => {
    for (let day = 1; day <= 28; day++) {
      const date = `2026-10-${String(day).padStart(2, "0")}`;
      await writeSession({
        title: `Session ${date} ${"─".repeat(60)}`,
        body: "🗣️ ".repeat(800),
        date,
      });
    }
    await writeUserFiles({ "notes.md": "─".repeat(20_000) });

    const context = await runHook();
    expect(Buffer.byteLength(context, "utf8")).toBeLessThanOrEqual(9_000);
    expect(context).toContain("Session 2026-10-28");
    expect(context).toContain(join(shakaHome, "user"));
  }, 15_000);
});
