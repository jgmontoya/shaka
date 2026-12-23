/**
 * Integration test for the generated OpenCode 2 plugin.
 *
 * Installs `<opencode config>/plugins/shaka.ts` through the configurer,
 * imports the file the way OpenCode does, and calls its `setup` with a
 * recorded plugin context (`fake-opencode.ts`). Hooks and the stub `shaka`
 * are real files on disk, so the spawn, stdin, cwd and exit-code wiring is
 * what runs.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { OpencodeProviderConfigurer } from "../../../../src/providers/opencode/configurer";
import { type FakeOpencode, fakeOpencode } from "./fake-opencode";

let ROOT = "";
let SHAKA_HOME = "";
let OPENCODE_DIR = "";
let PLUGINS_DIR = "";
let PROJECT_DIR = "";
let SHAKA_BIN = "";
let STDIN_LOG = "";
let ARGV_LOG = "";
let ENV_LOG = "";
let CWD_LOG = "";

const savedEnv = { ...process.env };
let pluginImportCounter = 0;

interface ShakaPlugin {
  id: string;
  setup(ctx: unknown): Promise<(() => Promise<void>) | undefined>;
}

/** Constants a test may shorten in the generated file, with their shipped values. */
const PLUGIN_CONSTANTS = {
  TOOL_TIMEOUT_MS: "60_000",
  TOOL_KILL_GRACE_MS: "500",
  IDLE_CAPTURE_DELAY_MS: "15_000",
} as const;

type PluginOverrides = Partial<Record<keyof typeof PLUGIN_CONSTANTS, number>>;

async function installPlugin(overrides: PluginOverrides = {}): Promise<ShakaPlugin> {
  const configurer = new OpencodeProviderConfigurer({
    opencodeConfigDir: OPENCODE_DIR,
    readOpencodeVersion: async () => "opencode v2.5.1",
  });
  const result = await configurer.install({ shakaHome: SHAKA_HOME });
  if (!result.ok) throw result.error;

  let content = await Bun.file(join(PLUGINS_DIR, "shaka.ts")).text();
  for (const [name, value] of Object.entries(overrides)) {
    const shipped = `const ${name} = ${PLUGIN_CONSTANTS[name as keyof typeof PLUGIN_CONSTANTS]};`;
    const next = content.replace(shipped, `const ${name} = ${value};`);
    if (next === content) throw new Error(`Generated plugin has no "${shipped}"`);
    content = next;
  }
  // Bun caches file imports by path, so each test imports its own copy and
  // module state cannot leak between tests.
  const importPath = join(PLUGINS_DIR, `shaka-${process.pid}-${pluginImportCounter++}.ts`);
  await Bun.write(importPath, content);
  const mod = (await import(pathToFileURL(importPath).href)) as { default: ShakaPlugin };
  return mod.default;
}

/** Installs the plugin and runs its setup against a fresh recorded context. */
async function startPlugin(
  overrides: PluginOverrides = {},
): Promise<{ opencode: FakeOpencode; cleanup: () => Promise<void> }> {
  const plugin = await installPlugin(overrides);
  const opencode = fakeOpencode(PROJECT_DIR);
  const cleanup = (await plugin.setup(opencode.ctx)) ?? (async () => {});
  return { opencode, cleanup };
}

async function writeStubShaka(): Promise<void> {
  await Bun.write(
    SHAKA_BIN,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" > ${shellEscape(ARGV_LOG)}`,
      `printf '%s\\n' "$SHAKA_HOME" > ${shellEscape(ENV_LOG)}`,
      `pwd -P > ${shellEscape(CWD_LOG)}`,
      `cat > ${shellEscape(STDIN_LOG)}`,
      'if [ "$1" = "tool" ]; then',
      `  printf '{"tool":"%s","args":%s}' "$2" "$(cat ${shellEscape(STDIN_LOG)})"`,
      "  exit 0",
      "fi",
      "exit 1",
      "",
    ].join("\n"),
  );
  await chmod(SHAKA_BIN, 0o755);
}

/**
 * Makes `shaka tool` run `lines`, for tests with a short tool timeout. macOS
 * checks a new executable on its first run, which takes longer than those
 * timeouts, so the stub runs once here, where it exits at once.
 */
async function writeTimedShaka(lines: string[]): Promise<void> {
  await Bun.write(SHAKA_BIN, ["#!/bin/sh", '[ "$1" = tool ] || exit 0', ...lines, ""].join("\n"));
  await chmod(SHAKA_BIN, 0o755);
  await Bun.spawn([SHAKA_BIN], { stdout: "ignore", stderr: "ignore" }).exited;
}

/**
 * Writes a Shaka hook whose body runs when the plugin spawns it. System hooks
 * run before customization hooks.
 */
async function writeHook(
  name: string,
  trigger: string,
  body: string[],
  matcher?: readonly string[],
  dir: "system" | "customizations" = "system",
): Promise<void> {
  await Bun.write(
    join(SHAKA_HOME, dir, "hooks", `${name}.ts`),
    [
      'import { pathToFileURL } from "node:url";',
      `export const TRIGGER = [${JSON.stringify(trigger)}] as const;`,
      ...(matcher ? [`export const MATCHER = ${JSON.stringify(matcher)} as const;`] : []),
      'if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {',
      ...body.map((line) => `  ${line}`),
      "}",
      "",
    ].join("\n"),
  );
}

/** Hook body lines that append the hook's stdin and cwd, as one JSON line, to `log`. */
function recordCall(log: string): string[] {
  return [
    'const { appendFile } = await import("node:fs/promises");',
    "const input = JSON.parse(await Bun.stdin.text());",
    `await appendFile(${JSON.stringify(log)}, JSON.stringify({ input, cwd: process.cwd() }) + "\\n");`,
  ];
}

/**
 * The calls `recordCall` logged so far. A hook may still be writing its line,
 * so only lines it finished, which end in a newline, count.
 */
async function recordedCalls(
  log: string,
): Promise<Array<{ input: Record<string, unknown>; cwd: string }>> {
  const file = Bun.file(log);
  if (!(await file.exists())) return [];
  const lines = (await file.text()).split("\n");
  return lines.slice(0, -1).map((line) => JSON.parse(line));
}

function preToolDecision(permissionDecision: "ask" | "deny", reason: string): string {
  const output = { hookSpecificOutput: { permissionDecision, permissionDecisionReason: reason } };
  return `console.log(${JSON.stringify(JSON.stringify(output))});`;
}

/** Installs a tool.before hook for Bash with this body and starts the plugin. */
async function startWithBeforeHook(body: string[]): Promise<FakeOpencode> {
  await writeHook("pre-tool", "tool.before", body, ["Bash"]);
  return (await startPlugin()).opencode;
}

const DEPLOY = { command: "deploy production" };

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

beforeEach(async () => {
  const testId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const root = join(tmpdir(), `shaka-opencode-plugin-${testId}`);
  await mkdir(root, { recursive: true });
  // Resolved, so a hook's process.cwd() compares equal on macOS (/var → /private/var).
  ROOT = await realpath(root);
  SHAKA_HOME = join(ROOT, "shaka");
  OPENCODE_DIR = join(ROOT, "opencode");
  PLUGINS_DIR = join(OPENCODE_DIR, "plugins");
  PROJECT_DIR = join(ROOT, "project");
  SHAKA_BIN = join(ROOT, "bin", "shaka");
  STDIN_LOG = join(ROOT, "stdin.log");
  ARGV_LOG = join(ROOT, "argv.log");
  ENV_LOG = join(ROOT, "env.log");
  CWD_LOG = join(ROOT, "cwd.log");
  pluginImportCounter = 0;

  for (const dir of ["system/hooks", "system/tools", "system/agents", "system/skills", "skills"]) {
    await mkdir(join(SHAKA_HOME, dir), { recursive: true });
  }
  await mkdir(join(ROOT, "bin"), { recursive: true });
  await mkdir(PROJECT_DIR, { recursive: true });
  await Bun.write(
    join(SHAKA_HOME, "system", "tools", "memory-search.ts"),
    `export default {
      name: "memory-search",
      description: "Search past session summaries, learnings, and compiled project knowledge.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query" },
          type: { type: "string", enum: ["session", "learning", "knowledge"], description: "Result type" },
        },
        required: ["query"],
      },
      execute: async () => "ok",
    };`,
  );
  await Bun.write(
    join(SHAKA_HOME, "system", "tools", "inference.ts"),
    `export default {
      name: "inference",
      description: "Run AI inference using an available provider CLI.",
      inputSchema: {
        type: "object",
        properties: { prompt: { type: "string", description: "User prompt" } },
        required: ["prompt"],
      },
      execute: async () => "ok",
    };`,
  );
  // The plugin honors SHAKA_BIN, as Pi's extension does, so the tool bridge
  // can be pointed at a stub without relying on PATH.
  process.env.SHAKA_BIN = SHAKA_BIN;
  // The recursion guard turns the plugin off; only its own test sets it.
  delete process.env.SHAKA_OPENCODE_SUBAGENT;
});

afterEach(async () => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(ROOT, { recursive: true, force: true });
});

// These tests mutate process.env, so they stay serial.
describe.serial.skipIf(process.platform === "win32")("generated OpenCode 2 plugin", () => {
  describe("Shaka tools", () => {
    test("setup adds each Shaka tool with its canonical JSON Schema as input", async () => {
      const { opencode } = await startPlugin();

      expect(opencode.tools.map((tool) => tool.name).sort()).toEqual([
        "inference",
        "memory-search",
      ]);
      const memorySearch = opencode.tools.find((tool) => tool.name === "memory-search");
      expect(memorySearch?.description).toContain("Search past session");
      expect(memorySearch?.input).toEqual({
        type: "object",
        properties: {
          query: { type: "string", description: "Search query" },
          type: {
            type: "string",
            enum: ["session", "learning", "knowledge"],
            description: "Result type",
          },
        },
        required: ["query"],
      });
    });

    test("a customization override replaces the shipped tool", async () => {
      await Bun.write(
        join(SHAKA_HOME, "customizations", "tools", "memory-search.ts"),
        `export default {
          name: "memory-search",
          description: "Customized memory search",
          inputSchema: {
            type: "object",
            properties: { limit: { type: "number", description: "Result limit" } },
            required: ["limit"],
          },
          execute: async () => "ok",
        };`,
      );

      const { opencode } = await startPlugin();
      const memorySearch = opencode.tools.find((tool) => tool.name === "memory-search");

      expect(memorySearch?.description).toBe("Customized memory search");
      expect(memorySearch?.input).toEqual({
        type: "object",
        properties: { limit: { type: "number", description: "Result limit" } },
        required: ["limit"],
      });
    });

    test("a tool call runs `shaka tool <name>` with the input as JSON and returns its stdout", async () => {
      await writeStubShaka();
      const { opencode } = await startPlugin();
      const inference = opencode.tools.find((tool) => tool.name === "inference");

      const result = await inference?.execute({ prompt: "summarize" });

      expect(result).toEqual({ content: '{"tool":"inference","args":{"prompt":"summarize"}}' });
      expect((await Bun.file(ARGV_LOG).text()).trim()).toBe("tool inference");
    });

    test("a tool call resolves the Shaka home the plugin was installed for", async () => {
      await writeStubShaka();
      // An OpenCode server started elsewhere may carry another SHAKA_HOME.
      process.env.SHAKA_HOME = join(ROOT, "ambient-not-installed-home");
      const { opencode } = await startPlugin();

      await opencode.tools[0]?.execute({ query: "anything" });

      expect((await Bun.file(ENV_LOG).text()).trim()).toBe(SHAKA_HOME);
    });

    test("a tool call runs in the plugin's directory, as its hooks do", async () => {
      await writeStubShaka();
      // An OpenCode service serves many directories from one process directory.
      const { opencode } = await startPlugin();

      await opencode.tools[0]?.execute({ query: "anything" });

      expect((await Bun.file(CWD_LOG).text()).trim()).toBe(PROJECT_DIR);
    });

    test("a tool call returns after the timeout when a descendant keeps the pipes open", async () => {
      await writeTimedShaka(["(sleep 2) &", "printf 'started\\n'", "exit 0"]);
      // Long enough that the stub has started its descendant before the kill.
      const { opencode } = await startPlugin({ TOOL_TIMEOUT_MS: 300, TOOL_KILL_GRACE_MS: 20 });
      const memorySearch = opencode.tools.find((tool) => tool.name === "memory-search");
      const started = performance.now();

      const result = await memorySearch?.execute({ query: "anything" });

      expect(performance.now() - started).toBeLessThan(1_000);
      expect(result).toEqual({
        content: "Error: shaka tool memory-search timed out after 300ms",
      });
    });

    test("a tool call that ignores SIGTERM is killed after the grace period", async () => {
      const pidFile = join(ROOT, "tool.pid");
      // An ignored signal stays ignored across exec, so `sleep` is the direct child.
      await writeTimedShaka(["trap '' TERM", `echo $$ > ${shellEscape(pidFile)}`, "exec sleep 5"]);
      // Long enough that the stub ignores SIGTERM before it arrives.
      const { opencode } = await startPlugin({ TOOL_TIMEOUT_MS: 300, TOOL_KILL_GRACE_MS: 20 });
      const memorySearch = opencode.tools.find((tool) => tool.name === "memory-search");

      const result = await memorySearch?.execute({ query: "anything" });

      expect(result).toEqual({
        content: "Error: shaka tool memory-search timed out after 300ms",
      });
      const pid = Number((await Bun.file(pidFile).text()).trim());
      const deadline = performance.now() + 2_000;
      let running = true;
      while (running && performance.now() < deadline) {
        try {
          process.kill(pid, 0);
          await Bun.sleep(20);
        } catch {
          running = false;
        }
      }
      expect(running).toBe(false);
    });
  });

  describe("session context", () => {
    /** A session.start hook that records its calls and prints context naming the session. */
    async function writeSessionStart(log: string, exitCode = 0): Promise<void> {
      await writeHook("session-start", "session.start", [
        ...recordCall(log),
        "process.stdout.write(`SHAKA CONTEXT for ${input.session_id}`);",
        `process.exit(${exitCode});`,
      ]);
    }

    /** A prompt.submit hook that records its calls and answers with additionalContext. */
    async function writePromptSubmit(log: string): Promise<void> {
      await writeHook("format-reminder", "prompt.submit", [
        ...recordCall(log),
        "const context = `REMINDER for ${input.prompt}`;",
        "console.log(JSON.stringify({ hookSpecificOutput: { additionalContext: context } }));",
      ]);
    }

    test("every model call gets the session-start context, which runs once per session", async () => {
      const log = join(ROOT, "session-start.log");
      await writeSessionStart(log);
      const { opencode } = await startPlugin();

      expect(await opencode.context("session-1")).toEqual(["SHAKA CONTEXT for session-1"]);
      expect(await opencode.context("session-1")).toEqual(["SHAKA CONTEXT for session-1"]);
      expect(await opencode.context("session-2")).toEqual(["SHAKA CONTEXT for session-2"]);
      expect(await recordedCalls(log)).toEqual([
        { input: { session_id: "session-1", cwd: PROJECT_DIR }, cwd: PROJECT_DIR },
        { input: { session_id: "session-2", cwd: PROJECT_DIR }, cwd: PROJECT_DIR },
      ]);
    });

    test("a session-start hook that fails adds no context", async () => {
      await writeSessionStart(join(ROOT, "session-start.log"), 1);
      const { opencode } = await startPlugin();

      expect(await opencode.context("session-1")).toEqual([]);
    });

    test("prompt hooks run once per prompt, and their context lasts until the next prompt", async () => {
      const log = join(ROOT, "prompt.log");
      await writePromptSubmit(log);
      const { opencode } = await startPlugin();

      await opencode.prompt("session-1", "fix the bug");
      expect(await opencode.context("session-1")).toEqual(["REMINDER for fix the bug"]);
      // A later step of the same turn, after a tool call.
      expect(await opencode.context("session-1")).toEqual(["REMINDER for fix the bug"]);
      await opencode.prompt("session-1", "now add a test");
      expect(await opencode.context("session-1")).toEqual(["REMINDER for now add a test"]);

      expect((await recordedCalls(log)).map((call) => call.input)).toEqual([
        { session_id: "session-1", cwd: PROJECT_DIR, prompt: "fix the bug" },
        { session_id: "session-1", cwd: PROJECT_DIR, prompt: "now add a test" },
      ]);
    });

    test("a silent prompt hook clears the previous reminder but keeps session context", async () => {
      await writeSessionStart(join(ROOT, "session-start.log"));
      await writeHook("format-reminder", "prompt.submit", [
        "const input = JSON.parse(await Bun.stdin.text());",
        'if (input.prompt === "first") console.log("First reminder");',
      ]);
      const { opencode } = await startPlugin();

      await opencode.prompt("session-1", "first");
      expect(await opencode.context("session-1")).toEqual([
        "SHAKA CONTEXT for session-1",
        "First reminder",
      ]);
      await opencode.prompt("session-1", "second");
      expect(await opencode.context("session-1")).toEqual(["SHAKA CONTEXT for session-1"]);
    });

    test("a hook that prints JSON adds only its additionalContext, and only when that is text", async () => {
      await writeHook("session-start", "session.start", [
        "console.log(JSON.stringify({ hookSpecificOutput: { additionalContext: 42 } }));",
      ]);
      await writeHook("format-reminder", "prompt.submit", [
        "console.log(JSON.stringify({ continue: true }));",
      ]);
      const { opencode } = await startPlugin();

      await opencode.prompt("session-1", "fix the bug");
      expect(await opencode.context("session-1")).toEqual([]);
    });

    test("a prompt queued during a turn leaves the turn its own context until a model call delivers the queued prompt", async () => {
      await writePromptSubmit(join(ROOT, "prompt.log"));
      const { opencode } = await startPlugin();

      await opencode.prompt("session-1", "fix the bug");
      expect(await opencode.context("session-1")).toEqual(["REMINDER for fix the bug"]);
      const queued = await opencode.queue("session-1", "now add a test");
      // The running turn's next step, after a tool call.
      expect(await opencode.context("session-1")).toEqual(["REMINDER for fix the bug"]);
      queued.deliver();
      expect(await opencode.context("session-1")).toEqual(["REMINDER for now add a test"]);
    });

    test("a subagent's session gets no session or prompt context, but its tools are still checked", async () => {
      const startLog = join(ROOT, "session-start.log");
      const promptLog = join(ROOT, "prompt.log");
      const toolLog = join(ROOT, "pre-tool.log");
      await writeSessionStart(startLog);
      await writePromptSubmit(promptLog);
      await writeHook("pre-tool", "tool.before", recordCall(toolLog));
      const { opencode } = await startPlugin();
      opencode.parents.set("child-1", "session-1");

      await opencode.prompt("child-1", "explore the repo");
      expect(await opencode.context("child-1")).toEqual([]);
      await opencode.toolBefore("glob", { pattern: "*" }, "child-1");

      expect(await recordedCalls(startLog)).toEqual([]);
      expect(await recordedCalls(promptLog)).toEqual([]);
      expect((await recordedCalls(toolLog)).map((call) => call.input.session_id)).toEqual([
        "child-1",
      ]);
    });

    test("a session OpenCode could not look up gets its context, and is looked up again on the next call", async () => {
      await writeSessionStart(join(ROOT, "session-start.log"));
      const { opencode } = await startPlugin();
      opencode.parents.set("child-1", "session-1");
      opencode.unreachable.add("child-1");

      expect(await opencode.context("child-1")).toEqual(["SHAKA CONTEXT for child-1"]);
      opencode.unreachable.delete("child-1");
      expect(await opencode.context("child-1")).toEqual([]);
    });
  });

  describe("capture", () => {
    let log = "";

    beforeEach(async () => {
      log = join(ROOT, "session-end.log");
      await writeHook("session-end", "session.end", recordCall(log));
    });

    const captured = (sessionID: string) => ({
      input: { session_id: sessionID, reason: "idle", cwd: PROJECT_DIR, provider: "opencode" },
      cwd: PROJECT_DIR,
    });

    /** Waits until `count` captures were recorded, or fails after two seconds. */
    async function captures(count: number) {
      const deadline = performance.now() + 2_000;
      while ((await recordedCalls(log)).length < count && performance.now() < deadline) {
        await Bun.sleep(20);
      }
      return recordedCalls(log);
    }

    test("a session is captured once it has been idle for the capture delay", async () => {
      const { opencode } = await startPlugin({ IDLE_CAPTURE_DELAY_MS: 50 });

      opencode.emit("session.execution.started", "session-1");
      opencode.emit("session.execution.succeeded", "session-1");

      expect(await captures(1)).toEqual([captured("session-1")]);
    });

    test("a session that runs again within the delay is captured once, after it goes idle", async () => {
      const { opencode } = await startPlugin({ IDLE_CAPTURE_DELAY_MS: 150 });

      opencode.emit("session.execution.succeeded", "session-1");
      await Bun.sleep(50);
      opencode.emit("session.execution.started", "session-1");
      await Bun.sleep(250);
      expect(await recordedCalls(log)).toEqual([]);

      opencode.emit("session.execution.succeeded", "session-1");
      expect(await captures(1)).toEqual([captured("session-1")]);
      await Bun.sleep(250);
      expect(await recordedCalls(log)).toEqual([captured("session-1")]);
    });

    test("failed and interrupted runs are captured too", async () => {
      const { opencode } = await startPlugin({ IDLE_CAPTURE_DELAY_MS: 50 });

      opencode.emit("session.execution.failed", "session-1");
      opencode.emit("session.execution.interrupted", "session-2");

      const calls = await captures(2);
      expect(calls.map((call) => call.input.session_id).sort()).toEqual(["session-1", "session-2"]);
    });

    test("cleanup captures every session that ran since its last capture, then stops watching", async () => {
      const { opencode, cleanup } = await startPlugin();

      opencode.emit("session.execution.succeeded", "idle-1");
      opencode.emit("session.execution.started", "running-1");
      await Bun.sleep(20);
      await cleanup();

      const calls = await recordedCalls(log);
      expect(calls.map((call) => call.input.session_id).sort()).toEqual(["idle-1", "running-1"]);
      expect(calls).toContainEqual(captured("idle-1"));
      expect(opencode.subscribed()).toBe(false);
    });

    test("cleanup waits for a capture the idle timer already started", async () => {
      await writeHook("session-end", "session.end", ["await Bun.sleep(300);", ...recordCall(log)]);
      const { opencode, cleanup } = await startPlugin({ IDLE_CAPTURE_DELAY_MS: 20 });
      const lookups = opencode.holdLookups();

      opencode.emit("session.execution.succeeded", "session-1");
      await lookups.arrived;
      // The idle timer has started a capture, whose session-end hook takes 300 ms.
      lookups.release();
      await cleanup();

      expect(await recordedCalls(log)).toEqual([captured("session-1")]);
    });

    test("a session OpenCode could not look up when its idle timer fired is captured when the plugin stops", async () => {
      const { opencode, cleanup } = await startPlugin({ IDLE_CAPTURE_DELAY_MS: 20 });
      opencode.unreachable.add("session-1");
      const lookups = opencode.holdLookups();

      opencode.emit("session.execution.succeeded", "session-1");
      await lookups.arrived;
      lookups.release();
      // A timer turn lets the failed lookup settle before the plugin stops.
      await Bun.sleep(0);
      expect(await recordedCalls(log)).toEqual([]);
      opencode.unreachable.delete("session-1");
      await cleanup();

      expect(await recordedCalls(log)).toEqual([captured("session-1")]);
    });

    test("a session whose idle lookup fails while the plugin stops is captured when the plugin stops", async () => {
      const { opencode, cleanup } = await startPlugin({ IDLE_CAPTURE_DELAY_MS: 20 });
      opencode.unreachable.add("session-1");
      const lookups = opencode.holdLookups();

      opencode.emit("session.execution.succeeded", "session-1");
      await lookups.arrived;
      // The idle timer's lookup, which will fail, is still running.
      const stopped = cleanup();
      opencode.unreachable.delete("session-1");
      lookups.release();
      await stopped;

      expect(await recordedCalls(log)).toEqual([captured("session-1")]);
    });

    test("a subagent's session is not captured", async () => {
      const { opencode, cleanup } = await startPlugin({ IDLE_CAPTURE_DELAY_MS: 50 });
      opencode.parents.set("child-1", "session-1");

      opencode.emit("session.execution.succeeded", "child-1");
      await Bun.sleep(200);
      await cleanup();

      expect(await recordedCalls(log)).toEqual([]);
    });

    test("a session of another directory on the same server is left to that directory's plugin (experiment 119)", async () => {
      const { opencode, cleanup } = await startPlugin({ IDLE_CAPTURE_DELAY_MS: 50 });
      opencode.elsewhere.set("elsewhere-1", join(ROOT, "other-project"));
      opencode.elsewhere.set("elsewhere-2", join(ROOT, "other-project"));

      opencode.emit("session.execution.succeeded", "elsewhere-1");
      opencode.emit("session.execution.succeeded", "session-1");
      await captures(1);
      opencode.emit("session.execution.started", "elsewhere-2");
      await Bun.sleep(20);
      await cleanup();

      expect(await recordedCalls(log)).toEqual([captured("session-1")]);
    });

    test("Shaka's own OpenCode runs get nothing from the plugin", async () => {
      // Set by Shaka's inference, the recursion guard.
      process.env.SHAKA_OPENCODE_SUBAGENT = "true";
      await writeHook("session-start", "session.start", ['console.log("context");']);
      await writeHook("pre-tool", "tool.before", ["process.exit(2);"]);

      const { opencode } = await startPlugin();

      expect(opencode.tools).toEqual([]);
      expect(opencode.hook("session", "context")).toBeUndefined();
      expect(opencode.hook("tool", "execute.before")).toBeUndefined();
      expect(opencode.subscribed()).toBe(false);
    });
  });

  describe("tool hooks", () => {
    test("a tool.before hook that exits 2 stops the tool with the hook's reason", async () => {
      const opencode = await startWithBeforeHook([
        'console.error("no deploys on a Friday");',
        "process.exit(2);",
      ]);

      await expect(opencode.toolBefore("shell", DEPLOY)).rejects.toThrow("no deploys on a Friday");
    });

    test("a tool.before hook that exits 2 and denies gives the printed reason (experiment 111)", async () => {
      const opencode = await startWithBeforeHook([
        preToolDecision("deny", "production is frozen"),
        'console.error("no deploys on a Friday");',
        "process.exit(2);",
      ]);

      await expect(opencode.toolBefore("shell", DEPLOY)).rejects.toThrow("production is frozen");
    });

    test("a tool.before hook that denies stops the tool with the hook's reason", async () => {
      const opencode = await startWithBeforeHook([preToolDecision("deny", "production is frozen")]);

      await expect(opencode.toolBefore("shell", DEPLOY)).rejects.toThrow("production is frozen");
    });

    test("a tool.before hook that denies without a text reason stops the tool with Shaka's reason", async () => {
      const output = {
        hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: 42 },
      };
      const opencode = await startWithBeforeHook([
        `console.log(${JSON.stringify(JSON.stringify(output))});`,
      ]);

      await expect(opencode.toolBefore("shell", DEPLOY)).rejects.toThrow(
        "A Shaka hook refused this tool call.",
      );
    });

    test("a tool.before hook that asks puts its reason to the user, and an approved tool runs", async () => {
      const opencode = await startWithBeforeHook([preToolDecision("ask", "confirm the deploy")]);

      await expect(opencode.toolBefore("shell", DEPLOY)).resolves.toBeUndefined();

      // No `save`: an "always" reply saves nothing, so every ask asks again,
      // as a Claude Code hook's ask does.
      expect(opencode.asks).toEqual([
        {
          sessionID: "session-1",
          agent: "build",
          action: "shaka",
          resources: ["Bash: deploy production"],
          metadata: { reason: "confirm the deploy" },
          source: { type: "tool", id: "call-1", messageID: "msg-1" },
        },
      ]);
    });

    test("a rejected ask stops the tool with OpenCode's error", async () => {
      const opencode = await startWithBeforeHook([preToolDecision("ask", "confirm the deploy")]);
      const rejection = new Error("The user rejected this request");
      opencode.rejectAsks(rejection);

      await expect(opencode.toolBefore("shell", DEPLOY)).rejects.toBe(rejection);
    });

    test("a hook that exits 2 is not asked about, even when it also answers ask", async () => {
      const opencode = await startWithBeforeHook([
        preToolDecision("ask", "confirm the deploy"),
        'console.error("no deploys on a Friday");',
        "process.exit(2);",
      ]);

      await expect(opencode.toolBefore("shell", DEPLOY)).rejects.toThrow("no deploys on a Friday");
      expect(opencode.asks).toEqual([]);
    });

    test("a hook's ask is not put to the user when a later hook denies", async () => {
      await writeHook("pre-tool", "tool.before", [preToolDecision("ask", "confirm the deploy")]);
      await writeHook(
        "freeze",
        "tool.before",
        [preToolDecision("deny", "production is frozen")],
        ["Bash"],
        "customizations",
      );
      const { opencode } = await startPlugin();

      await expect(opencode.toolBefore("shell", DEPLOY)).rejects.toThrow("production is frozen");
      expect(opencode.asks).toEqual([]);
    });

    test("hooks that ask put one question to the user, with every reason", async () => {
      await writeHook("pre-tool", "tool.before", [preToolDecision("ask", "confirm the deploy")]);
      await writeHook(
        "region",
        "tool.before",
        [preToolDecision("ask", "confirm the region")],
        ["Bash"],
        "customizations",
      );
      const { opencode } = await startPlugin();

      await expect(opencode.toolBefore("shell", DEPLOY)).resolves.toBeUndefined();
      expect(opencode.asks).toEqual([
        expect.objectContaining({ metadata: { reason: "confirm the deploy\nconfirm the region" } }),
      ]);
    });

    test("Shaka's asks ask with the hook's reason, whatever the user's rules allow", async () => {
      const opencode = await startWithBeforeHook([]);
      const ask = {
        action: "shaka",
        resources: ["Bash: deploy production"],
        metadata: { reason: "confirm the deploy" },
        effect: "allow" as const,
      };
      const otherAction = { action: "shell", resources: ["ls"], effect: "allow" as const };

      await opencode.evaluate(ask);
      await opencode.evaluate(otherAction);

      expect(ask).toEqual(
        expect.objectContaining({ effect: "ask", message: "confirm the deploy" }),
      );
      expect(otherAction).toEqual({ action: "shell", resources: ["ls"], effect: "allow" });
    });

    test("a tool.before hook that decides nothing lets the tool run", async () => {
      const opencode = await startWithBeforeHook([
        "console.log(JSON.stringify({ continue: true }));",
      ]);

      await expect(opencode.toolBefore("shell", DEPLOY)).resolves.toBeUndefined();
    });

    test("a tool.before hook that crashes lets the tool run", async () => {
      const opencode = await startWithBeforeHook(['throw new Error("hook bug");']);

      await expect(opencode.toolBefore("shell", DEPLOY)).resolves.toBeUndefined();
    });

    test("tool hooks get Claude Code's tool and input names, the session and its directory", async () => {
      const log = join(ROOT, "pre-tool.log");
      await writeHook("pre-tool", "tool.before", recordCall(log));
      const { opencode } = await startPlugin();

      await opencode.toolBefore(
        "edit",
        { path: "src/a.ts", oldString: "a", newString: "b", replaceAll: true },
        "session-7",
      );
      await opencode.toolBefore("shell", { command: "ls", workdir: "src" }, "session-7");
      await opencode.toolBefore("glob", { pattern: "*.ts" }, "session-7");

      expect(await recordedCalls(log)).toEqual([
        {
          input: {
            session_id: "session-7",
            cwd: PROJECT_DIR,
            tool_name: "Edit",
            tool_input: {
              file_path: "src/a.ts",
              old_string: "a",
              new_string: "b",
              replace_all: true,
            },
          },
          cwd: PROJECT_DIR,
        },
        {
          input: {
            session_id: "session-7",
            cwd: PROJECT_DIR,
            tool_name: "Bash",
            tool_input: { command: "ls", workdir: "src" },
          },
          cwd: PROJECT_DIR,
        },
        {
          input: {
            session_id: "session-7",
            cwd: PROJECT_DIR,
            tool_name: "glob",
            tool_input: { pattern: "*.ts" },
          },
          cwd: PROJECT_DIR,
        },
      ]);
    });

    test("a tool named like a built-in object property runs, and its hooks see its own names", async () => {
      const log = join(ROOT, "pre-tool.log");
      await writeHook("pre-tool", "tool.before", recordCall(log));
      const { opencode } = await startPlugin();

      await opencode.toolBefore("toString", { constructor: "x" });
      await opencode.toolBefore("read", { constructor: "y" });

      expect((await recordedCalls(log)).map((call) => call.input)).toEqual([
        {
          session_id: "session-1",
          cwd: PROJECT_DIR,
          tool_name: "toString",
          tool_input: { constructor: "x" },
        },
        {
          session_id: "session-1",
          cwd: PROJECT_DIR,
          tool_name: "Read",
          tool_input: { constructor: "y" },
        },
      ]);
    });

    test("tool hooks run only for the tools their matcher names", async () => {
      const beforeLog = join(ROOT, "pre-tool.log");
      const afterLog = join(ROOT, "post-tool.log");
      await writeHook("pre-tool", "tool.before", recordCall(beforeLog), ["Bash"]);
      await writeHook("post-tool", "tool.after", recordCall(afterLog), ["Read"]);
      const { opencode } = await startPlugin();

      for (const call of [opencode.toolBefore, opencode.toolAfter]) {
        await call("read", { path: "README.md" });
        await call("shell", { command: "echo ok" });
      }

      expect((await recordedCalls(beforeLog)).map((call) => call.input.tool_name)).toEqual([
        "Bash",
      ]);
      expect((await recordedCalls(afterLog)).map((call) => call.input)).toEqual([
        {
          session_id: "session-1",
          cwd: PROJECT_DIR,
          tool_name: "Read",
          tool_input: { file_path: "README.md" },
        },
      ]);
    });
  });
});
