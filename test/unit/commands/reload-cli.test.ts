/**
 * CLI-level tests for `shaka reload`: it completes the setup for the files now in place.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findStaleSetup, recordSetupVersion } from "../../../src/domain/setup-version";
import { getCurrentVersion } from "../../../src/domain/version";
import { makeRunShaka } from "../../helpers/run-shaka";

const TEST_HOME = join(tmpdir(), `shaka-reload-cli-${process.pid}`);
const CLAUDE_HOME = join(TEST_HOME, ".user-home", ".claude");
const SETUP_VERSION = join(TEST_HOME, ".shaka-version");
const runShaka = makeRunShaka(TEST_HOME);

beforeEach(async () => {
  await rm(TEST_HOME, { recursive: true, force: true });
  await mkdir(CLAUDE_HOME, { recursive: true });
  const config = await Bun.file(join(import.meta.dir, "../../../defaults/config.json")).json();
  config.providers = { claude: { enabled: true } };
  config.principal.name = "Ada";
  config.assistant.name = "Hal";
  await Bun.write(join(TEST_HOME, "config.json"), JSON.stringify(config));
  await Bun.write(SETUP_VERSION, "0.1.0\n");
});

afterEach(async () => {
  await rm(TEST_HOME, { recursive: true, force: true });
});

/** Run `shaka reload` with only Bun, and the given shell scripts, on the PATH. */
async function reloadWithClis(scripts: Record<string, string>) {
  const bin = join(TEST_HOME, "bin");
  await mkdir(bin, { recursive: true });
  await symlink(process.execPath, join(bin, "bun"));
  for (const [name, script] of Object.entries(scripts)) {
    await Bun.write(join(bin, name), `#!/bin/sh\n${script}\n`);
    await chmod(join(bin, name), 0o755);
  }
  const path = process.env.PATH;
  try {
    process.env.PATH = bin;
    return runShaka(["reload"]);
  } finally {
    process.env.PATH = path;
  }
}

describe("shaka reload", () => {
  test.each([getCurrentVersion(), "0.1.0"])(
    "on invalid config, keeps the record for %s only if it is stale",
    async (version) => {
      await Bun.write(SETUP_VERSION, `${version}\n`);
      await Bun.write(join(TEST_HOME, "config.json"), "{");

      expect(runShaka(["reload"]).status).toBe(1);
      const stale = await findStaleSetup(TEST_HOME);
      expect(stale?.recorded).toBe(version === getCurrentVersion() ? null : version);
    },
  );

  test("clears a matching record when config migration finds no enabled providers", async () => {
    await recordSetupVersion(TEST_HOME);
    const file = Bun.file(join(TEST_HOME, "config.json"));
    const config = await file.json();
    delete config.permissions;
    config.providers.claude.enabled = false;
    await Bun.write(file, JSON.stringify(config));

    const result = runShaka(["reload"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No providers enabled");
    expect((await file.json()).permissions).toEqual({ managed: true });
    expect(await findStaleSetup(TEST_HOME)).not.toBeNull();
    expect(await Bun.file(join(TEST_HOME, "user", "user.md")).exists()).toBe(false);
  });

  test("adds the user files this version ships, and keeps the ones already there", async () => {
    await Bun.write(join(TEST_HOME, "user", "goals.md"), "# My goals\n");

    const result = runShaka(["reload"]);

    expect(await Bun.file(join(TEST_HOME, "user", "standing-orders.md")).exists()).toBe(true);
    expect(await Bun.file(join(TEST_HOME, "user", "goals.md")).text()).toBe("# My goals\n");
    expect(result.stdout).toContain(join(TEST_HOME, "user", "standing-orders.md"));
    expect(result.stdout).not.toContain(join(TEST_HOME, "user", "goals.md"));
  });

  test("writes the names from config.json into the user files it adds", async () => {
    runShaka(["reload"]);

    expect(await Bun.file(join(TEST_HOME, "user", "user.md")).text()).toContain("Ada");
    expect(await Bun.file(join(TEST_HOME, "user", "assistant.md")).text()).toContain("Hal");
  });

  test.skipIf(process.platform === "win32")(
    "registers the MCP server with the home reload prepared, then records this version",
    async () => {
      const calls = join(TEST_HOME, "claude-calls");

      const result = await reloadWithClis({ claude: `echo "$@" >> "${calls}"` });

      expect(result.status).toBe(0);
      expect(await Bun.file(calls).text()).toContain(
        `mcp add shaka -s user --env SHAKA_HOME=${TEST_HOME} -- shaka mcp serve`,
      );
      expect((await Bun.file(SETUP_VERSION).text()).trim()).toBe(getCurrentVersion());
    },
  );

  test.skipIf(process.platform === "win32")(
    "keeps the previous record when the MCP server cannot be registered",
    async () => {
      const result = await reloadWithClis({ claude: 'echo "disk full" >&2; exit 1' });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("disk full");
      expect((await Bun.file(SETUP_VERSION).text()).trim()).toBe("0.1.0");
    },
  );

  test.skipIf(process.platform === "win32")(
    "flags a failed MCP registration even if this version previously completed setup",
    async () => {
      await recordSetupVersion(TEST_HOME);

      const result = await reloadWithClis({ claude: 'echo "disk full" >&2; exit 1' });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("disk full");
      expect(await findStaleSetup(TEST_HOME)).not.toBeNull();
    },
  );

  test("flags a same-version failure before provider installation starts", async () => {
    await recordSetupVersion(TEST_HOME);
    await mkdir(join(TEST_HOME, "system"));

    const result = runShaka(["reload"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("exists as a real directory");
    expect(await findStaleSetup(TEST_HOME)).not.toBeNull();
  });

  test.skipIf(process.platform === "win32")(
    "keeps the previous record when a command cannot be installed",
    async () => {
      const inTheWay = join(CLAUDE_HOME, "skills", "code-review");
      await Bun.write(inTheWay, "a file where the command's folder goes");

      const result = await reloadWithClis({ claude: "exit 0" });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(inTheWay);
      expect(result.stderr).toContain("Setup incomplete for: Claude Code.");
      expect((await Bun.file(SETUP_VERSION).text()).trim()).toBe("0.1.0");
    },
  );

  test.skipIf(process.platform === "win32")(
    "keeps a provider enabled when its CLI is not on the PATH",
    async () => {
      const result = await reloadWithClis({});

      expect(result.status).toBe(1);
      const config = await Bun.file(join(TEST_HOME, "config.json")).json();
      expect(config.providers.claude.enabled).toBe(true);
    },
  );

  test("keeps the previous record when a provider fails", async () => {
    await Bun.write(join(CLAUDE_HOME, "settings.json"), '{"permissions": "unreadable"}');

    const result = runShaka(["reload"]);

    expect(result.status).toBe(1);
    expect((await Bun.file(SETUP_VERSION).text()).trim()).toBe("0.1.0");
  });
});
