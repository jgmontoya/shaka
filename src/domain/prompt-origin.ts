/** Claude Code reports the result of a background task with this tag. */
export function isClaudeTaskNotification(prompt: string): boolean {
  return prompt.trimStart().startsWith("<task-notification>");
}

/** Transcript capture excludes agent relays from user-authored messages. */
export function isMachinePrompt(prompt: string): boolean {
  return (
    isClaudeTaskNotification(prompt) ||
    prompt.trimStart().startsWith("[T3 Code: the agent in T3 thread")
  );
}
