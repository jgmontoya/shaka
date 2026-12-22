/**
 * Recognizes prompts that a harness or another agent wrote, not the user.
 *
 * Transcripts and hook input carry no origin field, so the fixed opener each
 * harness writes is the only signal. Keep every such wire format here.
 */
const MACHINE_PROMPT_OPENERS = [
  // T3 Code relays another agent's message into a thread.
  "[T3 Code: the agent in T3 thread",
  // Claude Code reports that a background task finished.
  "<task-notification>",
] as const;

export function isMachinePrompt(prompt: string): boolean {
  const opening = prompt.trimStart();
  return MACHINE_PROMPT_OPENERS.some((opener) => opening.startsWith(opener));
}

const T3_COMPLETION = "Delegated task finished. Read the result with task_status ";
const T3_BATCH_COMPLETION = "Delegated tasks finished. Call task_status once per taskId in ";

function isTaskId(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/** A completion needs no reminder, but says nothing about who started the session. */
export function isDelegatedCompletionNotice(prompt: string): boolean {
  const text = prompt.trim();
  try {
    if (text.startsWith(T3_COMPLETION)) {
      const payload = JSON.parse(text.slice(T3_COMPLETION.length));
      return isTaskId(payload?.taskId) && Object.keys(payload).length === 1;
    }
    if (text.startsWith(T3_BATCH_COMPLETION)) {
      const ids = JSON.parse(text.slice(T3_BATCH_COMPLETION.length));
      return Array.isArray(ids) && ids.length >= 2 && ids.every(isTaskId);
    }
  } catch {
    // A user can quote a notice and append a question.
    return false;
  }
  return false;
}
