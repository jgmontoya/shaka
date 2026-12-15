import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { recordSetupVersion } from "../../../src/domain/setup-version";
import { getCurrentVersion } from "../../../src/domain/version";
import { type LearningEntry, renderLearnings } from "../../../src/memory/learnings";
import { projectSlug, serializeRollup } from "../../../src/memory/rollups";
import {
  type ContextSection,
  SESSION_CONTEXT_BUDGET_BYTES,
  assembleSessionContext,
  packSessionContext,
} from "../../../src/memory/session-context";
import { writeSummary } from "../../../src/memory/storage";
import { testCwd } from "../../helpers/memory-path";

const frame = { open: "<context>\n", close: "\n</context>" };
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

function section(overrides: Partial<ContextSection> & Pick<ContextSection, "id">): ContextSection {
  return { heading: `## ${overrides.id}`, entries: [], maxBytes: 10_000, ...overrides };
}

describe("packSessionContext", () => {
  test("stays within the budget and delivers only complete entries", () => {
    const entries = Array.from({ length: 40 }, (_, i) => `entry-${i} ${"x".repeat(90)}`);
    const context = packSessionContext(frame, [section({ id: "learnings", entries })], 1_000);

    expect(context.bytes).toBeLessThanOrEqual(1_000);
    expect(context.bytes).toBe(bytes(context.text));
    const delivered = entries.filter((entry) => context.text.includes(entry));
    expect(delivered.length).toBeGreaterThan(0);
    expect(context.text).not.toContain(`entry-${delivered.length} `);
    expect(context.text.startsWith(frame.open)).toBe(true);
    expect(context.text.endsWith(frame.close)).toBe(true);
  });

  test("a section that omits entries keeps its pointer to the rest", () => {
    const entries = Array.from({ length: 10 }, (_, i) => `row-${i} ${"y".repeat(60)}`);
    const pointer = "Full index: /memory/knowledge/_index.md";
    const context = packSessionContext(
      frame,
      [section({ id: "knowledge", entries, pointer, maxBytes: 300 })],
      9_000,
    );

    expect(context.text).toContain(pointer);
    expect(context.sections[0]?.omitted).toBeGreaterThan(0);
    expect(context.sections[0]?.bytes).toBeLessThanOrEqual(300);
  });

  test("a section whose entries all fit omits its pointer", () => {
    const pointer = "Full index: /memory/knowledge/_index.md";
    const context = packSessionContext(
      frame,
      [section({ id: "knowledge", entries: ["row-a", "row-b"], pointer })],
      9_000,
    );

    expect(context.text).toContain("row-b");
    expect(context.text).not.toContain(pointer);
  });

  test("earlier sections take priority when the budget runs out", () => {
    const context = packSessionContext(
      frame,
      [
        section({ id: "reasoning", entries: ["r".repeat(600)] }),
        section({ id: "recent", entries: ["s".repeat(600)] }),
      ],
      1_000,
    );

    expect(context.sections.map((report) => report.included)).toEqual([1, 0]);
  });

  test("measures multibyte text in UTF-8 bytes", () => {
    const entry = "🗣️ box ─ drawing ".repeat(40);
    const budget = bytes(frame.open + frame.close) + bytes(`## learnings\n\n${entry}`);
    const fits = packSessionContext(
      frame,
      [section({ id: "learnings", entries: [entry] })],
      budget,
    );
    const tooSmall = packSessionContext(
      frame,
      [section({ id: "learnings", entries: [entry] })],
      budget - 1,
    );

    expect(fits.sections[0]?.included).toBe(1);
    expect(fits.bytes).toBe(budget);
    expect(tooSmall.sections[0]?.included).toBe(0);
  });

  test("a section with no room for any entry still delivers its pointer", () => {
    const pointer = "More learnings: memory-search";
    const context = packSessionContext(
      frame,
      [section({ id: "learnings", entries: ["z".repeat(500)], pointer, maxBytes: 200 })],
      9_000,
    );

    expect(context.text).toContain(`## learnings\n\n${pointer}`);
    expect(context.sections[0]).toMatchObject({ included: 0, omitted: 1 });
  });

  test("an entry too large for its section gives way to its own pointer, in its place", () => {
    const context = packSessionContext(
      frame,
      [
        section({
          id: "reasoning",
          heading: undefined,
          entries: [
            { text: "c".repeat(500), pointer: "Core: /core.md" },
            "Framework: /framework.md",
          ],
          maxBytes: 200,
        }),
      ],
      9_000,
    );

    expect(context.text).toContain("Core: /core.md\n\nFramework: /framework.md");
    expect(context.text).not.toContain("ccc");
    expect(context.sections[0]).toMatchObject({ included: 1, omitted: 1 });
  });

  test("an entry delivered whole leaves room for the pointers of the entries after it", () => {
    const context = packSessionContext(
      frame,
      [
        section({
          id: "instructions",
          heading: undefined,
          entries: [
            { text: "p".repeat(150), pointer: "Protocol: /p.md" },
            { text: "o".repeat(500), pointer: "Orders: /o.md" },
          ],
          maxBytes: 160,
        }),
      ],
      9_000,
    );

    expect(context.text).toContain("Protocol: /p.md\n\nOrders: /o.md");
    expect(context.sections[0]).toMatchObject({ included: 0, omitted: 2 });
  });

  test("an earlier section gives up entries so a later one keeps its pointer", () => {
    const learnings = Array.from({ length: 4 }, (_, i) => `${i}${"l".repeat(99)}`);
    const userPointer = "More about the user: /user";
    const context = packSessionContext(
      frame,
      [
        section({ id: "learnings", entries: learnings, pointer: "More: /learnings.md" }),
        section({ id: "userFiles", entries: ["u".repeat(400)], pointer: userPointer }),
      ],
      // Exactly the bytes all four learnings need.
      bytes(frame.open + frame.close) + bytes(`## learnings\n\n${learnings.join("\n\n")}`),
    );

    expect(context.text).toContain(`## userFiles\n\n${userPointer}`);
    expect(context.sections.map((report) => report.included)).toEqual([3, 0]);
  });
});

describe("assembleSessionContext", () => {
  let home: string;
  const cwd = testCwd("/projects/myapp");
  const now = new Date("2026-12-05T12:00:00Z");

  async function put(relativePath: string, content: string): Promise<void> {
    await mkdir(dirname(join(home, relativePath)), { recursive: true });
    await Bun.write(join(home, relativePath), content);
  }

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "shaka-session-context-"));
    const defaults = await Bun.file(join(import.meta.dir, "../../../defaults/config.json")).json();
    await put("config.json", JSON.stringify({ ...defaults, principal: { name: "Ada" } }));
    await put("system/reasoning-core.md", "# Core\n\nCORE-MARKER");
    await put("system/base-reasoning-framework.md", "# Full framework");
    await put("system/memory-protocol.md", "PROTOCOL-MARKER");
    await recordSetupVersion(home);
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  describe("setup notice", () => {
    test("asks for `shaka reload` when another version set up the providers", async () => {
      await put(".shaka-version", "0.1.0\n");

      const context = await assembleSessionContext({ shakaHome: home, cwd, now });

      expect(context.text).toContain(
        `Shaka's files are version ${getCurrentVersion()}, but version 0.1.0 set up the providers.`,
      );
      expect(context.text).toContain("`shaka reload`");
    });

    test("asks for `shaka reload` when no setup is recorded", async () => {
      await rm(join(home, ".shaka-version"));

      const context = await assembleSessionContext({ shakaHome: home, cwd, now });

      expect(context.text).toContain(
        `Shaka's files are version ${getCurrentVersion()}, but no completed setup is recorded.`,
      );
    });

    test("is absent when this version set up the providers", async () => {
      const context = await assembleSessionContext({ shakaHome: home, cwd, now });

      expect(context.text).not.toContain("shaka reload");
    });
  });

  test("delivers identity, the reasoning core with its framework pointer, and the memory protocol", async () => {
    const context = await assembleSessionContext({ shakaHome: home, cwd, now });

    expect(context.text).toContain("Ada");
    expect(context.text).toContain("CORE-MARKER");
    expect(context.text).toContain(join(home, "system/base-reasoning-framework.md"));
    expect(context.text).toContain("PROTOCOL-MARKER");
    expect(context.bytes).toBeLessThanOrEqual(SESSION_CONTEXT_BUDGET_BYTES);
  });

  test("a customized reasoning core too long to include leaves a pointer to it, then the framework's", async () => {
    await put("customizations/reasoning-core.md", `# Own core\n\n${"x".repeat(3_000)}`);

    const context = await assembleSessionContext({ shakaHome: home, cwd, now });

    expect(context.text).not.toContain("# Own core");
    const corePointer = context.text.indexOf(join(home, "customizations", "reasoning-core.md"));
    expect(corePointer).toBeGreaterThan(-1);
    expect(context.text.indexOf(join(home, "system/base-reasoning-framework.md"))).toBeGreaterThan(
      corePointer,
    );
  });

  describe("standing instructions", () => {
    test("deliver the user's standing orders beside the memory protocol, not among user files", async () => {
      await put("user/standing-orders.md", "# Standing orders\n\n- ORDER-MARKER");

      const context = await assembleSessionContext({ shakaHome: home, cwd, now });

      expect(context.text.split("ORDER-MARKER")).toHaveLength(2);
      expect(context.sections.find(({ id }) => id === "instructions")?.included).toBe(2);
      expect(context.sections.find(({ id }) => id === "userFiles")?.included).toBe(0);
    });

    test("too long to include, they leave a pointer that says they override memory", async () => {
      await put("user/standing-orders.md", `# Standing orders\n\n${"- Rule.\n".repeat(200)}`);

      const context = await assembleSessionContext({ shakaHome: home, cwd, now });

      expect(context.text).toContain("PROTOCOL-MARKER");
      expect(context.text).toMatch(/standing orders override/i);
      expect(context.text).toContain(join(home, "user", "standing-orders.md"));
    });

    test("a customized memory protocol too long to include points to itself, not to standing orders", async () => {
      await put("customizations/memory-protocol.md", `# Own protocol\n\n${"p".repeat(1_500)}`);

      const context = await assembleSessionContext({ shakaHome: home, cwd, now });

      expect(context.text).not.toContain("# Own protocol");
      expect(context.text).toContain(join(home, "customizations", "memory-protocol.md"));
      expect(context.text).not.toContain("standing-orders.md");
    });

    test("are left out when the provider already loads them natively", async () => {
      await put("user/standing-orders.md", "# Standing orders\n\n- ORDER-MARKER");

      const context = await assembleSessionContext({
        shakaHome: home,
        cwd,
        now,
        nativeInstructions: true,
      });

      expect(context.text).not.toContain("PROTOCOL-MARKER");
      expect(context.text).not.toContain("ORDER-MARKER");
    });
  });

  describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "unreadable files",
    () => {
      test("an unreadable user file costs only itself", async () => {
        await put("user/a.md", "# A\n\nA-MARKER");
        await put("user/b.md", "# B");
        await chmod(join(home, "user/b.md"), 0o000);

        const context = await assembleSessionContext({ shakaHome: home, cwd, now });

        expect(context.text).toContain("A-MARKER");
        expect(context.text).toContain("CORE-MARKER");
      });

      test("unreadable standing orders cost only the instructions section", async () => {
        await put("user/standing-orders.md", "# Standing orders\n\n- ORDER");
        await chmod(join(home, "user/standing-orders.md"), 0o000);

        const context = await assembleSessionContext({ shakaHome: home, cwd, now });

        expect(context.text).toContain("CORE-MARKER");
        expect(context.sections.find(({ id }) => id === "instructions")?.included).toBe(0);
      });

      test("a shipped template that can't be read keeps the user's file", async () => {
        // An installed home links system/ into the defaults, whose user/ holds the templates.
        const defaults = join(home, "defaults");
        await mkdir(defaults);
        await rename(join(home, "system"), join(defaults, "system"));
        await symlink(join(defaults, "system"), join(home, "system"));
        await put("defaults/user/goals.md", "# Goals template");
        await chmod(join(defaults, "user/goals.md"), 0o000);
        await put("user/goals.md", "# Goals\n\nGOALS-MARKER");

        const context = await assembleSessionContext({ shakaHome: home, cwd, now });

        expect(context.text).toContain("GOALS-MARKER");
      });
    },
  );

  test("fits the budget when every source is oversized", async () => {
    const huge = (marker: string) => `${marker} ${"🗣️ ─ ".repeat(3_000)}`;
    await put("system/reasoning-core.md", huge("CORE"));
    await put("system/memory-protocol.md", huge("PROTOCOL"));
    await put("user/goals.md", huge("GOALS"));
    await put(
      "memory/learnings.md",
      renderLearnings(
        Array.from({ length: 50 }, (_, i) => ({
          category: "correction" as const,
          cwds: [cwd],
          exposures: [{ date: "2026-12-01", sessionHash: `abcd${String(i).padStart(4, "0")}` }],
          nonglobal: false,
          title: `Learning ${i}`,
          body: "b".repeat(400),
        })),
      ),
    );

    await put(".shaka-version", "0.1.0\n");

    const context = await assembleSessionContext({ shakaHome: home, cwd, now });

    expect(context.bytes).toBeLessThanOrEqual(SESSION_CONTEXT_BUDGET_BYTES);
    expect(context.text).toContain("Learning 0");
    expect(context.text).toContain("`shaka reload`");
  });

  test("delivers ranked learnings whole, skipping one too large, with a pointer to the rest", async () => {
    const learning = (title: string, body: string, sessions: number): LearningEntry => ({
      category: "correction",
      cwds: [cwd],
      exposures: Array.from({ length: sessions }, (_, i) => ({
        date: "2026-12-01",
        sessionHash: `${title.slice(0, 4)}${i}`.padEnd(8, "0"),
      })),
      nonglobal: false,
      title,
      body,
    });
    // Stored against rank order, so delivering them in file order fails.
    await put(
      "memory/learnings.md",
      renderLearnings([
        learning("Small two", "Run just check.", 1),
        learning("Oversized", "o".repeat(5_000), 6),
        learning("Small one", "Use Bun.file.", 2),
      ]),
    );

    const context = await assembleSessionContext({ shakaHome: home, cwd, now });

    const smallOne = context.text.indexOf("### Small one\n\nUse Bun.file.");
    const smallTwo = context.text.indexOf("### Small two\n\nRun just check.");
    expect(smallOne).toBeGreaterThan(-1);
    expect(smallTwo).toBeGreaterThan(smallOne);
    expect(context.text).not.toContain("Oversized");
    expect(context.text).toContain("memory-search");
    expect(context.sections.find((report) => report.id === "learnings")).toMatchObject({
      included: 2,
      omitted: 1,
    });
  });

  describe("knowledge index", () => {
    const knowledgeDir = () => join(home, "memory/knowledge", projectSlug(cwd));
    const row = (i: number) =>
      `| [Topic ${i}](${knowledgeDir()}/topic-${i}.md) | high | 2026-11-${String(30 - i).padStart(2, "0")} | Summary ${i} with a | pipe ${"s".repeat(150)} |`;

    async function writeIndex(rowCount: number): Promise<void> {
      const rows = Array.from({ length: rowCount }, (_, i) => row(i));
      await put(
        `memory/knowledge/${projectSlug(cwd)}/_index.md`,
        `# Knowledge Index\n\nLast compiled: 2026-12-01\n\n| Topic | Confidence | Updated | Summary |\n| ----- | ---------- | ------- | ------- |\n${rows.join("\n")}\n`,
      );
    }

    test("delivers whole topic rows, newest first, and points to the full index", async () => {
      await writeIndex(30);

      const context = await assembleSessionContext({ shakaHome: home, cwd, now });

      expect(context.text).toContain(
        `[Topic 0](${knowledgeDir()}/topic-0.md) (updated 2026-11-30): Summary 0 with a | pipe`,
      );
      const report = context.sections.find((section) => section.id === "knowledge");
      expect(report?.included).toBeGreaterThan(0);
      expect(report?.omitted).toBeGreaterThan(0);
      expect(context.text).not.toContain(`[Topic ${report?.included}]`);
      expect(context.text).toContain(join(knowledgeDir(), "_index.md"));
    });

    test("is absent when the knowledge base is disabled", async () => {
      await writeIndex(3);
      const config = await Bun.file(join(home, "config.json")).json();
      await put("config.json", JSON.stringify({ ...config, memory: { knowledge_enabled: false } }));

      const context = await assembleSessionContext({ shakaHome: home, cwd, now });

      expect(context.text).not.toContain("Topic 0");
    });
  });

  describe("recent work", () => {
    async function writeDailyRollup(rollupCwd: string, body: string): Promise<void> {
      await put(
        `memory/rollups/${projectSlug(rollupCwd)}/daily.md`,
        serializeRollup({
          period: "daily",
          cwd: rollupCwd,
          date: "2026-12-04",
          lastUpdated: "2026-12-04T18:00:00Z",
          sessionCount: 2,
          body,
        }),
      );
    }

    async function writeSession(sessionCwd: string, title: string, date: string): Promise<string> {
      return writeSummary(join(home, "memory"), {
        metadata: { date, cwd: sessionCwd, provider: "claude", sessionId: `${title}-${date}` },
        tags: [],
        title,
        body: `${title} body`,
      });
    }

    const rollupPath = (rollupCwd: string) =>
      join(home, "memory/rollups", projectSlug(rollupCwd), "daily.md");

    test("points to only this project's daily rollup, not ancestors' or descendants'", async () => {
      const ancestor = testCwd("/projects");
      const descendant = testCwd("/projects/myapp/experiments/x");
      await writeDailyRollup(cwd, "- Rollup body stays on disk");
      await writeDailyRollup(ancestor, "- Ancestor");
      await writeDailyRollup(descendant, "- Descendant");

      const context = await assembleSessionContext({ shakaHome: home, cwd, now });

      expect(context.text).toContain(`- Daily rollup (2026-12-04): ${rollupPath(cwd)}`);
      expect(context.text).not.toContain("Rollup body stays on disk");
      expect(context.text).not.toContain(rollupPath(ancestor));
      expect(context.text).not.toContain(rollupPath(descendant));
    });

    test("ignores a rollup filed under this directory's slug for another directory", async () => {
      // Slugs turn separators into dashes, so "/projects-myapp" and "/projects/myapp" collide.
      await writeDailyRollup(testCwd("/projects-myapp"), "- Collider");

      const context = await assembleSessionContext({ shakaHome: home, cwd, now });

      expect(context.text).not.toContain("Daily rollup");
    });

    test("lists this directory's sessions newest first, one line each", async () => {
      await writeDailyRollup(cwd, "- Rollup");
      const newest = await writeSession(cwd, "Newest here", "2026-12-04");
      await writeSession(cwd, "Older here", "2026-11-20");
      await writeSession(testCwd("/projects/myapp/packages/api"), "Nested elsewhere", "2026-12-05");

      const context = await assembleSessionContext({ shakaHome: home, cwd, now });

      expect(context.text).toContain(`- 2026-12-04 · Newest here: ${newest}\n`);
      expect(context.text).not.toContain("Newest here body");
      expect(context.text.indexOf("Daily rollup")).toBeLessThan(
        context.text.indexOf("Newest here"),
      );
      expect(context.text.indexOf("Newest here")).toBeLessThan(context.text.indexOf("Older here"));
      expect(context.text).not.toContain("Nested elsewhere");
    });

    test("lists the five newest sessions and points to older ones", async () => {
      for (const day of [1, 2, 3, 4, 5, 6]) {
        await writeSession(cwd, `Session ${day}`, `2026-12-0${day}`);
      }

      const context = await assembleSessionContext({ shakaHome: home, cwd, now });

      expect(context.text).toContain("· Session 2:");
      expect(context.text).not.toContain("· Session 1:");
      expect(context.text).toContain('Older sessions: `memory-search` with type "session".');
      expect(context.sections.find(({ id }) => id === "recent")).toMatchObject({
        included: 5,
        omitted: 1,
      });
    });
  });

  test("delivers user files whole and points to the rest when they don't fit", async () => {
    await put("user/goals.md", "# Goals\n\nGOALS-MARKER");
    await put("user/tech-stack.md", `# Tech stack\n\n${"t".repeat(9_000)}`);

    const context = await assembleSessionContext({ shakaHome: home, cwd, now });

    expect(context.text).toContain("# Goals\n\nGOALS-MARKER");
    expect(context.text).not.toContain("# Tech stack");
    expect(context.text).toContain(join(home, "user"));
  });
});
