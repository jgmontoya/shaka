import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Subprocess tests for the deployed format-reminder hook.
 *
 * Inference is stubbed at the system boundary: a fake `claude` executable on
 * an isolated PATH echoes the classification set via SHIM_CLASSIFICATION.
 * With no executable on the PATH, inference fails and the hook's fail-safe
 * paths are exercised. No live model calls.
 */

const repoRoot = join(import.meta.dir, "../../..");
const hookPath = join(repoRoot, "defaults/system/hooks/format-reminder.ts");

interface HookRun {
  stdout: string;
  stderr: string;
  exitCode: number;
}

let shimDir: string;

async function runHook(
  stdin: string,
  shakaHome: string,
  options: { classification?: string; env?: Record<string, string | undefined> } = {},
): Promise<HookRun> {
  // With no classification, the shim dir is left off the PATH so no
  // inference provider is detected and the hook must fail safe.
  const path = options.classification ? `${shimDir}:/usr/bin:/bin` : "/usr/bin:/bin";

  const proc = Bun.spawn([process.execPath, hookPath], {
    env: {
      ...process.env,
      SHAKA_HOME: shakaHome,
      PATH: path,
      SHIM_CLASSIFICATION: options.classification,
      CLAUDE_AGENT_TYPE: undefined,
      SHAKA_OPENCODE_SUBAGENT: undefined,
      SHAKA_CODEX_SUBAGENT: undefined,
      SHAKA_PI_SUBAGENT: undefined,
      ...options.env,
    },
    stdin: Buffer.from(stdin),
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

function promptInput(prompt: string): string {
  return JSON.stringify({ prompt });
}

async function makeShakaHome(prefix: string): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), prefix));
  await symlink(join(repoRoot, "defaults/system"), join(home, "system"), "junction");
  await Bun.write(
    join(home, "config.json"),
    JSON.stringify({
      version: "0.12.0",
      reasoning: { enabled: true },
      permissions: { managed: true },
      providers: { claude: { enabled: false }, opencode: { enabled: false } },
      assistant: { name: "TestBot" },
      principal: { name: "Tester" },
    }),
  );
  return home;
}

beforeAll(async () => {
  shimDir = await mkdtemp(join(tmpdir(), "shaka-test-shim-"));
  const shim = join(shimDir, "claude");
  await Bun.write(
    shim,
    `#!/bin/sh
cat > /dev/null
echo call >> "$SHAKA_HOME/claude-calls"
printf '%s\\n' "$SHIM_CLASSIFICATION"
`,
  );
  await chmod(shim, 0o755);
});

afterAll(async () => {
  await rm(shimDir, { recursive: true, force: true });
});

describe("format-reminder hook", () => {
  let fakeShakaHome: string;

  beforeAll(async () => {
    fakeShakaHome = await makeShakaHome("shaka-test-format-");
  });

  afterAll(async () => {
    await rm(fakeShakaHome, { recursive: true, force: true });
  });

  // Classification tests need the sh-script claude shim — POSIX-only.
  test.skipIf(process.platform === "win32")(
    "renders the reminder for the classified depth with the configured name",
    async () => {
      const result = await runHook(promptInput("tweak the padding"), fakeShakaHome, {
        classification: JSON.stringify({ depth: "ITERATION", capabilities: [], thinking: [] }),
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("DEPTH: ITERATION");
      expect(result.stdout).toContain("TestBot");
    },
  );

  test.skipIf(process.platform === "win32")(
    "renders selected capabilities and thinking tools",
    async () => {
      const result = await runHook(promptInput("review this design"), fakeShakaHome, {
        classification: JSON.stringify({
          depth: "FULL",
          capabilities: ["analyst"],
          thinking: ["council"],
        }),
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("DEPTH: FULL");
      expect(result.stdout).toContain("Analyst → Algorithm (subagent_type=Algorithm)");
      expect(result.stdout).toContain("council — Surfaces stronger decisions");
    },
  );

  test.skipIf(process.platform === "win32").each(["FULL", "ITERATION"])(
    "lists each capability and thinking tool on its own line at depth %s",
    async (depth) => {
      const result = await runHook(promptInput("review this design"), fakeShakaHome, {
        classification: JSON.stringify({
          depth,
          capabilities: ["analyst", "engineer"],
          thinking: ["council", "redteam"],
        }),
      });

      const lines = result.stdout.split("\n");
      expect(lines.filter((line) => line.startsWith("• "))).toHaveLength(4);
      expect(lines).toContain("</system-reminder>");
    },
  );

  test.skipIf(process.platform === "win32")(
    "drops capability and tool keys that don't exist",
    async () => {
      const result = await runHook(promptInput("do something"), fakeShakaHome, {
        classification: JSON.stringify({
          depth: "FULL",
          capabilities: ["nonexistent-capability", "analyst"],
          thinking: ["bogus-tool"],
        }),
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Analyst");
      expect(result.stdout).not.toContain("nonexistent-capability");
      expect(result.stdout).not.toContain("bogus-tool");
    },
  );

  // On Windows this would pass without the shim ever running (fail-safe is
  // also FULL) — skip rather than assert the intent untested.
  test.skipIf(process.platform === "win32")("falls back to FULL on an invalid depth", async () => {
    const result = await runHook(promptInput("hello"), fakeShakaHome, {
      classification: JSON.stringify({ depth: "BANANAS", capabilities: [], thinking: [] }),
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("DEPTH: FULL");
  });

  test("fails safe to FULL when no inference provider is available", async () => {
    const result = await runHook(promptInput("hello"), fakeShakaHome);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("DEPTH: FULL");
    // Rendered from the real template, not the hardcoded catch fallback
    expect(result.stdout).toContain("OBSERVE");
  });

  test("emits the hardcoded FULL fallback when SHAKA_HOME is unusable", async () => {
    const brokenHome = await mkdtemp(join(tmpdir(), "shaka-test-broken-"));
    try {
      const result = await runHook(promptInput("hello"), brokenHome, {
        classification: JSON.stringify({ depth: "MINIMAL", capabilities: [], thinking: [] }),
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("DEPTH: FULL");
      expect(result.stdout).not.toContain("OBSERVE");
    } finally {
      await rm(brokenHome, { recursive: true, force: true });
    }
  });

  test("reports a relative SHAKA_HOME in one line", async () => {
    const result = await runHook(promptInput("build something"), "custom");

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe(
      '❌ Error: SHAKA_HOME must be an absolute path (got "custom")',
    );
  });

  test("stays silent for subagents", async () => {
    const result = await runHook(promptInput("hello"), fakeShakaHome, {
      classification: JSON.stringify({ depth: "FULL", capabilities: [], thinking: [] }),
      env: { CLAUDE_AGENT_TYPE: "Task" },
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("");
  });

  test("stays silent on empty stdin", async () => {
    const result = await runHook("", fakeShakaHome);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("");
  });

  test("stays silent when the payload has no prompt", async () => {
    const result = await runHook(JSON.stringify({ other: "field" }), fakeShakaHome);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("");
  });
});

describe("format-reminder classification outcomes", () => {
  const relay =
    '[T3 Code: the agent in T3 thread "worker" sent this message, not the user.]\n\nReview this change.';
  let home: string;

  beforeEach(async () => {
    home = await makeShakaHome("shaka-test-format-outcome-");
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  async function classifyEvents(): Promise<unknown[]> {
    const events: unknown[] = [];
    for await (const path of new Bun.Glob("memory/events/*.jsonl").scan(home)) {
      const text = await Bun.file(join(home, path)).text();
      for (const line of text.trimEnd().split("\n")) events.push(JSON.parse(line));
    }
    return events;
  }

  test.each([
    ["task notification", promptInput("  \n<task-notification>done</task-notification>")],
    // T3 Code 0.1.17, delegatedCompletionText
    [
      "T3 completion",
      promptInput('Delegated task finished. Read the result with task_status {"taskId":"one"}'),
    ],
    [
      "T3 batch completion",
      promptInput('Delegated tasks finished. Call task_status once per taskId in ["one","two"]'),
    ],
    ["T3 relay", JSON.stringify({ user_prompt: relay })],
    [
      "T3 relay quoting the label inline",
      promptInput(`${relay} Look for the "User message:" label.`),
    ],
  ])("skips classification for a %s", async (_, input) => {
    const result = await runHook(input, home, {
      classification: JSON.stringify({ depth: "FULL", capabilities: [], thinking: [] }),
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("");
    expect(await Bun.file(join(home, "claude-calls")).exists()).toBe(false);
    expect(await classifyEvents()).toEqual([]);
  });

  test.each([
    ["disabled reasoning", { enabled: false }],
    ["direct presentation", { enabled: true, presentation: "direct" }],
  ] as const)(
    "%s skips reminders and classification even on malformed input",
    async (_, reasoning) => {
      const path = join(home, "config.json");
      const config = await Bun.file(path).json();
      config.reasoning = reasoning;
      await Bun.write(path, JSON.stringify(config));

      for (const input of [promptInput("review this design"), "{"]) {
        const result = await runHook(input, home, {
          classification: JSON.stringify({ depth: "FULL", capabilities: [], thinking: [] }),
        });
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe("");
      }
      expect(await Bun.file(join(home, "claude-calls")).exists()).toBe(false);
      expect(await classifyEvents()).toEqual([]);
    },
  );

  test("explicit structured presentation classifies the prompt", async () => {
    const path = join(home, "config.json");
    const config = await Bun.file(path).json();
    config.reasoning.presentation = "structured";
    await Bun.write(path, JSON.stringify(config));

    const result = await runHook(promptInput("review this design"), home, {
      classification: JSON.stringify({ depth: "FULL", capabilities: [], thinking: [] }),
    });

    expect(result.stdout).toContain("DEPTH: FULL");
    expect(await classifyEvents()).toHaveLength(1);
  });

  test("a string value cannot disable reasoning", async () => {
    const path = join(home, "config.json");
    const config = await Bun.file(path).json();
    config.reasoning.enabled = "false";
    await Bun.write(path, JSON.stringify(config));

    const result = await runHook(promptInput("review this design"), home);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("DEPTH: FULL");
  });

  test
    .skipIf(process.platform === "win32")
    .each([
      "Explain <task-notification> in this log",
      'Delegated task finished. Read the result with task_status {"taskId":"one"}\nWhat does this mean?',
    ])("classifies a user quoting a machine prompt: %s", async (prompt) => {
    const result = await runHook(promptInput(prompt), home, {
      classification: JSON.stringify({ depth: "ITERATION", capabilities: [], thinking: [] }),
    });

    expect(result.stdout).toContain("DEPTH: ITERATION");
  });

  test.skipIf(process.platform === "win32").each([
    ["an ordinary request", "tweak the padding"],
    [
      "a T3 relay followed by a user message",
      `${relay}\n\nUser message:\nPlease redesign the storage layer.`,
    ],
  ])("classifies %s exactly once", async (_, prompt) => {
    const result = await runHook(promptInput(prompt), home, {
      classification: JSON.stringify({ depth: "ITERATION", capabilities: [], thinking: [] }),
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("DEPTH: ITERATION");
    expect(await Bun.file(join(home, "claude-calls")).text()).toBe("call\n");
    expect(await classifyEvents()).toEqual([
      expect.objectContaining({
        operation: "classify",
        outcome: "ok",
        attempts: [expect.objectContaining({ provider: "claude", ok: true })],
      }),
    ]);
  });

  test("records which session the classification belongs to", async () => {
    await runHook(
      JSON.stringify({ prompt: "hello", session_id: "s-1", cwd: "/work/project" }),
      home,
    );

    expect(await classifyEvents()).toEqual([
      expect.objectContaining({ operation: "classify", sessionId: "s-1", cwd: "/work/project" }),
    ]);
  });

  test("records the fallback when no inference provider answers", async () => {
    await runHook(promptInput("hello"), home);

    expect(await classifyEvents()).toEqual([
      expect.objectContaining({ operation: "classify", outcome: "fallback_used", attempts: [] }),
    ]);
  });

  test.skipIf(process.platform === "win32")(
    "records the fallback when the model's reply is not JSON",
    async () => {
      await runHook(promptInput("hello"), home, { classification: "Sure! FULL depth." });

      expect(await classifyEvents()).toEqual([
        expect.objectContaining({ operation: "classify", outcome: "fallback_used" }),
      ]);
    },
  );

  test.skipIf(process.platform === "win32")("never records the prompt", async () => {
    const secret = "sk-sentinel-0d1e2f";

    await runHook(promptInput(`rotate the key ${secret}`), home, {
      classification: JSON.stringify({ depth: "ITERATION", capabilities: [], thinking: [] }),
    });

    expect(JSON.stringify(await classifyEvents())).not.toContain(secret);
  });

  test("prints the same reminder when the ledger cannot be written", async () => {
    const recorded = await runHook(promptInput("hello"), home);
    expect(recorded.stdout).not.toBe("");
    const blockedHome = await makeShakaHome("shaka-test-format-blocked-");
    try {
      // A file where the ledger directory belongs makes every append fail.
      await Bun.write(join(blockedHome, "memory", "events"), "");

      const blocked = await runHook(promptInput("hello"), blockedHome);

      expect(blocked.stderr).toContain("failed to record the prompt classification outcome");
      expect({ exitCode: blocked.exitCode, stdout: blocked.stdout }).toEqual({
        exitCode: recorded.exitCode,
        stdout: recorded.stdout,
      });
    } finally {
      await rm(blockedHome, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "records the fallback when the model returns an unusable depth",
    async () => {
      await runHook(promptInput("hello"), home, {
        classification: JSON.stringify({ depth: "BANANAS", capabilities: [], thinking: [] }),
      });

      expect(await classifyEvents()).toEqual([
        expect.objectContaining({ operation: "classify", outcome: "fallback_used" }),
      ]);
    },
  );
});

describe("format-reminder skill override", () => {
  let overrideHome: string;

  beforeAll(async () => {
    overrideHome = await makeShakaHome("shaka-test-format-override-");
    await Bun.write(
      join(overrideHome, "skills", "council", "SKILL.md"),
      [
        "---",
        "name: Council Override",
        "description: overridden description",
        "key: council",
        "include_when: always",
        "---",
        "",
        "# overridden",
      ].join("\n"),
    );
  });

  afterAll(async () => {
    await rm(overrideHome, { recursive: true, force: true });
  });

  // Needs the sh-script claude shim — POSIX-only.
  test.skipIf(process.platform === "win32")(
    "an installed skill overrides the system skill with the same key",
    async () => {
      const result = await runHook(promptInput("decide something"), overrideHome, {
        classification: JSON.stringify({ depth: "FULL", capabilities: [], thinking: ["council"] }),
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Council Override — overridden description");
      expect(result.stdout).not.toContain("Surfaces stronger decisions");
    },
  );
});
