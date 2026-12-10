import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdtemp, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceFileAtomically } from "../../../src/platform/atomic-file";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "shaka-atomic-file-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("replaceFileAtomically", () => {
  test("creates a file that does not exist yet", async () => {
    const path = join(dir, "settings.json");

    await replaceFileAtomically(path, "first");

    expect(await Bun.file(path).text()).toBe("first");
  });

  test("replaces the whole content and leaves nothing else behind", async () => {
    const path = join(dir, "settings.json");
    await Bun.write(path, "a much longer first version");

    await replaceFileAtomically(path, "second");

    expect(await Bun.file(path).text()).toBe("second");
    expect(await readdir(dir)).toEqual(["settings.json"]);
  });

  test.skipIf(process.platform === "win32").each([0o600, 0o640, 0o664])(
    "keeps the permissions of the file it replaces (%o)",
    async (mode) => {
      const path = join(dir, "settings.json");
      await Bun.write(path, "first");
      await chmod(path, mode);

      await replaceFileAtomically(path, "second");

      expect((await stat(path)).mode & 0o777).toBe(mode);
    },
  );

  test.skipIf(process.platform === "win32")(
    "writes through a link, so a linked dotfile stays linked",
    async () => {
      const target = join(dir, "dotfiles-settings.json");
      const link = join(dir, "settings.json");
      await Bun.write(target, "first");
      await symlink(target, link);

      await replaceFileAtomically(link, "second");

      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect(await Bun.file(target).text()).toBe("second");
    },
  );

  test.skipIf(process.platform === "win32")(
    "writes through a link whose file does not exist yet, so the link stays",
    async () => {
      const target = join(dir, "dotfiles-settings.json");
      const link = join(dir, "settings.json");
      await symlink(target, link);

      await replaceFileAtomically(link, "first");

      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect(await Bun.file(target).text()).toBe("first");
    },
  );

  test.skipIf(process.platform === "win32")(
    "refuses a link that leads nowhere it can resolve, and leaves the link as it was",
    async () => {
      const first = join(dir, "first.json");
      const second = join(dir, "second.json");
      await symlink(second, first);
      await symlink(first, second);

      await expect(replaceFileAtomically(first, "content")).rejects.toThrow();

      expect((await lstat(first)).isSymbolicLink()).toBe(true);
    },
  );

  test.skipIf(process.platform === "win32")(
    "puts a regular file in place of a link when told not to follow it",
    async () => {
      const target = join(dir, "elsewhere.json");
      const link = join(dir, "settings.json");
      await Bun.write(target, "first");
      await symlink(target, link);

      await replaceFileAtomically(link, "second", { followLink: false });

      expect((await lstat(link)).isFile()).toBe(true);
      expect(await Bun.file(link).text()).toBe("second");
      expect(await Bun.file(target).text()).toBe("first");
    },
  );
});
