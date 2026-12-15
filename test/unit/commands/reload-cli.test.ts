/**
 * CLI-level test for what `shaka reload` records about the setup it completes.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCurrentVersion } from "../../../src/domain/version";
import { makeRunShaka } from "../../helpers/run-shaka";

const TEST_HOME = join(tmpdir(), `shaka-reload-cli-${process.pid}`);
const CLAUDE_HOME = join(TEST_HOME, ".user-home", ".claude");
const SETUP_VERSION = join(TEST_HOME, ".shaka-version");
const runShaka = makeRunShaka(TEST_HOME);

beforeEach(async () => {
  await rm(TEST_HOME, { recursive: true, force: true });
  await mkdir(join(TEST_HOME, "system", "hooks"), { recursive: true });
  await mkdir(CLAUDE_HOME, { recursive: true });
  await Bun.write(
    join(TEST_HOME, "system", "hooks", "session-start.ts"),
    `export const TRIGGER = ["session.start"] as const;`,
  );
  const config = await Bun.file(join(import.meta.dir, "../../../defaults/config.json")).json();
  config.providers = { claude: { enabled: true } };
  await Bun.write(join(TEST_HOME, "config.json"), JSON.stringify(config));
  await Bun.write(SETUP_VERSION, "0.1.0\n");
});

afterEach(async () => {
  await rm(TEST_HOME, { recursive: true, force: true });
});

describe("shaka reload", () => {
  test("records this version once every provider is set up", async () => {
    const result = runShaka(["reload"]);

    expect(result.status).toBe(0);
    expect((await Bun.file(SETUP_VERSION).text()).trim()).toBe(getCurrentVersion());
  });

  test("keeps the previous record when a provider fails", async () => {
    await Bun.write(join(CLAUDE_HOME, "settings.json"), '{"permissions": "unreadable"}');

    const result = runShaka(["reload"]);

    expect(result.status).toBe(1);
    expect((await Bun.file(SETUP_VERSION).text()).trim()).toBe("0.1.0");
  });
});
