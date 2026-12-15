import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findStaleSetup, recordSetupVersion } from "../../../src/domain/setup-version";
import { getCurrentVersion } from "../../../src/domain/version";

describe("setup version", () => {
  let shakaHome: string;

  beforeEach(async () => {
    shakaHome = await mkdtemp(join(tmpdir(), "shaka-setup-version-"));
  });

  afterEach(async () => {
    await rm(shakaHome, { recursive: true, force: true });
  });

  test("a setup recorded by this version is current", async () => {
    await recordSetupVersion(shakaHome);

    expect(await findStaleSetup(shakaHome)).toBeNull();
  });

  test("a setup recorded by another version is stale", async () => {
    await Bun.write(join(shakaHome, ".shaka-version"), "0.1.0\n");

    expect(await findStaleSetup(shakaHome)).toEqual({
      current: getCurrentVersion(),
      recorded: "0.1.0",
    });
  });

  test("a home with no recorded setup is stale", async () => {
    expect(await findStaleSetup(shakaHome)).toEqual({
      current: getCurrentVersion(),
      recorded: null,
    });
  });
});
