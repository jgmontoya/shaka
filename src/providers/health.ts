/**
 * Provider health checks: problems the install files cannot show, such as Codex skipping hooks
 * the user has not approved.
 */

import type { InstallConfig, ProviderConfigurer, ProviderHealthItem } from "./types";

/** Run a provider's health checks, reporting a check that throws as a failed item. */
export async function checkProviderHealth(
  provider: ProviderConfigurer,
  config: InstallConfig,
): Promise<ProviderHealthItem[]> {
  try {
    return (await provider.checkHealth?.(config)) ?? [];
  } catch (error) {
    const issue = error instanceof Error ? error.message : String(error);
    return [{ label: "Health", ok: false, issue }];
  }
}

/** Warn about each failed health check, so an install does not end on a silent problem. */
export async function warnAboutProviderHealth(
  providers: ProviderConfigurer[],
  config: InstallConfig,
): Promise<void> {
  for (const provider of providers) {
    for (const item of await checkProviderHealth(provider, config)) {
      if (item.ok) continue;
      const detail = item.issue ? `: ${item.issue}` : "";
      console.error(`  ⚠ ${provider.label} ${item.label.toLowerCase()}${detail}`);
    }
  }
}
