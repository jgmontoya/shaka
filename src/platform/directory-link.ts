import { randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { lstat, stat, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isLinkTo, readSymlinkTarget, removeLink } from "./paths";

/** Create a directory link or retarget an existing one. Leave real entries alone. */
export async function ensureDirectoryLink(
  target: string,
  path: string,
): Promise<"linked" | "unchanged" | "occupied"> {
  // Creating a link can succeed even when the checkout is incomplete.
  if (!(await stat(target)).isDirectory()) throw new Error(`${target} is not a directory`);
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Create exclusively so a competing install or a new user file wins.
    await symlink(target, path, "junction");
    return "linked";
  }

  // readlink also recognizes junctions on Bun versions where lstat does not.
  const current = await readSymlinkTarget(path);
  if (current === null) return "occupied";
  if (isLinkTo(current, target)) return "unchanged";

  const staged = join(dirname(path), `.shaka-link-${randomUUID()}`);
  await symlink(target, staged, "junction");
  try {
    if (process.platform === "win32") {
      await replaceJunction(staged, path);
    } else {
      renameSync(staged, path);
    }
  } catch (error) {
    await removeLink(staged).catch(() => {});
    throw error;
  }
  return "linked";
}

// Windows cannot rename over a directory junction. Keep the old one for
// rollback and do both renames without yielding to the event loop.
async function replaceJunction(staged: string, path: string): Promise<void> {
  const previous = `${staged}.previous`;
  renameSync(path, previous);
  try {
    renameSync(staged, path);
  } catch (error) {
    try {
      renameSync(previous, path);
    } catch (restoreError) {
      throw new Error(
        `Could not replace ${path} (${error}) or restore it (${restoreError}). The previous junction is at ${previous}.`,
      );
    }
    throw error;
  }
  await removeLink(previous);
}
