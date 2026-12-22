/**
 * CLI-level tests for `shaka update`, run in a throwaway clone of Shaka with real git and Bun.
 * The release it updates to replaces src/index.ts with a stub that records how it was called.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCurrentVersion, parseSemver } from "../../../src/domain/version";
import { removeLink } from "../../../src/platform/paths";
import { makeRunShaka } from "../../helpers/run-shaka";

const CHECKOUT = join(import.meta.dir, "..", "..", "..");
const INSTALLED = getCurrentVersion();
const RELEASE = `${parseSemver(INSTALLED)?.major}.${(parseSemver(INSTALLED)?.minor ?? 0) + 1}.0`;

let root: string;
let clone: string;
let home: string;

function git(...args: string[]): string {
  const result = spawnSync("git", args, { cwd: clone, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function commit(message: string): void {
  git("add", "-A");
  git("commit", "-q", "-m", message);
}

/** A package that needs no network: its one dependency is a workspace in the clone. */
function packageJson(version: string, range: string, extra: object = {}): string {
  return JSON.stringify({
    name: "shaka",
    version,
    workspaces: ["packages/*"],
    dependencies: { dep: range },
    ...extra,
  });
}

function lockfile(depVersion: string): string {
  return `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "shaka",
      "dependencies": {
        "dep": "workspace:*",
      },
    },
    "packages/dep": {
      "name": "dep",
      "version": "${depVersion}",
    },
  },
  "packages": {
    "dep": ["dep@workspace:packages/dep"],
  }
}
`;
}

async function write(files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) await Bun.write(join(clone, path), content);
}

/** Commit and tag a release on top of the installed version, then go back to that version. */
async function release(files: Record<string, string> = {}): Promise<void> {
  await write({
    "package.json": packageJson(RELEASE, "workspace:*"),
    "packages/dep/package.json": JSON.stringify({ name: "dep", version: "1.1.0" }),
    "bun.lock": lockfile("1.1.0"),
    "src/index.ts": `await Bun.write(${JSON.stringify(join(home, "init.json"))}, JSON.stringify(process.argv.slice(2)));\n`,
    ...files,
  });
  commit(RELEASE);
  git("tag", `v${RELEASE}`);
  git("reset", "-q", "--hard", `v${INSTALLED}`);
}

function runShaka(...args: string[]) {
  return makeRunShaka(home, join(clone, "src", "index.ts"))(args);
}

function update(...args: string[]) {
  return runShaka("update", ...args);
}

async function expectReleaseSetUp(): Promise<void> {
  const args = await Bun.file(join(home, "init.json")).json();
  expect(args).toEqual(["init", "--defaults", "--claude"]);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "shaka-update-cli-"));
  clone = join(root, "installed");
  await cp(join(CHECKOUT, "src"), join(clone, "src"), { recursive: true });
  // The CLI finds its own dependencies one folder up, out of reach of the installs under test.
  await symlink(join(CHECKOUT, "node_modules"), join(root, "node_modules"), "junction");
  await write({
    ".gitignore": "node_modules\n",
    "package.json": packageJson(INSTALLED, "workspace:*"),
    "packages/dep/package.json": JSON.stringify({ name: "dep", version: "1.0.0" }),
    "bun.lock": lockfile("1.0.0"),
  });
  git("init", "-q");
  git("config", "user.email", "test@test.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgSign", "false");
  git("config", "tag.gpgSign", "false");
  git("config", "core.autocrlf", "false");
  git("remote", "add", "origin", clone);
  commit(INSTALLED);
  git("tag", `v${INSTALLED}`);
});

afterAll(async () => {
  await removeLink(join(root, "node_modules"));
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  const testDir = await mkdtemp(join(root, "test-"));
  home = join(testDir, "home");
  const copy = join(testDir, "clone");
  await cp(join(root, "installed"), copy, { recursive: true });
  clone = copy;
  const config = await Bun.file(join(CHECKOUT, "defaults", "config.json")).json();
  config.providers = { claude: { enabled: true } };
  await Bun.write(join(home, "config.json"), JSON.stringify(config));
});

describe("shaka update", () => {
  test("invalidates a previous setup of the target release if migration stops before init", async () => {
    await release();
    const marker = Bun.file(join(home, ".shaka-version"));
    await Bun.write(marker, `${RELEASE}\n`);
    const config = Bun.file(join(home, "config.json"));
    await Bun.write(config, JSON.stringify({ ...(await config.json()), providers: {} }));

    const result = update();

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("No providers enabled");
    expect(git("describe", "--tags")).toBe(`v${RELEASE}`);
    expect(await marker.exists()).toBe(false);
  });

  test("leaves the clone clean, also when the release's lockfile lags its package.json", async () => {
    await release({ "package.json": packageJson(RELEASE, "workspace:^1.0.0") });

    const result = update();

    expect(result.status).toBe(0);
    expect(git("describe", "--tags")).toBe(`v${RELEASE}`);
    expect(git("status", "--porcelain")).toBe("");
    await expectReleaseSetUp();
  });

  test("refuses a release that needs a newer Bun before it changes anything", async () => {
    await release({
      "package.json": packageJson(RELEASE, "workspace:*", { engines: { bun: ">=99.0.0" } }),
    });

    for (const args of [[], ["--dry-run"]]) {
      const result = update(...args);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`v${RELEASE} needs Bun >=99.0.0, and this is ${Bun.version}`);
      expect(result.stderr).toContain("Install a matching Bun version");
      expect(git("describe", "--tags")).toBe(`v${INSTALLED}`);
    }
  });

  test("names the changed file in its way, and discarding it lets the update through", async () => {
    await release();
    await write({ "bun.lock": `${lockfile("1.0.0")}\n` });

    const blocked = update();

    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain("bun.lock");
    expect(blocked.stderr).not.toContain("commit your changes");
    expect(blocked.stderr).toContain("git checkout HEAD <file>");
    expect(git("describe", "--tags")).toBe(`v${INSTALLED}`);

    git("checkout", "HEAD", "bun.lock");
    expect(update().status).toBe(0);
    await expectReleaseSetUp();
  });

  test("names the untracked file in its way, and moving it lets the update through", async () => {
    await release({ "notes.md": "theirs\n" });
    await write({ "notes.md": "mine\n" });

    const blocked = update();

    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain("notes.md");
    expect(blocked.stderr).toContain("Untracked files: move or delete them.");
    expect(await Bun.file(join(clone, "notes.md")).text()).toBe("mine\n");

    await rename(join(clone, "notes.md"), join(home, "notes.md"));
    expect(update().status).toBe(0);
    await expectReleaseSetUp();
  });

  test("says how to move a local commit out of its way without losing it", async () => {
    await release();
    await write({ "bun.lock": `${lockfile("1.0.0")}\n` });
    commit("mine");
    const mine = git("rev-parse", "HEAD");

    const blocked = update();

    expect(blocked.status).toBe(1);
    expect(blocked.stderr).not.toContain("git merge --no-ff");
    expect(git("rev-parse", "HEAD")).toBe(mine);
    const steps = [...blocked.stderr.matchAll(/`git ((?:branch|reset) [^`]+)`/g)];
    expect(steps).toHaveLength(2);

    for (const [, step] of steps) git(...(step as string).split(" "));
    expect(update().status).toBe(0);
    await expectReleaseSetUp();
    expect(git("rev-parse", "my-changes")).toBe(mine);
  });

  test("shows why git could not fetch the releases", async () => {
    git("remote", "set-url", "origin", join(root, "gone"));

    const result = update();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("gone");
    expect(result.stderr).not.toContain("No release tags found");
  });

  test("shows why the install failed, and how to finish the update", async () => {
    await release({ "bun.lock": "not a lockfile" });

    const result = update();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("error:");
    expect(result.stderr).toContain("`bun install --frozen-lockfile`");
    expect(git("describe", "--tags")).toBe(`v${RELEASE}`);

    const [, setUp] = result.stderr.match(/then `shaka ([^`]+)`/) ?? [];
    runShaka(...(setUp as string).split(" "));
    await expectReleaseSetUp();
  });
});
