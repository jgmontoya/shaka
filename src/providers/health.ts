/**
 * Provider health checks: problems the install files cannot show, such as missing credentials.
 */

import type { ProviderConfigurer, ProviderHealthItem } from "./types";

/** Run a provider's health checks, reporting a check that throws as a failed item. */
export async function checkProviderHealth(
  provider: ProviderConfigurer,
): Promise<ProviderHealthItem[]> {
  try {
    return (await provider.checkHealth?.()) ?? [];
  } catch (error) {
    const issue = error instanceof Error ? error.message : String(error);
    return [{ label: "Health", ok: false, issue }];
  }
}
