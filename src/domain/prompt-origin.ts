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
