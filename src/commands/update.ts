/**
 * CLI handler for `shaka update` command.
 *
 * Safe upgrade path using git tags as release points.
 * Checks latest tag BEFORE changing any files. Warns on major version bumps.
 *
 * Flow: git fetch --tags → find latest vX.Y.Z tag → compare → confirm if major
 *       → git merge --ff-only <tag> → bun install --frozen-lockfile
 *       → shaka init in a new process
 */

import { join } from "node:path";
import { createInterface } from "node:readline";
import { Command } from "commander";
import {
  ensureConfigComplete,
  loadConfig,
  resolveShakaHome,
  type ShakaConfig,
} from "../domain/config";
import {
  compareSemver,
  findLatestTag,
  getCurrentVersion,
  isMajorUpgrade,
  parseSemver,
} from "../domain/version";
import { resolveFromModule } from "../platform/paths";
import { type ProcessResult, runProcess } from "../platform/process-runner";
import { getEnabledProviderNames } from "../providers/registry";
import { printOpencodeSummarizationHint } from "./hints";
import { beginSetup } from "./setup";

/** A plain install can rewrite bun.lock, and git then refuses to fast-forward the next update. */
const INSTALL = ["install", "--frozen-lockfile"];

export interface UpdateInfo {
  localVersion: string;
  latestTag: string | null;
  latestVersion: string | null;
  isMajor: boolean;
}

function git(repoRoot: string, ...args: string[]): Promise<ProcessResult> {
  return runProcess({ command: "git", args, cwd: repoRoot });
}

/** Stop the update: what went wrong, what the failed command printed, and what to do next. */
function stop(...paragraphs: string[]): never {
  console.error(`ERROR: ${paragraphs.map((text) => text.trim()).join("\n\n")}`);
  process.exit(1);
}

function getRepoRoot(): string {
  // Resolve from this file's location — works regardless of cwd.
  // src/commands/update.ts → ../../ = repo root
  return resolveFromModule(import.meta.url, "../..");
}

async function checkForUpdate(repoRoot: string): Promise<UpdateInfo> {
  const localVersion = getCurrentVersion();

  // Fetch tags from remote
  const fetched = await git(repoRoot, "fetch", "--tags");
  if (fetched.exitCode !== 0) stop("Could not fetch the release tags.", fetched.stderr);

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

/**
 * Stop unless this Bun can run `tag`. The release's own package.json says which Bun it needs,
 * and it is read before the merge: an install that fails after it leaves the new files without
 * their packages.
 */
async function requireBun(repoRoot: string, tag: string): Promise<void> {
  const manifest = await git(repoRoot, "show", `${tag}:package.json`);
  const range = manifest.exitCode === 0 ? JSON.parse(manifest.stdout).engines?.bun : undefined;
  if (!range || Bun.semver.satisfies(Bun.version, range)) return;

  stop(
    `${tag} needs Bun ${range}, and this is ${Bun.version}. Nothing changed.`,
    "Install a matching Bun version, then run `shaka update` again.",
  );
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
  lines.push("", `  1. git merge --ff-only ${info.latestTag}`, `  2. bun ${INSTALL.join(" ")}`);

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

/** Git's own advice is left out: it says to commit the changes, which blocks every update. */
async function fastForward(repoRoot: string, tag: string): Promise<void> {
  const quiet = ["-c", "advice.commitBeforeMerge=false", "-c", "advice.diverging=false"];
  const merged = await git(repoRoot, ...quiet, "merge", "--ff-only", tag);
  if (merged.exitCode === 0) return;

  stop(
    `Could not fast-forward to ${tag}. Nothing changed.`,
    merged.stderr,
    `An update stops at files it would overwrite, and at commits of your own. In ${repoRoot}:
  - Changed files: \`git stash\` sets them aside, \`git checkout HEAD <file>\` discards them.
  - Untracked files: move or delete them.
  - Your own commits: \`git branch my-changes\` keeps them, then \`git reset --keep v${getCurrentVersion()}\` takes them off this branch.`,
    "Then run `shaka update` again.",
  );
}

async function installPackages(repoRoot: string, tag: string, shakaHome: string): Promise<void> {
  const installed = await runProcess({ command: process.execPath, args: INSTALL, cwd: repoRoot });
  if (installed.exitCode === 0) return;

  const init = ["shaka init", ...(buildReinitArgs(await loadConfig(shakaHome)) ?? [])].join(" ");
  stop(
    `The files are now at ${tag}, but their packages could not be installed.`,
    installed.stderr,
    `To finish the update, fix that, then in ${repoRoot} run \`bun ${INSTALL.join(" ")}\`, then \`${init}\`.`,
  );
}

async function checkoutAndInit(repoRoot: string, tag: string, shakaHome: string): Promise<boolean> {
  console.log(`Updating to ${tag}...`);
  await fastForward(repoRoot, tag);
  // Compare with the release now on disk, preserving the version we're upgrading from.
  await beginSetup(shakaHome);

  console.log("Installing dependencies...");
  await installPackages(repoRoot, tag, shakaHome);

  console.log("Re-initializing...\n");

  // Lets this version read the providers from a config older than 0.4, which lacks
  // `permissions`. Init, from the new files, completes the fields that version adds.
  await ensureConfigComplete(shakaHome);

  // Read config to determine which providers the user originally selected
  const config = await loadConfig(shakaHome);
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
      // Resolved first, so a SHAKA_HOME it refuses stops the update before any file changes.
      const shakaHome = resolveShakaHome();
      const repoRoot = getRepoRoot();

      console.log("Checking for updates...\n");
      const info = await checkForUpdate(repoRoot);

      if (!info.latestTag || !info.latestVersion) {
        stop("No release tags found. Check your git remote.");
      }

      if (compareSemver(info.localVersion, info.latestVersion) >= 0) {
        console.log(`Already up to date (v${info.localVersion}).`);
        return;
      }

      await requireBun(repoRoot, info.latestTag);

      if (options.dryRun) {
        console.log(buildUpdatePlan(info, await loadConfig(shakaHome)));
        return;
      }

      console.log(`  Current: v${info.localVersion}`);
      console.log(`  Latest:  v${info.latestVersion} (${info.latestTag})\n`);

      if (info.isMajor && !options.force) {
        const confirmed = await confirmMajorUpgrade(info);
        if (!confirmed) return;
        console.log();
      }

      const success = await checkoutAndInit(repoRoot, info.latestTag, shakaHome);
      if (!success) process.exit(1);

      console.log(`\n✅ Shaka updated: v${info.localVersion} → v${info.latestVersion}`);
      await printOpencodeSummarizationHint(shakaHome);
    });
}
