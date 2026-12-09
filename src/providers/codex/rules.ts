/**
 * The rules file Shaka keeps in Codex's home: commands Codex asks about before
 * it runs them, and refuses where nobody can answer (`codex exec`, approval
 * policy "never").
 *
 * A rule matches the words a command starts with, so a flag that comes later
 * (`git push origin main --force`) or a command inside a script gets past it.
 */

import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Result, err, ok } from "../../domain/result";
import { replaceFileAtomically } from "../../platform/atomic-file";
import type { ComponentStatus } from "../types";
import type { CodexCommandRunner } from "./cli";

const RULES_FILE = "shaka.rules";

export const CODEX_RULES = `# Shaka rewrites this file on every "shaka reload", so edits here are lost.
# To keep Shaka out of Codex's rules, set permissions.managed to false in
# Shaka's config.json and delete this file.

prefix_rule(
    pattern = ["rm", ["-rf", "-fr", "-Rf", "-fR"], ["/", "~"]],
    decision = "prompt",
    justification = "This deletes the whole filesystem or the home directory.",
)
prefix_rule(
    pattern = ["sudo", "rm", ["-rf", "-fr", "-Rf", "-fR"], ["/", "~"]],
    decision = "prompt",
    justification = "This deletes the whole filesystem or the home directory.",
)
prefix_rule(
    pattern = ["diskutil", ["eraseDisk", "eraseVolume", "zeroDisk", "secureErase", "partitionDisk"]],
    decision = "prompt",
    justification = "Erasing or repartitioning a disk cannot be undone.",
)
prefix_rule(
    pattern = ["diskutil", "apfs", ["deleteContainer", "eraseVolume"]],
    decision = "prompt",
    justification = "Erasing an APFS container or volume cannot be undone.",
)
prefix_rule(
    pattern = ["git", "push", ["--force", "-f"]],
    decision = "prompt",
    justification = "A force push can overwrite commits on the remote. Prefer --force-with-lease.",
)
prefix_rule(
    pattern = ["gh", "repo", "delete"],
    decision = "prompt",
    justification = "Deleting a GitHub repository cannot be undone.",
)
prefix_rule(
    pattern = ["gh", "repo", "edit", "--visibility", "public"],
    decision = "prompt",
    justification = "This makes a GitHub repository public.",
)
prefix_rule(
    pattern = ["gh", "repo", "edit", "--visibility=public"],
    decision = "prompt",
    justification = "This makes a GitHub repository public.",
)
`;

function rulesPath(codexHome: string): string {
  return join(codexHome, "rules", RULES_FILE);
}

/**
 * Why Codex would not load these rules, or null when it would. Codex drops
 * every rules file, the user's own included, when one of them fails to load,
 * so nothing goes into its rules directory unchecked.
 */
async function findLoadError(
  rules: string,
  runCommand: CodexCommandRunner,
): Promise<string | null> {
  const directory = await mkdtemp(join(tmpdir(), "shaka-codex-rules-"));
  try {
    const candidate = join(directory, RULES_FILE);
    await Bun.write(candidate, rules);
    const { exitCode, stderr } = await runCommand([
      "codex",
      "execpolicy",
      "check",
      "--rules",
      candidate,
      "--",
      "true",
    ]);
    return exitCode === 0 ? null : stderr || `codex execpolicy check exited with ${exitCode}`;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Put Shaka's rules in place, or leave none there when this Codex will not load them. */
export async function installCodexRules(
  codexHome: string,
  runCommand: CodexCommandRunner,
): Promise<Result<void, Error>> {
  const loadError = await findLoadError(CODEX_RULES, runCommand);
  if (loadError !== null) {
    await uninstallCodexRules(codexHome);
    return err(new Error(loadError));
  }

  await mkdir(join(codexHome, "rules"), { recursive: true });
  // Codex skips a linked rules file, so a link here gives way to a regular file.
  await replaceFileAtomically(rulesPath(codexHome), CODEX_RULES, { followLink: false });
  return ok(undefined);
}

export async function uninstallCodexRules(codexHome: string): Promise<void> {
  await rm(rulesPath(codexHome), { force: true });
}

export async function checkCodexRules(codexHome: string): Promise<ComponentStatus> {
  const path = rulesPath(codexHome);
  const file = await lstat(path).catch(() => null);

  if (file === null) {
    return { ok: false, issue: `rules/${RULES_FILE} not found; run \`shaka reload\`` };
  }
  if (!file.isFile()) {
    return {
      ok: false,
      issue: `rules/${RULES_FILE} is not a regular file, and Codex skips those; remove it, then run \`shaka reload\``,
    };
  }
  let content: string;
  try {
    content = await Bun.file(path).text();
  } catch (e) {
    return {
      ok: false,
      issue: `rules/${RULES_FILE} could not be read: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (content !== CODEX_RULES) {
    return { ok: false, issue: `rules/${RULES_FILE} is out of date; run \`shaka reload\`` };
  }
  return { ok: true };
}
