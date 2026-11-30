/**
 * Environment overrides for Shaka's child `claude` CLI calls.
 *
 * `SHAKA_CLAUDE_CODE_OAUTH_TOKEN` is Shaka's explicitly configured token for
 * hook-spawned Claude calls (Claude Code strips `CLAUDE_CODE_OAUTH_TOKEN` from
 * `settings.env`). When set, it wins over any inherited `CLAUDE_CODE_OAUTH_TOKEN`,
 * which may be a stale value exported by the user's shell.
 */
export function buildClaudeCliEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv | undefined {
  const token = env.SHAKA_CLAUDE_CODE_OAUTH_TOKEN;
  return token?.trim() ? { CLAUDE_CODE_OAUTH_TOKEN: token } : undefined;
}
