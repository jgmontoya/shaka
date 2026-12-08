/**
 * Security module - pattern matching and validation.
 */

export { findPatternMatch, matchesPattern, expandPath, matchesPathPattern } from "./patterns";
export {
  type MatchedRule,
  type Pattern,
  type PatternsConfig,
  type ValidationAction,
  type ValidationResult,
  validateBashCommand,
  validatePath,
  emptyPatternsConfig,
} from "./validator";
