/**
 * Security validation logic.
 * Validates commands and paths against security patterns.
 */

import { findPatternMatch, matchesPathPattern, matchesPattern } from "./patterns";

export interface Pattern {
  pattern: string;
  /**
   * Optional second pattern that must also match the command for the rule to
   * apply. Lets a rule name its context: `drop table` only inside a command
   * that also invokes a database client.
   */
  requires?: string;
  reason: string;
}

export interface PatternsConfig {
  version: string;
  bash: {
    blocked: Pattern[];
    confirm: Pattern[];
    alert: Pattern[];
  };
  paths: {
    zeroAccess: string[];
    readOnly: string[];
    confirmWrite: string[];
    noDelete: string[];
  };
}

export type ValidationAction = "allow" | "block" | "confirm" | "alert";

/** The rule that decided a validation, so a message can say what fired. */
export interface MatchedRule {
  /** Section of patterns.yaml that holds the rule, e.g. "bash.confirm". */
  section: string;
  /** The rule's pattern or glob as written in patterns.yaml. */
  pattern: string;
  /** For bash rules, the part of the command the pattern matched. */
  matched?: string;
}

export interface ValidationResult {
  action: ValidationAction;
  reason?: string;
  rule?: MatchedRule;
}

const BASH_TIERS = [
  ["blocked", "block"],
  ["confirm", "confirm"],
  ["alert", "alert"],
] as const;

/** The text a rule matched, or null when the rule does not apply. */
function matchRule(command: string, rule: Pattern): string | null {
  const matched = findPatternMatch(command, rule.pattern);
  if (matched === null) return null;
  // Only a non-empty text `requires` narrows a rule. YAML can hand over null
  // for an empty value or an array for a list; neither may switch the rule
  // off, so the rule then applies wherever its pattern matches.
  const context: unknown = rule.requires;
  if (typeof context === "string" && context !== "" && !matchesPattern(command, context)) {
    return null;
  }
  return matched;
}

/**
 * Validate a bash command against security patterns.
 */
export function validateBashCommand(command: string, patterns: PatternsConfig): ValidationResult {
  for (const [tier, action] of BASH_TIERS) {
    for (const rule of patterns.bash[tier]) {
      const matched = matchRule(command, rule);
      if (matched === null) continue;
      return {
        action,
        reason: rule.reason,
        rule: { section: `bash.${tier}`, pattern: rule.pattern, matched },
      };
    }
  }

  return { action: "allow" };
}

/**
 * Check if path matches any pattern in the list.
 */
function findMatchingPattern(filePath: string, patterns: string[]): string | null {
  for (const p of patterns) {
    if (matchesPathPattern(filePath, p)) {
      return p;
    }
  }
  return null;
}

/**
 * Validate a file path for a specific operation.
 */
export function validatePath(
  filePath: string,
  operation: "read" | "write" | "delete",
  patterns: PatternsConfig,
): ValidationResult {
  // Zero access - complete denial (any operation)
  const zeroAccessMatch = findMatchingPattern(filePath, patterns.paths.zeroAccess);
  if (zeroAccessMatch) {
    return {
      action: "block",
      reason: "Protected path",
      rule: { section: "paths.zeroAccess", pattern: zeroAccessMatch },
    };
  }

  // Read-only paths (block write/delete)
  if (operation === "write" || operation === "delete") {
    const readOnlyMatch = findMatchingPattern(filePath, patterns.paths.readOnly);
    if (readOnlyMatch) {
      return {
        action: "block",
        reason: "Read-only path",
        rule: { section: "paths.readOnly", pattern: readOnlyMatch },
      };
    }
  }

  // Confirm write
  if (operation === "write") {
    const confirmMatch = findMatchingPattern(filePath, patterns.paths.confirmWrite);
    if (confirmMatch) {
      return {
        action: "confirm",
        reason: "Writing to protected file",
        rule: { section: "paths.confirmWrite", pattern: confirmMatch },
      };
    }
  }

  // No delete
  if (operation === "delete") {
    const noDeleteMatch = findMatchingPattern(filePath, patterns.paths.noDelete);
    if (noDeleteMatch) {
      return {
        action: "block",
        reason: "Cannot delete protected path",
        rule: { section: "paths.noDelete", pattern: noDeleteMatch },
      };
    }
  }

  return { action: "allow" };
}

/**
 * Create an empty patterns config (fail-open default).
 */
export function emptyPatternsConfig(): PatternsConfig {
  return {
    version: "0.0",
    bash: { blocked: [], confirm: [], alert: [] },
    paths: { zeroAccess: [], readOnly: [], confirmWrite: [], noDelete: [] },
  };
}
