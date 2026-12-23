/** Claude Code reports the result of a background task with this tag. */
export function isClaudeTaskNotification(prompt: string): boolean {
  return prompt.trimStart().startsWith("<task-notification>");
}
