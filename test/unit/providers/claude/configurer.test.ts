import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeLink } from "../../../../src/platform/paths";
import { ClaudeProviderConfigurer } from "../../../../src/providers/claude/configurer";
import { installCommandsForProviders } from "../../../../src/providers/command-orchestrator";
import {
  discoverAllHooks,
  discoverHooks,
  HOOK_EVENTS,
  parseHookTrigger,
  SHAKA_TO_CLAUDE_EVENT,
} from "../../../../src/providers/hook-discovery";

describe("ClaudeProviderConfigurer", () => {
  let testClaudeHome: string;
  let testShakaHome: string;
  let testRoot: string | undefined;

  beforeEach(async () => {
    testRoot = await mkdtemp(join(tmpdir(), "shaka-claude-configurer-"));
    testClaudeHome = join(testRoot, "claude");
    testShakaHome = join(testRoot, "shaka");
    await mkdir(testClaudeHome, { recursive: true });
    await mkdir(`${testShakaHome}/system/hooks`, { recursive: true });
    await mkdir(`${testShakaHome}/system/agents`, { recursive: true });
    await mkdir(`${testShakaHome}/system/skills`, { recursive: true });
    await mkdir(`${testShakaHome}/skills`, { recursive: true });

    // Create a test hook with TRIGGER export (Shaka canonical names)
    await Bun.write(
      `${testShakaHome}/system/hooks/session-start.ts`,
      `export const TRIGGER = ["session.start"] as const;
console.log("test");
`,
    );

    // Create critical agent for inference under Shaka's managed agent namespace.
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
    if (testRoot) {
      await rm(testRoot, { recursive: true, force: true });
      testRoot = undefined;
    }
  });

  describe("name", () => {
    test("returns claude", () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
      expect(configurer.name).toBe("claude");
    });
  });

  describe("installHooks", () => {
    test("creates settings.json if it does not exist", async () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      const settingsFile = Bun.file(`${testClaudeHome}/settings.json`);
      expect(await settingsFile.exists()).toBe(true);
    });

    test("adds discovered hook entries", async () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await configurer.install({ shakaHome: testShakaHome });

      const settings = await Bun.file(`${testClaudeHome}/settings.json`).json();
      expect(settings.hooks).toBeDefined();
      expect(settings.hooks.SessionStart).toBeDefined();
      expect(settings.hooks.SessionStart.length).toBeGreaterThan(0);
    });

    // Regression guard for the 2026-07-05 incident: a hook that failed to
    // import was silently discovered as "no hooks", and install stripped the
    // existing wiring from every provider. A broken hook must fail the
    // install loudly and leave existing settings byte-for-byte untouched.
    test("leaves existing settings untouched when a hook fails to import", async () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
      const healthyInstall = await configurer.install({ shakaHome: testShakaHome });
      expect(healthyInstall.ok).toBe(true);
      const settingsBefore = await Bun.file(`${testClaudeHome}/settings.json`).text();

      await Bun.write(
        `${testShakaHome}/system/hooks/broken.ts`,
        `import "this-module-does-not-exist";
export const TRIGGER = ["prompt.submit"] as const;`,
      );
      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain("broken.ts");
      }
      const settingsAfter = await Bun.file(`${testClaudeHome}/settings.json`).text();
      expect(settingsAfter).toBe(settingsBefore);
    });

    test("preserves existing settings", async () => {
      await Bun.write(
        `${testClaudeHome}/settings.json`,
        JSON.stringify({ existingKey: "existingValue" }),
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await configurer.install({ shakaHome: testShakaHome });

      const settings = await Bun.file(`${testClaudeHome}/settings.json`).json();
      expect(settings.existingKey).toBe("existingValue");
      expect(settings.hooks).toBeDefined();
    });

    test("hook command does not let `$(...)` or `$VAR` in the path expand under the shell", async () => {
      // Claude parses `command` as a shell string. The previous fix
      // wrapped paths in DOUBLE quotes, but inside double quotes `$(...)`,
      // `$VAR`, and backticks still expand — a hook path like
      // `~/.config/shaka/$(rm -rf ~)/h.ts` would execute. POSIX-safe is
      // single-quoted with `'\''` escape — single quotes never expand.
      const evilRoot = await mkdtemp(join(tmpdir(), "shaka-claude-evilpath-"));
      // Path component with shell-active syntax. The directory name itself
      // contains `$(echo PWNED)` — if the configurer's command leaks this
      // through double-quoted interpolation, a downstream `eval`-style
      // shell would execute it.
      const evilDir = join(evilRoot, "$(echo PWNED)");
      try {
        await mkdir(`${evilDir}/system/hooks`, { recursive: true });
        await Bun.write(
          `${evilDir}/system/hooks/session-start.ts`,
          `export const TRIGGER = ["session.start"] as const;\nconsole.log("ok");\n`,
        );
        const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
        await configurer.install({ shakaHome: evilDir });

        const settings = await Bun.file(`${testClaudeHome}/settings.json`).json();
        const cmd = settings.hooks.SessionStart[0].hooks[0].command as string;
        // The literal $( must survive into the stored command unexpanded.
        expect(cmd).toContain("$(echo PWNED)");
        // And the path must be wrapped in SINGLE quotes (or have $ escaped)
        // so a shell parser can't expand it. Easiest tight assertion: the
        // path appears between single quotes.
        expect(cmd).toMatch(/'[^']*\$\(echo PWNED\)[^']*'/);
      } finally {
        await rm(evilRoot, { recursive: true, force: true });
      }
    });

    test("hook command quotes the path so spaces in $HOME don't break execution", async () => {
      // macOS and Windows allow spaces in usernames (e.g. /Users/jane doe/).
      // The hook command Claude runs is parsed as a shell string, so an
      // unquoted path would be word-split and the hook would silently
      // never execute. Use a unique temp root so this doesn't race the
      // sibling test in `codex/configurer.test.ts` under parallel runs
      // (both used to point at `tmpdir()/shaka home with spaces`).
      const spacedRoot = await mkdtemp(join(tmpdir(), "shaka-claude-spaced-"));
      const spacedShaka = join(spacedRoot, "shaka home with spaces");
      try {
        await mkdir(`${spacedShaka}/system/hooks`, { recursive: true });
        await Bun.write(
          `${spacedShaka}/system/hooks/session-start.ts`,
          `export const TRIGGER = ["session.start"] as const;
console.log("ok");
`,
        );
        const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
        await configurer.install({ shakaHome: spacedShaka });

        const settings = await Bun.file(`${testClaudeHome}/settings.json`).json();
        const cmd = settings.hooks.SessionStart[0].hooks[0].command as string;
        expect(cmd).toContain(spacedShaka);
        // The hook path appears quoted (single or double) so the space
        // doesn't word-split the shell argv.
        expect(cmd).toMatch(/bun ["'][^"']*shaka home with spaces[^"']*["']/);
      } finally {
        await rm(spacedRoot, { recursive: true, force: true });
      }
    });

    test("does not duplicate hook if already exists", async () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await configurer.install({ shakaHome: testShakaHome });
      await configurer.install({ shakaHome: testShakaHome });

      const settings = await Bun.file(`${testClaudeHome}/settings.json`).json();
      const shakaHooks = settings.hooks.SessionStart.filter(
        (h: { matcher?: string }) => !h.matcher,
      );
      expect(shakaHooks.length).toBe(1);
    });

    test("registers SessionEnd hooks for session.end trigger", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/session-end.ts`,
        `export const TRIGGER = ["session.end"] as const;
console.log("test");
`,
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await configurer.install({ shakaHome: testShakaHome });

      const settings = await Bun.file(`${testClaudeHome}/settings.json`).json();
      expect(settings.hooks.SessionEnd).toBeDefined();
      expect(settings.hooks.SessionEnd.length).toBeGreaterThan(0);
      const shakaEntry = settings.hooks.SessionEnd.find((h: { matcher?: string }) => !h.matcher);
      expect(shakaEntry).toBeDefined();
      expect(shakaEntry.hooks[0].command).toContain("session-end.ts");
    });

    test("tells session-start hooks they run under Claude", async () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await configurer.install({ shakaHome: testShakaHome });

      const settings = await Bun.file(`${testClaudeHome}/settings.json`).json();
      expect(settings.hooks.SessionStart[0].hooks[0].command).toEndWith(" --provider claude");
    });

    test("installs multiple hooks for different events", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/format-reminder.ts`,
        `export const TRIGGER = ["prompt.submit"] as const;
console.log("format");
`,
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await configurer.install({ shakaHome: testShakaHome });

      const settings = await Bun.file(`${testClaudeHome}/settings.json`).json();
      expect(settings.hooks.SessionStart).toBeDefined();
      expect(settings.hooks.UserPromptSubmit).toBeDefined();
    });

    test("registers all hooks when multiple hooks have same event type", async () => {
      // Create two hooks with same TRIGGER (Shaka canonical names)
      await Bun.write(
        `${testShakaHome}/system/hooks/hook-a.ts`,
        `export const TRIGGER = ["prompt.submit"] as const;
console.log("hook-a");
`,
      );
      await Bun.write(
        `${testShakaHome}/system/hooks/hook-b.ts`,
        `export const TRIGGER = ["prompt.submit"] as const;
console.log("hook-b");
`,
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await configurer.install({ shakaHome: testShakaHome });

      const settings = await Bun.file(`${testClaudeHome}/settings.json`).json();
      const shakaEntry = settings.hooks.UserPromptSubmit.find(
        (h: { matcher?: string }) => !h.matcher,
      );
      expect(shakaEntry).toBeDefined();
      expect(shakaEntry.hooks).toHaveLength(2);
      expect(shakaEntry.hooks.map((h: { command: string }) => h.command)).toContain(
        `bun '${join(testShakaHome, "system", "hooks", "hook-a.ts")}'`,
      );
      expect(shakaEntry.hooks.map((h: { command: string }) => h.command)).toContain(
        `bun '${join(testShakaHome, "system", "hooks", "hook-b.ts")}'`,
      );
    });

    test("registers hooks with matchers under tool-specific entries", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/security.ts`,
        `export const TRIGGER = ["tool.before"] as const;
export const MATCHER = ["Bash", "Edit"] as const;
console.log("security");
`,
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await configurer.install({ shakaHome: testShakaHome });

      const settings = await Bun.file(`${testClaudeHome}/settings.json`).json();
      const bashEntry = settings.hooks.PreToolUse.find(
        (h: { matcher?: string }) => h.matcher === "Bash",
      );
      const editEntry = settings.hooks.PreToolUse.find(
        (h: { matcher?: string }) => h.matcher === "Edit",
      );

      expect(bashEntry).toBeDefined();
      expect(bashEntry.hooks).toHaveLength(1);
      expect(bashEntry.hooks[0].command).toBe(
        `bun '${join(testShakaHome, "system", "hooks", "security.ts")}'`,
      );

      expect(editEntry).toBeDefined();
      expect(editEntry.hooks).toHaveLength(1);
      expect(editEntry.hooks[0].command).toBe(
        `bun '${join(testShakaHome, "system", "hooks", "security.ts")}'`,
      );
    });

    test("handles mixed hooks with and without matchers", async () => {
      // Hook with matchers
      await Bun.write(
        `${testShakaHome}/system/hooks/security.ts`,
        `export const TRIGGER = ["tool.before"] as const;
export const MATCHER = ["Bash"] as const;
console.log("security");
`,
      );
      // Hook without matchers (same event)
      await Bun.write(
        `${testShakaHome}/system/hooks/logger.ts`,
        `export const TRIGGER = ["tool.before"] as const;
console.log("logger");
`,
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await configurer.install({ shakaHome: testShakaHome });

      const settings = await Bun.file(`${testClaudeHome}/settings.json`).json();

      // Bash matcher should have the tool.before hook
      const bashEntry = settings.hooks.PreToolUse.find(
        (h: { matcher?: string }) => h.matcher === "Bash",
      );
      expect(bashEntry).toBeDefined();
      expect(bashEntry.hooks[0].command).toContain("security.ts");

      // No-matcher entry should have logger hook (catch-all)
      const catchAllEntry = settings.hooks.PreToolUse.find((h: { matcher?: string }) => !h.matcher);
      expect(catchAllEntry).toBeDefined();
      expect(catchAllEntry.hooks[0].command).toContain("logger.ts");
    });

    test("multiple hooks targeting same matcher are grouped together", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/security-a.ts`,
        `export const TRIGGER = ["tool.before"] as const;
export const MATCHER = ["Bash"] as const;
`,
      );
      await Bun.write(
        `${testShakaHome}/system/hooks/security-b.ts`,
        `export const TRIGGER = ["tool.before"] as const;
export const MATCHER = ["Bash"] as const;
`,
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await configurer.install({ shakaHome: testShakaHome });

      const settings = await Bun.file(`${testClaudeHome}/settings.json`).json();
      const bashEntry = settings.hooks.PreToolUse.find(
        (h: { matcher?: string }) => h.matcher === "Bash",
      );

      expect(bashEntry).toBeDefined();
      expect(bashEntry.hooks).toHaveLength(2);
    });

    test("discovers hooks from customizations/hooks/ directory", async () => {
      await mkdir(`${testShakaHome}/customizations/hooks`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/customizations/hooks/custom-prompt.ts`,
        `export const TRIGGER = ["prompt.submit"] as const;
console.log("custom");
`,
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await configurer.install({ shakaHome: testShakaHome });

      const settings = await Bun.file(`${testClaudeHome}/settings.json`).json();
      expect(settings.hooks.UserPromptSubmit).toBeDefined();
      const catchAll = settings.hooks.UserPromptSubmit.find(
        (h: { matcher?: string }) => !h.matcher,
      );
      expect(catchAll).toBeDefined();
      expect(catchAll.hooks[0].command).toContain(
        join("customizations", "hooks", "custom-prompt.ts"),
      );
    });
  });

  describe("permissions", () => {
    const FORCE_PUSH_RULE = "Bash(git push --force *)";
    const settingsPath = () => join(testClaudeHome, "settings.json");
    const recordPath = () => join(testShakaHome, "claude-permissions.json");
    const writeSettings = (settings: object) => Bun.write(settingsPath(), JSON.stringify(settings));
    const readPermissions = async () => (await Bun.file(settingsPath()).json()).permissions;

    function userManagesPermissions(): Promise<number> {
      return Bun.write(
        join(testShakaHome, "config.json"),
        JSON.stringify({
          version: "0.1.0",
          reasoning: { enabled: true },
          permissions: { managed: false },
          providers: { claude: { enabled: true }, opencode: { enabled: false } },
          assistant: { name: "Shaka" },
          principal: { name: "User" },
        }),
      );
    }

    async function reload(): Promise<void> {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
      const result = await configurer.install({ shakaHome: testShakaHome });
      if (!result.ok) throw result.error;
    }

    test("a first install asks before destructive commands and allows only Shaka's own tools", async () => {
      await reload();

      const permissions = await readPermissions();
      expect(permissions.allow).toEqual(["mcp__shaka__*"]);
      expect(permissions.ask).toContain(FORCE_PUSH_RULE);
      expect(permissions.deny).toBeUndefined();
    });

    test("an install keeps the user's rules and their other permission settings", async () => {
      await writeSettings({
        permissions: {
          allow: ["Bash(npm test *)"],
          ask: ["Bash(mine *)"],
          deny: ["WebFetch"],
          defaultMode: "acceptEdits",
          additionalDirectories: ["../docs"],
        },
      });

      await reload();

      const permissions = await readPermissions();
      expect(permissions.allow).toEqual(["Bash(npm test *)", "mcp__shaka__*"]);
      expect(permissions.ask.slice(0, 2)).toEqual(["Bash(mine *)", "Bash(rm -rf / *)"]);
      expect(permissions.deny).toEqual(["WebFetch"]);
      expect(permissions.defaultMode).toBe("acceptEdits");
      expect(permissions.additionalDirectories).toEqual(["../docs"]);
    });

    test("a second install changes nothing", async () => {
      await reload();
      const first = await Bun.file(settingsPath()).text();

      await reload();

      expect(await Bun.file(settingsPath()).text()).toBe(first);
    });

    test("a rule the user removed stays removed across reloads", async () => {
      await reload();
      const settings = await Bun.file(settingsPath()).json();
      settings.permissions.ask = settings.permissions.ask.filter(
        (rule: string) => rule !== FORCE_PUSH_RULE,
      );
      await writeSettings(settings);

      await reload();
      await reload();

      expect((await readPermissions()).ask).not.toContain(FORCE_PUSH_RULE);
    });

    test("upgrading replaces the rules an older version wrote and keeps its tool allows", async () => {
      await writeSettings({
        permissions: {
          allow: ["Bash", "Read", "mcp__*", "mcp__shaka__*"],
          deny: [],
          ask: ["Bash(git push --force:*)", "Write(~/.ssh/*)", "Bash(mine:*)"],
        },
      });

      await reload();

      const permissions = await readPermissions();
      expect(permissions.allow).toEqual(["Bash", "Read", "mcp__shaka__*"]);
      expect(permissions.ask).not.toContain("Bash(git push --force:*)");
      expect(permissions.ask).not.toContain("Write(~/.ssh/*)");
      expect(permissions.ask).toContain("Bash(mine:*)");
      expect(permissions.ask).toContain(FORCE_PUSH_RULE);
    });

    test("an install leaves permissions alone when the user manages them", async () => {
      await userManagesPermissions();
      await writeSettings({ permissions: { allow: ["Bash"] } });

      await reload();

      expect(await readPermissions()).toEqual({ allow: ["Bash"] });
      expect(await Bun.file(recordPath()).exists()).toBe(false);
    });

    test("an install refuses settings whose rule lists it cannot read, and leaves them as they are", async () => {
      const settings = JSON.stringify({ permissions: { ask: "Bash(mine *)" } });
      await Bun.write(settingsPath(), settings);
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      const result = await configurer.install({ shakaHome: testShakaHome });

      expect(result.ok).toBe(false);
      expect(await Bun.file(settingsPath()).text()).toBe(settings);
    });

    test.skipIf(process.platform === "win32")(
      "an install keeps the settings file private when it was",
      async () => {
        await writeSettings({});
        await chmod(settingsPath(), 0o600);

        await reload();

        expect((await stat(settingsPath())).mode & 0o777).toBe(0o600);
      },
    );

    test("uninstall removes the rules Shaka wrote, and nothing else", async () => {
      await writeSettings({
        permissions: { allow: ["Bash(npm test *)"], ask: ["Bash(mine *)"], deny: ["WebFetch"] },
      });
      await reload();
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      const result = await configurer.uninstall({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      expect(await readPermissions()).toEqual({
        allow: ["Bash(npm test *)"],
        ask: ["Bash(mine *)"],
        deny: ["WebFetch"],
      });
      expect(await Bun.file(recordPath()).exists()).toBe(false);
    });

    test("installing again after an uninstall brings every rule back", async () => {
      await reload();
      const installed = await readPermissions();
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
      await configurer.uninstall({ shakaHome: testShakaHome });

      await reload();

      expect(await readPermissions()).toEqual(installed);
    });

    test("the rules are out of date before an install and current after it", async () => {
      await writeSettings({});
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
      const before = await configurer.checkInstallation({ shakaHome: testShakaHome });

      await reload();
      const after = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(before.permissions).toEqual({
        ok: false,
        issue: "permission rules are out of date; run `shaka reload`",
      });
      expect(after.permissions).toEqual({ ok: true });
    });

    test("the rules are not checked when the user manages permissions", async () => {
      await userManagesPermissions();
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(status.permissions).toBeUndefined();
    });

    test("a record Shaka cannot read is reported, not guessed around", async () => {
      await reload();
      await Bun.write(recordPath(), "{ not json");
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      const installed = await configurer.install({ shakaHome: testShakaHome });
      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(installed.ok).toBe(false);
      expect(status.permissions?.ok).toBe(false);
      expect(status.permissions?.issue).toContain("claude-permissions.json");
    });
  });

  describe("uninstall", () => {
    test("removes shaka hooks from all events", async () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
      await configurer.install({ shakaHome: testShakaHome });

      const result = await configurer.uninstall({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      const settings = await Bun.file(`${testClaudeHome}/settings.json`).json();
      const remaining = (settings.hooks?.SessionStart ?? []).filter(
        (h: { hooks?: Array<{ command?: string }> }) =>
          h.hooks?.some((hook) => hook.command?.includes("/system/hooks/")),
      );
      expect(remaining.length).toBe(0);
    });

    test("removes customization hooks during uninstall", async () => {
      await mkdir(`${testShakaHome}/customizations/hooks`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/customizations/hooks/custom.ts`,
        `export const TRIGGER = ["prompt.submit"] as const;`,
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
      await configurer.install({ shakaHome: testShakaHome });

      const result = await configurer.uninstall({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      const settings = await Bun.file(`${testClaudeHome}/settings.json`).json();
      const remaining = (settings.hooks?.UserPromptSubmit ?? []).filter(
        (h: { hooks?: Array<{ command?: string }> }) =>
          h.hooks?.some((hook) => hook.command?.includes("/customizations/hooks/")),
      );
      expect(remaining.length).toBe(0);
    });

    test("succeeds if settings.json does not exist", async () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      const result = await configurer.uninstall({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
    });
  });

  describe("checkInstallation", () => {
    test("returns all ok when fully installed", async () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
      await configurer.install({ shakaHome: testShakaHome });

      const result = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(result.hooks.ok).toBe(true);
      expect(result.agents.ok).toBe(true);
      expect(result.skills.ok).toBe(true);
      expect(result.installedSkills.ok).toBe(true);
    });

    test("returns hooks not ok when settings.json missing", async () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
      await rm(`${testClaudeHome}/settings.json`, { force: true });

      const result = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(result.hooks.ok).toBe(false);
      expect(result.hooks.issue).toBe("settings.json not found");
    });

    test("returns hooks not ok when no shaka hooks configured", async () => {
      await Bun.write(`${testClaudeHome}/settings.json`, JSON.stringify({ hooks: {} }));
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      const result = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(result.hooks.ok).toBe(false);
      expect(result.hooks.issue).toBe("No Shaka hooks configured");
    });

    test("detects wrong-target agents symlink", async () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
      await configurer.install({ shakaHome: testShakaHome });

      // Create a symlink pointing to wrong location
      const agentsDir = join(testClaudeHome, "agents");
      await removeLink(join(agentsDir, "shaka"));
      await mkdir(agentsDir, { recursive: true });
      await symlink(join(tmpdir(), "shaka-test-wrong-path"), join(agentsDir, "shaka"), "junction");

      const result = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(result.agents.ok).toBe(false);
      expect(result.agents.issue).toContain("wrong location");
    });
  });

  describe("standing instructions", () => {
    const rulesDir = () => join(testClaudeHome, "rules");

    beforeEach(async () => {
      await Bun.write(join(testShakaHome, "system/memory-protocol.md"), "PROTOCOL-MARKER");
      await Bun.write(
        join(testShakaHome, "user/standing-orders.md"),
        "# Standing orders\n\n- ORDER",
      );
    });

    test("install keeps them in Shaka's home, reached through one link in Claude's rules", async () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await configurer.install({ shakaHome: testShakaHome });

      expect(await readdir(rulesDir())).toEqual(["shaka"]);
      const rule = join(rulesDir(), "shaka", "shaka.md");
      const rules = await Bun.file(rule).text();
      expect(rules).toContain("PROTOCOL-MARKER");
      expect(rules).toContain("# Standing orders\n\n- ORDER");
      expect(await realpath(rule)).toStartWith(await realpath(testShakaHome));
    });

    test("the rule is current after install and stale once the standing orders change", async () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
      await configurer.install({ shakaHome: testShakaHome });
      expect(await configurer.instructionChannelStatus({ shakaHome: testShakaHome })).toBe(
        "current",
      );
      expect(
        (await configurer.checkInstallation({ shakaHome: testShakaHome })).instructions,
      ).toEqual({
        ok: true,
      });

      await Bun.write(join(testShakaHome, "user/standing-orders.md"), "# Standing orders\n\n- NEW");

      expect(await configurer.instructionChannelStatus({ shakaHome: testShakaHome })).toBe("stale");
      const { instructions } = await configurer.checkInstallation({ shakaHome: testShakaHome });
      expect(instructions?.ok).toBe(false);
      expect(instructions?.issue).toContain("shaka reload");
    });

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "a standing-orders file that can't be read is reported, and the other checks still run",
      async () => {
        const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
        await configurer.install({ shakaHome: testShakaHome });
        const standingOrders = join(testShakaHome, "user/standing-orders.md");
        await chmod(standingOrders, 0o000);

        const status = await configurer.checkInstallation({ shakaHome: testShakaHome });

        expect(status.instructions?.ok).toBe(false);
        expect(status.instructions?.issue).toContain(standingOrders);
        expect(status.agents.ok).toBe(true);
      },
    );

    test("uninstall removes the link and Shaka's rendered rule", async () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
      await configurer.install({ shakaHome: testShakaHome });

      await configurer.uninstall({ shakaHome: testShakaHome });

      expect(await readdir(rulesDir())).toEqual([]);
      expect(await readdir(join(testShakaHome, "memory"))).not.toContain("claude-rules");
      expect(await configurer.instructionChannelStatus({ shakaHome: testShakaHome })).toBe(
        "absent",
      );
    });

    test("a link to anywhere but Shaka's rendered rule is stale", async () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
      await configurer.install({ shakaHome: testShakaHome });
      const elsewhere = join(testShakaHome, "elsewhere");
      await mkdir(elsewhere, { recursive: true });
      await removeLink(join(rulesDir(), "shaka"));
      await symlink(elsewhere, join(rulesDir(), "shaka"), "junction");

      expect(await configurer.instructionChannelStatus({ shakaHome: testShakaHome })).toBe("stale");

      await configurer.install({ shakaHome: testShakaHome });
      expect(await configurer.instructionChannelStatus({ shakaHome: testShakaHome })).toBe(
        "current",
      );
    });

    test("a directory of the user's in the link's place is kept and reported as blocking it", async () => {
      const own = join(rulesDir(), "shaka", "own.md");
      await Bun.write(own, "OWN-RULE");
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await configurer.install({ shakaHome: testShakaHome });

      expect(await Bun.file(own).text()).toBe("OWN-RULE");
      expect(await configurer.instructionChannelStatus({ shakaHome: testShakaHome })).toBe(
        "blocked",
      );
      const { instructions } = await configurer.checkInstallation({ shakaHome: testShakaHome });
      expect(instructions?.ok).toBe(false);
      expect(instructions?.issue).toContain("move it aside");
    });
  });

  describe("commands", () => {
    /** Helper: install + orchestrate commands (the real flow) */
    async function installWithCommands(configurer: ClaudeProviderConfigurer) {
      await configurer.install({ shakaHome: testShakaHome });
      await installCommandsForProviders(testShakaHome, [configurer]);
    }

    test("installs discovered commands as skills", async () => {
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/commit.md`,
        "---\ndescription: Create a commit\n---\nAnalyze staged changes.\n\n$ARGUMENTS",
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await installWithCommands(configurer);

      const skillFile = Bun.file(`${testClaudeHome}/skills/commit/SKILL.md`);
      expect(await skillFile.exists()).toBe(true);
      const content = await skillFile.text();
      expect(content).toContain("description: Create a commit");
      expect(content).toContain("user-invocable: true");
    });

    test("writes manifest after installing commands", async () => {
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/commit.md`,
        "---\ndescription: Create a commit\n---\nBody",
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await installWithCommands(configurer);

      const manifest = await Bun.file(`${testShakaHome}/commands-manifest.json`).json();
      expect(manifest.global).toContain("commit");
    });

    test("cleans previous commands on reinstall", async () => {
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/old-cmd.md`,
        "---\ndescription: Old command\n---\nBody",
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      // Install old command
      await installWithCommands(configurer);
      expect(await Bun.file(`${testClaudeHome}/skills/old-cmd/SKILL.md`).exists()).toBe(true);

      // Remove old, add new
      await rm(`${testShakaHome}/system/commands/old-cmd.md`);
      await Bun.write(
        `${testShakaHome}/system/commands/new-cmd.md`,
        "---\ndescription: New command\n---\nBody",
      );

      await installWithCommands(configurer);

      expect(await Bun.file(`${testClaudeHome}/skills/old-cmd/SKILL.md`).exists()).toBe(false);
      expect(await Bun.file(`${testClaudeHome}/skills/new-cmd/SKILL.md`).exists()).toBe(true);
    });

    test("does not treat skipped pre-existing skills as Shaka-managed", async () => {
      await mkdir(`${testClaudeHome}/skills/commit`, { recursive: true });
      await Bun.write(`${testClaudeHome}/skills/commit/SKILL.md`, "pre-existing");

      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/commit.md`,
        "---\ndescription: Create a commit\n---\nBody",
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await installWithCommands(configurer);
      await installWithCommands(configurer);

      const content = await Bun.file(`${testClaudeHome}/skills/commit/SKILL.md`).text();
      expect(content).toBe("pre-existing");

      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });
      expect(status.commands.ok).toBe(false);
      expect(status.commands.issue).toContain("run shaka reload");

      await configurer.uninstall({ shakaHome: testShakaHome });
      expect(await Bun.file(`${testClaudeHome}/skills/commit/SKILL.md`).text()).toBe(
        "pre-existing",
      );
    });

    test("does not treat user skills that mention the marker as Shaka-managed", async () => {
      const userContent =
        "# User skill\n\nThis example mentions <!-- Generated by Shaka - do not edit manually -->.";
      await mkdir(`${testClaudeHome}/skills/commit`, { recursive: true });
      await Bun.write(`${testClaudeHome}/skills/commit/SKILL.md`, userContent);

      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/commit.md`,
        "---\ndescription: Create a commit\n---\nBody",
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await installWithCommands(configurer);
      expect(await Bun.file(`${testClaudeHome}/skills/commit/SKILL.md`).text()).toBe(userContent);

      await configurer.uninstall({ shakaHome: testShakaHome });
      expect(await Bun.file(`${testClaudeHome}/skills/commit/SKILL.md`).text()).toBe(userContent);
    });

    test("uninstall removes skills but leaves manifest for orchestrator", async () => {
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/commit.md`,
        "---\ndescription: Create a commit\n---\nBody",
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await installWithCommands(configurer);
      expect(await Bun.file(`${testClaudeHome}/skills/commit/SKILL.md`).exists()).toBe(true);

      await configurer.uninstall({ shakaHome: testShakaHome });

      expect(await Bun.file(`${testClaudeHome}/skills/commit/SKILL.md`).exists()).toBe(false);
      expect(await Bun.file(`${testShakaHome}/commands-manifest.json`).exists()).toBe(true);
    });

    test("checkInstallation reports commands ok when installed", async () => {
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/commit.md`,
        "---\ndescription: Create a commit\n---\nBody",
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await installWithCommands(configurer);
      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(status.commands.ok).toBe(true);
    });

    test("checkInstallation reports commands ok when no commands exist", async () => {
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await configurer.install({ shakaHome: testShakaHome });
      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(status.commands.ok).toBe(true);
    });

    test("installs scoped command to cwd project directory", async () => {
      const projectDir = join(testClaudeHome, "project");
      await mkdir(projectDir, { recursive: true });
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/deploy.md`,
        `---\ndescription: Deploy\ncwd: ${projectDir}\n---\nDeploy body`,
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await installWithCommands(configurer);

      const skillFile = Bun.file(join(projectDir, ".claude", "skills", "deploy", "SKILL.md"));
      expect(await skillFile.exists()).toBe(true);
      const content = await skillFile.text();
      expect(content).toContain("description: Deploy");
    });

    test("checkInstallation reports missing scoped command files", async () => {
      const projectDir = join(testClaudeHome, "project");
      const commandPath = join(projectDir, ".claude", "skills", "deploy", "SKILL.md");
      await mkdir(projectDir, { recursive: true });
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/deploy.md`,
        `---\ndescription: Deploy\ncwd: ${projectDir}\n---\nDeploy body`,
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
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
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });
      await installWithCommands(configurer);
      await rm(commandPath, { force: true });

      const status = await configurer.checkInstallation({ shakaHome: testShakaHome });

      expect(status.commands.ok).toBe(false);
      expect(status.commands.issue).toContain("run shaka reload");
    });

    test("scoped command recorded in manifest", async () => {
      const projectDir = join(testClaudeHome, "project");
      await mkdir(projectDir, { recursive: true });
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/deploy.md`,
        `---\ndescription: Deploy\ncwd: ${projectDir}\n---\nBody`,
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await installWithCommands(configurer);

      const manifest = await Bun.file(`${testShakaHome}/commands-manifest.json`).json();
      expect(manifest.scoped[projectDir]).toContain("deploy");
    });

    test("skips scoped command when cwd does not exist", async () => {
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/deploy.md`,
        "---\ndescription: Deploy\ncwd: /nonexistent/path/project\n---\nBody",
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await installWithCommands(configurer);

      const manifest = await Bun.file(`${testShakaHome}/commands-manifest.json`).json();
      // Manifest includes the scoped entry (deterministic from discovery),
      // but the actual file wasn't installed (directory doesn't exist)
      expect(manifest.scoped["/nonexistent/path/project"]).toContain("deploy");
    });

    test("uninstall cleans scoped commands", async () => {
      const projectDir = join(testClaudeHome, "project");
      await mkdir(projectDir, { recursive: true });
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/deploy.md`,
        `---\ndescription: Deploy\ncwd: ${projectDir}\n---\nBody`,
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await installWithCommands(configurer);
      expect(
        await Bun.file(join(projectDir, ".claude", "skills", "deploy", "SKILL.md")).exists(),
      ).toBe(true);

      await configurer.uninstall({ shakaHome: testShakaHome });

      expect(
        await Bun.file(join(projectDir, ".claude", "skills", "deploy", "SKILL.md")).exists(),
      ).toBe(false);
    });

    test("applies provider overrides during compilation", async () => {
      await mkdir(`${testShakaHome}/system/commands`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/system/commands/test-cmd.md`,
        "---\ndescription: Test\nmodel: sonnet\nproviders:\n  claude:\n    model: opus\n---\nBody",
      );
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await installWithCommands(configurer);

      const content = await Bun.file(`${testClaudeHome}/skills/test-cmd/SKILL.md`).text();
      expect(content).toContain("model: opus");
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
      const configurer = new ClaudeProviderConfigurer({ claudeHome: testClaudeHome });

      await installWithCommands(configurer);

      const content = await Bun.file(`${testClaudeHome}/skills/commit/SKILL.md`).text();
      expect(content).toContain("description: Custom commit");
      expect(content).toContain("Custom body");
      expect(content).not.toContain("System body");
    });
  });

  describe("registerMcpServer", () => {
    test("calls claude mcp add with correct arguments", async () => {
      const calls: string[][] = [];
      const mockRunCommand = async (args: string[]) => {
        calls.push(args);
        return { exitCode: 0, stderr: "" };
      };
      const configurer = new ClaudeProviderConfigurer({
        claudeHome: testClaudeHome,
        runCommand: mockRunCommand,
      });

      const result = await configurer.registerMcpServer({ shakaHome: testShakaHome });

      expect(result.ok).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual([
        "claude",
        "mcp",
        "add",
        "shaka",
        "-s",
        "user",
        "--env",
        `SHAKA_HOME=${testShakaHome}`,
        "--",
        "shaka",
        "mcp",
        "serve",
      ]);
    });

    test("succeeds when the server is already registered", async () => {
      const configurer = new ClaudeProviderConfigurer({
        claudeHome: testClaudeHome,
        runCommand: async () => ({
          exitCode: 1,
          stderr: "MCP server shaka already exists in user config",
        }),
      });

      expect((await configurer.registerMcpServer({ shakaHome: testShakaHome })).ok).toBe(true);
    });

    test.each([
      "command not found",
      'MCP server "shaka" may not have been saved: /dir already exists here/.claude.json could not be read',
      "MCP server shaka already exists in project config",
    ])("reports a failed registration: %s", async (stderr) => {
      const mockRunCommand = async () => ({
        exitCode: 1,
        stderr,
      });
      const configurer = new ClaudeProviderConfigurer({
        claudeHome: testClaudeHome,
        runCommand: mockRunCommand,
      });

      const result = await configurer.registerMcpServer({ shakaHome: testShakaHome });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain("claude mcp add failed");
        expect(result.error.message).toContain(stderr);
      }
    });
  });

  describe("unregisterMcpServer", () => {
    test("calls claude mcp remove with correct arguments", async () => {
      const calls: string[][] = [];
      const mockRunCommand = async (args: string[]) => {
        calls.push(args);
        return { exitCode: 0, stderr: "" };
      };
      const configurer = new ClaudeProviderConfigurer({
        claudeHome: testClaudeHome,
        runCommand: mockRunCommand,
      });

      const result = await configurer.unregisterMcpServer();

      expect(result.ok).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual(["claude", "mcp", "remove", "shaka", "-s", "user"]);
    });

    test.each(["Server shaka not found", 'No MCP server named "shaka" in user scope\n'])(
      "accepts a missing registration: %s",
      async (stderr) => {
        const configurer = new ClaudeProviderConfigurer({
          claudeHome: testClaudeHome,
          runCommand: async () => ({ exitCode: 1, stderr }),
        });

        expect((await configurer.unregisterMcpServer()).ok).toBe(true);
      },
    );

    test("reports a missing command during removal", async () => {
      const configurer = new ClaudeProviderConfigurer({
        claudeHome: testClaudeHome,
        runCommand: async () => ({ exitCode: 1, stderr: "command not found" }),
      });

      expect((await configurer.unregisterMcpServer()).ok).toBe(false);
    });
  });
});

describe("Hook Discovery (shared)", () => {
  const testShakaHome = join(tmpdir(), "shaka-test-discovery");

  beforeEach(async () => {
    await rm(testShakaHome, { recursive: true, force: true });
    await mkdir(`${testShakaHome}/system/hooks`, { recursive: true });

    // Use Shaka canonical names
    await Bun.write(
      `${testShakaHome}/system/hooks/session-start.ts`,
      `export const TRIGGER = ["session.start"] as const;
console.log("test");
`,
    );
  });

  afterEach(async () => {
    await rm(testShakaHome, { recursive: true, force: true });
  });

  describe("HOOK_EVENTS", () => {
    test("includes session.end", () => {
      expect(HOOK_EVENTS).toContain("session.end");
    });
  });

  describe("SHAKA_TO_CLAUDE_EVENT", () => {
    test("maps session.end to SessionEnd", () => {
      expect(SHAKA_TO_CLAUDE_EVENT["session.end"]).toBe("SessionEnd");
    });
  });

  describe("parseHookTrigger", () => {
    const hooksDir = () => join(testShakaHome, "system", "hooks");

    test("extracts triggers from exported array", async () => {
      const result = await parseHookTrigger(join(hooksDir(), "session-start.ts"));
      expect(result.events).toEqual(["session.start"]);
      expect(result.matchers).toBeUndefined();
    });

    test("extracts multiple triggers", async () => {
      await Bun.write(
        join(hooksDir(), "multi-trigger.ts"),
        `export const TRIGGER = ["session.start", "prompt.submit"] as const;`,
      );
      const result = await parseHookTrigger(join(hooksDir(), "multi-trigger.ts"));
      expect(result.events).toEqual(["session.start", "prompt.submit"]);
    });

    test("extracts matchers when present", async () => {
      await Bun.write(
        join(hooksDir(), "with-matchers.ts"),
        `export const TRIGGER = ["tool.before"] as const;
export const MATCHER = ["Bash", "Edit"] as const;`,
      );
      const result = await parseHookTrigger(join(hooksDir(), "with-matchers.ts"));
      expect(result.events).toEqual(["tool.before"]);
      expect(result.matchers).toEqual(["Bash", "Edit"]);
    });

    test("returns empty events for file without TRIGGER export", async () => {
      await Bun.write(join(hooksDir(), "no-trigger.ts"), "console.log('no trigger');");
      const result = await parseHookTrigger(join(hooksDir(), "no-trigger.ts"));
      expect(result.events).toEqual([]);
    });

    test("filters out invalid TRIGGER values", async () => {
      await Bun.write(
        join(hooksDir(), "invalid-trigger.ts"),
        `export const TRIGGER = ["InvalidEvent", "session.start"] as const;`,
      );
      const result = await parseHookTrigger(join(hooksDir(), "invalid-trigger.ts"));
      expect(result.events).toEqual(["session.start"]);
    });

    test("returns empty events for non-array TRIGGER", async () => {
      await Bun.write(
        join(hooksDir(), "string-trigger.ts"),
        `export const TRIGGER = "session.start" as const;`,
      );
      const result = await parseHookTrigger(join(hooksDir(), "string-trigger.ts"));
      expect(result.events).toEqual([]);
    });

    test("throws for a non-existent file", async () => {
      expect(parseHookTrigger(join(hooksDir(), "nonexistent.ts"))).rejects.toThrow(
        "nonexistent.ts",
      );
    });

    test("throws when the hook file fails to import, naming file and cause", async () => {
      await Bun.write(
        join(hooksDir(), "broken.ts"),
        `import "this-module-does-not-exist";
export const TRIGGER = ["session.start"] as const;`,
      );

      expect(parseHookTrigger(join(hooksDir(), "broken.ts"))).rejects.toThrow(/broken\.ts/);
      expect(parseHookTrigger(join(hooksDir(), "broken.ts"))).rejects.toThrow(
        /this-module-does-not-exist/,
      );
    });
  });

  describe("discoverHooks", () => {
    test("discovers hooks with TRIGGER export", async () => {
      const hooks = await discoverHooks(`${testShakaHome}/system/hooks`);
      expect(hooks).toHaveLength(1);
      expect(hooks[0]?.event).toBe("session.start");
      expect(hooks[0]?.filename).toBe("session-start.ts");
    });

    test("ignores files without TRIGGER export", async () => {
      await Bun.write(`${testShakaHome}/system/hooks/no-trigger.ts`, "console.log('no trigger');");
      const hooks = await discoverHooks(`${testShakaHome}/system/hooks`);
      expect(hooks).toHaveLength(1);
    });

    test("discovers multiple hooks", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/format-reminder.ts`,
        `export const TRIGGER = ["prompt.submit"] as const;
console.log("format");
`,
      );
      const hooks = await discoverHooks(`${testShakaHome}/system/hooks`);
      expect(hooks).toHaveLength(2);
      expect(hooks.map((h) => h.event).sort()).toEqual(["prompt.submit", "session.start"]);
    });

    test("returns empty array for non-existent directory", async () => {
      const hooks = await discoverHooks("/nonexistent/path");
      expect(hooks).toEqual([]);
    });

    test("propagates a broken hook file instead of silently skipping it", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/broken.ts`,
        `import "this-module-does-not-exist";
export const TRIGGER = ["prompt.submit"] as const;`,
      );

      expect(discoverHooks(`${testShakaHome}/system/hooks`)).rejects.toThrow(/broken\.ts/);
    });

    test("creates multiple entries for hook with multiple triggers", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/multi-event.ts`,
        `export const TRIGGER = ["session.start", "prompt.submit"] as const;
console.log("multi");
`,
      );
      const hooks = await discoverHooks(`${testShakaHome}/system/hooks`);
      const multiEventHooks = hooks.filter((h) => h.filename === "multi-event.ts");
      expect(multiEventHooks).toHaveLength(2);
      expect(multiEventHooks.map((h) => h.event).sort()).toEqual([
        "prompt.submit",
        "session.start",
      ]);
    });

    test("discovers hooks with matchers", async () => {
      await Bun.write(
        `${testShakaHome}/system/hooks/tool-gate.ts`,
        `export const TRIGGER = ["tool.before"] as const;
export const MATCHER = ["Bash", "Edit", "Write"] as const;
console.log("security");
`,
      );
      const hooks = await discoverHooks(`${testShakaHome}/system/hooks`);
      const gateHooks = hooks.filter((h) => h.filename === "tool-gate.ts");
      expect(gateHooks).toHaveLength(1);
      expect(gateHooks[0]?.event).toBe("tool.before");
      expect(gateHooks[0]?.matchers).toEqual(["Bash", "Edit", "Write"]);
    });
  });

  describe("discoverAllHooks", () => {
    test("discovers hooks from system/hooks/", async () => {
      const hooks = await discoverAllHooks(testShakaHome);
      expect(hooks).toHaveLength(1);
      expect(hooks[0]?.event).toBe("session.start");
    });

    test("discovers hooks from customizations/hooks/", async () => {
      await mkdir(`${testShakaHome}/customizations/hooks`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/customizations/hooks/custom-hook.ts`,
        `export const TRIGGER = ["prompt.submit"] as const;`,
      );

      const hooks = await discoverAllHooks(testShakaHome);
      expect(hooks).toHaveLength(2);
      expect(hooks.map((h) => h.event).sort()).toEqual(["prompt.submit", "session.start"]);
    });

    test("appends hooks with unique filenames from customizations/", async () => {
      await mkdir(`${testShakaHome}/customizations/hooks`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/customizations/hooks/extra.ts`,
        `export const TRIGGER = ["session.start"] as const;`,
      );

      const hooks = await discoverAllHooks(testShakaHome);
      const sessionStartHooks = hooks.filter((h) => h.event === "session.start");
      expect(sessionStartHooks).toHaveLength(2);
    });

    test("customization hook overrides system hook with same filename", async () => {
      await mkdir(`${testShakaHome}/customizations/hooks`, { recursive: true });
      await Bun.write(
        `${testShakaHome}/customizations/hooks/session-start.ts`,
        `export const TRIGGER = ["prompt.submit"] as const;`,
      );

      const hooks = await discoverAllHooks(testShakaHome);
      // System session-start.ts (session.start) replaced by custom (prompt.submit)
      expect(hooks).toHaveLength(1);
      expect(hooks[0]?.event).toBe("prompt.submit");
      expect(hooks[0]?.path).toContain(join("customizations", "hooks"));
    });

    test("works when customizations/hooks/ does not exist", async () => {
      const hooks = await discoverAllHooks(testShakaHome);
      // Should still find system hooks without error
      expect(hooks).toHaveLength(1);
    });

    test("refuses an empty hook set when hook files exist", async () => {
      await rm(`${testShakaHome}/system/hooks/session-start.ts`);
      await Bun.write(`${testShakaHome}/system/hooks/no-trigger.ts`, "console.log('helper');");

      expect(discoverAllHooks(testShakaHome)).rejects.toThrow(/no hooks/i);
    });

    test("works when system/hooks/ does not exist", async () => {
      const emptyHome = join(tmpdir(), "shaka-test-empty-home");
      await rm(emptyHome, { recursive: true, force: true });
      await mkdir(emptyHome, { recursive: true });

      const hooks = await discoverAllHooks(emptyHome);
      expect(hooks).toEqual([]);

      await rm(emptyHome, { recursive: true, force: true });
    });
  });
});
