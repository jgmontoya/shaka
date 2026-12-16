/**
 * `shaka doctor` provider-status output. Tests the contract between the
 * `cliInstalled` / `enabled` flags and what gets printed for each provider —
 * particularly the Pi credential check, which used to surface a warning even
 * when the user explicitly disabled Pi.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkSetupVersion,
  findConfigMismatches,
  logNewlyEnabledHealth,
  logProviderStatus,
} from "../../../src/commands/doctor";
import type { ShakaConfig } from "../../../src/domain/config";
import { recordSetupVersion } from "../../../src/domain/setup-version";
import { getCurrentVersion } from "../../../src/domain/version";
import { PiProviderConfigurer } from "../../../src/providers/pi/configurer";
import type { InstallationStatus, ProviderConfigurer } from "../../../src/providers/types";

const SCOPED_PI_HOME = join(tmpdir(), `shaka-doctor-pi-${process.pid}`);

const OK_STATUS: InstallationStatus = {
  hooks: { ok: true },
  agents: { ok: true },
  skills: { ok: true },
  installedSkills: { ok: true },
  commands: { ok: true },
};

/** The health checks these tests stub read no config. */
const INSTALL_CONFIG = { shakaHome: "/unused/shaka" };

const captured: string[] = [];
const originalLog = console.log;
const savedEnv = { ...process.env };

function createProvider(overrides: Partial<ProviderConfigurer> = {}): ProviderConfigurer {
  return {
    name: "codex",
    label: "Codex",
    skillsDir: "/unused/skills",
    commands: {
      install: async () => {},
    },
    isInstalled: () => true,
    install: async () => ({ ok: true, value: undefined }),
    installCommands: async () => {},
    uninstall: async () => ({ ok: true, value: undefined }),
    checkInstallation: async () => OK_STATUS,
    ...overrides,
  };
}

beforeEach(async () => {
  captured.length = 0;
  console.log = (...args: unknown[]) => {
    captured.push(args.map((a) => String(a)).join(" "));
  };
  // Scope Pi's credential lookup to an empty temp dir — without this, the
  // developer's real ~/.pi/agent/auth.json (or PI_CODING_AGENT_DIR) makes
  // checkPiCredentials succeed, hiding the bug under test.
  await rm(SCOPED_PI_HOME, { recursive: true, force: true });
  await mkdir(SCOPED_PI_HOME, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = SCOPED_PI_HOME;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_OAUTH_TOKEN;
});

afterEach(async () => {
  console.log = originalLog;
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    // `process.env`'s type allows `undefined`; assigning it would land as
    // the literal string "undefined", so route those through delete.
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(SCOPED_PI_HOME, { recursive: true, force: true });
});

describe("logProviderStatus — Pi credential surface", () => {
  test("treats auth.json as missing when the path is a directory (Docker bind-mount foot-gun)", async () => {
    // docker-compose.yml mounts ~/.pi/agent/auth.json into containers; when
    // the host file is missing, Docker creates an empty *directory* at that
    // path. `Bun.file().size` returns a non-zero block size for directories
    // (verified upstream Bun issue), so a naive size>0 check returns true
    // and the warning gets silently suppressed even though no real auth
    // file exists.
    await mkdir(join(SCOPED_PI_HOME, "auth.json"), { recursive: true });
    const pi = new PiProviderConfigurer({
      runSmokeLoad: async () => ({ exitCode: 0, stderr: "" }),
    });
    await logProviderStatus(pi, true, OK_STATUS, true, INSTALL_CONFIG);

    const output = captured.join("\n");
    expect(output).toMatch(/Credentials:.*no credentials found/i);
  });

  test("does not print a Credentials line when Pi is disabled (even if creds are missing)", async () => {
    // The user explicitly turned Pi off — doctor already prints "skipped
    // (not enabled)" for the install/agents/skills checks. The credential
    // warning should follow the same gate; otherwise a disabled provider
    // still complains about unrelated env state.
    const pi = new PiProviderConfigurer({
      runSmokeLoad: async () => ({ exitCode: 0, stderr: "" }),
    });
    await logProviderStatus(pi, true, OK_STATUS, false, INSTALL_CONFIG);

    const output = captured.join("\n");
    expect(output).not.toMatch(/Credentials:/i);
    expect(output).toMatch(/skipped \(not enabled\)/);
  });

  test("missing Pi credentials count as an issue (don't print ✗ then claim ✓ all systems operational)", async () => {
    // Self-contradiction: the per-provider line says ✗ but the final
    // summary in `runDoctor` checks `hasIssues` to decide between "all
    // systems operational" and "issues found". Without flipping
    // hasIssues, doctor printed both lines and exited 0.
    const pi = new PiProviderConfigurer({
      runSmokeLoad: async () => ({ exitCode: 0, stderr: "" }),
    });
    const hasIssues = await logProviderStatus(pi, true, OK_STATUS, true, INSTALL_CONFIG);
    expect(hasIssues).toBe(true);
  });

  test("prints a Credentials line when Pi is enabled and all credentials are absent", async () => {
    // Symmetric guard for the disabled-provider test above. beforeEach
    // already clears both env vars and scopes PI_CODING_AGENT_DIR to an
    // empty dir, so the missing-creds condition is satisfied.
    const pi = new PiProviderConfigurer({
      runSmokeLoad: async () => ({ exitCode: 0, stderr: "" }),
    });
    await logProviderStatus(pi, true, OK_STATUS, true, INSTALL_CONFIG);

    const output = captured.join("\n");
    expect(output).toMatch(/Credentials:/i);
    expect(output).toMatch(/ANTHROPIC_API_KEY/);
  });

  test("checks credentials in the configurer's resolved Pi home", async () => {
    const configuredPiHome = join(SCOPED_PI_HOME, "configured-agent");
    await mkdir(configuredPiHome, { recursive: true });
    await Bun.write(join(configuredPiHome, "auth.json"), "{}");
    const pi = new PiProviderConfigurer({
      piHome: configuredPiHome,
      runSmokeLoad: async () => ({ exitCode: 0, stderr: "" }),
    });

    const hasIssues = await logProviderStatus(pi, true, OK_STATUS, true, INSTALL_CONFIG);

    const output = captured.join("\n");
    expect(hasIssues).toBe(false);
    expect(output).toMatch(/Credentials:.*yes/i);
    expect(output).not.toMatch(/no credentials found/i);
  });
});

describe("logProviderStatus — provider health checks", () => {
  test("reports health hook failures as provider issues instead of throwing", async () => {
    const provider = createProvider({
      checkHealth: async () => {
        throw new Error("credential probe crashed");
      },
    });

    const hasIssues = await logProviderStatus(provider, true, OK_STATUS, true, INSTALL_CONFIG);

    const output = captured.join("\n");
    expect(hasIssues).toBe(true);
    expect(output).toMatch(/Health:.*credential probe crashed/);
  });
});

describe("logProviderStatus — standing instructions", () => {
  test("reports an out-of-date instructions file as an issue", async () => {
    const status = { ...OK_STATUS, instructions: { ok: false, issue: "run `shaka reload`" } };

    const hasIssues = await logProviderStatus(createProvider(), true, status, true, INSTALL_CONFIG);

    expect(hasIssues).toBe(true);
    expect(captured.join("\n")).toMatch(/Instructions:.*run `shaka reload`/);
  });

  test("prints no instructions line for a provider without an instructions file", async () => {
    const hasIssues = await logProviderStatus(
      createProvider(),
      true,
      OK_STATUS,
      true,
      INSTALL_CONFIG,
    );

    expect(hasIssues).toBe(false);
    expect(captured.join("\n")).not.toContain("Instructions:");
  });
});

describe("logProviderStatus — permission rules", () => {
  test("reports out-of-date permission rules as an issue", async () => {
    const status = { ...OK_STATUS, permissions: { ok: false, issue: "run `shaka reload`" } };

    const hasIssues = await logProviderStatus(createProvider(), true, status, true, INSTALL_CONFIG);

    expect(hasIssues).toBe(true);
    expect(captured.join("\n")).toMatch(/Permissions:.*run `shaka reload`/);
  });

  test("prints no permissions line for a provider Shaka writes no rules for", async () => {
    const hasIssues = await logProviderStatus(
      createProvider(),
      true,
      OK_STATUS,
      true,
      INSTALL_CONFIG,
    );

    expect(hasIssues).toBe(false);
    expect(captured.join("\n")).not.toContain("Permissions:");
  });
});

describe("logNewlyEnabledHealth", () => {
  test("checks the health of a provider that --fix enabled, which the first pass skipped", async () => {
    const provider = createProvider({
      checkHealth: async () => [
        { label: "Hook approval", ok: false, issue: "6 of 6 Shaka hooks are skipped" },
      ],
    });
    const statuses = [{ provider, cliInstalled: true, status: OK_STATUS }];

    const hasIssues = await logNewlyEnabledHealth(
      statuses,
      [{ name: "codex", configEnabled: false, shouldBeEnabled: true }],
      INSTALL_CONFIG,
    );

    expect(hasIssues).toBe(true);
    expect(captured.join("\n")).toMatch(/Hook approval:.*6 of 6 Shaka hooks are skipped/);
  });

  test("does not check a provider that --fix disabled", async () => {
    let checked = false;
    const provider = createProvider({
      checkHealth: async () => {
        checked = true;
        return [];
      },
    });
    const statuses = [{ provider, cliInstalled: true, status: OK_STATUS }];

    const hasIssues = await logNewlyEnabledHealth(
      statuses,
      [{ name: "codex", configEnabled: true, shouldBeEnabled: false }],
      INSTALL_CONFIG,
    );

    expect(hasIssues).toBe(false);
    expect(checked).toBe(false);
  });
});

describe("findConfigMismatches", () => {
  test("an out-of-date instructions file does not make an enabled provider look uninstalled", () => {
    const provider = createProvider({ name: "claude" });
    const status = { ...OK_STATUS, instructions: { ok: false, issue: "out of date" } };
    const config = { providers: { claude: { enabled: true } } } as unknown as ShakaConfig;

    expect(findConfigMismatches(config, [{ provider, cliInstalled: true, status }])).toEqual([]);
  });

  test("out-of-date permission rules do not make an enabled provider look uninstalled", () => {
    const provider = createProvider({ name: "claude" });
    const status = { ...OK_STATUS, permissions: { ok: false, issue: "out of date" } };
    const config = { providers: { claude: { enabled: true } } } as unknown as ShakaConfig;

    expect(findConfigMismatches(config, [{ provider, cliInstalled: true, status }])).toEqual([]);
  });

  test("turns off an enabled provider whose CLI is gone", () => {
    const provider = createProvider({ name: "pi" });
    const config = { providers: { pi: { enabled: true } } } as unknown as ShakaConfig;

    expect(
      findConfigMismatches(config, [{ provider, cliInstalled: false, status: OK_STATUS }]),
    ).toEqual([{ name: "pi", configEnabled: true, shouldBeEnabled: false }]);
  });

  test("turns on a disabled provider Shaka is fully set up in", () => {
    const provider = createProvider({ name: "pi" });
    const config = { providers: { pi: { enabled: false } } } as unknown as ShakaConfig;

    expect(
      findConfigMismatches(config, [{ provider, cliInstalled: true, status: OK_STATUS }]),
    ).toEqual([{ name: "pi", configEnabled: false, shouldBeEnabled: true }]);
  });

  test("leaves off a disabled provider with only some parts in place", () => {
    const provider = createProvider({ name: "pi" });
    const status = { ...OK_STATUS, hooks: { ok: false, issue: "extension not found" } };
    const config = { providers: { pi: { enabled: false } } } as unknown as ShakaConfig;

    expect(findConfigMismatches(config, [{ provider, cliInstalled: true, status }])).toEqual([]);
  });

  test.each(["hooks", "agents", "skills", "installedSkills", "commands"] as const)(
    "a missing or stale %s part does not make an enabled provider look uninstalled",
    (part) => {
      const provider = createProvider({ name: "pi" });
      const status = { ...OK_STATUS, [part]: { ok: false, issue: "stale Shaka-managed skill" } };
      const config = { providers: { pi: { enabled: true } } } as unknown as ShakaConfig;

      expect(findConfigMismatches(config, [{ provider, cliInstalled: true, status }])).toEqual([]);
    },
  );
});

describe("checkSetupVersion", () => {
  let shakaHome: string;

  beforeEach(async () => {
    shakaHome = await mkdtemp(join(tmpdir(), "shaka-doctor-setup-"));
  });

  afterEach(async () => {
    await rm(shakaHome, { recursive: true, force: true });
  });

  test("asks for `shaka reload` when another version set up the providers", async () => {
    await Bun.write(join(shakaHome, ".shaka-version"), "0.1.0\n");

    expect(await checkSetupVersion(shakaHome)).toBe(true);
    const output = captured.join("\n");
    expect(output).toContain(
      `✗ Shaka's files are version ${getCurrentVersion()}, but version 0.1.0 set up the providers.`,
    );
    expect(output).toContain("Run `shaka reload`");
  });

  test("passes when this version set up the providers", async () => {
    await recordSetupVersion(shakaHome);

    expect(await checkSetupVersion(shakaHome)).toBe(false);
    expect(captured.join("\n")).toContain(`✓ Set up by this version (${getCurrentVersion()})`);
  });
});
