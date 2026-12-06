import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStandingInstructions } from "../../../src/domain/instructions";

const defaultsDir = join(import.meta.dir, "../../../defaults");

describe("loadStandingInstructions", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "shaka-instructions-"));
    await symlink(join(defaultsDir, "system"), join(home, "system"), "junction");
    await mkdir(join(home, "user"), { recursive: true });
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  test("delivers the memory protocol and the user's standing orders, each with its file", async () => {
    await Bun.write(join(home, "user/standing-orders.md"), "# Standing orders\n\n- Never push.");
    const protocol = await Bun.file(join(defaultsDir, "system/memory-protocol.md")).text();

    const [memoryProtocol, standingOrders] = await loadStandingInstructions(home);

    expect(memoryProtocol?.text).toBe(protocol.trim());
    expect(memoryProtocol?.path).toBe(join(home, "system/memory-protocol.md"));
    expect(standingOrders?.text).toContain("follow the standing order");
    expect(standingOrders?.text).toEndWith("# Standing orders\n\n- Never push.");
    expect(standingOrders?.path).toBe(join(home, "user/standing-orders.md"));
  });

  test("leaves out standing orders still identical to the shipped template", async () => {
    const template = await Bun.file(join(defaultsDir, "user/standing-orders.md")).text();
    await Bun.write(join(home, "user/standing-orders.md"), template);

    expect(await loadStandingInstructions(home)).toHaveLength(1);
  });
});
