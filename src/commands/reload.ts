/**
 * CLI handler for `shaka reload` command.
 *
 * Re-discovers hooks from system/hooks/ and customizations/hooks/,
 * then regenerates provider configurations (settings.json, opencode plugin).
 * Also reinstalls agents and skills symlinks.
 *
 * Use after adding, removing, or modifying hook files.
 */

import { Command } from "commander";
import {
  ensureConfigComplete,
  isPermissionsManaged,
  loadConfig,
  resolveShakaHome,
} from "../domain/config";
import { installCommandsForProviders } from "../providers/command-orchestrator";
import { warnAboutProviderHealth } from "../providers/health";
import { createProvider, getEnabledProviderNames } from "../providers/registry";
import type { ProviderConfigurer } from "../providers/types";

async function reloadProviders(shakaHome: string): Promise<void> {
  // Backfill missing config fields (e.g., permissions added in v0.4.0)
  await ensureConfigComplete(shakaHome);

  const config = await loadConfig(shakaHome);
  if (!config) {
    console.error("ERROR: No config found. Run `shaka init` first.");
    process.exit(1);
  }

  const providerNames = getEnabledProviderNames(config);

  if (providerNames.length === 0) {
    console.error("ERROR: No providers enabled in config. Run `shaka init` first.");
    process.exit(1);
  }

  console.log("Reloading configuration...\n");

  const permissionMode = isPermissionsManaged(config) ? undefined : "skip";

  const installedProviders: ProviderConfigurer[] = [];
  const failedProviders: string[] = [];
  for (const providerName of providerNames) {
    const provider = createProvider(providerName);
    const result = await provider.install({ shakaHome, permissionMode });
    if (!result.ok) {
      console.error(`  ✗ Failed to reload ${provider.label}: ${result.error.message}`);
      failedProviders.push(providerName);
    } else {
      console.log(`  ✓ Reloaded ${provider.label} configuration`);
      installedProviders.push(provider);
    }
  }

  if (installedProviders.length > 0) {
    await installCommandsForProviders(shakaHome, installedProviders);
  }
  await warnAboutProviderHealth(installedProviders);

  // Fail loudly on partial reloads — a half-wired provider is worse than an
  // aborted run that says exactly what to fix.
  if (failedProviders.length > 0) {
    console.error(`\n❌ Reload incomplete — failed for: ${failedProviders.join(", ")}.`);
    console.error("   Fix the error above, then re-run `shaka reload`.");
    process.exit(1);
  }

  console.log("\nDone. Restart your provider session to pick up changes.");
}

export function createReloadCommand(): Command {
  return new Command("reload")
    .description("Reload provider configuration (hooks, agents, skills)")
    .action(async () => {
      const shakaHome = resolveShakaHome({
        SHAKA_HOME: process.env.SHAKA_HOME,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
      });

      await reloadProviders(shakaHome);
    });
}
