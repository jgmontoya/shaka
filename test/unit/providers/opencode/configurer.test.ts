import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, readdir, readlink, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseFrontmatter } from "../../../../src/domain/frontmatter";
import { removeLink } from "../../../../src/platform/paths";
import { installCommandsForProviders } from "../../../../src/providers/command-orchestrator";
import { OpencodeProviderConfigurer } from "../../../../src/providers/opencode/configurer";

/** What OpenCode 2.5.1 prints for `opencode --version`. */
const supportedVersion = async () => "opencode v2.5.1";

describe("OpencodeProviderConfigurer", () => {
  let testProjectRoot = "";
  let testShakaHome = "";

  function createConfigurer(readOpencodeVersion = supportedVersion) {
    return new OpencodeProviderConfigurer({
      opencodeConfigDir: testProjectRoot,
      readOpencodeVersion,
    });
  }

  beforeEach(async () => {
    const testId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    testProjectRoot = join(tmpdir(), `shaka-test-opencode-project-${testId}`);
    testShakaHome = join(tmpdir(), `shaka-test-shaka-${testId}`);
    await rm(testProjectRoot, { recursive: true, force: true });
    await rm(testShakaHome, { recursive: true, force: true });
    await mkdir(testProjectRoot, { recursive: true });
    await mkdir(`${testShakaHome}/system/hooks`, { recursive: true });
    await mkdir(`${testShakaHome}/system/tools`, { recursive: true });
    await mkdir(`${testShakaHome}/system/agents`, { recursive: true });
    await mkdir(`${testShakaHome}/system/skills`, { recursive: true });
    await mkdir(`${testShakaHome}/skills`, { recursive: true });

    await Bun.write(
      `${testShakaHome}/system/tools/memory-search.ts`,
      `export default {
        name: "memory-search",
        description: "Search memory",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
        execute: async () => "ok",
      };`,
    );
    await Bun.write(
      `${testShakaHome}/system/tools/inference.ts`,
      `export default {
        name: "inference",
        description: "Run inference",
        inputSchema: {
          type: "object",
          properties: { prompt: { type: "string" } },
          required: ["prompt"],
        },
        execute: async () => "ok",
      };`,
    );

    // Create test hooks with TRIGGER exports (Shaka canonical names)
    await Bun.write(
      `${testShakaHome}/system/hooks/session-start.ts`,
      `export const TRIGGER = ["session.start"] as const;
console.log(JSON.stringify({ hookSpecificOutput: { additionalContext: "test" } }));
`,
    );

    // Create critical agent for inference; opencode resolves it by frontmatter name.
    await Bun.write(
      `${testShakaHome}/system/agents/inference.md`,
      `---
mode: primary
hidden: true
permission:
  "*": deny
---

You are a text-only inference assistant.
`,
    );
  });

  afterEach(async () => {
    await rm(testProjectRoot, { recursive: true, force: true });
    await rm(testShakaHome, { recursive: true, force: true });
  });

  describe("name", () => {
    test("returns opencode", () => {
      const configurer = createConfigurer();
      expect(configurer.name).toBe("opencode");
    });
  });

  describe("OpenCode version", () => {
    test("install refuses OpenCode 1 and leaves no plugin behind", async () => {
      const configurer = createConfigurer(async () => "1.19.6");

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toContain("needs OpenCode 2 or later");
      expect(result.error.message).toContain('"1.19.6"');
      expect(result.error.message).toContain("opencode upgrade --major");
      expect(await Bun.file(join(testProjectRoot, "plugins", "shaka.ts")).exists()).toBe(false);
    });

    test("install refuses a version it cannot read, naming what opencode printed", async () => {
      const configurer = createConfigurer(async () => "command not found: opencode");

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toContain('"command not found: opencode"');
    });

    test("install accepts a later major", async () => {
      const configurer = createConfigurer(async () => "opencode v3.0.0");

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
    });

    test("health reports a supported version", async () => {
      const health = await createConfigurer().checkHealth();

      expect(health).toEqual([{ label: "Version", ok: true }]);
    });

    test("health reports OpenCode 1 with the upgrade hint", async () => {
      const health = await createConfigurer(async () => "1.19.6").checkHealth();

      expect(health).toHaveLength(1);
      expect(health[0]?.ok).toBe(false);
      expect(health[0]?.issue).toContain("opencode upgrade --major");
    });
  });

  describe("installHooks", () => {
    test("creates plugins directory in opencode config dir", async () => {
      const configurer = createConfigurer();

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      const pluginFile = Bun.file(`${testProjectRoot}/plugins/shaka.ts`);
      expect(await pluginFile.exists()).toBe(true);
    });

    test("creates shaka.ts plugin file", async () => {
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const pluginFile = Bun.file(join(testProjectRoot, "plugins", "shaka.ts"));
      expect(await pluginFile.exists()).toBe(true);
      const content = await pluginFile.text();
      expect(content).toContain("SHAKA_HOME");
      // Path is JSON-stringified in the generated plugin (backslashes escaped on Windows)
      expect(content).toContain(JSON.stringify(testShakaHome));
    });

    test("plugin includes discovered hooks in header comment", async () => {
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain("session-start.ts (session.start)");
    });

    test("plugin includes runHookRaw helper function", async () => {
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain("async function runHookRaw");
    });

    test("plugin bounds raw hooks with timeout and drains stderr", async () => {
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain("HOOK_TIMEOUT_MS");
      expect(content).toContain("bufferReadableStream(proc.stderr)");
      expect(content).toContain('proc.kill("SIGTERM")');
      expect(content).toContain('proc.kill("SIGKILL")');
      expect(content).toContain("Hook timed out after");
    });

    test("plugin skips failed session-start hook output when building context", async () => {
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toMatch(
        /const \{ exitCode, output, rawOutput \} = await runHookRaw\(hookPath\);[\s\S]*?if \(exitCode !== 0\) continue;[\s\S]*?contextParts\.push/,
      );
    });

    test("plugin includes system.transform hook for session.start", async () => {
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain("experimental.chat.system.transform");
    });

    test("plugin wires user-prompt hooks through chat.message → transform with cached prompt", async () => {
      // Add a prompt.submit hook so the generated plugin emits the
      // chat.message handler + user-prompt dispatch path.
      await Bun.write(
        `${testShakaHome}/system/hooks/format-reminder.ts`,
        `export const TRIGGER = ["prompt.submit"] as const;\nconsole.log("format");\n`,
      );
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();

      // chat.message handler caches the user prompt text per session.
      expect(content).toContain('"chat.message"');
      expect(content).toContain("latestUserPromptBySession");
      expect(content).toContain("extractPromptText");

      // Transform handler reads the cached prompt and passes it as
      // { prompt: cachedPrompt } to runHookRaw (Claude Code shape).
      expect(content).toMatch(/cachedPrompt[\s\S]*?runHookRaw\(hookPath,\s*hookInput\)/);
      expect(content).toContain("{ prompt: cachedPrompt }");

      // Delete-on-consume: the cache entry is removed after the hooks run,
      // so tool-call continuations in the same turn don't re-classify and
      // long-lived processes (TUI/desktop) don't accumulate stale prompts.
      expect(content).toContain("latestUserPromptBySession.delete(input.sessionID)");
    });

    test("discovers multiple hook types", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/format-reminder.ts`,
        `export const TRIGGER = ["prompt.submit"] as const;
console.log("format");
`,
      );
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain("session-start.ts (session.start)");
      expect(content).toContain("format-reminder.ts (prompt.submit)");
    });

    test("includes matchers in header comment for hooks with matchers", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/security.ts`,
        `export const TRIGGER = ["tool.before"] as const;
export const MATCHER = ["Bash", "Edit"] as const;
`,
      );
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain("security.ts (tool.before, matchers: Bash, Edit)");
    });

    test("generates pre/post tool hook arrays with matcher configuration", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/security.ts`,
        `export const TRIGGER = ["tool.before"] as const;
export const MATCHER = ["Bash"] as const;
`,
      );
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain("const PRE_TOOL_HOOKS: ToolHookConfig[]");
      expect(content).toContain("const POST_TOOL_HOOKS: ToolHookConfig[]");
      expect(content).toContain('"matchers"');
      expect(content).toContain('"Bash"');
    });

    test("generates shouldRunForTool helper for matcher filtering", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/security.ts`,
        `export const TRIGGER = ["tool.before"] as const;
export const MATCHER = ["Bash"] as const;
`,
      );
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain("function shouldRunForTool");
      expect(content).toContain("hook.matchers.includes(toolName)");
    });

    test("generates format normalization for tool hooks", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/security.ts`,
        `export const TRIGGER = ["tool.before"] as const;
export const MATCHER = ["Bash"] as const;
`,
      );
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      // Should normalize opencode format to Claude format
      expect(content).toContain("interface ClaudeHookInput");
      expect(content).toContain("normalizeToolName");
      expect(content).toContain("normalizeArgs");
      expect(content).toContain("tool_name: claudeToolName");
      expect(content).toContain("tool_input: claudeArgs");
    });

    test("generates event handler for session.end hooks", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/session-end.ts`,
        `export const TRIGGER = ["session.end"] as const;
console.log("session end");
`,
      );
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain("event:");
      expect(content).toContain("session.created");
      expect(content).toContain("session.idle");
    });

    test("generated plugin tracks session ID from session.created", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/session-end.ts`,
        `export const TRIGGER = ["session.end"] as const;
console.log("session end");
`,
      );
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain("sessionId");
      expect(content).toContain("event.properties");
    });

    test("generated plugin has debounce timer for session.idle", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/session-end.ts`,
        `export const TRIGGER = ["session.end"] as const;
console.log("session end");
`,
      );
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain("idleTimer");
      expect(content).toContain("setTimeout");
      expect(content).toContain("clearTimeout");
    });

    test("generated plugin cancels timer on session.status busy", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/session-end.ts`,
        `export const TRIGGER = ["session.end"] as const;
console.log("session end");
`,
      );
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain("session.status");
      expect(content).toContain('"busy"');
      expect(content).toContain("clearTimeout");
    });

    test("generated plugin passes session_id and cwd to session.end hooks", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/session-end.ts`,
        `export const TRIGGER = ["session.end"] as const;
console.log("session end");
`,
      );
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain("session_id");
      expect(content).toContain("cwd");
      expect(content).toContain("reason");
    });

    test("does not generate event handler when no session.end hooks", async () => {
      // Only session.start hook exists (from beforeEach)
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).not.toContain("idleTimer");
    });

    test("generates tool.execute.after handler for tool.after hooks", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/post-tool.ts`,
        `export const TRIGGER = ["tool.after"] as const;
console.log("tool after");
`,
      );
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain('"tool.execute.after"');
    });

    test("plugin with session.end hooks passes syntax validation", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/session-end.ts`,
        `export const TRIGGER = ["session.end"] as const;
console.log("session end");
`,
      );
      const configurer = createConfigurer();

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
    });

    test("plugin with all hook types passes syntax validation", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/session-end.ts`,
        `export const TRIGGER = ["session.end"] as const;
console.log("session end");
`,
      );
      await Bun.write(
        `${testShakaHome}/system/hooks/post-tool.ts`,
        `export const TRIGGER = ["tool.after"] as const;
console.log("tool after");
`,
      );
      await Bun.write(
        `${testShakaHome}/system/hooks/security.ts`,
        `export const TRIGGER = ["tool.before"] as const;
export const MATCHER = ["Bash"] as const;
`,
      );
      await Bun.write(
        `${testShakaHome}/system/hooks/format.ts`,
        `export const TRIGGER = ["prompt.submit"] as const;
console.log("format");
`,
      );
      const configurer = createConfigurer();

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
    });

    test("exports a plugin function, not a plain object", async () => {
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      // opencode's plugin loader calls each export as a function.
      // A plain `export default { ... }` crashes with "fn is not a function".
      expect(content).toContain("export const ShakaPlugin = async (ctx");
      expect(content).not.toContain("export default {");
    });

    test("validates generated plugin syntax", async () => {
      const configurer = createConfigurer();

      const result = await configurer.install({ shakaHome: testShakaHome });

      // Should succeed - generated plugin should be valid
      expect(result.ok).toBe(true);
    });
  });

  describe("Shaka tools registered with opencode", () => {
    // opencode plugins can expose custom tools via the `tool` field of their
    // returned object. The Shaka plugin surfaces our system tools the same
    // way Pi's extension does — both shell to `shaka tool <name>`, keeping
    // tool defs in one place (defaults/system/tools/) regardless of provider.

    test("plugin declares memory-search and inference tools", async () => {
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain("memory-search");
      expect(content).toContain("inference");
    });

    test("plugin declares every discovered canonical tool", async () => {
      await Bun.write(
        `${testShakaHome}/system/tools/custom-tool.ts`,
        `export default {
          description: "A generated tool",
          inputSchema: {
            type: "object",
            properties: { enabled: { type: "boolean" } },
          },
          execute: async () => "ok",
        };`,
      );
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toContain('"custom-tool": tool({');
    });

    test("schema validation failure preserves the previous plugin", async () => {
      const configurer = createConfigurer();
      const firstResult = await configurer.install({ shakaHome: testShakaHome });
      expect(firstResult.ok).toBe(true);
      const pluginPath = `${testProjectRoot}/plugins/shaka.ts`;
      const previousPlugin = await Bun.file(pluginPath).text();
      await Bun.write(
        `${testShakaHome}/system/tools/unsupported.ts`,
        `export default {
          description: "Unsupported",
          inputSchema: {
            type: "object",
            properties: { values: { type: "array" } },
          },
          execute: async () => "ok",
        };`,
      );

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(false);
      expect(await Bun.file(pluginPath).text()).toBe(previousPlugin);
    });

    test("syntax validation failure preserves the previous plugin", async () => {
      const configurer = createConfigurer();
      const firstResult = await configurer.install({ shakaHome: testShakaHome });
      expect(firstResult.ok).toBe(true);
      const pluginPath = `${testProjectRoot}/plugins/shaka.ts`;
      const previousPlugin = await Bun.file(pluginPath).text();
      const rejectingConfigurer = new OpencodeProviderConfigurer({
        opencodeConfigDir: testProjectRoot,
        readOpencodeVersion: supportedVersion,
        validatePluginSyntax: async () => ({
          ok: false as const,
          error: new Error("generated syntax rejected"),
        }),
      });

      const result = await rejectingConfigurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(false);
      expect(await Bun.file(pluginPath).text()).toBe(previousPlugin);
    });

    test("syntax validator exceptions preserve the plugin without leaving a temporary artifact", async () => {
      const configurer = createConfigurer();
      const firstResult = await configurer.install({ shakaHome: testShakaHome });
      expect(firstResult.ok).toBe(true);
      const pluginPath = `${testProjectRoot}/plugins/shaka.ts`;
      const previousPlugin = await Bun.file(pluginPath).text();
      const throwingConfigurer = new OpencodeProviderConfigurer({
        opencodeConfigDir: testProjectRoot,
        readOpencodeVersion: supportedVersion,
        validatePluginSyntax: async () => {
          throw new Error("validator crashed");
        },
      });

      const result = await throwingConfigurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(false);
      expect(await Bun.file(pluginPath).text()).toBe(previousPlugin);
      expect(
        (await readdir(`${testProjectRoot}/plugins`)).filter((name) => name.endsWith(".tmp.ts")),
      ).toEqual([]);
    });

    test("tool execute shells to `shaka tool <name>`", async () => {
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      // The fragment must include both "tool" subcommand wiring and the
      // `runShakaTool` helper that pipes JSON args via stdin to subprocess.
      expect(content).toContain("tool: {");
      expect(content).toContain("runShakaTool");
    });

    test("runShakaTool escalates SIGTERM → SIGKILL on timeout (mirrors agent-execution)", async () => {
      // A `shaka tool` that traps or ignores SIGTERM would still wedge the
      // turn — the same risk `runAgentStep` mitigates with a 500ms SIGKILL
      // follow-up. Substring-asserted because the plugin runs in opencode's
      // runtime; live spawn would require docker.
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).toMatch(/SIGTERM/);
      expect(content).toMatch(/SIGKILL/);
    });

    test("runShakaTool does not wait for stream EOF after the timeout grace window", async () => {
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      expect(content).not.toContain("new Response(proc.stdout).text()");
      expect(content).not.toContain("new Response(proc.stderr).text()");
      expect(content).toContain(".getReader()");
      expect(content).toContain(".cancel()");
      expect(content).toContain("settleAfterKillGrace");
    });

    test("runShakaTool bounds the subprocess with a timeout (so a hung shaka can't wedge the model turn)", async () => {
      // Live-path symmetry with Pi's bridge — both shells to `shaka tool
      // <name>` on every model invocation, both must fail fast if the
      // subprocess hangs. Substring-asserted on the generator output
      // because the plugin runs in opencode's runtime, not in this
      // process (same module-load constraint as Pi's extension template).
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      // Pin the concrete timeout wiring — the previous loose
      // `setTimeout|AbortSignal|timed out` regex passed even if the
      // SIGTERM/SIGKILL escalation got removed, just because the error
      // string still contained "timed out".
      expect(content).toContain("TOOL_TIMEOUT_MS");
      expect(content).toContain("setTimeout(");
      expect(content).toContain('proc.kill("SIGTERM")');
      expect(content).toContain('proc.kill("SIGKILL")');
    });

    test("tool args use zod ZodRawShape, not JSON Schema (Exp 53 — opencode rejects JSON Schema)", async () => {
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const content = await Bun.file(`${testProjectRoot}/plugins/shaka.ts`).text();
      // Zod-shaped args use `z.string()` / `z.enum(...)` chained with
      // `.describe()` / `.optional()`. The JSON Schema shape we used to ship
      // (`{ type: "object", properties: {...} }`) crashes opencode's plugin
      // runtime with `n._zod.def` undefined — see Exp 53 README.
      expect(content).toContain("z.string()");
      expect(content).not.toMatch(/args:\s*\{\s*type:\s*["']object["']/);
      expect(content).toContain('import { tool } from "@opencode-ai/plugin"');
    });
  });

  describe("commands", () => {
    /** Helper: install + orchestrate commands (the real flow) */
    async function installWithCommands(configurer: OpencodeProviderConfigurer) {
      await configurer.install({ shakaHome: testShakaHome });
      await installCommandsForProviders(testShakaHome, [configurer]);
    }

    test("installs discovered commands as flat .md files", async () => {
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/commit.md`,
        "---\ndescription: Create a commit\n---\nAnalyze staged changes.\n\n$ARGUMENTS",
      );
      const configurer = createConfigurer();

      await installWithCommands(configurer);

      const cmdFile = Bun.file(`${testProjectRoot}/commands/commit.md`);
      expect(await cmdFile.exists()).toBe(true);
      const content = await cmdFile.text();
      expect(content).toContain("description: Create a commit");
    });

    test("uninstall removes commands but leaves manifest for orchestrator", async () => {
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/commit.md`,
        "---\ndescription: Create a commit\n---\nBody",
      );
      const configurer = createConfigurer();

      await installWithCommands(configurer);
      expect(await Bun.file(`${testProjectRoot}/commands/commit.md`).exists()).toBe(true);

      await configurer.uninstall({ shakaHome: testShakaHome });

      expect(await Bun.file(`${testProjectRoot}/commands/commit.md`).exists()).toBe(false);
      expect(await Bun.file(`${testShakaHome}/commands-manifest.json`).exists()).toBe(true);
    });

    test("does not overwrite or uninstall a pre-existing global command after manifest records a skip", async () => {
      const userContent = "---\ndescription: Mine\n---\nUser body\n";
      await mkdir(`${testProjectRoot}/commands`, { recursive: true });
      await Bun.write(`${testProjectRoot}/commands/commit.md`, userContent);
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/commit.md`,
        "---\ndescription: Create a commit\n---\nGenerated body",
      );
      const configurer = createConfigurer();

      await installWithCommands(configurer);
      await installWithCommands(configurer);

      expect(await Bun.file(`${testProjectRoot}/commands/commit.md`).text()).toBe(userContent);

      await configurer.uninstall({ shakaHome: testShakaHome });

      expect(await Bun.file(`${testProjectRoot}/commands/commit.md`).text()).toBe(userContent);
    });

    test("checkInstallation includes commands status", async () => {
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });
      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(status.commands.ok).toBe(true);
    });

    test("installs scoped command to cwd project directory", async () => {
      const projectDir = join(testProjectRoot, "my-project");
      await mkdir(projectDir, { recursive: true });
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/deploy.md`,
        `---\ndescription: Deploy\ncwd: ${projectDir}\n---\nDeploy body`,
      );
      const configurer = createConfigurer();

      await installWithCommands(configurer);

      const cmdFile = Bun.file(join(projectDir, ".opencode", "commands", "deploy.md"));
      expect(await cmdFile.exists()).toBe(true);
      const content = await cmdFile.text();
      expect(content).toContain("description: Deploy");
    });

    test("checkInstallation reports missing scoped command files", async () => {
      const projectDir = join(testProjectRoot, "my-project");
      const commandPath = join(projectDir, ".opencode", "commands", "deploy.md");
      await mkdir(projectDir, { recursive: true });
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/deploy.md`,
        `---\ndescription: Deploy\ncwd: ${projectDir}\n---\nDeploy body`,
      );
      const configurer = createConfigurer();
      await installWithCommands(configurer);
      await rm(commandPath, { force: true });

      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(status.commands.ok).toBe(false);
      expect(status.commands.issue).toContain("run shaka reload");
    });

    test("checkInstallation reports stale command manifest entries", async () => {
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      const commandPath = `${testShakaHome}/system/commands/commit.md`;
      await Bun.write(commandPath, "---\ndescription: Commit\n---\nCommit body");
      const configurer = createConfigurer();
      await installWithCommands(configurer);
      await rm(commandPath, { force: true });

      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(status.commands.ok).toBe(false);
      expect(status.commands.issue).toContain("run shaka reload");
    });

    test("skips scoped command when cwd does not exist", async () => {
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/deploy.md`,
        "---\ndescription: Deploy\ncwd: /nonexistent/path\n---\nBody",
      );
      const configurer = createConfigurer();

      await installWithCommands(configurer);

      const manifest = await Bun.file(`${testShakaHome}/commands-manifest.json`).json();
      // Manifest includes the scoped entry (deterministic from discovery),
      // but the actual file wasn't installed (directory doesn't exist)
      expect(manifest.scoped["/nonexistent/path"]).toContain("deploy");
    });

    test("uninstall cleans scoped commands", async () => {
      const projectDir = join(testProjectRoot, "my-project");
      await mkdir(projectDir, { recursive: true });
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/deploy.md`,
        `---\ndescription: Deploy\ncwd: ${projectDir}\n---\nBody`,
      );
      const configurer = createConfigurer();

      await installWithCommands(configurer);
      expect(await Bun.file(join(projectDir, ".opencode", "commands", "deploy.md")).exists()).toBe(
        true,
      );

      await configurer.uninstall({ shakaHome: testShakaHome });

      expect(await Bun.file(join(projectDir, ".opencode", "commands", "deploy.md")).exists()).toBe(
        false,
      );
    });

    test("applies provider overrides during compilation", async () => {
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/test-cmd.md`,
        "---\ndescription: Test\nmodel: sonnet\nproviders:\n  opencode:\n    model: anthropic/claude-sonnet-4-5\n---\nBody",
      );
      const configurer = createConfigurer();

      await installWithCommands(configurer);

      const content = await Bun.file(`${testProjectRoot}/commands/test-cmd.md`).text();
      expect(content).toContain("model: anthropic/claude-sonnet-4-5");
      expect(content).not.toContain("model: sonnet");
    });

    test("customization override installs with overridden content", async () => {
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await mkdir(`${testShakaHome}/customizations/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/commit.md`,
        "---\ndescription: System commit\n---\nSystem body",
      );
      await Bun.write(
        `${testShakaHome}/customizations/commands/commit.md`,
        "---\ndescription: Custom commit\n---\nCustom body",
      );
      const configurer = createConfigurer();

      await installWithCommands(configurer);

      const content = await Bun.file(`${testProjectRoot}/commands/commit.md`).text();
      expect(content).toContain("description: Custom commit");
      expect(content).toContain("Custom body");
      expect(content).not.toContain("System body");
    });
  });

  describe("opencode.json", () => {
    const configPath = () => join(testProjectRoot, "opencode.json");

    test("install does not create it", async () => {
      const configurer = createConfigurer();

      await configurer.install({ shakaHome: testShakaHome });

      expect(await Bun.file(configPath()).exists()).toBe(false);
    });

    test("install leaves the user's file as it is, comments and all", async () => {
      const userConfig = '{\n  // my model\n  "model": "anthropic/claude-sonnet-4-5",\n}\n';
      await Bun.write(configPath(), userConfig);
      const configurer = createConfigurer();

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      expect(await Bun.file(configPath()).text()).toBe(userConfig);
    });
  });

  describe("uninstall", () => {
    test("removes shaka.ts plugin file", async () => {
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const result = await configurer.uninstall({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      const pluginFile = Bun.file(`${testProjectRoot}/plugins/shaka.ts`);
      expect(await pluginFile.exists()).toBe(false);
    });

    test("succeeds if plugin file does not exist", async () => {
      const configurer = createConfigurer();

      const result = await configurer.uninstall({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
    });
  });

  describe("checkInstallation", () => {
    test("returns all ok when fully installed", async () => {
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const result = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(result.hooks.ok).toBe(true);
      expect(result.agents.ok).toBe(true);
      expect(result.skills.ok).toBe(true);
      expect(result.installedSkills.ok).toBe(true);
    });

    test("returns hooks not ok when plugin missing", async () => {
      const configurer = createConfigurer();

      const result = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(result.hooks.ok).toBe(false);
      expect(result.hooks.issue).toBe("shaka.ts plugin not found");
    });

    test("detects wrong-target agents symlink", async () => {
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      // Create a symlink pointing to wrong location
      const agentsDir = join(testProjectRoot, "agents");
      await removeLink(join(agentsDir, "shaka"));
      await mkdir(agentsDir, { recursive: true });
      await symlink(join(tmpdir(), "shaka-test-wrong-path"), join(agentsDir, "shaka"), "junction");

      const result = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(result.agents.ok).toBe(false);
      expect(result.agents.issue).toContain("wrong location");
    });
  });

  describe("agents", () => {
    const renderedDir = () => join(testShakaHome, "memory", "opencode-agents");

    async function renderedAgent(fileName: string) {
      const parsed = parseFrontmatter(await Bun.file(join(renderedDir(), fileName)).text());
      if (!parsed) throw new Error(`${fileName} has no frontmatter`);
      return parsed;
    }

    /** Each rendered agent file's content, by file name. */
    async function renderedAgents() {
      const fileNames = (await readdir(renderedDir())).sort();
      return Promise.all(
        fileNames.map(async (fileName) => ({
          fileName,
          content: await Bun.file(join(renderedDir(), fileName)).text(),
        })),
      );
    }

    beforeEach(async () => {
      await Bun.write(
        `${testShakaHome}/system/agents/Engineer.md`,
        `---
name: Engineer
description: Builds things.
capability: engineer
color: "#10B981"
persona:
  name: Marcus
# Claude Code
permissions:
  allow:
    - "Bash"
# OpenCode
mode: subagent
permission:
  bash: allow
  task: allow
  webfetch: deny
  edit:
    "*.env": deny
    "*": allow
---

You build things.
`,
      );
    });

    test("install renders each agent as an OpenCode 2 file with only OpenCode's keys, and links it", async () => {
      const result = await createConfigurer().install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      const { frontmatter, body } = await renderedAgent("Engineer.md");
      // `permissions` makes OpenCode 2 read the file as native, and nothing else of
      // Shaka's (capability, persona, Claude's list) reaches the model request
      // (experiment 115).
      expect(Object.keys(frontmatter).sort()).toEqual([
        "color",
        "description",
        "mode",
        "name",
        "permissions",
      ]);
      expect(frontmatter).toMatchObject({
        name: "Engineer",
        description: "Builds things.",
        color: "#10B981",
        mode: "subagent",
      });
      expect(body.trim()).toBe("You build things.");
      expect(
        resolve(
          dirname(join(testProjectRoot, "agents", "shaka")),
          await readlink(join(testProjectRoot, "agents", "shaka")),
        ),
      ).toBe(resolve(renderedDir()));
    });

    test("permission maps become OpenCode 2 rules, with the tools OpenCode 2 renamed", async () => {
      await createConfigurer().install({ shakaHome: testShakaHome });

      const { frontmatter } = await renderedAgent("Engineer.md");
      expect(frontmatter.permissions).toEqual([
        { action: "shell", resource: "*", effect: "allow" },
        { action: "subagent", resource: "*", effect: "allow" },
        { action: "webfetch", resource: "*", effect: "deny" },
        { action: "edit", resource: "*.env", effect: "deny" },
        { action: "edit", resource: "*", effect: "allow" },
      ]);
    });

    test("a tool named like a built-in object property keeps its name as the action", async () => {
      await Bun.write(
        `${testShakaHome}/system/agents/Engineer.md`,
        "---\nname: Engineer\npermission:\n  constructor: deny\n  toString: ask\n---\n\nYou build things.\n",
      );

      const result = await createConfigurer().install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      const { frontmatter } = await renderedAgent("Engineer.md");
      expect(frontmatter.permissions).toEqual([
        { action: "constructor", resource: "*", effect: "deny" },
        { action: "toString", resource: "*", effect: "ask" },
      ]);
    });

    test("a hidden agent stays hidden and a wildcard deny denies every tool", async () => {
      await createConfigurer().install({ shakaHome: testShakaHome });

      const { frontmatter } = await renderedAgent("inference.md");
      expect(frontmatter).toEqual({
        name: "inference",
        mode: "primary",
        hidden: true,
        permissions: [{ action: "*", resource: "*", effect: "deny" }],
      });
    });

    test("install refuses an agent whose permission is not allow, ask or deny", async () => {
      await Bun.write(
        `${testShakaHome}/system/agents/Broken.md`,
        "---\nname: Broken\npermission:\n  bash: sometimes\n---\n\nBody\n",
      );

      const result = await createConfigurer().install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toContain("Broken.md");
      expect(result.error.message).toContain("sometimes");
    });

    test("install refuses an agent whose frontmatter is not YAML, and keeps what it installed before", async () => {
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });
      const installedAgents = await renderedAgents();
      const pluginPath = `${testProjectRoot}/plugins/shaka.ts`;
      const previousPlugin = "// The plugin an earlier reload installed.\n";
      await Bun.write(pluginPath, previousPlugin);
      await Bun.write(
        `${testShakaHome}/system/agents/Engineer.md`,
        "---\nname: [Engineer\n---\n\nBody\n",
      );

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).toContain("Engineer.md");
      expect(installedAgents.map(({ fileName }) => fileName)).toEqual([
        "Engineer.md",
        "inference.md",
      ]);
      expect(await renderedAgents()).toEqual(installedAgents);
      expect(await Bun.file(pluginPath).text()).toBe(previousPlugin);
    });

    test("install fails when the canonical agents cannot be read, and keeps the installed agents", async () => {
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });
      const installedAgents = await renderedAgents();
      await rm(`${testShakaHome}/system/agents`, { recursive: true });
      await Bun.write(`${testShakaHome}/system/agents`, "not a directory");

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(false);
      expect(installedAgents.map(({ fileName }) => fileName)).toEqual([
        "Engineer.md",
        "inference.md",
      ]);
      expect(await renderedAgents()).toEqual(installedAgents);
    });

    test("checkInstallation reports an agent it cannot render", async () => {
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });
      await Bun.write(
        `${testShakaHome}/system/agents/Engineer.md`,
        "---\nname: [Engineer\n---\n\nBody\n",
      );

      const result = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(result.agents.ok).toBe(false);
      expect(result.agents.issue).toContain("Engineer.md");
    });

    test("reinstall drops the rendering of an agent that was removed", async () => {
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });
      await rm(`${testShakaHome}/system/agents/Engineer.md`);

      await configurer.install({ shakaHome: testShakaHome });

      expect((await readdir(renderedDir())).sort()).toEqual(["inference.md"]);
    });

    test("checkInstallation reports agents out of date after a canonical agent changes", async () => {
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });
      await Bun.write(
        `${testShakaHome}/system/agents/Engineer.md`,
        "---\nname: Engineer\ndescription: Builds better things.\n---\n\nYou build things.\n",
      );

      const result = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(result.agents.ok).toBe(false);
      expect(result.agents.issue).toContain("shaka reload");
    });

    test("checkInstallation reports agents out of date after a canonical agent is removed", async () => {
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });
      await rm(`${testShakaHome}/system/agents/Engineer.md`);

      const result = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(result.agents.ok).toBe(false);
      expect(result.agents.issue).toContain("Engineer.md");
    });

    test("install replaces the link to the canonical agents an earlier Shaka made", async () => {
      const agentsParent = join(testProjectRoot, "agents");
      await mkdir(agentsParent, { recursive: true });
      await symlink(
        join(testShakaHome, "system", "agents"),
        join(agentsParent, "shaka"),
        "junction",
      );

      await createConfigurer().install({ shakaHome: testShakaHome });

      expect(resolve(agentsParent, await readlink(join(agentsParent, "shaka")))).toBe(
        resolve(renderedDir()),
      );
    });

    test("uninstall removes the link and the rendered agents", async () => {
      const configurer = createConfigurer();
      await configurer.install({ shakaHome: testShakaHome });

      const result = await configurer.uninstall({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      expect(await lstat(join(testProjectRoot, "agents", "shaka")).catch(() => null)).toBeNull();
      expect(await lstat(renderedDir()).catch(() => null)).toBeNull();
    });

    test("uninstall removes a link to the canonical agents an earlier Shaka made", async () => {
      const agentsParent = join(testProjectRoot, "agents");
      await mkdir(agentsParent, { recursive: true });
      await symlink(
        join(testShakaHome, "system", "agents"),
        join(agentsParent, "shaka"),
        "junction",
      );

      await createConfigurer().uninstall({ shakaHome: testShakaHome });

      expect(await lstat(join(agentsParent, "shaka")).catch(() => null)).toBeNull();
    });
  });

  test("every shipped agent renders to an OpenCode 2 file, and inference gets no tools", async () => {
    const shipped = join(import.meta.dir, "../../../../defaults/system/agents");
    await rm(`${testShakaHome}/system/agents`, { recursive: true, force: true });
    await symlink(shipped, `${testShakaHome}/system/agents`, "junction");

    const result = await createConfigurer().install({ shakaHome: testShakaHome });

    expect(result.ok).toBe(true);
    const native = new Set(["name", "description", "mode", "hidden", "color", "permissions"]);
    const rendered = join(testShakaHome, "memory", "opencode-agents");
    for (const file of await readdir(shipped)) {
      const parsed = parseFrontmatter(await Bun.file(join(rendered, file)).text());
      expect(parsed).not.toBeNull();
      for (const key of Object.keys(parsed?.frontmatter ?? {})) expect(native.has(key)).toBe(true);
    }
    const inference = parseFrontmatter(await Bun.file(join(rendered, "inference.md")).text());
    expect(inference?.frontmatter.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
    ]);
  });
});
