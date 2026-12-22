import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  CodexHookList,
  CodexHookTrustStatus,
  CodexListedHook,
} from "../../../../src/providers/codex/app-server";
import { CodexProviderConfigurer, findCodexHome } from "../../../../src/providers/codex/configurer";
import { CODEX_RULES } from "../../../../src/providers/codex/rules";

describe("CodexProviderConfigurer", () => {
  // Per-test temp roots — never share a fixed path under $HOME because
  // (a) `rm -rf` on a real-home path can wipe a developer's local data if
  // it accidentally exists, and (b) parallel test runs would race.
  let testCodexHome: string;
  let testShakaHome: string;
  let testSkillsDir: string;
  let testRoot: string | undefined;

  beforeEach(async () => {
    testRoot = await mkdtemp(join(tmpdir(), "shaka-codex-configurer-"));
    testCodexHome = join(testRoot, "codex");
    testShakaHome = join(testRoot, "shaka");
    testSkillsDir = join(testRoot, "agents", "skills");
    await mkdir(testCodexHome, { recursive: true });
    await mkdir(testSkillsDir, { recursive: true });
    await mkdir(`${testShakaHome}/system/hooks`, { recursive: true });
    await mkdir(`${testShakaHome}/system/agents`, { recursive: true });
    await mkdir(`${testShakaHome}/system/skills`, { recursive: true });
    await mkdir(`${testShakaHome}/skills`, { recursive: true });
  });

  afterEach(async () => {
    if (testRoot) {
      await rm(testRoot, { recursive: true, force: true });
      testRoot = undefined;
    }
  });

  /**
   * Build a configurer with isolation defaults baked in. Every test that
   * runs install/uninstall against the configurer should use this so the
   * default skillsDir (~/.agents/skills) doesn't reach the host filesystem.
   * Identity-only tests (`name`, `label`) can use the bare constructor.
   */
  type ConfigurerOptions = ConstructorParameters<typeof CodexProviderConfigurer>[0];
  function makeConfigurer(overrides: Partial<ConfigurerOptions> = {}): CodexProviderConfigurer {
    return new CodexProviderConfigurer({
      codexHome: testCodexHome,
      skillsDir: testSkillsDir,
      runCommand: async () => ({ exitCode: 0, stderr: "" }),
      listHooks: async () => ({ hooks: [], warnings: [], errors: [] }),
      ...overrides,
    });
  }

  function requireTestRoot(): string {
    if (!testRoot) throw new Error("testRoot not initialized");
    return testRoot;
  }

  async function runDebounceWorker(sessionId: string) {
    const memoryDir = join(testShakaHome, "memory");
    const markerPath = join(memoryDir, `.codex-pending-${sessionId}.json`);
    const timestamp = Date.now();
    await mkdir(memoryDir, { recursive: true });
    await Bun.write(
      markerPath,
      JSON.stringify({ timestamp, session_id: sessionId, cwd: requireTestRoot() }),
    );
    return runPendingWorker(markerPath, String(timestamp));
  }

  async function runPendingWorker(markerPath: string, generation: string) {
    const worker = Bun.spawn(
      [
        process.execPath,
        join(testCodexHome, "shaka-debounce-worker.ts"),
        markerPath,
        generation,
        "0",
      ],
      {
        env: {
          ...process.env,
          SHAKA_HOME: testShakaHome,
          PATH: dirname(process.execPath),
        },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const [code, stderr] = await Promise.all([worker.exited, worker.stderr.text()]);
    return { code, stderr };
  }

  describe("name", () => {
    test("returns codex", async () => {
      const configurer = new CodexProviderConfigurer({ codexHome: testCodexHome });
      expect(configurer.name).toBe("codex");
    });
  });

  describe("label", () => {
    test("returns Codex", async () => {
      const configurer = new CodexProviderConfigurer({ codexHome: testCodexHome });
      expect(configurer.label).toBe("Codex");
    });
  });

  describe("skillsDir", () => {
    test("defaults to ~/.agents/skills", async () => {
      const configurer = new CodexProviderConfigurer();
      expect(configurer.skillsDir).toBe(join(homedir(), ".agents", "skills"));
    });
  });

  describe("isInstalled", () => {
    test("returns boolean based on Bun.which", async () => {
      const configurer = new CodexProviderConfigurer({ codexHome: testCodexHome });
      // Just verify it returns a boolean — actual result depends on environment
      expect(typeof configurer.isInstalled()).toBe("boolean");
    });
  });

  describe("install", () => {
    test("enables hooks feature flag via runCommand", async () => {
      const capturedCalls: string[][] = [];
      const mockRunCommand = async (args: string[]) => {
        capturedCalls.push(args);
        return { exitCode: 0, stderr: "" };
      };

      const configurer = makeConfigurer({ runCommand: mockRunCommand });
      await configurer.install({ shakaHome: testShakaHome });

      expect(capturedCalls).toContainEqual(["codex", "features", "enable", "hooks"]);
    });

    test("returns ok result", async () => {
      const configurer = makeConfigurer();
      const result = await configurer.install({ shakaHome: testShakaHome });
      expect(result.ok).toBe(true);
    });

    test("fails without writing hooks when the hooks feature flag cannot be enabled", async () => {
      const configurer = makeConfigurer({
        runCommand: async () => ({ exitCode: 1, stderr: "feature flag unavailable" }),
      });

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain("codex features enable hooks failed");
        expect(result.error.message).toContain("feature flag unavailable");
      }
      expect(await Bun.file(join(testCodexHome, "hooks.json")).exists()).toBe(false);
      expect(await Bun.file(join(testCodexHome, "shaka-hook-wrapper.ts")).exists()).toBe(false);
    });

    test("generates wrapper script at codexHome/shaka-hook-wrapper.ts", async () => {
      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const wrapperPath = join(testCodexHome, "shaka-hook-wrapper.ts");
      const wrapperFile = Bun.file(wrapperPath);
      expect(await wrapperFile.exists()).toBe(true);

      const content = await wrapperFile.text();
      // Wrapper should read stdin, detect subagent, and spawn child
      expect(content).toContain("Bun.stdin.text()");
      expect(content).toContain("SHAKA_CODEX_SUBAGENT");
      expect(content).toContain("transcript_path");
      expect(content).toContain("Bun.spawn");
    });

    test("writes hooks.json with entries for discovered hooks", async () => {
      // Create a test hook in the test shakaHome
      await Bun.write(
        join(testShakaHome, "system", "hooks", "session-start.ts"),
        `export const TRIGGER = ["session.start"] as const;\nconsole.log("test");\n`,
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const hooksPath = join(testCodexHome, "hooks.json");
      const hooksFile = Bun.file(hooksPath);
      expect(await hooksFile.exists()).toBe(true);

      const hooksJson = await hooksFile.json();
      expect(hooksJson.hooks).toBeDefined();
      expect(hooksJson.hooks.SessionStart).toBeDefined();
      expect(hooksJson.hooks.SessionStart.length).toBeGreaterThan(0);
    });

    test("preserves non-Shaka hooks when reinstalling", async () => {
      await Bun.write(
        join(testShakaHome, "system", "hooks", "tool-gate.ts"),
        `export const TRIGGER = ["tool.before"] as const;\nexport const MATCHER = ["Bash"] as const;\n`,
      );
      await Bun.write(
        join(testCodexHome, "hooks.json"),
        JSON.stringify({
          metadata: { owner: "user" },
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [
                  { type: "command", command: "bun /opt/user-security-hook.ts" },
                  {
                    type: "command",
                    command: "bun /old/shaka-hook-wrapper.ts PreToolUse /old/tool-gate.ts",
                  },
                ],
              },
            ],
          },
        }),
      );

      const result = await makeConfigurer().install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      const hooksJson = await Bun.file(join(testCodexHome, "hooks.json")).json();
      expect(hooksJson.metadata).toEqual({ owner: "user" });
      const commands = hooksJson.hooks.PreToolUse.flatMap(
        (entry: { hooks: Array<{ command: string }> }) => entry.hooks.map((hook) => hook.command),
      );
      expect(commands).toContain("bun /opt/user-security-hook.ts");
      expect(commands.some((command: string) => command.includes("/old/"))).toBe(false);
      expect(
        commands.some(
          (command: string) =>
            command.includes("shaka-hook-wrapper.ts") && command.includes("PreToolUse"),
        ),
      ).toBe(true);
    });

    describe("keeps hooks.json entries where Codex approved them", () => {
      // Codex records a hook's approval under its position (`<event>:<entry>:<handler>`), so
      // a reinstall that moves an entry makes Codex skip it, and any entry it displaced.
      type HooksFile = { hooks: Record<string, unknown[]> };
      const foreignEntry = { hooks: [{ type: "command", command: "node /opt/gsd/check.js" }] };
      const hooksPath = () => join(testCodexHome, "hooks.json");
      const readHooks = async (): Promise<HooksFile> => Bun.file(hooksPath()).json();

      async function installOnce(): Promise<HooksFile> {
        const result = await makeConfigurer().install({ shakaHome: testShakaHome });
        expect(result.ok).toBe(true);
        return readHooks();
      }

      const warnings: string[] = [];
      const originalError = console.error;
      const movedWarnings = () => warnings.filter((line) => line.includes("moved other tools"));

      beforeEach(async () => {
        warnings.length = 0;
        console.error = (...args: unknown[]) => {
          warnings.push(args.map(String).join(" "));
        };
        await Bun.write(
          join(testShakaHome, "system", "hooks", "session-start.ts"),
          `export const TRIGGER = ["session.start"] as const;\n`,
        );
      });

      afterEach(() => {
        console.error = originalError;
      });

      test("keeps Shaka's entry ahead of a foreign entry added after it", async () => {
        const [shakaEntry] = (await installOnce()).hooks.SessionStart ?? [];
        await Bun.write(
          hooksPath(),
          JSON.stringify({ hooks: { SessionStart: [shakaEntry, foreignEntry] } }),
        );

        expect((await installOnce()).hooks.SessionStart).toEqual([shakaEntry, foreignEntry]);
        expect(movedWarnings()).toEqual([]);
      });

      test("keeps unchanged handlers in their slots within a Shaka entry", async () => {
        await Bun.write(
          join(testShakaHome, "system", "hooks", "late-start.ts"),
          `export const TRIGGER = ["session.start"] as const;\n`,
        );
        const [entry] = (await installOnce()).hooks.SessionStart as Array<{ hooks: unknown[] }>;
        expect(entry?.hooks).toHaveLength(2);
        // Approved in the opposite of generation order, as after a hook was added before it.
        const approved = { ...entry, hooks: [...(entry?.hooks ?? [])].reverse() };
        await Bun.write(hooksPath(), JSON.stringify({ hooks: { SessionStart: [approved] } }));

        expect((await installOnce()).hooks.SessionStart).toEqual([approved]);
      });

      test("puts a changed handler in the slot of the handler it replaces", async () => {
        await Bun.write(
          join(testShakaHome, "system", "hooks", "late-start.ts"),
          `export const TRIGGER = ["session.start"] as const;\n`,
        );
        const [entry] = (await installOnce()).hooks.SessionStart as Array<{ hooks: unknown[] }>;
        const [first, second] = entry?.hooks ?? [];
        const stale = {
          type: "command",
          command: "bun /old/shaka-hook-wrapper.ts SessionStart /old.ts",
        };
        await Bun.write(
          hooksPath(),
          JSON.stringify({ hooks: { SessionStart: [{ ...entry, hooks: [stale, second] }] } }),
        );

        expect((await installOnce()).hooks.SessionStart).toEqual([
          { ...entry, hooks: [first, second] },
        ]);
      });

      test("keeps a Shaka handler ahead of another tool's handler in a shared entry", async () => {
        const [entry] = (await installOnce()).hooks.SessionStart as Array<{ hooks: unknown[] }>;
        const shared = { ...entry, hooks: [...(entry?.hooks ?? []), ...foreignEntry.hooks] };
        await Bun.write(hooksPath(), JSON.stringify({ hooks: { SessionStart: [shared] } }));

        expect((await installOnce()).hooks.SessionStart).toEqual([shared]);
        expect(movedWarnings()).toEqual([]);
      });

      test("puts a changed Shaka entry in the slot of the entry it replaces", async () => {
        const [shakaEntry] = (await installOnce()).hooks.SessionStart ?? [];
        const previousDeclaration = { ...(shakaEntry as object), matcher: "startup|resume" };
        await Bun.write(
          hooksPath(),
          JSON.stringify({ hooks: { SessionStart: [previousDeclaration, foreignEntry] } }),
        );

        expect((await installOnce()).hooks.SessionStart).toEqual([shakaEntry, foreignEntry]);
      });

      test("matches Shaka entries by matcher, not by generation order", async () => {
        await Bun.write(
          join(testShakaHome, "system", "hooks", "tool-gate.ts"),
          `export const TRIGGER = ["tool.before"] as const;\nexport const MATCHER = ["Bash", "Read"] as const;\n`,
        );
        const [bash, read] = (await installOnce()).hooks.PreToolUse ?? [];
        expect(bash).toMatchObject({ matcher: "Bash" });
        await Bun.write(
          hooksPath(),
          JSON.stringify({ hooks: { PreToolUse: [read, foreignEntry, bash] } }),
        );

        expect((await installOnce()).hooks.PreToolUse).toEqual([read, foreignEntry, bash]);
      });

      test("appends entries for new Shaka hooks after the existing ones", async () => {
        await Bun.write(hooksPath(), JSON.stringify({ hooks: { SessionStart: [foreignEntry] } }));

        const sessionStart = (await installOnce()).hooks.SessionStart;

        expect(sessionStart).toHaveLength(2);
        expect(sessionStart?.[0]).toEqual(foreignEntry);
      });

      test("drops Shaka entries for removed hooks and warns about the other tools' hooks it moves", async () => {
        // A JSON array has no holes: removing an entry with nothing to fill its slot shifts the rest.
        const staleEntry = {
          hooks: [
            { type: "command", command: "bun /old/shaka-hook-wrapper.ts PostToolUse /gone.ts" },
          ],
        };
        await Bun.write(
          hooksPath(),
          JSON.stringify({ hooks: { PostToolUse: [staleEntry, foreignEntry] } }),
        );

        expect((await installOnce()).hooks.PostToolUse).toEqual([foreignEntry]);
        expect(movedWarnings()).toEqual([
          `  ⚠ Codex hook approval: rewriting ${hooksPath()} moved other tools' hooks (1); Codex skips them until you run \`codex\` in a terminal and approve them`,
        ]);
      });
    });

    test("refuses to overwrite an invalid hooks.json", async () => {
      const hooksPath = join(testCodexHome, "hooks.json");
      await Bun.write(hooksPath, "not valid json");

      const result = await makeConfigurer().install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain("Cannot update invalid Codex hooks.json");
      }
      expect(await Bun.file(hooksPath).text()).toBe("not valid json");
      expect(await Bun.file(join(testCodexHome, "shaka-hook-wrapper.ts")).exists()).toBe(false);
    });

    test("hooks.json entries point to wrapper with correct event names", async () => {
      await Bun.write(
        join(testShakaHome, "system", "hooks", "session-start.ts"),
        `export const TRIGGER = ["session.start"] as const;\nconsole.log("test");\n`,
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const hooksJson = await Bun.file(join(testCodexHome, "hooks.json")).json();
      const wrapperPath = join(testCodexHome, "shaka-hook-wrapper.ts");
      const sessionStartEntry = hooksJson.hooks.SessionStart[0];
      const command = sessionStartEntry.hooks[0].command;

      expect(command).toMatch(/^bun /);
      expect(command).toContain(wrapperPath);
      expect(command).toContain("SessionStart");
      expect(command).toContain("session-start.ts");
    });

    test("hook commands quote wrapperPath + hookPath so spaces in $HOME don't word-split", async () => {
      // Codex parses the `command` string through a shell. Spaces in
      // codexHome (or any hook path) would otherwise break the wrapper
      // invocation silently — same fix already in the Claude configurer.
      // Use a unique temp root so this doesn't race the sibling test in
      // `claude/configurer.test.ts` under parallel runs (both used to
      // point at `tmpdir()/shaka home with spaces`).
      const spacedRoot = await mkdtemp(join(tmpdir(), "shaka-codex-spaced-"));
      const spacedCodexHome = join(spacedRoot, "codex home with spaces");
      const spacedShaka = join(spacedRoot, "shaka home with spaces");
      try {
        await mkdir(`${spacedShaka}/system/hooks`, { recursive: true });
        await Bun.write(
          `${spacedShaka}/system/hooks/session-start.ts`,
          `export const TRIGGER = ["session.start"] as const;\nconsole.log("ok");\n`,
        );
        const configurer = new CodexProviderConfigurer({
          codexHome: spacedCodexHome,
          skillsDir: join(spacedRoot, "agents", "skills"),
          runCommand: async () => ({ exitCode: 0, stderr: "" }),
        });
        await configurer.install({ shakaHome: spacedShaka });

        const hooksJson = await Bun.file(join(spacedCodexHome, "hooks.json")).json();
        const cmd = hooksJson.hooks.SessionStart[0].hooks[0].command as string;

        // Wrapper + hook paths both wrapped in quotes so the spaces survive.
        expect(cmd).toMatch(/bun ["'][^"']*codex home with spaces[^"']*shaka-hook-wrapper\.ts["']/);
        expect(cmd).toMatch(/["'][^"']*shaka home with spaces[^"']*session-start\.ts["']/);
      } finally {
        await rm(spacedRoot, { recursive: true, force: true });
      }
    });

    test("installs the Stop hook with a runtime that imports only native modules", async () => {
      await Bun.write(
        join(testShakaHome, "system", "hooks", "session-end.ts"),
        'export const TRIGGER = ["session.end"] as const;',
      );
      expect((await makeConfigurer().install({ shakaHome: testShakaHome })).ok).toBe(true);

      const runtime = await Bun.file(join(testCodexHome, "shaka-capture-runtime.js")).text();
      const imports = new Bun.Transpiler({ loader: "js" }).scanImports(runtime);
      expect(imports.length).toBeGreaterThan(0);
      expect(imports.every((entry) => isBuiltin(entry.path))).toBe(true);
      const proc = Bun.spawn([process.execPath, join(testCodexHome, "shaka-session-debounce.ts")], {
        stdin: new Blob(["not JSON"]),
        stdout: "pipe",
        stderr: "ignore",
      });
      const [exit, output] = await Promise.all([proc.exited, proc.stdout.text()]);
      expect(exit).toBe(0);
      expect(JSON.parse(output)).toEqual({ continue: true });
    });

    test("Codex idle workers keep earlier diagnostics and each other's output", async () => {
      await Bun.write(
        join(testShakaHome, "system", "hooks", "custom-end.ts"),
        `import { unlink } from "node:fs/promises";
import { join } from "node:path";
export const TRIGGER = ["session.end"] as const;
if (import.meta.main && process.argv[2] === "--worker") {
  const handoff = process.argv[3];
  const input = await Bun.file(handoff).json();
  if (input.provider !== "codex") throw new Error("Missing Codex provider");
  await unlink(handoff);
  console.error("Worker diagnostics for " + input.session_id);
  await Bun.write(join(input.cwd, input.session_id + ".done"), "");
}`,
      );
      expect((await makeConfigurer().install({ shakaHome: testShakaHome })).ok).toBe(true);

      const memoryDir = join(testShakaHome, "memory");
      await mkdir(memoryDir);
      const log = Bun.file(join(memoryDir, ".session-end-worker.log"));
      const previousLog = "Previous worker finished.\n";
      await Bun.write(log, previousLog);

      const sessions = ["codex-idle-one", "codex-idle-two"];
      const launches = await Promise.all(sessions.map(runDebounceWorker));
      expect(launches).toEqual(sessions.map(() => ({ code: 0, stderr: "" })));
      const completed = new Bun.Glob("codex-idle-*.done");
      const deadline = Date.now() + 5_000;
      let finished = [];
      do {
        finished = await Array.fromAsync(completed.scan(requireTestRoot()));
        if (finished.length === sessions.length) break;
        await Bun.sleep(25);
      } while (Date.now() < deadline);
      expect(finished.sort()).toEqual(sessions.map((session) => `${session}.done`));
      expect((await log.text()).trimEnd().split("\n").sort()).toEqual([
        "Previous worker finished.",
        ...sessions.map((session) => `Worker diagnostics for ${session}`),
      ]);
    }, 10_000);

    test("a failed effective Codex capture launch is recorded and stays pending for retry", async () => {
      for (const hook of ["session-end.ts", "custom-end.ts"]) {
        await Bun.write(
          join(testShakaHome, "system", "hooks", hook),
          'export const TRIGGER = ["session.end"] as const;',
        );
      }
      const overrideDir = join(testShakaHome, "customizations", "hooks");
      await mkdir(overrideDir, { recursive: true });
      await Bun.write(
        join(overrideDir, "session-end.ts"),
        'export const TRIGGER = ["session.end"] as const;',
      );
      expect((await makeConfigurer().install({ shakaHome: testShakaHome })).ok).toBe(true);

      const memoryDir = join(testShakaHome, "memory");
      await mkdir(join(memoryDir, ".session-end-worker.log"), { recursive: true });
      const sessionId = "codex-launch-failure";

      const result = await runDebounceWorker(sessionId);
      expect(result.code, result.stderr).toBe(0);
      for (const hook of ["custom-end.ts", "session-end.ts"]) {
        expect(result.stderr).toContain(`Failed to launch session-end worker for ${hook}`);
      }
      expect(await Bun.file(join(memoryDir, `.codex-pending-${sessionId}.json`)).exists()).toBe(
        true,
      );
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
          cwd: requireTestRoot(),
        }),
      ]);
    });

    test("a missing capture hook still lets a sibling session-end hook run", async () => {
      const hooks = join(testShakaHome, "system", "hooks");
      const captureHook = join(hooks, "session-end.ts");
      const done = join(requireTestRoot(), "sibling-ran.txt");
      await Bun.write(captureHook, 'export const TRIGGER = ["session.end"] as const;');
      await Bun.write(
        join(hooks, "z-sibling.ts"),
        `import { unlink } from "node:fs/promises";
export const TRIGGER = ["session.end"] as const;
if (import.meta.main) {
  await unlink(process.argv[3]);
  await Bun.write(${JSON.stringify(done)}, "ran");
}`,
      );
      expect((await makeConfigurer().install({ shakaHome: testShakaHome })).ok).toBe(true);
      await rm(captureHook);

      const result = await runDebounceWorker("missing-capture-hook");
      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).toContain("Failed to launch session-end worker for session-end.ts");
      const deadline = Date.now() + 5_000;
      while (!(await Bun.file(done).exists()) && Date.now() < deadline) await Bun.sleep(25);
      expect(await Bun.file(done).text()).toBe("ran");
    }, 10_000);

    test("an older idle worker leaves a replacement generation pending", async () => {
      const output = join(requireTestRoot(), "captured.txt");
      await Bun.write(
        join(testShakaHome, "system", "hooks", "session-end.ts"),
        `import { unlink } from "node:fs/promises";
export const TRIGGER = ["session.end"] as const;
if (import.meta.main) {
  const path = process.argv[3];
  const input = await Bun.file(path).json();
  await unlink(path);
  await Bun.write(${JSON.stringify(output)}, input.transcript_path);
}`,
      );
      expect((await makeConfigurer().install({ shakaHome: testShakaHome })).ok).toBe(true);
      const runtime = await import(
        pathToFileURL(join(testCodexHome, "shaka-capture-runtime.js")).href
      );
      const memoryDir = join(testShakaHome, "memory");
      const older = await runtime.queueCodexCapture(memoryDir, {
        session_id: "replacement",
        transcript_path: "older.jsonl",
      });
      const newer = await runtime.queueCodexCapture(memoryDir, {
        session_id: "replacement",
        transcript_path: "newer.jsonl",
      });
      expect(older.path).toBe(newer.path);
      expect(older.generation).not.toBe(newer.generation);
      expect((await runPendingWorker(older.path, older.generation)).code).toBe(0);
      expect(await Bun.file(newer.path).json()).toMatchObject({ generation: newer.generation });
      expect(await Bun.file(output).exists()).toBe(false);

      expect((await runPendingWorker(newer.path, newer.generation)).code).toBe(0);
      const deadline = Date.now() + 5_000;
      do {
        if ((await Bun.file(output).exists()) && (await Bun.file(output).text()) === "newer.jsonl")
          break;
        await Bun.sleep(25);
      } while (Date.now() < deadline);
      expect(await Bun.file(output).text()).toBe("newer.jsonl");
      expect(await Bun.file(newer.path).exists()).toBe(false);
    }, 10_000);

    test("hooks.json registers debounce script under Stop event", async () => {
      await Bun.write(
        join(testShakaHome, "system", "hooks", "session-end.ts"),
        `export const TRIGGER = ["session.end"] as const;\nconsole.log("end");\n`,
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const hooksJson = await Bun.file(join(testCodexHome, "hooks.json")).json();
      // Stop event should now exist (registered by debounce)
      expect(hooksJson.hooks.Stop).toBeDefined();
      expect(hooksJson.hooks.Stop.length).toBe(1);
      const command = hooksJson.hooks.Stop[0].hooks[0].command;
      expect(command).toContain("shaka-session-debounce.ts");
    });

    test("hooks.json has no Stop entry when no session.end hooks exist", async () => {
      // Only create a session.start hook, no session.end
      await Bun.write(
        join(testShakaHome, "system", "hooks", "session-start-only.ts"),
        `export const TRIGGER = ["session.start"] as const;\nconsole.log("start");\n`,
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const hooksJson = await Bun.file(join(testCodexHome, "hooks.json")).json();
      expect(hooksJson.hooks.Stop).toBeUndefined();
    });

    test("debounce script has session-end hook paths baked in", async () => {
      await Bun.write(
        join(testShakaHome, "system", "hooks", "session-end.ts"),
        `export const TRIGGER = ["session.end"] as const;\nconsole.log("end");\n`,
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const workerContent = await Bun.file(join(testCodexHome, "shaka-debounce-worker.ts")).text();
      // Worker should have session-end.ts path baked in (JSON.stringify escapes backslashes on Windows)
      const expectedPath = join(testShakaHome, "system", "hooks", "session-end.ts");
      expect(
        workerContent.includes(expectedPath) ||
          workerContent.includes(expectedPath.replace(/\\/g, "\\\\")),
      ).toBe(true);
    });

    test("UserPromptSubmit cancels an encoded pending session without touching other sessions", async () => {
      const promptHook = join(testShakaHome, "system", "hooks", "format-reminder.ts");
      await Bun.write(promptHook, 'export const TRIGGER = ["prompt.submit"] as const;');
      await Bun.write(
        join(testShakaHome, "system", "hooks", "session-end.ts"),
        'export const TRIGGER = ["session.end"] as const;',
      );
      expect((await makeConfigurer().install({ shakaHome: testShakaHome })).ok).toBe(true);
      const memoryDir = join(testShakaHome, "memory");
      await mkdir(memoryDir);
      const sessionId = "nested/id: 1";
      const marker = join(memoryDir, `.codex-pending-${encodeURIComponent(sessionId)}.json`);
      const otherMarker = join(memoryDir, ".codex-pending-other.json");
      await Promise.all([Bun.write(marker, "{}"), Bun.write(otherMarker, "{}")]);

      const proc = Bun.spawn(
        [
          process.execPath,
          join(testCodexHome, "shaka-hook-wrapper.ts"),
          "UserPromptSubmit",
          promptHook,
        ],
        {
          stdin: new Blob([JSON.stringify({ session_id: sessionId })]),
          stdout: "ignore",
          stderr: "pipe",
        },
      );
      const [exit, stderr] = await Promise.all([proc.exited, proc.stderr.text()]);
      expect(exit, stderr).toBe(0);
      expect(await Bun.file(marker).exists()).toBe(false);
      expect(await Bun.file(otherMarker).exists()).toBe(true);
    });

    test("hooks.json uses matchers for tool hooks", async () => {
      await Bun.write(
        join(testShakaHome, "system", "hooks", "tool-gate.ts"),
        `export const TRIGGER = ["tool.before"] as const;\nexport const MATCHER = ["Bash"] as const;\nconsole.log("validate");\n`,
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const hooksJson = await Bun.file(join(testCodexHome, "hooks.json")).json();
      expect(hooksJson.hooks.PreToolUse).toBeDefined();
      const entry = hooksJson.hooks.PreToolUse[0];
      expect(entry.matcher).toBe("Bash");
    });

    test("maps file-write aliases to one canonical apply_patch matcher", async () => {
      await Bun.write(
        join(testShakaHome, "system", "hooks", "tool-gate.ts"),
        `export const TRIGGER = ["tool.before"] as const;\nexport const MATCHER = ["Edit", "MultiEdit", "Write", "apply_patch"] as const;\n`,
      );

      const result = await makeConfigurer().install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      const hooksJson = await Bun.file(join(testCodexHome, "hooks.json")).json();
      expect(hooksJson.hooks.PreToolUse).toHaveLength(1);
      expect(hooksJson.hooks.PreToolUse[0].matcher).toBe("apply_patch");
      expect(hooksJson.hooks.PreToolUse[0].hooks).toHaveLength(1);
    });

    test("installs agent symlinks", async () => {
      // Create an agent file
      await Bun.write(
        join(testShakaHome, "system", "agents", "architect.md"),
        "# Architect Agent\n",
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      // Agent symlink should exist: codexHome/agents/shaka -> shakaHome/system/agents
      const { lstat, readlink } = await import("node:fs/promises");
      const { resolve } = await import("node:path");
      const linkPath = join(testCodexHome, "agents", "shaka");
      const stat = await lstat(linkPath);
      expect(stat.isSymbolicLink()).toBe(true);
      const target = await readlink(linkPath);
      expect(resolve(target)).toBe(resolve(join(testShakaHome, "system", "agents")));
    });

    test("hooks.json SessionStart entry fires on every source, including clear and compact", async () => {
      await Bun.write(
        join(testShakaHome, "system", "hooks", "session-start.ts"),
        `export const TRIGGER = ["session.start"] as const;\nconsole.log("test");\n`,
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const hooksJson = await Bun.file(join(testCodexHome, "hooks.json")).json();
      const entry = hooksJson.hooks.SessionStart[0];
      expect(entry.matcher).toBeUndefined();
    });

    test("hooks.json UserPromptSubmit entry has no matcher", async () => {
      await Bun.write(
        join(testShakaHome, "system", "hooks", "format-reminder.ts"),
        `export const TRIGGER = ["prompt.submit"] as const;\nconsole.log("reminder");\n`,
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const hooksJson = await Bun.file(join(testCodexHome, "hooks.json")).json();
      expect(hooksJson.hooks.UserPromptSubmit).toBeDefined();
      const entry = hooksJson.hooks.UserPromptSubmit[0];
      // UserPromptSubmit should NOT have a matcher
      expect(entry.matcher).toBeUndefined();
    });

    describe("wrapper on a PreToolUse hook", () => {
      async function runWrapper(hookSource: string) {
        await makeConfigurer().install({ shakaHome: testShakaHome });
        const hookPath = join(requireTestRoot(), "tool-before-hook.ts");
        await Bun.write(hookPath, hookSource);

        const wrapperPath = join(testCodexHome, "shaka-hook-wrapper.ts");
        const proc = Bun.spawn([process.execPath, wrapperPath, "PreToolUse", hookPath], {
          stdin: Buffer.from(
            JSON.stringify({
              session_id: "test-session",
              transcript_path: "/tmp/transcript.jsonl",
              tool_name: "Bash",
              tool_input: { command: "deploy production" },
            }),
          ),
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { stdout, stderr, exitCode };
      }

      function printing(answer: object): string {
        return `console.log(${JSON.stringify(JSON.stringify(answer))});`;
      }

      function decision(permissionDecision: string, permissionDecisionReason?: string) {
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision,
            permissionDecisionReason,
          },
        };
      }

      test("turns the hook's ask into a denial, because a Codex hook cannot ask", async () => {
        const { stdout, stderr, exitCode } = await runWrapper(
          printing(decision("ask", "confirm the deploy")),
        );

        expect(exitCode).toBe(0);
        expect(stderr).toBe("");
        expect(JSON.parse(stdout)).toEqual(
          decision(
            "deny",
            "A hook asked to confirm this operation, and a Codex hook cannot ask. The user can run it after review.\n\nconfirm the deploy",
          ),
        );
      });

      // Codex reads only stderr when a hook exits 2, and runs the tool when
      // stderr is empty (codex-rs/hooks/src/events/pre_tool_use.rs, 0.174.0).
      test.each([
        [
          "exits 2",
          `console.error("production is frozen"); process.exit(2);`,
          "production is frozen",
        ],
        [
          "exits 2 with nothing on stderr",
          "process.exit(2);",
          "A Shaka hook blocked this tool call.",
        ],
        [
          "exits 2 and answers deny",
          `${printing(decision("deny", "production is frozen"))} console.error("detail"); process.exit(2);`,
          "production is frozen",
        ],
        [
          "exits 2 and answers ask",
          `${printing(decision("ask", "no deploys on a Friday"))} console.error("production is frozen"); process.exit(2);`,
          "production is frozen",
        ],
        [
          "answers deny without a reason",
          printing(decision("deny")),
          "A Shaka hook refused this tool call.",
        ],
      ])(
        "gives Codex Claude Code's reason as a denial when the hook %s",
        async (_case, hookSource, reason) => {
          const { stdout, exitCode } = await runWrapper(hookSource);

          expect(exitCode).toBe(0);
          expect(JSON.parse(stdout)).toEqual(decision("deny", reason));
        },
      );

      test("passes any other answer through with its exit code", async () => {
        const answer = {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "allow",
            updatedInput: { command: "deploy staging" },
          },
        };

        const { stdout, exitCode } = await runWrapper(printing(answer));

        expect(exitCode).toBe(0);
        expect(JSON.parse(stdout)).toEqual(answer);
      });
    });

    test("wrapper script passes the other events' output and exit code 2 through", async () => {
      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(join(testCodexHome, "shaka-hook-wrapper.ts")).text();
      expect(content).toContain('eventName === "PostToolUse"');
      expect(content).toContain("exitCode === 2");
      expect(content).toContain("process.exit(2)");
      // Verify SessionStart/UserPromptSubmit wrapping
      expect(content).toContain("hookSpecificOutput");
      expect(content).toContain("hookEventName");
      expect(content).toContain("additionalContext");
    });

    test("hooks.json handles multiple hooks across different events", async () => {
      // Create hooks for three different events
      // Use unique filenames to avoid module-cache collisions with other tests
      await Bun.write(
        join(testShakaHome, "system", "hooks", "multi-start.ts"),
        `export const TRIGGER = ["session.start"] as const;\nconsole.log("start");\n`,
      );
      await Bun.write(
        join(testShakaHome, "system", "hooks", "multi-reminder.ts"),
        `export const TRIGGER = ["prompt.submit"] as const;\nconsole.log("reminder");\n`,
      );
      await Bun.write(
        join(testShakaHome, "system", "hooks", "multi-validator.ts"),
        `export const TRIGGER = ["tool.before"] as const;\nexport const MATCHER = ["Bash", "Edit"] as const;\nconsole.log("validate");\n`,
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const hooksJson = await Bun.file(join(testCodexHome, "hooks.json")).json();
      expect(hooksJson.hooks.SessionStart).toBeDefined();
      expect(hooksJson.hooks.UserPromptSubmit).toBeDefined();
      expect(hooksJson.hooks.PreToolUse).toBeDefined();

      // Codex exposes edits as apply_patch, so Shaka maps its Edit alias.
      expect(hooksJson.hooks.PreToolUse.length).toBe(2);
      const matchers = hooksJson.hooks.PreToolUse.map((e: { matcher: string }) => e.matcher).sort();
      expect(matchers).toEqual(["Bash", "apply_patch"]);
    });

    test("install is idempotent (regenerates on every call)", async () => {
      const configurer = makeConfigurer();

      // Install twice
      await configurer.install({ shakaHome: testShakaHome });
      await configurer.install({ shakaHome: testShakaHome });

      // Should still have valid files
      expect(await Bun.file(join(testCodexHome, "hooks.json")).exists()).toBe(true);
      expect(await Bun.file(join(testCodexHome, "shaka-hook-wrapper.ts")).exists()).toBe(true);

      // hooks.json should be valid JSON
      const hooksJson = await Bun.file(join(testCodexHome, "hooks.json")).json();
      expect(hooksJson.hooks).toBeDefined();
    });

    test("installs skill symlinks", async () => {
      // Create a skill directory with a SKILL.md
      const skillDir = join(testShakaHome, "system", "skills", "council");
      await mkdir(skillDir, { recursive: true });
      await Bun.write(join(skillDir, "SKILL.md"), "# council skill\n");

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });
      await configurer.install({ shakaHome: testShakaHome });

      // Skill symlink should exist: skillsDir/council -> shakaHome/system/skills/council
      const { lstat, readlink } = await import("node:fs/promises");
      const { resolve } = await import("node:path");
      const linkPath = join(testSkillsDir, "council");
      const stat = await lstat(linkPath);
      expect(stat.isSymbolicLink()).toBe(true);
      const target = await readlink(linkPath);
      expect(resolve(target)).toBe(resolve(skillDir));
    });
  });

  describe("permission rules", () => {
    const rulesFile = () => join(testCodexHome, "rules", "shaka.rules");

    function userManagesPermissions(): Promise<number> {
      return Bun.write(
        join(testShakaHome, "config.json"),
        JSON.stringify({
          version: "0.1.0",
          reasoning: { enabled: true },
          permissions: { managed: false },
          providers: { claude: { enabled: false }, opencode: { enabled: false } },
          assistant: { name: "Shaka" },
          principal: { name: "User" },
        }),
      );
    }

    test("install writes Shaka's rules file, and it is then current", async () => {
      const configurer = makeConfigurer();

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      expect(await Bun.file(rulesFile()).text()).toBe(CODEX_RULES);
      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });
      expect(status.permissions).toEqual({ ok: true });
    });

    test("install finishes without the rules when this Codex will not load them", async () => {
      const configurer = makeConfigurer({
        runCommand: async (args) =>
          args.includes("execpolicy")
            ? { exitCode: 1, stderr: "Error: failed to parse policy" }
            : { exitCode: 0, stderr: "" },
      });

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      expect(await Bun.file(rulesFile()).exists()).toBe(false);
      expect(await Bun.file(join(testCodexHome, "hooks.json")).exists()).toBe(true);
      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });
      expect(status.permissions?.ok).toBe(false);
    });

    test("install writes no rules, and reports none, when the user manages permissions", async () => {
      await userManagesPermissions();
      const configurer = makeConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      expect(await Bun.file(rulesFile()).exists()).toBe(false);
      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });
      expect(status.permissions).toBeUndefined();
    });

    test("uninstall removes the rules file", async () => {
      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const result = await configurer.uninstall({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      expect(await Bun.file(rulesFile()).exists()).toBe(false);
    });
  });

  describe("agent TOML generation", () => {
    test("install generates TOML files for non-hidden agents", async () => {
      await Bun.write(
        join(testShakaHome, "system", "agents", "Architect.md"),
        `---\nname: Architect\ndescription: Elite system design specialist\npermissions:\n  allow:\n    - "Bash"\n    - "Read(*)"\n    - "Write(*)"\n    - "Edit(*)"\nmode: subagent\n---\n\n# Core Identity\nYou are an elite system architect.\n`,
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const tomlPath = join(testCodexHome, "agents", "Architect.toml");
      const tomlFile = Bun.file(tomlPath);
      expect(await tomlFile.exists()).toBe(true);

      const content = await tomlFile.text();
      expect(content).toContain('name = "Architect"');
      expect(content).toContain('description = "Elite system design specialist"');
      expect(content).toContain('sandbox_mode = "workspace-write"');
      expect(content).toContain("developer_instructions = '''");
      expect(content).toContain("# Core Identity");
      expect(content).toContain("You are an elite system architect.");
    });

    test("install skips agents with hidden: true", async () => {
      await Bun.write(
        join(testShakaHome, "system", "agents", "inference.md"),
        `---\nname: inference\ndescription: Internal inference agent\nhidden: true\npermissions:\n  deny:\n    - "Bash"\nmode: subagent\n---\n\nYou are a text-only inference assistant.\n`,
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const tomlPath = join(testCodexHome, "agents", "inference.toml");
      expect(await Bun.file(tomlPath).exists()).toBe(false);
    });

    test("install parses CRLF frontmatter in agent files", async () => {
      await Bun.write(
        join(testShakaHome, "system", "agents", "WindowsAgent.md"),
        [
          "---",
          "name: WindowsAgent",
          "description: Agent with CRLF frontmatter",
          "---",
          "",
          "Use Windows-authored line endings.",
          "",
        ].join("\r\n"),
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(join(testCodexHome, "agents", "WindowsAgent.toml")).text();
      expect(content).toContain('name = "WindowsAgent"');
      expect(content).toContain("Use Windows-authored line endings.");
    });

    test("install maps deny permissions to read-only sandbox", async () => {
      await Bun.write(
        join(testShakaHome, "system", "agents", "ReadOnly.md"),
        `---\nname: ReadOnly\ndescription: Read-only agent\npermissions:\n  deny:\n    - "Write(*)"\n    - "Edit(*)"\nmode: subagent\n---\n\nYou can only read.\n`,
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(join(testCodexHome, "agents", "ReadOnly.toml")).text();
      expect(content).toContain('sandbox_mode = "read-only"');
    });

    test("install tolerates malformed permission arrays in agent frontmatter", async () => {
      await Bun.write(
        join(testShakaHome, "system", "agents", "MalformedPermissions.md"),
        `---\nname: MalformedPermissions\ndescription: Agent with malformed permissions\npermissions:\n  allow: "Write(*)"\n---\n\nBuild carefully.\n`,
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(
        join(testCodexHome, "agents", "MalformedPermissions.toml"),
      ).text();
      expect(content).toContain('name = "MalformedPermissions"');
    });

    test("install uses the source filename, not frontmatter name, for TOML file paths", async () => {
      await Bun.write(
        join(testShakaHome, "system", "agents", "SafeSource.md"),
        `---\nname: ../../escape\ndescription: Path-like display name\npermissions:\n  allow:\n    - "Read(*)"\n---\n\nRead only.\n`,
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      expect(await Bun.file(join(testCodexHome, "agents", "SafeSource.toml")).exists()).toBe(true);
      expect(await Bun.file(join(requireTestRoot(), "escape.toml")).exists()).toBe(false);
    });

    test("install uses TOML literal strings for developer_instructions", async () => {
      await Bun.write(
        join(testShakaHome, "system", "agents", "TestAgent.md"),
        `---\nname: TestAgent\ndescription: Test agent with backslashes\npermissions:\n  allow:\n    - "Bash"\n---\n\nRegex pattern: \\d+\\.\\d+\nCode: \`const x = "hello"\`\n`,
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(join(testCodexHome, "agents", "TestAgent.toml")).text();
      expect(content).toContain("developer_instructions = '''");
      // Backslashes are preserved literally (no double-escaping)
      expect(content).toContain("\\d+\\.\\d+");
    });

    test("install generates TOML for multiple agents, skipping hidden", async () => {
      await Bun.write(
        join(testShakaHome, "system", "agents", "Engineer.md"),
        `---\nname: Engineer\ndescription: Principal engineer\npermissions:\n  allow:\n    - "Write(*)"\n    - "Edit(*)"\n---\n\nBuild things.\n`,
      );
      await Bun.write(
        join(testShakaHome, "system", "agents", "Designer.md"),
        `---\nname: Designer\ndescription: UX designer\npermissions:\n  allow:\n    - "Read(*)"\n---\n\nDesign things.\n`,
      );
      await Bun.write(
        join(testShakaHome, "system", "agents", "inference.md"),
        "---\nname: inference\ndescription: Internal\nhidden: true\n---\n\nInternal only.\n",
      );

      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      expect(await Bun.file(join(testCodexHome, "agents", "Engineer.toml")).exists()).toBe(true);
      expect(await Bun.file(join(testCodexHome, "agents", "Designer.toml")).exists()).toBe(true);
      expect(await Bun.file(join(testCodexHome, "agents", "inference.toml")).exists()).toBe(false);
    });

    test("install fails before writing TOMLs when normalized agent filenames collide", async () => {
      await Bun.write(
        join(testShakaHome, "system", "agents", "Data Scientist.md"),
        "---\nname: Data Scientist\ndescription: First agent\n---\n\nFirst.\n",
      );
      await Bun.write(
        join(testShakaHome, "system", "agents", "Data-Scientist.md"),
        "---\nname: Data-Scientist\ndescription: Second agent\n---\n\nSecond.\n",
      );

      const configurer = makeConfigurer();
      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain("Duplicate generated Codex agent filename");
        expect(result.error.message).toContain("Data-Scientist.toml");
      }
      expect(await Bun.file(join(testCodexHome, "agents", "Data-Scientist.toml")).exists()).toBe(
        false,
      );
    });

    test("install prunes stale generated TOMLs while preserving handwritten TOMLs", async () => {
      await Bun.write(
        join(testShakaHome, "system", "agents", "Architect.md"),
        "---\nname: Architect\ndescription: System architect\n---\n\nArchitect things.\n",
      );
      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      await Bun.write(join(testCodexHome, "agents", "custom.toml"), 'name = "custom"\n');
      await rm(join(testShakaHome, "system", "agents", "Architect.md"));
      await Bun.write(
        join(testShakaHome, "system", "agents", "Engineer.md"),
        "---\nname: Engineer\ndescription: Principal engineer\n---\n\nEngineer things.\n",
      );

      await configurer.install({ shakaHome: testShakaHome });

      expect(await Bun.file(join(testCodexHome, "agents", "Architect.toml")).exists()).toBe(false);
      expect(await Bun.file(join(testCodexHome, "agents", "Engineer.toml")).exists()).toBe(true);
      expect(await Bun.file(join(testCodexHome, "agents", "custom.toml")).exists()).toBe(true);
    });

    test("uninstall removes generated TOML files matching source agents", async () => {
      await Bun.write(
        join(testShakaHome, "system", "agents", "Architect.md"),
        `---\nname: Architect\ndescription: System architect\npermissions:\n  allow:\n    - "Write(*)"\n---\n\nArchitect things.\n`,
      );

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });

      await configurer.install({ shakaHome: testShakaHome });
      expect(await Bun.file(join(testCodexHome, "agents", "Architect.toml")).exists()).toBe(true);

      await configurer.uninstall({ shakaHome: testShakaHome });
      expect(await Bun.file(join(testCodexHome, "agents", "Architect.toml")).exists()).toBe(false);
    });

    test("uninstall does not remove non-shaka TOML files", async () => {
      await mkdir(join(testCodexHome, "agents"), { recursive: true });
      await Bun.write(
        join(testCodexHome, "agents", "my-custom-agent.toml"),
        'name = "my-custom-agent"\n',
      );

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });
      await configurer.uninstall({ shakaHome: testShakaHome });

      expect(await Bun.file(join(testCodexHome, "agents", "my-custom-agent.toml")).exists()).toBe(
        true,
      );
    });

    test("checkInstallation verifies TOML files exist for non-hidden agents", async () => {
      await Bun.write(
        join(testShakaHome, "system", "agents", "Engineer.md"),
        `---\nname: Engineer\ndescription: Engineer\npermissions:\n  allow:\n    - "Write(*)"\n---\n\nBuild.\n`,
      );
      await Bun.write(
        join(testShakaHome, "system", "agents", "inference.md"),
        "---\nname: inference\ndescription: Internal\nhidden: true\n---\n\nInternal.\n",
      );

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });

      await configurer.install({ shakaHome: testShakaHome });

      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });
      expect(status.agents.ok).toBe(true);
    });

    test("checkInstallation reports missing TOML files", async () => {
      await Bun.write(
        join(testShakaHome, "system", "agents", "Engineer.md"),
        `---\nname: Engineer\ndescription: Engineer\npermissions:\n  allow:\n    - "Write(*)"\n---\n\nBuild.\n`,
      );

      // Set up valid hooks but NO TOML files
      await Bun.write(join(testCodexHome, "hooks.json"), JSON.stringify({ hooks: {} }));
      await Bun.write(join(testCodexHome, "shaka-hook-wrapper.ts"), "// wrapper");

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });

      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });
      expect(status.agents.ok).toBe(false);
      expect(status.agents.issue).toContain("TOML");
    });

    test("checkInstallation reports stale generated TOML files", async () => {
      await Bun.write(
        join(testShakaHome, "system", "agents", "Architect.md"),
        "---\nname: Architect\ndescription: System architect\n---\n\nArchitect things.\n",
      );
      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });
      await configurer.install({ shakaHome: testShakaHome });
      await rm(join(testShakaHome, "system", "agents", "Architect.md"));

      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(status.agents.ok).toBe(false);
      expect(status.agents.issue).toContain("stale");
      expect(status.agents.issue).toContain("Architect.toml");
    });

    test("checkInstallation reports missing global command skills", async () => {
      await mkdir(join(testShakaHome, "system", "commands"), { recursive: true });
      await Bun.write(
        join(testShakaHome, "system", "commands", "commit.md"),
        "---\ndescription: Create a commit\n---\nBody\n",
      );
      await Bun.write(
        join(testShakaHome, "commands-manifest.json"),
        JSON.stringify({ global: ["commit"], scoped: {} }),
      );
      await Bun.write(join(testCodexHome, "hooks.json"), JSON.stringify({ hooks: {} }));
      await Bun.write(join(testCodexHome, "shaka-hook-wrapper.ts"), "// wrapper");

      const configurer = makeConfigurer();

      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(status.commands.ok).toBe(false);
      expect(status.commands.issue).toContain("not installed");
    });

    test("checkInstallation reports invalid command manifests as command issues", async () => {
      await Bun.write(
        join(testShakaHome, "commands-manifest.json"),
        JSON.stringify({ global: ["../escape"], scoped: {} }),
      );

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });

      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(status.commands.ok).toBe(false);
      expect(status.commands.issue).toContain("Invalid command manifest");
    });

    test("checkInstallation ignores scoped-only commands", async () => {
      await mkdir(join(testShakaHome, "system", "commands"), { recursive: true });
      await Bun.write(
        join(testShakaHome, "system", "commands", "deploy.md"),
        "---\ndescription: Deploy\ncwd:\n  - /projects/app\n---\nBody\n",
      );
      await Bun.write(
        join(testShakaHome, "commands-manifest.json"),
        JSON.stringify({ global: [], scoped: { "/projects/app": ["deploy"] } }),
      );
      await Bun.write(join(testCodexHome, "hooks.json"), JSON.stringify({ hooks: {} }));
      await Bun.write(join(testCodexHome, "shaka-hook-wrapper.ts"), "// wrapper");

      const configurer = makeConfigurer();

      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(status.commands.ok).toBe(true);
    });
  });

  describe("installCommands (skeleton)", () => {
    test("does not throw", async () => {
      const configurer = new CodexProviderConfigurer({ codexHome: testCodexHome });
      // Should not throw even with empty inputs
      await configurer.installCommands({
        commands: [],
        manifest: { global: [], scoped: {} },
      });
    });
  });

  describe("uninstall", () => {
    test("warns when removing Shaka's entries moves another tool's hook", async () => {
      await Bun.write(
        join(testShakaHome, "system", "hooks", "session-start.ts"),
        `export const TRIGGER = ["session.start"] as const;\n`,
      );
      const configurer = makeConfigurer();
      await configurer.install({ shakaHome: testShakaHome });
      const hooksPath = join(testCodexHome, "hooks.json");
      const installed = await Bun.file(hooksPath).json();
      const foreignEntry = { hooks: [{ type: "command", command: "node /opt/gsd/check.js" }] };
      await Bun.write(
        hooksPath,
        JSON.stringify({
          hooks: { SessionStart: [...installed.hooks.SessionStart, foreignEntry] },
        }),
      );
      const warnings: string[] = [];
      const originalError = console.error;
      console.error = (...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
      };

      try {
        expect((await configurer.uninstall({ shakaHome: testShakaHome })).ok).toBe(true);
      } finally {
        console.error = originalError;
      }

      expect((await Bun.file(hooksPath).json()).hooks).toEqual({ SessionStart: [foreignEntry] });
      expect(warnings.filter((line) => line.includes("moved other tools"))).toHaveLength(1);
    });

    test("removes hooks.json and wrapper script", async () => {
      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });

      // First install to create files
      await configurer.install({ shakaHome: testShakaHome });
      expect(await Bun.file(join(testCodexHome, "hooks.json")).exists()).toBe(true);
      expect(await Bun.file(join(testCodexHome, "shaka-hook-wrapper.ts")).exists()).toBe(true);

      // Now uninstall
      const result = await configurer.uninstall({ shakaHome: testShakaHome });
      expect(result.ok).toBe(true);
      expect(await Bun.file(join(testCodexHome, "hooks.json")).exists()).toBe(false);
      expect(await Bun.file(join(testCodexHome, "shaka-hook-wrapper.ts")).exists()).toBe(false);
    });

    test("removes debounce scripts", async () => {
      await Bun.write(
        join(testShakaHome, "system", "hooks", "session-end.ts"),
        `export const TRIGGER = ["session.end"] as const;\nconsole.log("end");\n`,
      );

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });

      await configurer.install({ shakaHome: testShakaHome });
      expect(await Bun.file(join(testCodexHome, "shaka-session-debounce.ts")).exists()).toBe(true);
      expect(await Bun.file(join(testCodexHome, "shaka-debounce-worker.ts")).exists()).toBe(true);
      expect(await Bun.file(join(testCodexHome, "shaka-capture-runtime.js")).exists()).toBe(true);

      await configurer.uninstall({ shakaHome: testShakaHome });
      expect(await Bun.file(join(testCodexHome, "shaka-session-debounce.ts")).exists()).toBe(false);
      expect(await Bun.file(join(testCodexHome, "shaka-debounce-worker.ts")).exists()).toBe(false);
      expect(await Bun.file(join(testCodexHome, "shaka-capture-runtime.js")).exists()).toBe(false);
    });

    test("removes agent symlinks", async () => {
      await Bun.write(join(testShakaHome, "system", "agents", "architect.md"), "# Architect\n");

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });

      await configurer.install({ shakaHome: testShakaHome });
      const { lstat } = await import("node:fs/promises");
      const agentLink = join(testCodexHome, "agents", "shaka");
      expect((await lstat(agentLink)).isSymbolicLink()).toBe(true);

      await configurer.uninstall({ shakaHome: testShakaHome });
      let exists = true;
      try {
        await lstat(agentLink);
      } catch {
        exists = false;
      }
      expect(exists).toBe(false);
    });

    test("removes skill symlinks", async () => {
      const skillDir = join(testShakaHome, "system", "skills", "council");
      await mkdir(skillDir, { recursive: true });
      await Bun.write(join(skillDir, "SKILL.md"), "# council\n");

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });

      await configurer.install({ shakaHome: testShakaHome });
      const { lstat } = await import("node:fs/promises");
      const skillLink = join(testSkillsDir, "council");
      expect((await lstat(skillLink)).isSymbolicLink()).toBe(true);

      await configurer.uninstall({ shakaHome: testShakaHome });
      let exists = true;
      try {
        await lstat(skillLink);
      } catch {
        exists = false;
      }
      expect(exists).toBe(false);
    });

    test("returns ok result even when nothing to uninstall", async () => {
      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });
      const result = await configurer.uninstall({ shakaHome: testShakaHome });
      expect(result.ok).toBe(true);
    });
  });

  describe("checkInstallation", () => {
    test("reports missing hooks.json", async () => {
      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });
      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });
      expect(status.hooks.ok).toBe(false);
      expect(status.hooks.issue).toContain("hooks.json");
    });

    test("reports invalid hooks.json", async () => {
      await Bun.write(join(testCodexHome, "hooks.json"), "not valid json");

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });
      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });
      expect(status.hooks.ok).toBe(false);
      expect(status.hooks.issue).toContain("parse");
    });

    test("reports hooks.json missing hooks key", async () => {
      await Bun.write(join(testCodexHome, "hooks.json"), JSON.stringify({ other: true }));

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });
      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });
      expect(status.hooks.ok).toBe(false);
      expect(status.hooks.issue).toContain("hooks");
    });

    test("reports missing wrapper script", async () => {
      // Write valid hooks.json but no wrapper
      await Bun.write(
        join(testCodexHome, "hooks.json"),
        JSON.stringify({ hooks: { SessionStart: [] } }),
      );

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });
      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });
      expect(status.hooks.ok).toBe(false);
      expect(status.hooks.issue).toContain("wrapper");
    });

    test("returns all ok after successful install", async () => {
      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        skillsDir: testSkillsDir,
        runCommand: async () => ({ exitCode: 0, stderr: "" }),
      });
      await configurer.install({ shakaHome: testShakaHome });

      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });
      expect(status.hooks.ok).toBe(true);
      expect(status.agents.ok).toBe(true);
      expect(status.skills.ok).toBe(true);
      expect(status.commands.ok).toBe(true);
      expect(status.installedSkills.ok).toBe(true);
    });

    test("reports a missing Stop runtime and lets Codex continue", async () => {
      await Bun.write(
        join(testShakaHome, "system", "hooks", "session-end.ts"),
        'export const TRIGGER = ["session.end"] as const;',
      );
      const configurer = makeConfigurer();
      expect((await configurer.install({ shakaHome: testShakaHome })).ok).toBe(true);
      await rm(join(testCodexHome, "shaka-capture-runtime.js"));

      expect((await configurer.checkInstallation({ shakaHome: testShakaHome })).hooks).toEqual({
        ok: false,
        issue: "shaka-capture-runtime.js not found",
      });

      const stop = Bun.spawn([process.execPath, join(testCodexHome, "shaka-session-debounce.ts")], {
        stdin: new Blob([JSON.stringify({ session_id: "missing-runtime" })]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exit, stdout, stderr] = await Promise.all([
        stop.exited,
        stop.stdout.text(),
        stop.stderr.text(),
      ]);
      expect(exit, stderr).toBe(0);
      expect(JSON.parse(stdout)).toEqual({ continue: true });
      expect(stderr).toContain("Failed to schedule Codex capture");
    });
  });

  describe("checkHealth", () => {
    const wrapper = "bun /home/u/.codex/shaka-hook-wrapper.ts";
    const hooksFile = () => join(testCodexHome, "hooks.json");
    const shakaHook = (
      trustStatus: CodexHookTrustStatus,
      enabled = true,
      command = `${wrapper} session.start`,
    ): CodexListedHook => ({ command, enabled, trustStatus, sourcePath: hooksFile() });

    async function hookApproval(
      hooks: CodexListedHook[],
      diagnostics: Partial<Omit<CodexHookList, "hooks">> = {},
    ) {
      const list = { hooks, warnings: [], errors: [], ...diagnostics };
      return makeConfigurer({ listHooks: async () => list }).checkHealth();
    }

    test("passes when Codex has approved every Shaka hook", async () => {
      const health = await hookApproval([
        shakaHook("trusted"),
        shakaHook("managed", true, "bun /home/u/.codex/shaka-session-debounce.ts"),
      ]);

      expect(health).toEqual([{ label: "Hook approval", ok: true }]);
    });

    test("names how many Shaka hooks Codex skips and how to approve them", async () => {
      const health = await hookApproval([
        shakaHook("trusted"),
        shakaHook("modified"),
        shakaHook("untrusted"),
      ]);

      expect(health).toEqual([
        {
          label: "Hook approval",
          ok: false,
          issue:
            "2 of 3 Shaka hooks are skipped until you approve them; run `codex` in a terminal and approve them when it asks you to review hooks",
        },
      ]);
    });

    test("ignores hooks that are not Shaka's", async () => {
      const health = await hookApproval([
        shakaHook("trusted"),
        {
          command: "node /opt/gsd/check.js",
          enabled: true,
          trustStatus: "untrusted",
          sourcePath: hooksFile(),
        },
        { command: null, enabled: false, trustStatus: "untrusted", sourcePath: hooksFile() },
      ]);

      expect(health).toEqual([{ label: "Hook approval", ok: true }]);
    });

    test("judges only the hooks.json Shaka writes, not Shaka commands in other files", async () => {
      const elsewhere = { ...shakaHook("trusted"), sourcePath: "/work/.codex/hooks.json" };

      const health = await hookApproval([elsewhere]);

      expect(health).toEqual([
        {
          label: "Hook approval",
          ok: false,
          issue: `Codex does not load Shaka's hooks from ${hooksFile()}; run \`shaka reload\``,
        },
      ]);
    });

    test("reports Shaka hooks turned off in Codex", async () => {
      const health = await hookApproval([shakaHook("trusted"), shakaHook("untrusted", false)]);

      expect(health).toEqual([
        {
          label: "Hook approval",
          ok: false,
          issue: "1 of 2 Shaka hooks are turned off; turn them on in Codex's /hooks",
        },
      ]);
    });

    // Codex 0.174.0 reports a hooks.json it cannot read or parse as a warning naming the file,
    // and a configuration it cannot load as an error naming the directory.
    test("reports why Codex does not load Shaka's hooks.json, not other files' warnings", async () => {
      const parseFailure = `failed to parse hooks config ${hooksFile()}: expected value at line 1 column 1`;

      const health = await hookApproval([], {
        warnings: ["failed to parse plugin hooks config /plugins/p/hooks.json: EOF", parseFailure],
      });

      expect(health).toEqual([
        {
          label: "Hook approval",
          ok: false,
          issue: `Codex does not load Shaka's hooks: ${parseFailure}`,
        },
      ]);
    });

    test("advises a reload when Codex loads the hooks.json without Shaka's hooks", async () => {
      const foreignHook: CodexListedHook = {
        command: "node /opt/gsd/check.js",
        enabled: true,
        trustStatus: "trusted",
        sourcePath: hooksFile(),
      };

      const health = await hookApproval([foreignHook], {
        warnings: [`running async Stop hook synchronously in ${hooksFile()}`],
      });

      expect(health).toEqual([
        {
          label: "Hook approval",
          ok: false,
          issue: `Codex does not load Shaka's hooks from ${hooksFile()}; run \`shaka reload\``,
        },
      ]);
    });

    test("stays healthy when Codex warns about a hooks.json it loads", async () => {
      const health = await hookApproval([shakaHook("trusted")], {
        warnings: [`running async Stop hook synchronously in ${hooksFile()}`],
      });

      expect(health).toEqual([{ label: "Hook approval", ok: true }]);
    });

    test("reports a Codex configuration that does not load", async () => {
      const health = await hookApproval([], {
        errors: [{ path: "/work", message: "invalid type: string, expected a table" }],
      });

      expect(health).toEqual([
        {
          label: "Hook approval",
          ok: false,
          issue:
            "Codex could not load its configuration for /work: invalid type: string, expected a table",
        },
      ]);
    });

    test("reports a failed query as unchecked, never as approved", async () => {
      const configurer = makeConfigurer({
        listHooks: async () => {
          throw new Error("codex app-server did not answer within 10000 ms");
        },
      });

      expect(await configurer.checkHealth()).toEqual([
        {
          label: "Hook approval",
          ok: false,
          issue: "could not ask Codex: codex app-server did not answer within 10000 ms",
        },
      ]);
    });
  });

  describe("registerMcpServer", () => {
    const user = { name: { type: "user", profile: null }, config: {}, version: "before" };
    const registered = { mcp_servers: { shaka: { command: "custom", enabled: false } } };

    function fakeCodex(layers: readonly unknown[], write = () => ({ status: "ok" })) {
      const writes: unknown[] = [];
      const configurer = makeConfigurer({
        requestAppServer: async (method, params, options) => {
          if (options.codexHome !== testCodexHome) throw new Error("Wrong Codex home");
          if (method === "config/read") {
            if (!(params as { includeLayers: boolean }).includeLayers) return {};
            return { layers };
          }
          writes.push({ method, params });
          return write();
        },
      });
      return { writes, configurer };
    }

    test("adds the server for the selected Shaka home only at the version Codex read", async () => {
      const { configurer, writes } = fakeCodex([user]);
      const shakaHome = join(testShakaHome, "home with spaces");

      expect((await configurer.registerMcpServer({ shakaHome })).ok).toBe(true);
      expect(writes).toEqual([
        {
          method: "config/value/write",
          params: {
            keyPath: "mcp_servers.shaka",
            value: { command: "shaka", args: ["mcp", "serve"], env: { SHAKA_HOME: shakaHome } },
            expectedVersion: "before",
            mergeStrategy: "replace",
          },
        },
      ]);
    });

    test("adds the user entry even if a project or profile has one", async () => {
      const { writes, configurer } = fakeCodex([
        { name: { type: "project" }, config: registered },
        { name: { type: "user", profile: "work" }, config: registered, version: "profile" },
        user,
      ]);

      expect((await configurer.registerMcpServer({ shakaHome: testShakaHome })).ok).toBe(true);
      expect(writes).toHaveLength(1);
    });

    test("leaves a user registration and its settings alone, even when disabled", async () => {
      const { writes, configurer } = fakeCodex([{ ...user, config: registered }]);

      expect((await configurer.registerMcpServer({ shakaHome: testShakaHome })).ok).toBe(true);
      expect(writes).toEqual([]);
    });

    test("warns when Codex saved the user entry but a higher-priority setting overrides it", async () => {
      const { configurer, writes } = fakeCodex([user], () => ({ status: "okOverridden" }));
      const warning = spyOn(console, "error").mockImplementation(() => {});
      try {
        expect((await configurer.registerMcpServer({ shakaHome: testShakaHome })).ok).toBe(true);
        expect(writes).toHaveLength(1);
        expect(warning).toHaveBeenCalledWith(expect.stringContaining("higher-priority"));
      } finally {
        warning.mockRestore();
      }
    });

    test("fails when Codex does not confirm the write", async () => {
      const { configurer } = fakeCodex([user], () => ({ status: "unexpected" }));
      expect((await configurer.registerMcpServer({ shakaHome: testShakaHome })).ok).toBe(false);
    });

    test("stops on a concurrent edit without retrying the write", async () => {
      const { writes, configurer } = fakeCodex([user], () => {
        throw new Error("Configuration was modified since last read");
      });

      const result = await configurer.registerMcpServer({ shakaHome: testShakaHome });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.message).toContain("modified since last read");
      expect(writes).toHaveLength(1);
    });

    test.each([
      { layers: [] },
      { layers: [{ ...user, version: undefined }] },
      { layers: [{ ...user, config: { mcp_servers: [] } }] },
    ])("never writes on incomplete or invalid configuration data %j", async ({ layers }) => {
      const { configurer, writes } = fakeCodex(layers);
      expect((await configurer.registerMcpServer({ shakaHome: testShakaHome })).ok).toBe(false);
      expect(writes).toEqual([]);
    });
  });

  describe("unregisterMcpServer", () => {
    test("shells out to codex mcp remove shaka", async () => {
      let capturedArgs: string[] = [];
      const mockRunCommand = async (args: string[]) => {
        capturedArgs = args;
        return { exitCode: 0, stderr: "" };
      };

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        runCommand: mockRunCommand,
      });
      const result = await configurer.unregisterMcpServer();
      expect(result.ok).toBe(true);
      expect(capturedArgs).toEqual(["codex", "mcp", "remove", "shaka"]);
    });

    test("returns error when command fails", async () => {
      const mockRunCommand = async (_args: string[]) => ({
        exitCode: 1,
        stderr: "mcp remove failed",
      });

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        runCommand: mockRunCommand,
      });
      const result = await configurer.unregisterMcpServer();
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain("codex mcp remove failed");
      }
    });

    test("ignores not-found errors", async () => {
      const mockRunCommand = async (_args: string[]) => ({
        exitCode: 1,
        stderr: "server not found",
      });

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        runCommand: mockRunCommand,
      });
      const result = await configurer.unregisterMcpServer();
      expect(result.ok).toBe(true);
    });

    test("does not ignore unrelated not-found errors", async () => {
      const mockRunCommand = async (_args: string[]) => ({
        exitCode: 1,
        stderr: "config file not found",
      });

      const configurer = new CodexProviderConfigurer({
        codexHome: testCodexHome,
        runCommand: mockRunCommand,
      });
      const result = await configurer.unregisterMcpServer();
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain("codex mcp remove failed");
      }
    });
  });
});

describe("findCodexHome", () => {
  test("uses ~/.codex when CODEX_HOME is not set", () => {
    expect(findCodexHome({})).toBe(join(homedir(), ".codex"));
  });

  test("ignores an empty CODEX_HOME, as Codex does", () => {
    expect(findCodexHome({ CODEX_HOME: "" })).toBe(join(homedir(), ".codex"));
  });

  test("resolves links in CODEX_HOME, as Codex does, so paths match the ones Codex reports", async () => {
    const root = await mkdtemp(join(tmpdir(), "shaka-codex-home-"));
    try {
      const home = join(root, "home");
      const link = join(root, "link");
      await mkdir(home);
      await symlink(home, link, "junction");

      expect(findCodexHome({ CODEX_HOME: link })).toBe(realpathSync(home));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("finds the same home before and after a missing CODEX_HOME below a link is created", async () => {
    const root = await mkdtemp(join(tmpdir(), "shaka-codex-home-"));
    try {
      const target = join(root, "target");
      const link = join(root, "link");
      await mkdir(target);
      await symlink(target, link, "junction");
      const codexHome = join(link, "missing", "codex");

      const beforeCreation = findCodexHome({ CODEX_HOME: codexHome });
      await mkdir(codexHome, { recursive: true });

      expect(beforeCreation).toBe(realpathSync(codexHome));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
