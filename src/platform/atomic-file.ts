/** Replacing a file's content in one step. */

import { randomUUID } from "node:crypto";
import { open, readlink, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * The file `path` names: where its links lead, even to a file that does not
 * exist yet, or `path` itself when nothing is there.
 */
async function resolveTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  // Nothing is at the end of the path: either nothing is there at all, or a
  // link leads to a file that does not exist yet.
  let destination: string;
  try {
    destination = await readlink(path);
  } catch (error) {
    if (isMissing(error)) return path;
    throw error;
  }
  return resolveTarget(resolve(dirname(path), destination));
}

async function permissionsOf(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mode & 0o777;
  } catch {
    return undefined;
  }
}

/**
 * Replace a file's content in one step, so no reader ever sees half of it.
 * A link is followed, and the file it leads to is the one replaced, unless
 * `followLink` is false: then a regular file takes the link's place. The new
 * file keeps the old one's permissions; a file that did not exist gets the
 * default ones.
 */
export async function replaceFileAtomically(
  path: string,
  content: string,
  { followLink = true }: { followLink?: boolean } = {},
): Promise<void> {
  const target = followLink ? await resolveTarget(path) : path;
  const permissions = await permissionsOf(target);
  const tempPath = join(dirname(target), `.${basename(target)}.tmp.${process.pid}.${randomUUID()}`);
  try {
    // Creating the file with the old permissions keeps it from ever being more
    // open than the file it replaces; chmod restores bits the umask cleared.
    const handle = await open(tempPath, "wx", permissions);
    try {
      await handle.writeFile(content, "utf8");
      if (permissions !== undefined) await handle.chmod(permissions);
    } finally {
      await handle.close();
    }
    await rename(tempPath, target);
  } finally {
    await unlink(tempPath).catch(() => {});
  }
}
