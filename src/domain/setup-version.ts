/**
 * The version whose code last set up the providers, kept in `.shaka-version` in
 * Shaka's home. `shaka init` and `shaka reload` record it when every provider
 * installs. A record that differs from the files means the providers were set up by
 * other code than the files now in place, as after an update by an older Shaka.
 */

import { join } from "node:path";
import { getCurrentVersion } from "./version";

export const SETUP_VERSION_FILE = ".shaka-version";

export interface StaleSetup {
  /** The version of the files now in place. */
  readonly current: string;
  /** The version that last set up the providers, or null when none is recorded. */
  readonly recorded: string | null;
}

/** Record that this version's code set up the providers. */
export async function recordSetupVersion(shakaHome: string): Promise<void> {
  await Bun.write(join(shakaHome, SETUP_VERSION_FILE), `${getCurrentVersion()}\n`);
}

async function readSetupVersion(shakaHome: string): Promise<string | null> {
  const file = Bun.file(join(shakaHome, SETUP_VERSION_FILE));
  if (!(await file.exists())) return null;
  return (await file.text()).trim() || null;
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
