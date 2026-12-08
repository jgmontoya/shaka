#!/usr/bin/env bun
/**
 * Shaka CLI entry point.
 * Composition root - all dependency wiring happens here.
 */

import { Command } from "commander";

// Re-export shared functionality for use by defaults/ templates
export {
  detectInstalledProviders,
  isProviderInstalled,
  clearDetectionCache,
  type DetectedProviders,
  type ProviderName,
} from "./services/provider-detection";

export {
  type ShakaConfig,
  type EnvVars,
  validateConfig,
  resolveShakaHome,
  loadConfig,
  loadShakaFile,
  isSubagent,
  getAssistantName,
  getPrincipalName,
  getSummarizationModel,
  resolveDefaultsUserDir,
  isUnmodifiedTemplate,
} from "./domain/config";

export {
  type Result,
  type Ok,
  type Err,
  ok,
  err,
  isOk,
  isErr,
  unwrap,
  unwrapOr,
  map,
  flatMap,
} from "./domain/result";

export { type HookEvent, HOOK_EVENTS, discoverAllHooks } from "./providers/hook-discovery";
export { loadsStandingInstructions } from "./providers/instruction-channel";

export {
  type NormalizedMessage,
  type SessionTranscript,
  parseClaudeCodeTranscript,
  parseCodexTranscript,
  parseOpencodeTranscript,
  parsePiTranscript,
  readCodexTranscript,
  transcriptSkipReason,
  type TranscriptExcerpt,
  excerptTranscript,
} from "./memory/transcript";

export {
  type CaptureOrigin,
  type CaptureRecord,
  type CaptureResult,
  type CaptureSkipReason,
  type DownstreamStage,
  type MemoryEvent,
  appendMemoryEvent,
  recordCapture,
} from "./memory/events";
export { type SessionEndInput, launchSessionEndWorker } from "./memory/session-end-launch";
export { dispatchCodexMarker } from "./memory/codex-capture";

export {
  type SessionMetadata,
  type SessionSummary,
  type KnowledgeFragment,
  buildSummarizationPrompt,
  parseGeneratedLearnings,
  parseGeneratedSummary,
  parseSummaryOutput,
  unwrapFencedOutput,
  parseExtractedKnowledge,
} from "./memory/summarize";

export {
  type ContextSection,
  type SectionReport,
  type SessionContext,
  type SessionContextRequest,
  SESSION_CONTEXT_BUDGET_BYTES,
  assembleSessionContext,
} from "./memory/session-context";

export {
  readExistingTopicTitles,
  resolveKnowledgeProjectDir,
  compileKnowledge,
  bootstrapKnowledge,
  type CompilationResult,
  type KnowledgeManifest,
  type BootstrapOptions,
  type BootstrapResult,
} from "./memory/knowledge";

export {
  type SummaryIndex,
  writeSummary,
  listSummaries,
  loadSummary,
} from "./memory/storage";

export { type SearchFilter, type SearchResult, searchMemory } from "./memory/search";

export {
  type Rollup,
  type RollupPeriod,
  projectSlug,
  projectDir,
  needsRollover,
  parseRollupFile,
  serializeRollup,
  buildDailyUpdatePrompt,
  buildFoldPrompt,
  gatherTodaySessions,
  updateRollups,
  todayDateString,
  isoWeekString,
  currentIsoWeek,
  currentMonth,
} from "./memory/rollups";

export {
  type LearningEntry,
  type LearningCategory,
  type ExtractedLearningsResult,
  type Exposure,
  type SessionLearningDraft,
  ARCHIVE_FILE,
  parseLearnings,
  renderEntry,
  renderEntryForContext,
  renderLearnings,
  loadLearnings,
  withLearningsLock,
  scoreEntry,
  buildExtractionPromptSection,
  parseExtractedLearnings,
  hashSessionId,
} from "./memory/learnings";

export {
  type LearningRemovalResult,
  type LearningUpdateResult,
  prepareLearningStoreForMutation,
  writeLearnings,
  mutateLearnings,
  updateLearningIfUnchanged,
  removeLearningIfUnchanged,
  replaceLearningsIfUnchanged,
  appendToArchive,
} from "./memory/learning-store";

export {
  type SessionRewriteContext,
  type SessionRewriteCounts,
  type SessionRewriteResult,
  rewriteSessionLearnings,
  validateSessionRewriteInput,
} from "./memory/session-rewrite";

export {
  type InferenceOptions,
  type InferenceResult,
  inference,
  hasInferenceProvider,
} from "./inference";

export {
  type MaintenanceResult,
  runMaintenance,
} from "./memory/maintenance";

export {
  type SemVer,
  type GitRef,
  parseSemver,
  compareSemver,
  isMajorUpgrade,
  getCurrentVersion,
  getGitRef,
  findLatestTag,
  findNewerLocalTag,
} from "./domain/version";

export {
  findPatternMatch,
  matchesPattern,
  expandPath,
  matchesPathPattern,
  type MatchedRule,
  type Pattern,
  type PatternsConfig,
  type ValidationAction,
  type ValidationResult,
  validateBashCommand,
  validatePath,
  emptyPatternsConfig,
} from "./security";

export { expandTilde, normalizeCwd } from "./domain/paths";

export type {
  Workflow,
  WorkflowStep,
  CommandStep,
  PromptStep,
  RunStep,
  GroupStep,
  StepResult,
  RunMetadata,
} from "./domain/workflow";

export { discoverWorkflows } from "./providers/workflow-discovery";

export {
  type AgentExecutionOptions,
  type AgentExecutionResult,
  runAgentStep,
} from "./domain/agent-execution";

// Import commands and version
import { createAutoresearchCommand, createOptimizeCommand } from "./commands/autoresearch";
import { createCommandsCommand } from "./commands/commands";
import { createConfigCommand } from "./commands/config";
import { createDoctorCommand } from "./commands/doctor";
import { createHookCommand } from "./commands/hook";
import { createInitCommand } from "./commands/init";
import { createMcpCommand } from "./commands/mcp";
import { createMemoryCommand } from "./commands/memory";
import { createReloadCommand } from "./commands/reload";
import { createRunCommand } from "./commands/run";
import { createScanCommand } from "./commands/scan";
import { createSkillCommand } from "./commands/skill";
import { createToolCommand } from "./commands/tool";
import { createUninstallCommand } from "./commands/uninstall";
import { createUpdateCommand } from "./commands/update";
import { getCurrentVersion } from "./domain/version";
import { registerDefaultProviders } from "./services/skill-source";

// CLI - only run when executed directly, not when imported as library
if (import.meta.main) {
  registerDefaultProviders();
  const program = new Command();

  program.name("shaka").description("Personal AI assistant framework").version(getCurrentVersion());

  program.addCommand(createInitCommand());
  program.addCommand(createAutoresearchCommand());
  program.addCommand(createOptimizeCommand());
  program.addCommand(createUpdateCommand());
  program.addCommand(createUninstallCommand());
  program.addCommand(createReloadCommand());
  program.addCommand(createDoctorCommand());
  program.addCommand(createConfigCommand());
  program.addCommand(createMcpCommand());
  program.addCommand(createHookCommand());
  program.addCommand(createToolCommand());
  program.addCommand(createMemoryCommand());
  program.addCommand(createCommandsCommand());
  program.addCommand(createRunCommand());
  program.addCommand(createScanCommand());
  program.addCommand(createSkillCommand());

  await program.parseAsync(process.argv);
}
