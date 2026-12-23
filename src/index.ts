#!/usr/bin/env bun
/**
 * Shaka CLI entry point.
 * Composition root - all dependency wiring happens here.
 */

import { Command } from "commander";

// Re-export shared functionality for use by defaults/ templates

export {
  type AgentExecutionOptions,
  type AgentExecutionResult,
  runAgentStep,
} from "./domain/agent-execution";
export {
  type EnvVars,
  getAssistantName,
  getPrincipalName,
  getSummarizationModel,
  isSubagent,
  isUnmodifiedTemplate,
  loadConfig,
  loadShakaFile,
  type ReasoningMode,
  type ReasoningPresentation,
  reasoningMode,
  resolveDefaultsUserDir,
  resolveShakaHome,
  type ShakaConfig,
  validateConfig,
} from "./domain/config";
export { expandTilde, normalizeCwd } from "./domain/paths";
export { isDelegatedCompletionNotice, isMachinePrompt } from "./domain/prompt-origin";
export {
  type Err,
  err,
  flatMap,
  isErr,
  isOk,
  map,
  type Ok,
  ok,
  type Result,
  unwrap,
  unwrapOr,
} from "./domain/result";
export {
  compareSemver,
  findLatestTag,
  findNewerLocalTag,
  type GitRef,
  getCurrentVersion,
  getGitRef,
  isMajorUpgrade,
  parseSemver,
  type SemVer,
} from "./domain/version";
export type {
  CommandStep,
  GroupStep,
  PromptStep,
  RunMetadata,
  RunStep,
  StepResult,
  Workflow,
  WorkflowStep,
} from "./domain/workflow";
export {
  hasInferenceProvider,
  type InferenceOptions,
  type InferenceResult,
  inference,
} from "./inference";
export { dispatchCodexMarker } from "./memory/codex-capture";
export {
  appendMemoryEvent,
  type CaptureOrigin,
  type CaptureRecord,
  type CaptureResult,
  type CaptureSkipReason,
  type DownstreamStage,
  type MemoryEvent,
  recordCapture,
} from "./memory/events";
export {
  type BootstrapOptions,
  type BootstrapResult,
  bootstrapKnowledge,
  type CompilationResult,
  compileKnowledge,
  type KnowledgeManifest,
  readExistingTopicTitles,
  resolveKnowledgeProjectDir,
} from "./memory/knowledge";
export {
  appendToArchive,
  type LearningRemovalResult,
  type LearningUpdateResult,
  mutateLearnings,
  prepareLearningStoreForMutation,
  removeLearningIfUnchanged,
  replaceLearningsIfUnchanged,
  updateLearningIfUnchanged,
  writeLearnings,
} from "./memory/learning-store";
export {
  ARCHIVE_FILE,
  buildExtractionPromptSection,
  type Exposure,
  type ExtractedLearningsResult,
  hashSessionId,
  type LearningCategory,
  type LearningEntry,
  loadLearnings,
  parseExtractedLearnings,
  parseLearnings,
  renderEntry,
  renderEntryForContext,
  renderLearnings,
  type SessionLearningDraft,
  scoreEntry,
  withLearningsLock,
} from "./memory/learnings";
export {
  type MaintenanceResult,
  runMaintenance,
} from "./memory/maintenance";
export {
  buildDailyUpdatePrompt,
  buildFoldPrompt,
  currentIsoWeek,
  currentMonth,
  gatherTodaySessions,
  isoWeekString,
  needsRollover,
  parseRollupFile,
  projectDir,
  projectSlug,
  type Rollup,
  type RollupPeriod,
  serializeRollup,
  todayDateString,
  updateRollups,
} from "./memory/rollups";
export { type SearchFilter, type SearchResult, searchMemory } from "./memory/search";
export {
  type AssembledSessionContext,
  assembleSessionContext,
  type ContextSection,
  SESSION_CONTEXT_BUDGET_BYTES,
  type SectionReport,
  type SessionContext,
  type SessionContextRequest,
} from "./memory/session-context";
export { launchSessionEndWorker, type SessionEndInput } from "./memory/session-end-launch";
export {
  rewriteSessionLearnings,
  type SessionRewriteContext,
  type SessionRewriteCounts,
  type SessionRewriteResult,
  validateSessionRewriteInput,
} from "./memory/session-rewrite";
export {
  listSummaries,
  loadSummary,
  type SummaryIndex,
  writeSummary,
} from "./memory/storage";
export {
  buildSummarizationPrompt,
  type KnowledgeFragment,
  parseExtractedKnowledge,
  parseGeneratedLearnings,
  parseGeneratedSummary,
  parseSummaryOutput,
  type SessionMetadata,
  type SessionSummary,
  unwrapFencedOutput,
} from "./memory/summarize";
export {
  excerptTranscript,
  type NormalizedMessage,
  parseClaudeCodeTranscript,
  parseCodexTranscript,
  parseOpencodeTranscript,
  parsePiTranscript,
  readCodexTranscript,
  type SessionTranscript,
  type TranscriptExcerpt,
  transcriptSkipReason,
} from "./memory/transcript";
export { discoverAllHooks, HOOK_EVENTS, type HookEvent } from "./providers/hook-discovery";
export { loadsStandingInstructions } from "./providers/instruction-channel";
export { discoverWorkflows } from "./providers/workflow-discovery";
export {
  clearDetectionCache,
  type DetectedProviders,
  detectInstalledProviders,
  isProviderInstalled,
  type ProviderName,
} from "./services/provider-detection";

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
import { ShakaHomeError } from "./domain/config";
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

  try {
    await program.parseAsync(process.argv);
  } catch (error) {
    if (!(error instanceof ShakaHomeError)) throw error;
    console.error(`✗ ${error.message}`);
    process.exit(1);
  }
}
