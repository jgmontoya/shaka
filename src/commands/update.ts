/**
 * CLI handler for `shaka update` command.
 *
 * Safe upgrade path using git tags as release points.
 * Checks latest tag BEFORE changing any files. Warns on major version bumps.
 *
 * Flow: git fetch --tags → find latest vX.Y.Z tag → compare → confirm if major
 *       → git merge --ff-only <tag> → bun install → shaka init in a new process
 */

import { join } from "node:path";
import { createInterface } from "node:readline";
import { Command } from "commander";
import {
  type ShakaConfig,
  ensureConfigComplete,
  loadConfig,
  resolveShakaHome,
} from "../domain/config";
import {
  compareSemver,
  findLatestTag,
  getCurrentVersion,
  isMajorUpgrade,
  parseSemver,
} from "../domain/version";
import { resolveFromModule } from "../platform/paths";
import { getEnabledProviderNames } from "../providers/registry";
import { printOpencodeSummarizationHint } from "./hints";

export interface UpdateInfo {
  localVersion: string;
  latestTag: string | null;
  latestVersion: string | null;
  isMajor: boolean;
}

async function run(args: string[], cwd: string): Promise<{ stdout: string; ok: boolean }> {
  const proc = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "pipe" });
  const exitCode = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  return { stdout: stdout.trim(), ok: exitCode === 0 };
}

function getRepoRoot(): string {
  // Resolve from this file's location — works regardless of cwd.
  // src/commands/update.ts → ../../ = repo root
  return resolveFromModule(import.meta.url, "../..");
}

async function checkForUpdate(repoRoot: string): Promise<UpdateInfo> {
  const localVersion = getCurrentVersion();

  // Fetch tags from remote
  const fetchResult = await run(["git", "fetch", "--tags"], repoRoot);
  if (!fetchResult.ok) {
    return { localVersion, latestTag: null, latestVersion: null, isMajor: false };
  }

  const latestTag = await findLatestTag(repoRoot);
  if (!latestTag) {
    return { localVersion, latestTag: null, latestVersion: null, isMajor: false };
  }

  const latestVersion = latestTag.startsWith("v") ? latestTag.slice(1) : latestTag;

  return {
    localVersion,
    latestTag,
    latestVersion,
    isMajor: isMajorUpgrade(localVersion, latestVersion),
  };
}

async function confirm(message: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  return new Promise((resolve) => {
    rl.question(message, (answer) => {
      rl.close();
      resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
    });
  });
}

async function confirmMajorUpgrade(info: UpdateInfo): Promise<boolean> {
  const remoteVer = parseSemver(info.latestVersion ?? "");
  const localVer = parseSemver(info.localVersion);
  const majorLabel = localVer && remoteVer ? `${localVer.major}.x → ${remoteVer.major}.x` : "";

  console.log(`⚠️  Major version upgrade (${majorLabel})`);
  console.log("   system/ will be updated. user/, memory/, and customizations/ are preserved.");
  console.log("   Review the changelog before upgrading.\n");

  const ok = await confirm("   Continue? [y/N] ");
  if (!ok) {
    console.log("\nUpgrade cancelled. Your installation is unchanged.");
  }
  return ok;
}

/**
 * Init args replayed after update, derived from the provider registry so a
 * newly registered provider can never be silently dropped from the replay.
 * Returns null when no providers are enabled (stale or pre-tracking config).
 * `--defaults` skips name prompts — names are already in config.json.
 */
export function buildReinitArgs(config: ShakaConfig | null): string[] | null {
  const providers = config ? getEnabledProviderNames(config) : [];
  if (providers.length === 0) return null;
  return ["--defaults", ...providers.map((name) => `--${name}`)];
}

/**
 * Render what an update would do, for `--dry-run`. Pure — reads config, never
 * mutates it, so the preview must not rely on ensureConfigComplete backfill
 * (buildReinitArgs handles pre-backfill configs).
 */
export function buildUpdatePlan(info: UpdateInfo, config: ShakaConfig | null): string {
  const lines = ["Dry run — no changes made.", ""];

  lines.push(`Would update: v${info.localVersion} → v${info.latestVersion}`);
  if (info.isMajor) {
    lines.push("Major version upgrade — a real run asks for confirmation (skip with --force).");
  }
  lines.push("", `  1. git merge --ff-only ${info.latestTag}`, "  2. bun install");

  const args = buildReinitArgs(config);
  if (args) {
    lines.push(`  3. shaka init ${args.join(" ")}`);
  } else {
    lines.push(
      "  3. ⚠️  No providers enabled in config.json — re-initialization would be refused.",
      "     Run `shaka init` to select providers, or `shaka doctor --fix` to auto-detect.",
    );
  }

  lines.push(
    "",
    "system/ is a symlink into the repo, so its content updates with the merge.",
    "user/, memory/, customizations/, skills/, and config.json are preserved.",
  );
  return lines.join("\n");
}

/**
 * Run `shaka init` from the files now in `repoRoot`, in a new process. This process
 * loaded the previous version's code at startup, and importing init here returns that copy.
 */
export async function runInit(repoRoot: string, args: string[]): Promise<boolean> {
  const proc = Bun.spawn([process.execPath, join(repoRoot, "src", "index.ts"), "init", ...args], {
    stdio: ["inherit", "inherit", "inherit"],
  });
  return (await proc.exited) === 0;
}

async function checkoutAndInit(repoRoot: string, tag: string): Promise<boolean> {
  console.log(`Updating to ${tag}...`);
  const mergeResult = await run(["git", "merge", "--ff-only", tag], repoRoot);
  if (!mergeResult.ok) {
    console.error(
      "ERROR: Fast-forward to tag failed. You may have local commits ahead of the tag.",
    );
    console.error("       Stash or commit your changes, then retry.");
    return false;
  }

  console.log("Installing dependencies...");
  const installResult = await run(["bun", "install"], repoRoot);
  if (!installResult.ok) {
    console.error("ERROR: bun install failed.");
    return false;
  }

  console.log("Re-initializing...\n");

  // Lets this version read the providers from a config older than 0.4, which lacks
  // `permissions`. Init, from the new files, completes the fields that version adds.
  await ensureConfigComplete(resolveShakaHome());

  // Read config to determine which providers the user originally selected
  const config = await loadConfig();
  const args = buildReinitArgs(config);

  // No providers enabled — config exists but is stale or from before provider tracking
  if (!args) {
    console.log("⚠️  No providers enabled in config.json.");
    console.log(
      "   Run `shaka init` to select providers, or `shaka doctor --fix` to auto-detect.\n",
    );
    return false;
  }

  return runInit(repoRoot, args);
}

export function createUpdateCommand(): Command {
  return new Command("update")
    .description("Update Shaka to the latest stable release")
    .option("--force", "Skip major version confirmation")
    .option("--dry-run", "Show what an update would do without changing anything")
    .action(async (options) => {
      const repoRoot = getRepoRoot();

      console.log("Checking for updates...\n");
      const info = await checkForUpdate(repoRoot);

      if (!info.latestTag || !info.latestVersion) {
        console.error("ERROR: No release tags found. Check your git remote.");
        process.exit(1);
      }

      if (compareSemver(info.localVersion, info.latestVersion) >= 0) {
        console.log(`Already up to date (v${info.localVersion}).`);
        return;
      }

      if (options.dryRun) {
        console.log(buildUpdatePlan(info, await loadConfig()));
        return;
      }

      console.log(`  Current: v${info.localVersion}`);
      console.log(`  Latest:  v${info.latestVersion} (${info.latestTag})\n`);

      if (info.isMajor && !options.force) {
        const confirmed = await confirmMajorUpgrade(info);
        if (!confirmed) return;
        console.log();
      }

      const success = await checkoutAndInit(repoRoot, info.latestTag);
      if (!success) process.exit(1);

      console.log(`\n✅ Shaka updated: v${info.localVersion} → v${info.latestVersion}`);

      const shakaHome = resolveShakaHome({
        SHAKA_HOME: process.env.SHAKA_HOME,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
      });
      await printOpencodeSummarizationHint(shakaHome);
    });
}
