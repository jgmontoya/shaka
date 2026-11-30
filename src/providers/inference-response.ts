import type { InferenceResult } from "../inference";
import type { ProcessResult } from "../platform/process-runner";

export function parseResponse(
  text: string,
  expectJson?: boolean,
  provider?: string,
): InferenceResult {
  if (!text.trim()) {
    return {
      success: false,
      error: `${provider ?? "Provider"} returned no output`,
      provider,
      failure: { reason: "no_output" },
    };
  }

  if (!expectJson) {
    return { success: true, text, provider };
  }

  try {
    const parsed = JSON.parse(text.trim());
    return { success: true, text, parsed, provider };
  } catch {
    // Fall back to extracting an object from model output with surrounding prose.
  }

  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      return { success: true, text, parsed, provider };
    } catch {
      return { success: true, text, provider };
    }
  }

  return { success: true, text, provider };
}

/** A CLI run that exited non-zero, or was stopped at its timeout. */
export function cliFailure(
  result: ProcessResult,
  error: string,
  provider: string,
): InferenceResult {
  return {
    success: false,
    error,
    provider,
    failure: result.timedOut
      ? { reason: "timeout" }
      : { reason: "exit", exitCode: result.exitCode },
  };
}
