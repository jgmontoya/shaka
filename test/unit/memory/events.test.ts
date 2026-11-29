import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MemoryEvent, appendMemoryEvent, pruneMemoryEvents } from "../../../src/memory/events";

function captureEvent(at: string, sessionId: string): MemoryEvent {
  return {
    v: 1,
    at,
    operation: "capture",
    provider: "codex",
    sessionId,
    cwd: "/work/project",
    date: at.slice(0, 10),
    outcome: "skipped",
    reason: "empty",
  };
}

async function ledgerLines(memoryDir: string, month: string): Promise<unknown[]> {
  const text = await Bun.file(join(memoryDir, "events", `${month}.jsonl`)).text();
  return text
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
}

describe("appendMemoryEvent", () => {
  let memoryDir: string;

  beforeEach(async () => {
    memoryDir = await mkdtemp(join(tmpdir(), "shaka-events-"));
  });

  afterEach(async () => {
    await rm(memoryDir, { recursive: true, force: true });
  });

  test("appends events as JSON lines to the ledger of their UTC month", async () => {
    const first = captureEvent("2026-11-29T10:00:00.000Z", "s1");
    const second = captureEvent("2026-11-30T23:59:59.000Z", "s2");
    const nextMonth = captureEvent("2026-12-01T00:00:00.000Z", "s3");

    await appendMemoryEvent(memoryDir, first);
    await appendMemoryEvent(memoryDir, second);
    await appendMemoryEvent(memoryDir, nextMonth);

    expect(await ledgerLines(memoryDir, "2026-11")).toEqual([first, second]);
    expect(await ledgerLines(memoryDir, "2026-12")).toEqual([nextMonth]);
  });

  test("an append deletes ledgers past retention, whichever hook writes it", async () => {
    await mkdir(join(memoryDir, "events"), { recursive: true });
    await Bun.write(join(memoryDir, "events", "2026-08.jsonl"), "{}\n");

    await appendMemoryEvent(memoryDir, captureEvent("2026-11-29T10:00:00.000Z", "s1"));

    expect((await readdir(join(memoryDir, "events"))).sort()).toEqual(["2026-11.jsonl"]);
  });

  test("reports an expired ledger it cannot delete without failing the append", async () => {
    // A non-empty directory cannot be deleted as a ledger file.
    await Bun.write(join(memoryDir, "events", "2026-08.jsonl", "held"), "");
    const event = captureEvent("2026-11-29T10:00:00.000Z", "s1");

    const reports: string[] = [];
    const report = spyOn(console, "error").mockImplementation((message) => {
      reports.push(String(message));
    });
    try {
      await appendMemoryEvent(memoryDir, event);
    } finally {
      report.mockRestore();
    }

    expect(reports).toHaveLength(1);
    expect(await ledgerLines(memoryDir, "2026-11")).toEqual([event]);
  });

  test("keeps every line intact when hooks append at the same time", async () => {
    const events = Array.from({ length: 50 }, (_, i) =>
      captureEvent("2026-11-29T10:00:00.000Z", `s${i}`),
    );

    await Promise.all(events.map((event) => appendMemoryEvent(memoryDir, event)));

    const lines = await ledgerLines(memoryDir, "2026-11");
    expect(lines).toHaveLength(events.length);
    expect(lines).toEqual(expect.arrayContaining(events));
  });

  test("retention keeps the current month and the two before it", async () => {
    const eventsDir = join(memoryDir, "events");
    for (const name of [
      "2026-07.jsonl",
      "2026-08.jsonl",
      "2026-09.jsonl",
      "2026-11.jsonl",
      "notes.txt",
    ]) {
      await Bun.write(join(eventsDir, name), "{}\n");
    }

    await pruneMemoryEvents(memoryDir, new Date("2026-11-29T12:00:00Z"));

    expect((await readdir(eventsDir)).sort()).toEqual([
      "2026-09.jsonl",
      "2026-11.jsonl",
      "notes.txt",
    ]);
  });

  test("retention tolerates a ledger directory that does not exist yet", async () => {
    await pruneMemoryEvents(memoryDir, new Date("2026-11-29T12:00:00Z"));
  });

  test("retention fails on a ledger directory it cannot read", async () => {
    // A file where the ledger directory belongs cannot be listed.
    await Bun.write(join(memoryDir, "events"), "");

    await expect(pruneMemoryEvents(memoryDir, new Date("2026-11-29T12:00:00Z"))).rejects.toThrow();
  });

  test.skipIf(process.platform === "win32")(
    "keeps the ledger readable by its owner only",
    async () => {
      await appendMemoryEvent(memoryDir, captureEvent("2026-11-29T10:00:00.000Z", "s1"));

      const { mode } = await stat(join(memoryDir, "events", "2026-11.jsonl"));
      expect(mode & 0o777).toBe(0o600);
    },
  );
});
