/**
 * Provider-agnostic inference tool
 * @version 1.2.0
 *
 * Uses CLI tools that handle their own authentication:
 * 1. Claude CLI (claude -p) — if installed
 * 2. OpenCode CLI (opencode run) — if installed, handles local models too
 * 3. Codex CLI (codex exec) — if installed
 * 4. Pi CLI (pi -p) — if installed
 *
 * No API keys needed — CLIs manage auth. Install one and inference works.
 */

import { getSummarizationModel } from "./domain/config";
import { runProcess } from "./platform/process-runner";
import {
  getInstalledProviderModules,
  getProviderModule,
  getProviderNames,
} from "./providers/registry";
import type { ProviderName } from "./providers/types";
import { type DetectedProviders, detectInstalledProviders } from "./services/provider-detection";

export interface InferenceOptions {
  systemPrompt?: string;
  userPrompt: string;
  model?: string;
  /**
   * Optional provider hint for session-context callers (session-end worker,
   * rollups, maintenance, knowledge compilation). When set and the provider
   * is installed, it's dispatched FIRST — other installed providers remain
   * as fallbacks. This matters because the provider that originated a
   * session is the authoritative dispatch target for its own summarization
   * work, regardless of what's first in the installed-priority list.
   * Omit for generic, session-free callers (compile, review, format-reminder).
   */
  provider?: ProviderName;
  timeout?: number;
  expectJson?: boolean;
}

export interface InferenceResult {
  success: boolean;
  text?: string;
  parsed?: unknown;
  error?: string;
  provider?: string;
  /** Why a provider failed, without its output; set by the provider's CLI boundary. */
  failure?: InferenceFailure;
  /** Every provider tried, in order, including failures that a fallback recovered. */
  attempts?: readonly InferenceAttemptOutcome[];
}

export interface InferenceFailure {
  readonly reason: "timeout" | "exit" | "no_output" | "provider_error" | "error";
  readonly exitCode?: number;
}

export interface InferenceAttempt {
  readonly provider: ProviderName;
  readonly model: string | undefined;
}

export interface InferenceAttemptOutcome extends InferenceAttempt, Partial<InferenceFailure> {
  readonly ok: boolean;
  readonly durationMs: number;
}

/**
 * Compute the ordered list of (provider, model) attempts for an inference call.
 *
 * Pure function — takes `detected` as an injected parameter so the resolution
 * logic is trivially testable without mocking CLI probing. Model-resolution
 * belongs here (not in callers like format-reminder) because this is the only
 * layer that knows which backend inference() will actually dispatch to —
 * the hook-host provider and the dispatch-winner can differ when multiple
 * CLIs are installed.
 *
 * Semantics:
 *   - Iterate providers in registry priority order.
 *   - For each installed provider, emit one attempt.
 *   - If the caller passes an explicit `options.model`, it wins for every
 *     attempt — config is ignored entirely.
 *   - Otherwise, each attempt's model comes from
 *     getSummarizationModel(<provider>), which honors the per-provider
 *     config.json `summarization_model` and maps "auto" to undefined.
 */
export async function resolveInferenceAttempts(
  options: InferenceOptions,
  detected: DetectedProviders,
): Promise<InferenceAttempt[]> {
  const defaultOrder = getProviderNames();
  // If the caller hints a provider AND it's installed, it jumps to the head
  // of the list; the default order fills the remaining fallback slots.
  const hint = options.provider;
  const ordered: ProviderName[] =
    hint && detected[hint] ? [hint, ...defaultOrder.filter((p) => p !== hint)] : defaultOrder;

  const attempts: InferenceAttempt[] = [];
  for (const provider of ordered) {
    if (!detected[provider]) continue;
    const model =
      options.model !== undefined ? options.model : await getSummarizationModel(provider);
    attempts.push({ provider, model });
  }
  return attempts;
}

export { parseResponse } from "./providers/inference-response";

// ---------------------------------------------------------------------------
// Main Entry Point
// ---------------------------------------------------------------------------

/**
 * Run inference using available CLI tools.
 *
 * Provider priority comes from the provider registry. Provider-specific CLI
 * argv, environment guards, output parsing, and cleanup live in provider
 * inference capabilities.
 *
 * All handle their own authentication — no API keys needed.
 *
 * Model resolution: if the caller omits `options.model`, each attempt uses
 * the per-provider `summarization_model` from config (via
 * resolveInferenceAttempts). This keeps callers like format-reminder,
 * compile, and review zero-config — they just call inference() and get
 * the right model for whichever backend wins the dispatch race.
 */
export async function inference(
  options: InferenceOptions,
  detected: DetectedProviders = detectInstalledProviders(),
): Promise<InferenceResult> {
  const outcomes: InferenceAttemptOutcome[] = [];
  let lastFailure: InferenceResult | null = null;

  for (const attempt of await resolveInferenceAttempts(options, detected)) {
    const startedAt = performance.now();
    const result = await runAttempt(attempt, options);
    outcomes.push({
      ...attempt,
      ok: result.success,
      durationMs: Math.round(performance.now() - startedAt),
      ...result.failure,
    });
    if (result.success) return { ...result, attempts: outcomes };
    lastFailure = result;
  }

  const failure = lastFailure ?? {
    success: false,
    error: `No inference provider available. Install ${getProviderNames().join(", ")} CLI.`,
  };
  return { ...failure, attempts: outcomes };
}

async function runAttempt(
  attempt: InferenceAttempt,
  options: InferenceOptions,
): Promise<InferenceResult> {
  const provider = getProviderModule(attempt.provider);
  try {
    return await provider.inference.run(
      { ...options, model: attempt.model },
      { processRunner: runProcess },
    );
  } catch (error) {
    return {
      success: false,
      provider: attempt.provider,
      error: error instanceof Error ? error.message : String(error),
      failure: { reason: "error" },
    };
  }
}

/**
 * Check if any inference CLI is available.
 */
export async function hasInferenceProvider(
  detected: DetectedProviders = detectInstalledProviders(),
): Promise<boolean> {
  return getInstalledProviderModules(detected).length > 0;
}
