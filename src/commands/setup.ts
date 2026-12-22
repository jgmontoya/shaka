/**
 * The setup `shaka init` and `shaka reload` share, so that either one completes it.
 * They differ only in where the providers and names come from: init asks, reload
 * reads config.json.
 */

import { clearCurrentSetupVersion, recordSetupVersion } from "../domain/setup-version";
import { installCommandsForProviders } from "../providers/command-orchestrator";
import { warnAboutProviderHealth } from "../providers/health";
import { createProvider } from "../providers/registry";
import type { ProviderConfigurer, ProviderName } from "../providers/types";
import type { HomeSetup } from "../services/init-service";

/** Invalidate an earlier success before the command can change any setup files. */
export async function beginSetup(shakaHome: string): Promise<void> {
  try {
    await clearCurrentSetupVersion(shakaHome);
  } catch (error) {
    console.error(
      `ERROR: Cannot clear the setup version: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

/** Install each provider, with its commands and MCP server. Returns the labels of those not fully set up. */
async function installProviders(names: ProviderName[], shakaHome: string): Promise<string[]> {
  const installed: ProviderConfigurer[] = [];
  const failed = new Set<string>();

  for (const name of names) {
    const provider = createProvider(name);
    const result = await provider.install({ shakaHome });
    if (result.ok) {
      console.log(`  ✓ Installed ${provider.label} configuration`);
      installed.push(provider);
    } else {
      console.error(
        `  ✗ Failed to install ${provider.label} configuration: ${result.error.message}`,
      );
      failed.add(provider.label);
    }
  }

  // Install commands via orchestrator (discovery + manifest written once)
  if (installed.length > 0) {
    const withoutCommands = await installCommandsForProviders(shakaHome, installed);
    for (const provider of withoutCommands) failed.add(provider.label);
  }

  for (const provider of installed) {
    const registered = await provider.registerMcpServer?.({ shakaHome });
    if (registered && !registered.ok) {
      console.error(
        `  ✗ Failed to register MCP server for ${provider.label}: ${registered.error.message}`,
      );
      failed.add(provider.label);
    } else if (registered) {
      console.log(`  ✓ Registered Shaka MCP server with ${provider.label}`);
    }
  }
  await warnAboutProviderHealth(installed, { shakaHome });

  return [...failed];
}

function logCreatedItems({ symlinks, files }: HomeSetup): void {
  if (symlinks.length > 0) {
    console.log("\nLinked:");
    for (const link of symlinks) console.log(`  ${link}`);
  }
  if (files.length > 0) {
    console.log("\nCreated files:");
    for (const file of files) console.log(`  ${file}`);
  }
}

/** Set up `providers` for a home that is ready, and record this version once all of them are. */
export async function setUpProviders(
  shakaHome: string,
  home: HomeSetup,
  providers: ProviderName[],
): Promise<void> {
  const failed = await installProviders(providers, shakaHome);
  logCreatedItems(home);

  // Fail loudly on a partial setup: a half-wired provider is worse than an
  // aborted run that says exactly what to fix.
  if (failed.length > 0) {
    console.error(`\n❌ Setup incomplete for: ${failed.join(", ")}.`);
    console.error("   Fix the error above, then run `shaka reload`.");
    process.exit(1);
  }

  await recordSetupVersion(shakaHome);
}
