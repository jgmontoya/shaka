import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENTRY = join(import.meta.dir, "..", "..", "src", "index.ts");
let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "shaka-relative-home-"));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

// Without git on the PATH, an update that gets past the check cannot change this checkout.
test.each(["doctor", "update"])(
  "a relative SHAKA_HOME stops `shaka %s` with one line, before it changes anything",
  async (command) => {
    const result = spawnSync(process.execPath, [ENTRY, command], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, PATH: cwd, SHAKA_HOME: "custom", NO_COLOR: "1" },
      timeout: 30_000,
    });

    expect(result.stderr.trim()).toBe('✗ SHAKA_HOME must be an absolute path (got "custom")');
    expect(result.status).toBe(1);
    expect(await readdir(cwd)).toEqual([]);
  },
);
