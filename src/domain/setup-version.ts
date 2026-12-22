/**
 * A matching `.shaka-version` means setup completed with the installed code.
 * Clear a match before changing the installation, and record this version
 * only when the home and every provider are ready.
 */

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { getCurrentVersion } from "./version";

export const SETUP_VERSION_FILE = ".shaka-version";

export interface StaleSetup {
  /** The version of the files now in place. */
  readonly current: string;
  /** The version that last set up the providers, or null when none is recorded. */
  readonly recorded: string | null;
}

/** Keep an older version for diagnostics. A match would hide an interrupted or failed rerun. */
export async function clearCurrentSetupVersion(shakaHome: string): Promise<void> {
  if ((await readSetupVersion(shakaHome)) === getCurrentVersion()) {
    await rm(join(shakaHome, SETUP_VERSION_FILE), { force: true });
  }
}

/** Record that this version's code set up the providers. */
export async function recordSetupVersion(shakaHome: string): Promise<void> {
  await Bun.write(join(shakaHome, SETUP_VERSION_FILE), `${getCurrentVersion()}\n`);
}

async function readSetupVersion(shakaHome: string): Promise<string | null> {
  try {
    return (await Bun.file(join(shakaHome, SETUP_VERSION_FILE)).text()).trim() || null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Both versions when the providers were set up by another version than the files; null otherwise. */
export async function findStaleSetup(shakaHome: string): Promise<StaleSetup | null> {
  const current = getCurrentVersion();
  const recorded = await readSetupVersion(shakaHome);
  return recorded === current ? null : { current, recorded };
}

/** One sentence that names both versions, for doctor and the session-start notice. */
export function describeStaleSetup({ current, recorded }: StaleSetup): string {
  return recorded
    ? `Shaka's files are version ${current}, but version ${recorded} set up the providers.`
    : `Shaka's files are version ${current}, but no completed setup is recorded.`;
}
