/**
 * Security pattern matching utilities.
 * Pure functions for matching commands and paths against security patterns.
 */

import { homedir } from "node:os";

/**
 * Find the part of text a pattern matches (regex, or substring when the
 * pattern is not a valid regex). Returns null when nothing matches.
 */
export function findPatternMatch(text: string, pattern: string): string | null {
  try {
    const match = new RegExp(pattern, "i").exec(text);
    return match ? match[0] : null;
  } catch {
    const index = text.toLowerCase().indexOf(pattern.toLowerCase());
    return index === -1 ? null : text.slice(index, index + pattern.length);
  }
}

/**
 * Test if text matches a pattern (regex or substring).
 */
export function matchesPattern(text: string, pattern: string): boolean {
  return findPatternMatch(text, pattern) !== null;
}

/**
 * Expand ~ to home directory in a path.
 */
export function expandPath(path: string): string {
  if (path.startsWith("~")) {
    return path.replace("~", homedir());
  }
  return path;
}

/**
 * Normalize path separators to forward slashes for consistent matching.
 * Ensures Windows backslash paths match the same patterns as Unix paths.
 */
function normalizeSeparators(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * Test if a file path matches a pattern (supports ~ and * globs).
 * Normalizes path separators to `/` before matching so patterns work
 * identically on Windows and Unix.
 */
export function matchesPathPattern(filePath: string, pattern: string): boolean {
  const expandedPattern = normalizeSeparators(expandPath(pattern));
  const expandedPath = normalizeSeparators(expandPath(filePath));

  if (pattern.includes("*")) {
    // Convert glob to regex
    const regexPattern = expandedPattern
      .replace(/\*\*/g, "<<<DOUBLESTAR>>>")
      .replace(/\*/g, "<<<SINGLESTAR>>>")
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/<<<DOUBLESTAR>>>/g, ".*")
      .replace(/<<<SINGLESTAR>>>/g, "[^/]*");

    try {
      return new RegExp(`^${regexPattern}$`).test(expandedPath);
    } catch {
      return false;
    }
  }

  // Exact match or prefix match for directories
  return expandedPath === expandedPattern || expandedPath.startsWith(`${expandedPattern}/`);
}
