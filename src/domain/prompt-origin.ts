const T3_RELAY = "[T3 Code: the agent in T3 thread";
const T3_USER_SECTION = "\n\nUser message:\n";
const MACHINE_PROMPT_OPENERS = [T3_RELAY, "<task-notification>"];

// Transcripts and hook input carry no origin field. Keep harness markers here.
function machinePromptOpener(prompt: string): string | undefined {
  const text = prompt.trimStart();
  return MACHINE_PROMPT_OPENERS.find((opener) => text.startsWith(opener));
}

/** A relay can contain a user follow-up without being authored by the user. */
export function isMachinePrompt(prompt: string): boolean {
  return machinePromptOpener(prompt) !== undefined;
}

export function shouldSkipFormatReminder(prompt: string): boolean {
  const opener = machinePromptOpener(prompt);
  // T3 joins pending turns on a steering restart, labeling each user section.
  if (opener === T3_RELAY) return !prompt.includes(T3_USER_SECTION);
  return opener !== undefined || isDelegatedCompletionNotice(prompt);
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
