import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { lstat, mkdir, readlink, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Result } from "../../../src/domain/result";
import { ok } from "../../../src/domain/result";
import { resolveFromModule } from "../../../src/platform/paths";
import { getProviderNames } from "../../../src/providers/registry";
import { InitService, renderUserTemplate } from "../../../src/services/init-service";

describe("InitService", () => {
  const testHome = join(tmpdir(), "shaka-test-init");
  const defaultsPath = resolveFromModule(import.meta.url, "../../../defaults");

  // Mock bun link — always succeeds, never runs real bun link
  const mockBunLink = async (_cwd: string, _args: string[]): Promise<Result<void, Error>> =>
    ok(undefined);

  function createService(overrides: Record<string, unknown> = {}) {
    return new InitService({
      shakaHome: testHome,
      defaultsPath,
      detectProviders: async () => ({ claude: true, opencode: false, codex: false, pi: false }),
      runBunLink: mockBunLink,
      ...overrides,
    });
  }

  beforeEach(async () => {
    await rm(testHome, { recursive: true, force: true });
  });

  afterEach(async () => {
    await rm(testHome, { recursive: true, force: true });
  });

  describe("createDirectories", () => {
    test("creates user-owned directories (not system/)", async () => {
      const service = createService();

      const result = await service.createDirectories();

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value).toContain(testHome);
        expect(result.value).toContain(join(testHome, "user"));
        expect(result.value).toContain(join(testHome, "memory"));
        expect(result.value).toContain(join(testHome, "customizations"));
        // system/ is NOT created here — it's a symlink
        expect(result.value).not.toContain(join(testHome, "system"));
        expect(result.value).not.toContain(join(testHome, "system", "hooks"));
      }
    });

    test("is idempotent", async () => {
      const service = createService();

      const result1 = await service.createDirectories();
      const result2 = await service.createDirectories();

      expect(result1.ok).toBe(true);
      expect(result2.ok).toBe(true);
    });
  });

  describe("linkSystem", () => {
    test("creates symlink to defaults/system", async () => {
      const service = createService();
      await service.createDirectories();

      const result = await service.linkSystem();

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.length).toBe(1);
        expect(result.value[0]).toContain("→");
      }

      // Verify it's actually a symlink
      const stats = await lstat(join(testHome, "system"));
      expect(stats.isSymbolicLink()).toBe(true);

      // Verify target is correct
      const target = await readlink(join(testHome, "system"));
      expect(target).toBe(join(defaultsPath, "system"));
    });

    test("is idempotent — correct symlink is no-op", async () => {
      const service = createService();
      await service.createDirectories();

      await service.linkSystem();
      const result = await service.linkSystem();

      expect(result.ok).toBe(true);
      if (result.ok) {
        // No symlinks created on second run
        expect(result.value.length).toBe(0);
      }
    });

    test("keeps the previous hooks available when the replacement link cannot be created", async () => {
      const service = createService();
      await service.createDirectories();
      const previous = join(testHome, "previous");
      await Bun.write(join(previous, "hooks", "session-start.ts"), "old hook");
      await symlink(previous, join(testHome, "system"), "junction");
      const before = await fs.readdir(testHome);
      const create = spyOn(fs, "symlink").mockRejectedValue(new Error("link creation denied"));
      try {
        const result = await service.linkSystem();
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.message).toContain("link creation denied");
        expect(await Bun.file(join(testHome, "system", "hooks", "session-start.ts")).text()).toBe(
          "old hook",
        );
        expect(await fs.readdir(testHome)).toEqual(before);
      } finally {
        create.mockRestore();
      }
    });

    test("keeps the working system link when the new checkout lacks defaults/system", async () => {
      const service = createService({ defaultsPath: join(testHome, "missing") });
      await service.createDirectories();
      const path = join(testHome, "system");
      const previous = join(defaultsPath, "system");
      await symlink(previous, path, "junction");
      const before = await fs.readdir(testHome);

      expect((await service.linkSystem()).ok).toBe(false);
      expect(await readlink(path)).toBe(previous);
      expect(await fs.readdir(testHome)).toEqual(before);
    });

    test("replaces symlink with wrong target", async () => {
      const service = createService();
      await service.createDirectories();

      // Create symlink to wrong target (use platform-appropriate path)
      await symlink(
        join(tmpdir(), "shaka-test-wrong-target"),
        join(testHome, "system"),
        "junction",
      );

      const result = await service.linkSystem();

      expect(result.ok).toBe(true);
      const target = await readlink(join(testHome, "system"));
      expect(target).toBe(join(defaultsPath, "system"));
    });

    test.skipIf(process.platform === "win32")(
      "replaces a relative link, even one that names defaults/system from the working directory",
      async () => {
        const service = createService();
        await service.createDirectories();
        await symlink("system", join(testHome, "system"));

        const cwd = process.cwd();
        process.chdir(defaultsPath);
        try {
          await service.linkSystem();
        } finally {
          process.chdir(cwd);
        }

        expect(await readlink(join(testHome, "system"))).toBe(join(defaultsPath, "system"));
      },
    );

    test("errors if system/ is a real directory", async () => {
      const service = createService();
      await service.createDirectories();

      // Create real directory
      await mkdir(join(testHome, "system"), { recursive: true });

      const result = await service.linkSystem();

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain("exists as a real directory");
      }
    });
  });

  describe("copyUserTemplates", () => {
    test("fails when the shipped templates cannot be read", async () => {
      const service = new InitService({
        shakaHome: testHome,
        defaultsPath: join(testHome, "no-defaults"),
      });

      expect((await service.copyUserTemplates()).ok).toBe(false);
    });

    test("copies all user templates on fresh install", async () => {
      const service = createService();
      await service.createDirectories();

      const result = await service.copyUserTemplates();

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.length).toBeGreaterThan(0);
        // Should include the default user templates (rendered from .eta)
        expect(result.value.some((f) => f.endsWith("user.md"))).toBe(true);
        expect(result.value.some((f) => f.endsWith("assistant.md"))).toBe(true);
      }
    });

    test("renders .eta templates with default names when no personalization", async () => {
      const service = createService();
      await service.createDirectories();

      await service.copyUserTemplates();

      const userContent = await Bun.file(join(testHome, "user", "user.md")).text();
      expect(userContent.split("\n")).toContain("- **Name:** Chief");
      expect(userContent).not.toContain("<%=");

      const assistantContent = await Bun.file(join(testHome, "user", "assistant.md")).text();
      expect(assistantContent.split("\n")).toContain("- **Name:** Shaka");
      expect(assistantContent).not.toContain("<%=");
    });

    test("renders .eta templates with personalized names", async () => {
      const service = createService();
      await service.createDirectories();

      await service.copyUserTemplates({
        principalName: "Master Bruce",
        assistantName: "Alfred",
      });

      const userContent = await Bun.file(join(testHome, "user", "user.md")).text();
      expect(userContent.split("\n")).toContain("- **Name:** Master Bruce");

      const assistantContent = await Bun.file(join(testHome, "user", "assistant.md")).text();
      expect(assistantContent.split("\n")).toContain("- **Name:** Alfred");
      // Verify name substitution in examples too
      expect(assistantContent).toContain("Alfred found the issue");
      expect(assistantContent).toContain("When speaking to Master Bruce");
    });

    test("writes .md output files not .eta files", async () => {
      const service = createService();
      await service.createDirectories();

      await service.copyUserTemplates();

      // Output should be .md, not .eta
      expect(await Bun.file(join(testHome, "user", "user.md")).exists()).toBe(true);
      expect(await Bun.file(join(testHome, "user", "assistant.md")).exists()).toBe(true);
      expect(await Bun.file(join(testHome, "user", "user.md.eta")).exists()).toBe(false);
      expect(await Bun.file(join(testHome, "user", "assistant.md.eta")).exists()).toBe(false);
    });

    test("does not overwrite existing user files", async () => {
      const service = createService();
      await service.createDirectories();

      // Create an existing user file
      const customContent = "# My custom about me";
      await Bun.write(join(testHome, "user", "user.md"), customContent);

      const result = await service.copyUserTemplates();

      expect(result.ok).toBe(true);
      if (result.ok) {
        // user.md should NOT be in the list of created files
        expect(result.value.some((f) => f.endsWith("user.md"))).toBe(false);
        // But other templates should be copied
        expect(result.value.some((f) => f.endsWith("assistant.md"))).toBe(true);
      }

      // Verify existing file was NOT overwritten
      const content = await Bun.file(join(testHome, "user", "user.md")).text();
      expect(content).toBe(customContent);
    });

    test("explains the hard-link requirement without leaving a partial template", async () => {
      const service = createService();
      await service.createDirectories();
      const userDir = join(testHome, "user");
      const link = spyOn(fs, "link").mockRejectedValue(
        Object.assign(new Error("operation not supported"), { code: "ENOTSUP", syscall: "link" }),
      );
      try {
        const result = await service.copyUserTemplates();
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.message).toContain(userDir);
          expect(result.error.message).toContain("hard links");
          expect(result.error.message).toContain("operation not supported");
        }
        expect(await fs.readdir(userDir)).toEqual([]);
      } finally {
        link.mockRestore();
      }
    });

    test("does not overwrite a user file that appears during the copy", async () => {
      const service = createService();
      await service.createDirectories();
      const assistant = join(testHome, "user", "assistant.md");

      // The names are read while a template is rendered, after Shaka saw that the file is missing.
      const result = await service.copyUserTemplates({
        principalName: "Javier",
        get assistantName() {
          if (!existsSync(assistant)) writeFileSync(assistant, "mine");
          return "Shaka";
        },
      });

      expect(await Bun.file(assistant).text()).toBe("mine");
      expect(result.ok && result.value.includes(assistant)).toBe(false);
    });

    test.skipIf(process.platform === "win32")(
      "leaves a user's link alone while the file it leads to is missing",
      async () => {
        const service = createService();
        await service.createDirectories();
        const missions = join(testHome, "user", "missions.md");
        const unmounted = join(testHome, "not-mounted", "missions.md");
        await symlink(unmounted, missions);

        const result = await service.copyUserTemplates();

        expect(await readlink(missions)).toBe(unmounted);
        expect(result.ok && result.value.map((file) => basename(file))).toEqual(
          expect.arrayContaining(["goals.md", "standing-orders.md", "user.md"]),
        );
        expect(result.ok && result.value.includes(missions)).toBe(false);
      },
    );

    test.skipIf(process.platform === "win32")(
      "writes a file again when the last attempt was cut short",
      async () => {
        const service = createService();
        await service.createDirectories();
        const copy = `
          import { InitService } from ${JSON.stringify(join(import.meta.dir, "../../../src/services/init-service"))};
          const service = new InitService(${JSON.stringify({ shakaHome: testHome, defaultsPath })});
          process.exit((await service.copyUserTemplates()).ok ? 0 : 1);
        `;
        // assistant.md is larger than the 1024 bytes this shell lets a file have.
        const cutShort = Bun.spawn([
          "sh",
          "-c",
          'ulimit -f 2; exec "$0" -e "$1"',
          process.execPath,
          copy,
        ]);
        expect(await cutShort.exited).not.toBe(0);

        expect((await service.copyUserTemplates()).ok).toBe(true);

        const assistant = await Bun.file(join(testHome, "user", "assistant.md")).text();
        const template = await Bun.file(join(defaultsPath, "user", "assistant.md.eta")).text();
        expect(assistant).toBe(renderUserTemplate(template));
      },
    );

    test("copies new templates added in future versions", async () => {
      const service = createService();
      await service.createDirectories();

      // Simulate existing installation with some user files
      await Bun.write(join(testHome, "user", "user.md"), "existing");
      await Bun.write(join(testHome, "user", "goals.md"), "existing");

      const result = await service.copyUserTemplates();

      expect(result.ok).toBe(true);
      if (result.ok) {
        // Only files that didn't exist should be copied
        expect(result.value.some((f) => f.endsWith("user.md"))).toBe(false);
        expect(result.value.some((f) => f.endsWith("goals.md"))).toBe(false);
        // New templates should be copied
        expect(result.value.some((f) => f.endsWith("assistant.md"))).toBe(true);
        expect(result.value.some((f) => f.endsWith("tech-stack.md"))).toBe(true);
      }
    });
  });

  describe("copyDefaultConfig", () => {
    test("creates config.json if not exists", async () => {
      const service = createService();
      await service.createDirectories();

      const result = await service.copyDefaultConfig();

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value).toContain(join(testHome, "config.json"));
      }

      const content = await Bun.file(join(testHome, "config.json")).json();
      expect(content.version).toBe("0.18.2");
    });

    test("creates config.json with personalized names", async () => {
      const service = createService();
      await service.createDirectories();

      const result = await service.copyDefaultConfig({
        principalName: "Master Bruce",
        assistantName: "Alfred",
      });

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value).toContain(join(testHome, "config.json"));
      }

      const content = await Bun.file(join(testHome, "config.json")).json();
      expect(content.principal.name).toBe("Master Bruce");
      expect(content.assistant.name).toBe("Alfred");
    });

    test("does not overwrite existing config.json", async () => {
      const service = createService();
      await service.createDirectories();

      const existingContent = '{"version": "custom"}';
      await Bun.write(join(testHome, "config.json"), existingContent);

      const result = await service.copyDefaultConfig();

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value).not.toContain(join(testHome, "config.json"));
      }

      const content = await Bun.file(join(testHome, "config.json")).text();
      expect(content).toBe(existingContent);
    });

    test("updates names in existing config.json when personalization provided", async () => {
      const service = createService();
      await service.createDirectories();

      await Bun.write(
        join(testHome, "config.json"),
        '{"version":"0.1.0","principal":{"name":"Old"},"assistant":{"name":"Old"}}',
      );

      const result = await service.copyDefaultConfig({
        principalName: "New",
        assistantName: "New",
      });

      expect(result.ok).toBe(true);
      if (result.ok) {
        // Not listed as created (file already existed)
        expect(result.value).not.toContain(join(testHome, "config.json"));
      }

      const content = await Bun.file(join(testHome, "config.json")).json();
      expect(content.principal.name).toBe("New");
      expect(content.assistant.name).toBe("New");
    });
  });

  describe("linkLibrary", () => {
    test("reuses a link to this checkout without writing to Bun's global registry", async () => {
      const repoRoot = join(testHome, "checkout");
      const modules = join(testHome, "node_modules");
      await mkdir(repoRoot, { recursive: true });
      await mkdir(modules);
      // Bun can create a relative link on Unix and a junction on Windows.
      const target = process.platform === "win32" ? repoRoot : "../checkout";
      await symlink(target, join(modules, "shaka"), "junction");
      const runBunLink = mock(mockBunLink);
      const service = createService({ repoRoot, runBunLink });

      expect((await service.linkLibrary()).ok).toBe(true);
      expect(runBunLink).not.toHaveBeenCalled();
    });

    test.each(["missing", "wrong", "dangling"])(
      "registers the checkout and links the library when the link is %s",
      async (state) => {
        const repoRoot = resolveFromModule(import.meta.url, "../../..");
        if (state !== "missing") {
          const modules = join(testHome, "node_modules");
          await mkdir(modules, { recursive: true });
          const target = state === "wrong" ? defaultsPath : join(testHome, "gone");
          await symlink(target, join(modules, "shaka"), "junction");
        }
        const runBunLink = mock(mockBunLink);
        const service = createService({ repoRoot, runBunLink });

        expect((await service.linkLibrary()).ok).toBe(true);
        expect(runBunLink.mock.calls).toEqual([
          [repoRoot, []],
          [testHome, ["shaka"]],
        ]);
      },
    );
  });

  describe("init", () => {
    test("stops if config.json disappears before it can save the provider selection", async () => {
      const service = createService();
      const setUpHome = service.setUpHome.bind(service);
      spyOn(service, "setUpHome").mockImplementation(async () => {
        const home = await setUpHome();
        await rm(join(testHome, "config.json"));
        return home;
      });

      const result = await service.init({ providers: ["claude"] });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.message).toContain("Failed to update config providers");
    });

    test("returns error when no providers detected", async () => {
      const service = createService({
        detectProviders: async () => ({ claude: false, opencode: false, codex: false, pi: false }),
      });

      const result = await service.init();

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain("No AI providers detected");
      }
    });

    test("completes an existing config.json with the fields it lacks", async () => {
      const service = createService();
      await service.createDirectories();
      await Bun.write(
        join(testHome, "config.json"),
        JSON.stringify({
          version: "0.3.0",
          reasoning: { enabled: true },
          providers: { claude: { enabled: true }, opencode: { enabled: false } },
          assistant: { name: "Alfred" },
          principal: { name: "Bruce" },
        }),
      );

      const result = await service.init();

      expect(result.ok).toBe(true);
      const content = await Bun.file(join(testHome, "config.json")).json();
      expect(content.permissions).toEqual({ managed: true });
      expect(content.memory.recency_window_days).toBe(90);
      expect(content.assistant.name).toBe("Alfred");
    });

    test("stops at a config.json that Shaka cannot load, and names what is wrong", async () => {
      const service = createService();
      const { reasoning: _, ...config } = await Bun.file(join(defaultsPath, "config.json")).json();
      await Bun.write(join(testHome, "config.json"), JSON.stringify(config));

      const result = await service.init({
        personalization: { principalName: "Master Bruce", assistantName: "Alfred" },
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain(join(testHome, "config.json"));
        expect(result.error.message).toContain("reasoning");
      }
      expect(await Bun.file(join(testHome, "user", "user.md")).exists()).toBe(false);
    });

    test.each([
      ["saved", undefined],
      ["new", { principalName: "Master Bruce", assistantName: "Alfred" }],
    ])("stops at a config.json that is not JSON, with %s names", async (_, personalization) => {
      await Bun.write(join(testHome, "config.json"), '{"version": ');

      const result = await createService().init({ personalization });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.message).toContain(join(testHome, "config.json"));
    });

    test("succeeds with full flow on fresh install", async () => {
      const service = createService();

      const result = await service.init();

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.providers.claude.detected).toBe(true);
        expect(result.value.providers.claude.installed).toBe(true);
        expect(result.value.currentVersion).toBe("0.18.2");
        expect(result.value.directories.length).toBeGreaterThan(0);
        expect(result.value.files.length).toBeGreaterThan(0);
      }

      // Verify system symlink exists
      const stats = await lstat(join(testHome, "system"));
      expect(stats.isSymbolicLink()).toBe(true);

      // Verify user templates were copied
      expect(await Bun.file(join(testHome, "user", "user.md")).exists()).toBe(true);

      // Verify config was copied
      expect(await Bun.file(join(testHome, "config.json")).exists()).toBe(true);
    });

    test("is idempotent — re-init succeeds", async () => {
      const service = createService();

      await service.init();
      const result = await service.init();

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.currentVersion).toBe("0.18.2");
      }
    });

    test("respects providers array — installs only selected", async () => {
      const service = createService({
        detectProviders: async () => ({ claude: true, opencode: true, codex: false, pi: false }),
      });

      const result = await service.init({ providers: ["claude"] });

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.providers.claude.installed).toBe(true);
        expect(result.value.providers.opencode.installed).toBe(false);
      }
    });

    test("respects providers array — installs Pi when selected", async () => {
      // Symmetric coverage: every other provider has a positive-path
      // selection test; Pi was added later and didn't get one. The branch
      // is identical, but pin it so a future regression in Pi-only init
      // surfaces here rather than only in e2e.
      const service = createService({
        detectProviders: async () => ({ claude: false, opencode: true, codex: false, pi: true }),
      });

      const result = await service.init({ providers: ["pi"] });

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.providers.pi.installed).toBe(true);
        expect(result.value.providers.opencode.installed).toBe(false);
      }
    });

    test("skips unavailable providers in selection", async () => {
      const service = createService({
        detectProviders: async () => ({ claude: false, opencode: true, codex: false, pi: false }),
      });

      const result = await service.init({ providers: ["claude", "opencode"] });

      expect(result.ok).toBe(true);
      if (result.ok) {
        // claude requested but not detected — skipped
        expect(result.value.providers.claude.installed).toBe(false);
        // opencode requested and detected — installed
        expect(result.value.providers.opencode.installed).toBe(true);
      }
    });

    test("returns error if all selected providers are unavailable", async () => {
      const service = createService({
        detectProviders: async () => ({ claude: false, opencode: false, codex: false, pi: false }),
      });

      const result = await service.init({ providers: ["claude"] });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain("No AI providers detected");
      }
    });

    test("installs all detected when no providers specified", async () => {
      const service = createService({
        detectProviders: async () => ({ claude: true, opencode: true, codex: false, pi: false }),
      });

      const result = await service.init();

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.providers.claude.installed).toBe(true);
        expect(result.value.providers.opencode.installed).toBe(true);
      }
    });

    test("providers result has an entry for every registered provider", async () => {
      const service = createService({
        detectProviders: async () => ({ claude: true, opencode: true, codex: false, pi: false }),
      });

      const result = await service.init();

      expect(result.ok).toBe(true);
      if (result.ok) {
        const names = getProviderNames();
        for (const name of names) {
          expect(result.value.providers[name]).toBeDefined();
          expect(typeof result.value.providers[name].detected).toBe("boolean");
          expect(typeof result.value.providers[name].installed).toBe("boolean");
        }
      }
    });

    test("preserves user files on re-init", async () => {
      const service = createService();

      // First init
      await service.init();

      // User customizes a file
      await Bun.write(join(testHome, "user", "user.md"), "# Custom content");
      const customConfig = await Bun.file(join(testHome, "config.json")).json();
      await Bun.write(
        join(testHome, "config.json"),
        JSON.stringify({ ...customConfig, custom: true }),
      );

      // Re-init
      const result = await service.init();

      expect(result.ok).toBe(true);

      // User file preserved
      const aboutMe = await Bun.file(join(testHome, "user", "user.md")).text();
      expect(aboutMe).toBe("# Custom content");

      // Config preserved
      const config = await Bun.file(join(testHome, "config.json")).json();
      expect(config.custom).toBe(true);
    });

    test("init with personalization renders templates and config with names", async () => {
      const service = createService();

      const result = await service.init({
        personalization: {
          principalName: "Master Bruce",
          assistantName: "Alfred",
        },
      });

      expect(result.ok).toBe(true);

      // User templates rendered with names
      const userContent = await Bun.file(join(testHome, "user", "user.md")).text();
      expect(userContent).toContain("**Name:** Master Bruce");

      const assistantContent = await Bun.file(join(testHome, "user", "assistant.md")).text();
      expect(assistantContent).toContain("**Name:** Alfred");

      // Config has personalized names
      const config = await Bun.file(join(testHome, "config.json")).json();
      expect(config.principal.name).toBe("Master Bruce");
      expect(config.assistant.name).toBe("Alfred");
    });

    test("init without personalization uses default names", async () => {
      const service = createService();

      const result = await service.init();

      expect(result.ok).toBe(true);

      // User templates rendered with defaults
      const userContent = await Bun.file(join(testHome, "user", "user.md")).text();
      expect(userContent).toContain("**Name:** Chief");

      const assistantContent = await Bun.file(join(testHome, "user", "assistant.md")).text();
      expect(assistantContent).toContain("**Name:** Shaka");

      // Config has default names
      const config = await Bun.file(join(testHome, "config.json")).json();
      expect(config.principal.name).toBe("Chief");
      expect(config.assistant.name).toBe("Shaka");
    });

    test("re-init with personalization updates names but preserves user files", async () => {
      const service = createService();

      // First init with personalization
      await service.init({
        personalization: {
          principalName: "Master Bruce",
          assistantName: "Alfred",
        },
      });

      // Verify initial state
      const initialConfig = await Bun.file(join(testHome, "config.json")).json();
      expect(initialConfig.principal.name).toBe("Master Bruce");

      // Re-init with different names — config names should update
      const result = await service.init({
        personalization: { principalName: "Other", assistantName: "Bot" },
      });

      expect(result.ok).toBe(true);

      // Config names updated
      const config = await Bun.file(join(testHome, "config.json")).json();
      expect(config.principal.name).toBe("Other");
      expect(config.assistant.name).toBe("Bot");

      // User templates preserved from first init (not overwritten)
      const userContent = await Bun.file(join(testHome, "user", "user.md")).text();
      expect(userContent).toContain("**Name:** Master Bruce");
    });
  });
});
