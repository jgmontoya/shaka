import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { checkProviderHealth, warnAboutProviderHealth } from "../../../src/providers/health";
import type { ProviderConfigurer } from "../../../src/providers/types";

function createProvider(overrides: Partial<ProviderConfigurer> = {}): ProviderConfigurer {
  return {
    name: "codex",
    label: "Codex",
    skillsDir: "/unused/skills",
    commands: { install: async () => {} },
    isInstalled: () => true,
    install: async () => ({ ok: true, value: undefined }),
    installCommands: async () => {},
    uninstall: async () => ({ ok: true, value: undefined }),
    checkInstallation: async () => ({
      hooks: { ok: true },
      agents: { ok: true },
      skills: { ok: true },
      installedSkills: { ok: true },
      commands: { ok: true },
    }),
    ...overrides,
  };
}

describe("checkProviderHealth", () => {
  test("returns no items for a provider without health checks", async () => {
    expect(await checkProviderHealth(createProvider())).toEqual([]);
  });

  test("reports a health check that throws as a failed item", async () => {
    const provider = createProvider({
      checkHealth: async () => {
        throw new Error("credential probe crashed");
      },
    });

    expect(await checkProviderHealth(provider)).toEqual([
      { label: "Health", ok: false, issue: "credential probe crashed" },
    ]);
  });
});

describe("warnAboutProviderHealth", () => {
  const warnings: string[] = [];
  const originalError = console.error;

  beforeEach(() => {
    warnings.length = 0;
    console.error = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
  });

  afterEach(() => {
    console.error = originalError;
  });

  test("warns about each failed check, naming the provider", async () => {
    const codex = createProvider({
      checkHealth: async () => [
        { label: "Hook approval", ok: false, issue: "2 of 6 Shaka hooks are skipped" },
        { label: "Other", ok: true },
      ],
    });
    const pi = createProvider({
      name: "pi",
      label: "Pi",
      checkHealth: async () => [{ label: "Credentials", ok: false, issue: "no credentials found" }],
    });

    await warnAboutProviderHealth([codex, pi, createProvider({ label: "opencode" })]);

    expect(warnings).toEqual([
      "  ⚠ Codex hook approval: 2 of 6 Shaka hooks are skipped",
      "  ⚠ Pi credentials: no credentials found",
    ]);
  });
});
