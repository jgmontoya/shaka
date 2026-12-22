import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { lstat, mkdir, readdir, readlink, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  installAssetSymlink,
  installPerSkillSymlinks,
  uninstallAssetSymlink,
  uninstallPerSkillSymlinks,
  verifyAssetSymlink,
  verifyPerSkillSymlinks,
} from "../../../src/providers/asset-installer";

describe("asset-installer", () => {
  const testSourceDir = join(tmpdir(), "shaka-test-source");
  const testTargetDir = join(tmpdir(), "shaka-test-target");

  beforeEach(async () => {
    await rm(testSourceDir, { recursive: true, force: true });
    await rm(testTargetDir, { recursive: true, force: true });
    await mkdir(testSourceDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(testSourceDir, { recursive: true, force: true });
    await rm(testTargetDir, { recursive: true, force: true });
  });

  /** Run `fn` with the working directory set to `dir`. */
  async function inDirectory<T>(dir: string, fn: () => Promise<T>): Promise<T> {
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      return await fn();
    } finally {
      process.chdir(cwd);
    }
  }

  /** A relative `shaka` link that names the source only when read from the folder above both. */
  async function relativeShakaLink(): Promise<{ source: string; target: string }> {
    await mkdir(testTargetDir, { recursive: true });
    const source = await realpath(testSourceDir);
    const target = await realpath(testTargetDir);
    await symlink(basename(source), join(target, "shaka"));
    return { source, target };
  }

  describe("installAssetSymlink", () => {
    test("creates symlink when target does not exist", async () => {
      await installAssetSymlink(testSourceDir, testTargetDir);

      const linkPath = `${testTargetDir}/shaka`;
      const stats = await lstat(linkPath);
      expect(stats.isSymbolicLink()).toBe(true);

      const target = await readlink(linkPath);
      expect(target).toBe(testSourceDir);
    });

    test("creates target directory if it does not exist", async () => {
      const deepTargetDir = `${testTargetDir}/nested/path`;
      await installAssetSymlink(testSourceDir, deepTargetDir);

      const linkPath = `${deepTargetDir}/shaka`;
      const stats = await lstat(linkPath);
      expect(stats.isSymbolicLink()).toBe(true);
    });

    test("skips if source directory does not exist", async () => {
      await rm(testSourceDir, { recursive: true, force: true });

      await installAssetSymlink(testSourceDir, testTargetDir);

      // Target directory should not be created
      const targetExists = await Bun.file(testTargetDir).exists();
      expect(targetExists).toBe(false);
    });

    test("preserves existing real directory", async () => {
      // Create real directory with user content
      const linkPath = `${testTargetDir}/shaka`;
      await mkdir(linkPath, { recursive: true });
      await Bun.write(`${linkPath}/custom-agent.md`, "user content");

      await installAssetSymlink(testSourceDir, testTargetDir);

      // Should still be a real directory, not a symlink
      const stats = await lstat(linkPath);
      expect(stats.isSymbolicLink()).toBe(false);
      expect(stats.isDirectory()).toBe(true);

      // User content preserved
      const content = await Bun.file(`${linkPath}/custom-agent.md`).text();
      expect(content).toBe("user content");
    });

    test("replaces symlink pointing to wrong target", async () => {
      // Create symlink pointing to wrong location (use platform-appropriate path)
      const wrongTarget = join(tmpdir(), "shaka-test-wrong-target");
      const linkPath = `${testTargetDir}/shaka`;
      await mkdir(testTargetDir, { recursive: true });
      await symlink(wrongTarget, linkPath, "junction");

      await installAssetSymlink(testSourceDir, testTargetDir);

      // Should now point to correct target
      const newTarget = await readlink(linkPath);
      expect(newTarget).toBe(testSourceDir);
    });

    test("keeps the previous assets when publishing the new link fails", async () => {
      const previous = join(testTargetDir, "previous");
      await mkdir(previous, { recursive: true });
      await Bun.write(join(previous, "agent.md"), "old agent");
      const path = join(testTargetDir, "shaka");
      await symlink(previous, path, "junction");
      const before = await readdir(testTargetDir);
      const rename = fs.renameSync;
      let failed = false;
      const publish = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (to === path && !failed) {
          failed = true;
          throw new Error("cannot publish link");
        }
        rename(from, to);
      });
      try {
        await expect(installAssetSymlink(testSourceDir, testTargetDir)).rejects.toThrow(
          "cannot publish link",
        );
        expect(await Bun.file(join(path, "agent.md")).text()).toBe("old agent");
        expect((await readdir(testTargetDir)).sort()).toEqual(before.sort());
      } finally {
        publish.mockRestore();
      }
    });

    test("leaves correct symlink unchanged", async () => {
      // Create correct symlink
      const linkPath = `${testTargetDir}/shaka`;
      await mkdir(testTargetDir, { recursive: true });
      await symlink(testSourceDir, linkPath, "junction");

      // Get original stats
      const originalStats = await lstat(linkPath);

      await installAssetSymlink(testSourceDir, testTargetDir);

      // Symlink should be unchanged (same inode)
      const newStats = await lstat(linkPath);
      expect(newStats.ino).toBe(originalStats.ino);
    });

    test("handles trailing slashes in paths via resolve()", async () => {
      // Create symlink without trailing slash
      const linkPath = `${testTargetDir}/shaka`;
      await mkdir(testTargetDir, { recursive: true });
      await symlink(testSourceDir, linkPath, "junction");

      // Install with trailing slash — should recognize as same path
      await installAssetSymlink(`${testSourceDir}/`, testTargetDir);

      // Symlink should still exist and be valid
      const stats = await lstat(linkPath);
      expect(stats.isSymbolicLink()).toBe(true);
    });

    test.skipIf(process.platform === "win32")(
      "replaces a relative link, even one that names the source from the working directory",
      async () => {
        const { source, target } = await relativeShakaLink();

        await inDirectory(dirname(source), () => installAssetSymlink(source, target));

        expect(await readlink(join(target, "shaka"))).toBe(source);
      },
    );
  });

  describe("uninstallAssetSymlink", () => {
    test("removes symlink pointing to source", async () => {
      // Create symlink
      const linkPath = join(testTargetDir, "shaka");
      await mkdir(testTargetDir, { recursive: true });
      await symlink(testSourceDir, linkPath, "junction");

      await uninstallAssetSymlink(testSourceDir, testTargetDir);

      // Symlink should be gone
      try {
        await lstat(linkPath);
        expect(false).toBe(true); // Should not reach here
      } catch (e: unknown) {
        expect((e as NodeJS.ErrnoException).code).toBe("ENOENT");
      }
    });

    test("preserves symlink pointing elsewhere", async () => {
      // Create symlink pointing to different location (use platform-appropriate path)
      const otherTarget = join(tmpdir(), "shaka-test-other-location");
      const linkPath = join(testTargetDir, "shaka");
      await mkdir(testTargetDir, { recursive: true });
      await symlink(otherTarget, linkPath, "junction");

      await uninstallAssetSymlink(testSourceDir, testTargetDir);

      // Symlink should still exist
      const stats = await lstat(linkPath);
      expect(stats.isSymbolicLink()).toBe(true);
      expect(await readlink(linkPath)).toBe(otherTarget);
    });

    test("preserves real directory", async () => {
      // Create real directory with user content
      const linkPath = `${testTargetDir}/shaka`;
      await mkdir(linkPath, { recursive: true });
      await Bun.write(`${linkPath}/custom.md`, "user content");

      await uninstallAssetSymlink(testSourceDir, testTargetDir);

      // Directory should still exist
      const stats = await lstat(linkPath);
      expect(stats.isDirectory()).toBe(true);
      expect(stats.isSymbolicLink()).toBe(false);
    });

    test("handles non-existent symlink gracefully", async () => {
      // Should not throw
      await uninstallAssetSymlink(testSourceDir, testTargetDir);
    });

    test.skipIf(process.platform === "win32")(
      "keeps a relative link, even one that names the source from the working directory",
      async () => {
        const { source, target } = await relativeShakaLink();

        await inDirectory(dirname(source), () => uninstallAssetSymlink(source, target));

        expect(await readlink(join(target, "shaka"))).toBe(basename(source));
      },
    );
  });

  describe("installPerSkillSymlinks", () => {
    test("creates individual symlinks for each subdirectory", async () => {
      // Create skill subdirectories in source
      await mkdir(join(testSourceDir, "council"), { recursive: true });
      await mkdir(join(testSourceDir, "red-team"), { recursive: true });
      await Bun.write(join(testSourceDir, "council", "SKILL.md"), "# council");
      await Bun.write(join(testSourceDir, "red-team", "SKILL.md"), "# red-team");

      await installPerSkillSymlinks(testSourceDir, testTargetDir);

      // Each skill should have its own symlink
      const councilLink = join(testTargetDir, "council");
      const redteamLink = join(testTargetDir, "red-team");

      expect((await lstat(councilLink)).isSymbolicLink()).toBe(true);
      expect((await lstat(redteamLink)).isSymbolicLink()).toBe(true);
      expect(await readlink(councilLink)).toBe(join(testSourceDir, "council"));
      expect(await readlink(redteamLink)).toBe(join(testSourceDir, "red-team"));
    });

    test("skips files in source directory", async () => {
      await mkdir(join(testSourceDir, "council"), { recursive: true });
      await Bun.write(join(testSourceDir, "README.md"), "readme");

      await installPerSkillSymlinks(testSourceDir, testTargetDir);

      // Only directory gets a symlink
      expect((await lstat(join(testTargetDir, "council"))).isSymbolicLink()).toBe(true);
      try {
        await lstat(join(testTargetDir, "README.md"));
        expect(false).toBe(true);
      } catch (e: unknown) {
        expect((e as NodeJS.ErrnoException).code).toBe("ENOENT");
      }
    });

    test("skips if source directory does not exist", async () => {
      await rm(testSourceDir, { recursive: true, force: true });
      // Should not throw
      await installPerSkillSymlinks(testSourceDir, testTargetDir);
    });

    test("removes the link of a skill that left the source", async () => {
      await mkdir(join(testSourceDir, "council"), { recursive: true });
      await mkdir(join(testSourceDir, "BeCreative"), { recursive: true });
      await installPerSkillSymlinks(testSourceDir, testTargetDir);

      await rm(join(testSourceDir, "BeCreative"), { recursive: true });
      await installPerSkillSymlinks(testSourceDir, testTargetDir);

      expect(await readdir(testTargetDir)).toEqual(["council"]);
    });

    test("removes every link into a source that no longer exists", async () => {
      await mkdir(join(testSourceDir, "council"), { recursive: true });
      await installPerSkillSymlinks(testSourceDir, testTargetDir);

      await rm(testSourceDir, { recursive: true });
      await installPerSkillSymlinks(testSourceDir, testTargetDir);

      expect(await readdir(testTargetDir)).toEqual([]);
    });

    test("leaves folders and links it did not make", async () => {
      const otherSource = join(tmpdir(), "shaka-test-other-source");
      await mkdir(otherSource, { recursive: true });
      await mkdir(join(testTargetDir, "my-skill"), { recursive: true });
      await symlink(otherSource, join(testTargetDir, "user-skill"), "junction");
      await mkdir(join(testSourceDir, "old-skill"), { recursive: true });
      await installPerSkillSymlinks(testSourceDir, testTargetDir);

      await rm(join(testSourceDir, "old-skill"), { recursive: true });
      await installPerSkillSymlinks(testSourceDir, testTargetDir);

      expect((await readdir(testTargetDir)).sort()).toEqual(["my-skill", "user-skill"]);
      await rm(otherSource, { recursive: true, force: true });
    });

    test("keeps a link of the user's to a skill that is still there, under another name", async () => {
      await mkdir(join(testSourceDir, "council"), { recursive: true });
      await mkdir(testTargetDir, { recursive: true });
      await symlink(join(testSourceDir, "council"), join(testTargetDir, "my-council"), "junction");

      await installPerSkillSymlinks(testSourceDir, testTargetDir);

      expect((await readdir(testTargetDir)).sort()).toEqual(["council", "my-council"]);
    });

    test("keeps every link when the source cannot be read", async () => {
      await mkdir(join(testSourceDir, "council"), { recursive: true });
      await installPerSkillSymlinks(testSourceDir, testTargetDir);

      await rm(testSourceDir, { recursive: true });
      await Bun.write(testSourceDir, "not a folder");

      await expect(installPerSkillSymlinks(testSourceDir, testTargetDir)).rejects.toThrow();
      expect(await readdir(testTargetDir)).toEqual(["council"]);
    });

    test("replaces the single link to the whole source from before per-skill links", async () => {
      await installAssetSymlink(testSourceDir, testTargetDir);
      await mkdir(join(testSourceDir, "council"), { recursive: true });

      await installPerSkillSymlinks(testSourceDir, testTargetDir);

      expect(await readdir(testTargetDir)).toEqual(["council"]);
    });

    // Windows junctions always hold absolute targets.
    test.skipIf(process.platform === "win32")(
      "keeps a relative link that leads outside the source, from any working directory",
      async () => {
        await mkdir(join(testSourceDir, "council"), { recursive: true });
        await mkdir(testTargetDir, { recursive: true });
        const source = await realpath(testSourceDir);
        const target = await realpath(testTargetDir);
        // Read from the folder above both, this target is inside the source; read from the
        // link's own folder, where the system reads it, it is not.
        await symlink(join(basename(source), "local-only"), join(target, "custom"));

        await inDirectory(dirname(source), () => installPerSkillSymlinks(source, target));

        expect((await readdir(target)).sort()).toEqual(["council", "custom"]);
      },
    );

    test.skipIf(process.platform === "win32")(
      "keeps a relative link into the source, since Shaka never makes one",
      async () => {
        await mkdir(join(testSourceDir, "council"), { recursive: true });
        await mkdir(testTargetDir, { recursive: true });
        const staleTarget = join("..", basename(testSourceDir), "old-skill");
        await symlink(staleTarget, join(testTargetDir, "old-skill"));

        await installPerSkillSymlinks(testSourceDir, testTargetDir);

        expect((await readdir(testTargetDir)).sort()).toEqual(["council", "old-skill"]);
      },
    );

    test.skipIf(process.platform === "win32")(
      "keeps a relative link in a skills folder that is itself a link",
      async () => {
        await mkdir(join(testSourceDir, "council"), { recursive: true });
        const tmp = await realpath(tmpdir());
        const source = join(tmp, basename(testSourceDir));
        const target = join(tmp, basename(testTargetDir));
        const elsewhere = join(tmp, "shaka-test-elsewhere");
        await mkdir(join(elsewhere, "skills"), { recursive: true });
        await mkdir(join(elsewhere, basename(source), "custom"), { recursive: true });
        await symlink(join(elsewhere, "skills"), target);
        // Read from the folder's name, this target is inside the source; read from the folder
        // the name leads to, where the system reads it, it is not.
        await symlink(join("..", basename(source), "custom"), join(target, "custom"));

        try {
          expect(await realpath(join(target, "custom"))).toBe(
            join(elsewhere, basename(source), "custom"),
          );
          await installPerSkillSymlinks(source, target);
          expect((await readdir(target)).sort()).toEqual(["council", "custom"]);
        } finally {
          await rm(elsewhere, { recursive: true, force: true });
        }
      },
    );
  });

  describe("uninstallPerSkillSymlinks", () => {
    test("removes symlinks pointing into source directory", async () => {
      // Create per-skill symlinks
      await mkdir(join(testSourceDir, "council"), { recursive: true });
      await mkdir(join(testSourceDir, "red-team"), { recursive: true });
      await installPerSkillSymlinks(testSourceDir, testTargetDir);

      await uninstallPerSkillSymlinks(testSourceDir, testTargetDir);

      // Both symlinks should be removed
      try {
        await lstat(join(testTargetDir, "council"));
        expect(false).toBe(true);
      } catch (e: unknown) {
        expect((e as NodeJS.ErrnoException).code).toBe("ENOENT");
      }
    });

    test("preserves symlinks pointing elsewhere", async () => {
      // Create a per-skill symlink from shaka
      await mkdir(join(testSourceDir, "council"), { recursive: true });
      await installPerSkillSymlinks(testSourceDir, testTargetDir);

      // Create a non-shaka symlink
      const otherSource = join(tmpdir(), "shaka-test-other-source");
      await mkdir(otherSource, { recursive: true });
      await symlink(otherSource, join(testTargetDir, "user-skill"), "junction");

      await uninstallPerSkillSymlinks(testSourceDir, testTargetDir);

      // Shaka symlink removed, other preserved
      try {
        await lstat(join(testTargetDir, "council"));
        expect(false).toBe(true);
      } catch (e: unknown) {
        expect((e as NodeJS.ErrnoException).code).toBe("ENOENT");
      }
      expect((await lstat(join(testTargetDir, "user-skill"))).isSymbolicLink()).toBe(true);

      await rm(otherSource, { recursive: true, force: true });
    });

    test("handles non-existent target directory gracefully", async () => {
      await uninstallPerSkillSymlinks(testSourceDir, testTargetDir);
    });
  });

  describe("verifyAssetSymlink", () => {
    test.skipIf(process.platform === "win32")(
      "reports a relative link as wrong, even one that names the source from the working directory",
      async () => {
        const { source, target } = await relativeShakaLink();

        const status = await inDirectory(dirname(source), () =>
          verifyAssetSymlink(source, target, "agents"),
        );

        expect(status).toEqual({
          ok: false,
          issue: `agents symlink points to wrong location: ${basename(source)}`,
        });
      },
    );
  });

  describe("verifyPerSkillSymlinks", () => {
    test("returns ok when all skills have correct symlinks", async () => {
      await mkdir(join(testSourceDir, "council"), { recursive: true });
      await mkdir(join(testSourceDir, "red-team"), { recursive: true });
      await installPerSkillSymlinks(testSourceDir, testTargetDir);

      const result = await verifyPerSkillSymlinks(testSourceDir, testTargetDir, "skills");
      expect(result.ok).toBe(true);
    });

    test("returns ok when source is empty", async () => {
      const result = await verifyPerSkillSymlinks(testSourceDir, testTargetDir, "skills");
      expect(result.ok).toBe(true);
    });

    test("returns ok when source does not exist", async () => {
      await rm(testSourceDir, { recursive: true, force: true });
      const result = await verifyPerSkillSymlinks(testSourceDir, testTargetDir, "skills");
      expect(result.ok).toBe(true);
    });

    test("returns not ok when symlink is missing", async () => {
      await mkdir(join(testSourceDir, "council"), { recursive: true });
      // Don't create the symlink

      const result = await verifyPerSkillSymlinks(testSourceDir, testTargetDir, "skills");
      expect(result.ok).toBe(false);
      expect(result.issue).toContain("council");
    });
  });
});
