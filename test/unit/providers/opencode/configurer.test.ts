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

  function createConfigurer(
    readOpencodeVersion = supportedVersion,
    listOpencodeModels = async (): Promise<string[]> => {
      throw new Error("this test does not expect `opencode models`");
    },
  ) {
    return new OpencodeProviderConfigurer({
      opencodeConfigDir: testProjectRoot,
      readOpencodeVersion,
      listOpencodeModels,
    });
  }

  async function writeSummaryModel(summarizationModel: string) {
    await Bun.write(
      join(testShakaHome, "config.json"),
      JSON.stringify({
        version: "0.1.0",
        reasoning: { enabled: true },
        permissions: { managed: true },
        providers: {
          claude: { enabled: false },
          opencode: { enabled: true, summarization_model: summarizationModel },
        },
        assistant: { name: "Shaka" },
        principal: { name: "User" },
      }),
    );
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
      const health = await createConfigurer().checkHealth({ shakaHome: testShakaHome });

      expect(health).toEqual([{ label: "Version", ok: true }]);
    });

    test("health reports OpenCode 1 with the upgrade hint", async () => {
      const health = await createConfigurer(async () => "1.19.6").checkHealth({
        shakaHome: testShakaHome,
      });

      expect(health).toHaveLength(1);
      expect(health[0]?.ok).toBe(false);
      expect(health[0]?.issue).toContain("opencode upgrade --major");
    });
  });

  describe("summary model", () => {
    test("health reports a summary model opencode does not list", async () => {
      // OpenCode 2 on a Mac whose OpenRouter credential did not carry over
      // from OpenCode 1: every summary failed with "Model unavailable".
      await writeSummaryModel("openrouter/anthropic/claude-haiku-5.5");
      const configurer = createConfigurer(supportedVersion, async () => [
        "opencode/big-pickle",
        "venice/claude-haiku-5-5",
      ]);

      const health = await configurer.checkHealth({ shakaHome: testShakaHome });

      const item = health.find((entry) => entry.label === "Summary model");
      expect(item?.ok).toBe(false);
      expect(item?.issue).toContain("openrouter/anthropic/claude-haiku-5.5");
      expect(item?.issue).toContain("opencode auth login");
      expect(item?.issue).toContain("shaka config set providers.opencode.summarization_model=");
    });

    test("health accepts a summary model opencode lists", async () => {
      await writeSummaryModel("venice/claude-haiku-5-5");
      const configurer = createConfigurer(supportedVersion, async () => [
        "opencode/big-pickle",
        "venice/claude-haiku-5-5",
      ]);

      const health = await configurer.checkHealth({ shakaHome: testShakaHome });

      expect(health).toEqual([
        { label: "Version", ok: true },
        { label: "Summary model", ok: true },
      ]);
    });

    test("health accepts a listed summary model with a variant", async () => {
      // opencode runs `provider/model#variant`, but `opencode models` lists
      // only `provider/model`.
      await writeSummaryModel("venice/claude-haiku-5-5#low");
      const configurer = createConfigurer(supportedVersion, async () => [
        "opencode/big-pickle",
        "venice/claude-haiku-5-5",
      ]);

      const health = await configurer.checkHealth({ shakaHome: testShakaHome });

      expect(health).toContainEqual({ label: "Summary model", ok: true });
    });

    // OpenCode 2.5.1 refuses each with "Invalid model reference", whatever
    // `opencode models` lists.
    test.each([
      "venice/claude-haiku-5-5#",
      "venice/claude-haiku-5-5#low#high",
      "/venice/claude-haiku-5-5",
      "venice/",
      "ven#ice/claude-haiku-5-5",
    ])("health reports %s, a model reference opencode refuses", async (reference) => {
      await writeSummaryModel(reference);
      const configurer = createConfigurer(supportedVersion, async () => [
        "venice/claude-haiku-5-5",
      ]);

      const health = await configurer.checkHealth({ shakaHome: testShakaHome });

      const item = health.find((entry) => entry.label === "Summary model");
      expect(item?.ok).toBe(false);
      expect(item?.issue).toContain(`opencode refuses \`${reference}\` as a model reference`);
    });

    test("health leaves an auto summary model to opencode", async () => {
      // The default lister throws, so a check would show up as a failed item.
      await writeSummaryModel("auto");

      const health = await createConfigurer().checkHealth({ shakaHome: testShakaHome });

      expect(health).toEqual([{ label: "Version", ok: true }]);
    });

    test("health reports a model list opencode could not print", async () => {
      await writeSummaryModel("venice/claude-haiku-5-5");
      const configurer = createConfigurer(supportedVersion, async () => {
        throw new Error("`opencode models` exited 1: database is locked");
      });

      const health = await configurer.checkHealth({ shakaHome: testShakaHome });

      expect(health).toContainEqual({
        label: "Summary model",
        ok: false,
        issue: "could not list opencode's models: `opencode models` exited 1: database is locked",
      });
    });
  });

  describe("plugin", () => {
    // What the plugin does is tested by loading it:
    // test/integration/providers/opencode/plugin-load.test.ts.

    test("install writes the plugin, filled in for this Shaka home", async () => {
      const configurer = createConfigurer();

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      const content = await Bun.file(join(testProjectRoot, "plugins", "shaka.ts")).text();
      // JSON-stringified, so a Windows path keeps its escaped backslashes.
      expect(content).toContain(`const SHAKA_HOME = ${JSON.stringify(testShakaHome)};`);
      expect(content).not.toContain("__SHAKA_INSTALLED_");
    });

    test("a tool OpenCode cannot represent fails the install and keeps the previous plugin", async () => {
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

    test("a plugin that fails the syntax check is not installed", async () => {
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

    test("a syntax check that throws keeps the previous plugin and leaves no temporary file", async () => {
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
