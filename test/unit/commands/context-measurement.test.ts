import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectMeasurements } from "../../../src/commands/context-measurement";
import { recordSetupVersion } from "../../../src/domain/setup-version";
import { writeLearnings } from "../../../src/memory/learning-store";
import type { LearningEntry } from "../../../src/memory/learnings";
import { SESSION_CONTEXT_BUDGET_BYTES } from "../../../src/memory/session-context";
import { testCwd, testCwds } from "../../helpers/memory-path";
import { makeRunShaka } from "../../helpers/run-shaka";

const testDir = join(tmpdir(), `shaka-test-context-${process.pid}`);
const cwd = testCwd("/projects/myapp");
const now = new Date("2026-12-05T12:00:00Z");

function makeConfig(overrides: Record<string, unknown> = {}) {
  return {
    version: "0.10.0",
    assistant: { name: "TestBot" },
    principal: { name: "Tester", timezone: "UTC" },
    reasoning: { enabled: true },
    providers: {
      claude: { enabled: false },
      opencode: { enabled: false },
    },
    memory: { recency_window_days: 90 },
    permissions: { managed: false },
    ...overrides,
  };
}

function makeEntry(overrides: Partial<LearningEntry> = {}): LearningEntry {
  return {
    category: overrides.category ?? "pattern",
    cwds: overrides.cwds ?? [cwd],
    exposures: overrides.exposures ?? [{ date: "2026-02-20", sessionHash: "a1b2c3d4" }],
    nonglobal: overrides.nonglobal ?? false,
    title: overrides.title ?? "Test learning entry",
    body: overrides.body ?? "Some useful knowledge.",
    ...(overrides.promotionEvidence ? { promotionEvidence: overrides.promotionEvidence } : {}),
  };
}

async function setupMinimalHome(shakaHome: string) {
  await mkdir(shakaHome, { recursive: true });
  await Bun.write(join(shakaHome, "config.json"), JSON.stringify(makeConfig(), null, 2));
  await recordSetupVersion(shakaHome);
}

const learningsReport = (sections: readonly { id: string }[]) =>
  sections.find((section) => section.id === "learnings");

describe("collectMeasurements", () => {
  let savedShakaHome: string | undefined;

  beforeEach(async () => {
    savedShakaHome = process.env.SHAKA_HOME;
    await rm(testDir, { recursive: true, force: true });
    await mkdir(testDir, { recursive: true });
    process.env.SHAKA_HOME = testDir;
  });

  afterEach(async () => {
    if (savedShakaHome === undefined) {
      delete process.env.SHAKA_HOME;
    } else {
      process.env.SHAKA_HOME = savedShakaHome;
    }
    await rm(testDir, { recursive: true, force: true });
  });

  describe("session start", () => {
    test("handles an empty installation within the budget", async () => {
      await setupMinimalHome(testDir);

      const m = await collectMeasurements(testDir, cwd, now);

      expect(m.sessionStart.bytes).toBeLessThanOrEqual(SESSION_CONTEXT_BUDGET_BYTES);
      expect(m.sessionStart.text).toContain("Tester");
      expect(m.sessionStart.sections.every((section) => section.included === 0)).toBe(true);
    });

    test("reports each section's delivered and omitted entries", async () => {
      await setupMinimalHome(testDir);
      await writeLearnings(join(testDir, "memory"), [
        makeEntry({ title: "Small", body: "Fits." }),
        makeEntry({ title: "Huge", body: "h".repeat(6_000) }),
      ]);

      const m = await collectMeasurements(testDir, cwd, now);

      expect(learningsReport(m.sessionStart.sections)).toMatchObject({ included: 1, omitted: 1 });
    });

    test("uses the same corrected active scope as session-start selection", async () => {
      await setupMinimalHome(testDir);
      await writeLearnings(join(testDir, "memory"), [
        makeEntry({
          category: "correction",
          cwds: testCwds("/projects/other"),
          nonglobal: true,
          title: "Corrected current-project exclusion",
          promotionEvidence: {
            sourceCwds: [cwd, testCwd("/projects/other")],
            excludedCwds: [cwd],
            exposures: [{ date: "2026-02-20", sessionHash: "a1b2c3d4" }],
            reasons: ["manual-scope-correction"],
          },
        }),
      ]);

      const m = await collectMeasurements(testDir, cwd, now);

      expect(learningsReport(m.sessionStart.sections)).toMatchObject({ included: 0, omitted: 0 });
      expect(m.sessionStart.text).not.toContain("Corrected current-project exclusion");
    });
  });

  describe("format reminder measurement", () => {
    test("the shipped config restores direct presentation after a CLI opt-out", async () => {
      const defaults = Bun.file(join(import.meta.dir, "../../../defaults/config.json"));
      await Bun.write(join(testDir, "config.json"), defaults);
      await recordSetupVersion(testDir);
      const runShaka = makeRunShaka(testDir);

      for (const [setting, mode] of [
        ["reasoning.presentation=direct", "direct"],
        ["reasoning.enabled=false", "off"],
        ["reasoning.enabled=true", "direct"],
      ] as const) {
        expect(runShaka(["config", "set", setting]).status).toBe(0);
        const { status, stdout } = runShaka(["doctor", "--context"]);
        expect(status).toBe(0);
        expect(stdout).toContain(`Reasoning: ${mode}`);
      }
    });

    test.each(["system/reasoning-core-direct.md", "customizations/reasoning-core.md"])(
      "doctor shows %s and skips reminder costs in direct mode",
      async (core) => {
        await setupMinimalHome(testDir);
        await Bun.write(join(testDir, core), "Local rules");
        const runShaka = makeRunShaka(testDir);
        expect(runShaka(["config", "set", "reasoning.presentation=direct"]).status).toBe(0);

        const { status, stdout } = runShaka(["doctor", "--context"]);

        expect(status).toBe(0);
        expect(stdout).toContain("Reasoning: direct");
        expect(stdout).toContain(core);
        expect(stdout).toContain("Format reminders are disabled");
        expect(stdout).not.toContain("Classification Prompt");
        expect(stdout).not.toContain("Format Reminder (×");
      },
    );

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
      "an unreadable core is reported without losing the rest of startup",
      async () => {
        await setupMinimalHome(testDir);
        const core = join(testDir, "system/reasoning-core-direct.md");
        await Bun.write(core, "Direct rules");
        await chmod(core, 0o000);
        await Bun.write(join(testDir, "system/memory-protocol.md"), "Memory rules");
        const runShaka = makeRunShaka(testDir);
        expect(runShaka(["config", "set", "reasoning.presentation=direct"]).status).toBe(0);

        const { status, stdout } = runShaka(["doctor", "--context"]);
        const { sessionStart } = await collectMeasurements(testDir, cwd, now);

        expect(status).toBe(0);
        expect(stdout).toContain("Reasoning core: unavailable");
        expect(sessionStart.text).toContain("Memory rules");
        expect(sessionStart.text).not.toContain("Direct rules");
      },
    );

    test("an unknown presentation keeps the structured core and classification", async () => {
      await setupMinimalHome(testDir);
      await Bun.write(join(testDir, "system/reasoning-core.md"), "Structured rules");
      const config = makeConfig({ reasoning: { enabled: true, presentation: "driect" } });
      await Bun.write(join(testDir, "config.json"), JSON.stringify(config));

      const m = await collectMeasurements(testDir, cwd, now);

      expect(m.sessionStart.text).toContain("Structured rules");
      expect(m.formatReminder).not.toBeNull();
    });

    test("doctor reports the startup total alone after a CLI opt-out", async () => {
      await setupMinimalHome(testDir);
      const runShaka = makeRunShaka(testDir);
      expect(runShaka(["config", "set", "reasoning.enabled=false"]).status).toBe(0);

      const { status, stdout } = runShaka(["doctor", "--context"]);

      expect(status).toBe(0);
      expect(stdout).toContain("Reasoning: off");
      expect(stdout).toContain("Format reminders are disabled");
      expect(stdout).not.toContain("Format Reminder (FULL)");
      const startup = stdout.match(/SESSION START TOTAL: ([\d,]+)/)?.[1];
      expect(startup).toBeDefined();
      expect(stdout.match(/│ TOTAL\s+│\s+([\d,]+)/)?.[1]).toBe(startup);
    });

    test("does not charge for classification or reminders when reasoning is disabled", async () => {
      const config = makeConfig({ reasoning: { enabled: false } });
      await Bun.write(join(testDir, "config.json"), JSON.stringify(config));
      await Bun.write(join(testDir, "system/templates/reminder-full.eta"), "Full reminder");

      const measurement = await collectMeasurements(testDir, cwd, now);

      expect(measurement.formatReminder).toBeNull();
    });

    test("measures template files when they exist", async () => {
      await setupMinimalHome(testDir);
      const templatesDir = join(testDir, "system", "templates");
      await mkdir(templatesDir, { recursive: true });

      await Bun.write(
        join(templatesDir, "reminder-full.eta"),
        "Full reminder <% if (x) { %>dynamic<% } %> content",
      );
      await Bun.write(join(templatesDir, "reminder-iteration.eta"), "Iteration reminder");
      await Bun.write(join(templatesDir, "reminder-minimal.eta"), "Minimal");
      await Bun.write(join(templatesDir, "classification-prompt.eta"), "Classify this prompt");

      const m = await collectMeasurements(testDir, cwd, now);

      expect(m.formatReminder?.full.chars).toBeGreaterThan(0);
      expect(m.formatReminder?.iteration.chars).toBeGreaterThan(0);
      expect(m.formatReminder?.minimal.chars).toBeGreaterThan(0);
      expect(m.formatReminder?.classificationPrompt.chars).toBe("Classify this prompt".length);
    });

    test("returns zero when templates are missing", async () => {
      await setupMinimalHome(testDir);

      const m = await collectMeasurements(testDir, cwd, now);

      expect(m.formatReminder?.full.chars).toBeGreaterThan(0); // still has typical line padding
      expect(m.formatReminder?.minimal.chars).toBe(0);
      expect(m.formatReminder?.classificationPrompt.chars).toBe(0);
    });
  });
});
