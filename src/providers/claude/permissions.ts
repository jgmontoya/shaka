/**
 * The permission rules Shaka keeps in Claude Code's settings, and the record
 * of which of them it wrote.
 *
 * Every rule asks: Claude Code checks with the user before the tool runs, and
 * refuses where nobody can answer (`claude -p`). The rules catch plain
 * spellings only: a command inside a script, behind `sh -c` or built from a
 * variable gets past them.
 */

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { replaceFileAtomically } from "../../platform/atomic-file";

const LEDGER_FILE = "claude-permissions.json";

const RULE_LISTS = ["allow", "ask"] as const;
type RuleList = (typeof RULE_LISTS)[number];
type PerRuleList<T> = Readonly<Record<RuleList, T>>;

function perRuleList<T>(build: (list: RuleList) => T): PerRuleList<T> {
  return { allow: build("allow"), ask: build("ask") };
}

export const CLAUDE_RULES: PerRuleList<readonly string[]> = {
  // Shaka's own MCP tools. An allow rule must name the server: Claude Code
  // rejects a bare "mcp__*".
  allow: ["mcp__shaka__*"],
  ask: [
    // How Claude Code reads " *" (experiments 103, 105 and 110). It stops at a
    // word boundary. In a rule with no other wildcard, a trailing " *" may also
    // match no words at all, so `Bash(rm -rf / *)` holds `rm -rf /`. Once a
    // rule has a wildcard in the middle, every " *" needs at least one word, so
    // a flag that can sit anywhere takes three rules: first, middle and last.

    // Deleting the whole filesystem or the home directory, but not
    // `rm -rf /tmp/build`.
    "Bash(rm -rf / *)",
    "Bash(sudo rm -rf / *)",
    "Bash(rm -rf ~ *)",
    "Bash(sudo rm -rf ~ *)",
    "Bash(rm -rf ~/.claude *)",
    // Erasing or formatting a disk.
    "Bash(diskutil eraseDisk *)",
    "Bash(diskutil eraseVolume *)",
    "Bash(diskutil zeroDisk *)",
    "Bash(diskutil secureErase *)",
    "Bash(diskutil partitionDisk *)",
    "Bash(diskutil apfs deleteContainer *)",
    "Bash(diskutil apfs eraseVolume *)",
    "Bash(mkfs*)",
    // `dd` writing to a disk device, whichever operand comes first.
    "Bash(dd of=/dev/disk*)",
    "Bash(dd * of=/dev/disk*)",
    "Bash(dd of=/dev/rdisk*)",
    "Bash(dd * of=/dev/rdisk*)",
    "Bash(dd of=/dev/sd*)",
    "Bash(dd * of=/dev/sd*)",
    "Bash(dd of=/dev/nvme*)",
    "Bash(dd * of=/dev/nvme*)",
    // A force push, wherever the flag sits. `--force-with-lease` is not asked
    // about.
    "Bash(git push --force *)",
    "Bash(git push -f *)",
    "Bash(git push * --force)",
    "Bash(git push * --force *)",
    "Bash(git push * -f)",
    "Bash(git push * -f *)",
    // Deleting a GitHub repository, or making one public wherever the flag sits.
    "Bash(gh repo delete *)",
    "Bash(gh repo edit --visibility public *)",
    "Bash(gh repo edit * --visibility public *)",
    "Bash(gh repo edit * --visibility public)",
    "Bash(gh repo edit --visibility=public *)",
    "Bash(gh repo edit * --visibility=public *)",
    "Bash(gh repo edit * --visibility=public)",
    // Reading private keys and cloud credentials.
    "Read(~/.ssh/id_*)",
    "Read(~/.ssh/*.pem)",
    "Read(~/.aws/credentials)",
    "Read(~/.gnupg/private*)",
    // Changing SSH configuration, or the settings these rules live in. An
    // Edit rule holds the Write tool as well, and a rule spelled Write(...)
    // holds nothing (experiment 109).
    "Edit(~/.ssh/*)",
    "Edit(~/.claude/settings.json)",
  ],
};

/**
 * Rules that versions up to 0.17 wrote without recording them, limited to the
 * ones that are unmistakably Shaka's. Those versions also allowed bare tool
 * names such as "Bash". A user may have written the same, so those stay where
 * they are.
 */
const UNRECORDED_RULES: PerRuleList<readonly string[]> = {
  allow: ["mcp__shaka__*", "mcp__*"],
  ask: [
    "Bash(rm -rf /)",
    "Bash(rm -rf /:*)",
    "Bash(sudo rm -rf /)",
    "Bash(sudo rm -rf /:*)",
    "Bash(rm -rf ~)",
    "Bash(rm -rf ~:*)",
    "Bash(rm -rf ~/.claude)",
    "Bash(rm -rf ~/.claude:*)",
    "Bash(diskutil eraseDisk:*)",
    "Bash(diskutil zeroDisk:*)",
    "Bash(diskutil partitionDisk:*)",
    "Bash(diskutil apfs deleteContainer:*)",
    "Bash(diskutil apfs eraseVolume:*)",
    "Bash(dd if=/dev/zero:*)",
    "Bash(mkfs:*)",
    "Bash(gh repo delete:*)",
    "Bash(gh repo edit --visibility public:*)",
    "Bash(git push --force:*)",
    "Bash(git push -f:*)",
    "Bash(git push origin --force:*)",
    "Bash(git push origin -f:*)",
    "Read(~/.ssh/id_*)",
    "Read(~/.ssh/*.pem)",
    "Read(~/.aws/credentials)",
    "Read(~/.gnupg/private*)",
    "Write(~/.claude/settings.json)",
    "Edit(~/.claude/settings.json)",
    "Write(~/.ssh/*)",
    "Edit(~/.ssh/*)",
  ],
};

/** Claude Code's `permissions` settings. Shaka changes only the two rule lists. */
export interface ClaudePermissions {
  allow?: string[];
  ask?: string[];
  [setting: string]: unknown;
}

export interface RuleLedger {
  /** Rules Shaka added that were still in the settings when it last looked. */
  readonly written: readonly string[];
  /** Rules Shaka added and the user has since removed. They stay removed. */
  readonly declined: readonly string[];
}

export type ClaudeRuleLedger = PerRuleList<RuleLedger>;

export interface RuleRevision {
  readonly permissions: ClaudePermissions;
  readonly ledger: ClaudeRuleLedger;
  /** Rules this revision found removed since Shaka wrote them. */
  readonly newlyDeclined: string[];
}

function isRuleArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((rule) => typeof rule === "string");
}

/** Reads the `permissions` value of a settings file a person may have edited. */
export function parseClaudePermissions(value: unknown): ClaudePermissions {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Claude Code settings: `permissions` must be an object");
  }
  const permissions = value as Record<string, unknown>;
  for (const list of RULE_LISTS) {
    if (permissions[list] !== undefined && !isRuleArray(permissions[list])) {
      throw new Error(`Claude Code settings: \`permissions.${list}\` must be a list of rules`);
    }
  }
  return permissions as ClaudePermissions;
}

/**
 * Bring one rule list in line with what Shaka wants, touching only the rules
 * Shaka wrote. A rule the user removed stays removed, a rule Shaka no longer
 * wants goes, and every other rule keeps its place.
 */
export function reconcileRules(
  current: readonly string[],
  wanted: readonly string[],
  ledger: RuleLedger,
): { rules: string[]; ledger: RuleLedger } {
  const present = new Set(current);
  const isWanted = (rule: string) => wanted.includes(rule);

  const retired = new Set(ledger.written.filter((rule) => !isWanted(rule)));
  const declined = [...new Set([...ledger.declined, ...ledger.written])].filter(
    (rule) => isWanted(rule) && !present.has(rule),
  );
  const added = wanted.filter((rule) => !present.has(rule) && !declined.includes(rule));
  const stillWritten = ledger.written.filter((rule) => present.has(rule) && isWanted(rule));

  return {
    rules: [...current.filter((rule) => !retired.has(rule)), ...added],
    ledger: { written: [...stillWritten, ...added], declined },
  };
}

function unrecordedRulesIn(permissions: ClaudePermissions): ClaudeRuleLedger {
  return perRuleList((list) => ({
    written: (permissions[list] ?? []).filter((rule) => UNRECORDED_RULES[list].includes(rule)),
    declined: [],
  }));
}

/**
 * Whether the record is about these settings. A record made before the
 * settings file was reset finds none of its rules here. Taking that for the
 * user removing every rule would leave Shaka installing nothing.
 */
function recordApplies(ledger: ClaudeRuleLedger, permissions: ClaudePermissions): boolean {
  return RULE_LISTS.some((list) =>
    ledger[list].written.some((rule) => permissions[list]?.includes(rule)),
  );
}

/**
 * The permissions with Shaka's rules brought up to date, and the record to
 * keep once they are saved. With no record of these settings, the rules an
 * older version left in them count as written.
 */
export function reviseRules(
  permissions: ClaudePermissions,
  ledger: ClaudeRuleLedger | null,
): RuleRevision {
  const known =
    ledger !== null && recordApplies(ledger, permissions) ? ledger : unrecordedRulesIn(permissions);
  const revised = perRuleList((list) =>
    reconcileRules(permissions[list] ?? [], CLAUDE_RULES[list], known[list]),
  );

  return {
    permissions: { ...permissions, allow: revised.allow.rules, ask: revised.ask.rules },
    ledger: perRuleList((list) => revised[list].ledger),
    newlyDeclined: RULE_LISTS.flatMap((list) =>
      revised[list].ledger.declined.filter((rule) => !known[list].declined.includes(rule)),
    ),
  };
}

/** Whether a reload would leave the rule lists exactly as they are. */
export function rulesAreCurrent(
  permissions: ClaudePermissions,
  ledger: ClaudeRuleLedger | null,
): boolean {
  const revised = reviseRules(permissions, ledger).permissions;
  return RULE_LISTS.every((list) => {
    const before = permissions[list] ?? [];
    const after = revised[list] ?? [];
    return after.length === before.length && after.every((rule, at) => rule === before[at]);
  });
}

/** The permissions as they are once the rules Shaka wrote are taken out. */
export function withoutWrittenRules(
  permissions: ClaudePermissions,
  ledger: ClaudeRuleLedger,
): ClaudePermissions {
  const remaining = { ...permissions };
  for (const list of RULE_LISTS) {
    const rules = permissions[list];
    if (rules) remaining[list] = rules.filter((rule) => !ledger[list].written.includes(rule));
  }
  return remaining;
}

function parseRuleLedger(value: unknown): RuleLedger | null {
  if (typeof value !== "object" || value === null) return null;
  const { written, declined } = value as Record<string, unknown>;
  return isRuleArray(written) && isRuleArray(declined) ? { written, declined } : null;
}

/** The record of the rules Shaka wrote, or null when it has not written any yet. */
export async function readRuleLedger(shakaHome: string): Promise<ClaudeRuleLedger | null> {
  const path = join(shakaHome, LEDGER_FILE);
  const file = Bun.file(path);
  if (!(await file.exists())) return null;

  const raw: Record<string, unknown> | null = await file.json().catch(() => null);
  const allow = parseRuleLedger(raw?.allow);
  const ask = parseRuleLedger(raw?.ask);
  if (allow === null || ask === null) {
    // Guessing here could delete the user's rules or bring back ones they removed.
    throw new Error(
      `${path} is not a record Shaka can read. Delete it and run the command again: the rules now in Claude Code's settings will then count as yours.`,
    );
  }
  return { allow, ask };
}

export async function writeRuleLedger(shakaHome: string, ledger: ClaudeRuleLedger): Promise<void> {
  const content = `${JSON.stringify(ledger, null, 2)}\n`;
  await replaceFileAtomically(join(shakaHome, LEDGER_FILE), content);
}

export async function removeRuleLedger(shakaHome: string): Promise<void> {
  await rm(join(shakaHome, LEDGER_FILE), { force: true });
}
