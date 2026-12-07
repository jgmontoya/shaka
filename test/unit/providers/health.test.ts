import { describe, expect, test } from "bun:test";
import { checkProviderHealth } from "../../../src/providers/health";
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
