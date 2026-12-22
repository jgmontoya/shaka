/**
 * CLI handler for `shaka reload` command.
 *
 * Sets Shaka up again from the files now in place, for the providers and names in
 * config.json: the same setup as `shaka init`, without its questions.
 *
 * Use after changing hooks, commands or standing orders, or after a `git pull`.
 */

import { Command } from "commander";
import { ensureConfigComplete, loadConfig, resolveShakaHome } from "../domain/config";
import { getEnabledProviderNames } from "../providers/registry";
import { InitService } from "../services/init-service";
import { beginSetup, setUpProviders } from "./setup";

async function reload(shakaHome: string): Promise<void> {
  await beginSetup(shakaHome);

  // Backfill missing config fields (e.g., permissions added in v0.4.0)
  await ensureConfigComplete(shakaHome);

  const config = await loadConfig(shakaHome);
  if (!config) {
    console.error("ERROR: No config found. Run `shaka init` first.");
    process.exit(1);
  }

  const providers = getEnabledProviderNames(config);
  if (providers.length === 0) {
    console.error("ERROR: No providers enabled in config. Run `shaka init` first.");
    process.exit(1);
  }

  console.log("Reloading configuration...\n");

  const home = await new InitService({ shakaHome }).setUpHome();
  if (!home.ok) {
    console.error(`ERROR: ${home.error.message}`);
    process.exit(1);
  }

  await setUpProviders(shakaHome, home.value, providers);
  console.log("\nDone. Restart your provider session to pick up changes.");
}

export function createReloadCommand(): Command {
  return new Command("reload")
    .description("Set Shaka up again from its current files (hooks, skills, commands, user files)")
    .action(async () => {
      const shakaHome = resolveShakaHome({
        SHAKA_HOME: process.env.SHAKA_HOME,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
      });

      await reload(shakaHome);
    });
}
