/**
 * Whether a provider delivers Shaka's standing instructions itself, from an
 * always-loaded file, so session-start can spend those bytes on memory instead.
 */

import { createProvider, isProviderName } from "./registry";

/**
 * True only when `provider` names a provider whose copy of the instructions is
 * confirmed current. When the check itself fails, session-start delivers them.
 */
export async function loadsStandingInstructions(
  provider: string | undefined,
  shakaHome: string,
): Promise<boolean> {
  if (!isProviderName(provider)) return false;
  try {
    const status = await createProvider(provider).instructionChannelStatus?.({ shakaHome });
    return status === "current";
  } catch {
    return false;
  }
}
