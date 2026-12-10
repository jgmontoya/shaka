import { runAgentProcess } from "../agent-runner";
import type { ProviderAgentExecution } from "../types";
import { buildClaudeCliEnv } from "./env";

/**
 * Tools a headless step may use. Nobody can answer a permission prompt in
 * `-p`, so Claude Code refuses every tool that is not named here. The user's
 * ask and deny rules still apply. `Edit` alone does not cover the Write and
 * NotebookEdit tools (experiment 104).
 */
const STEP_TOOLS = [
  "Bash",
  "Read",
  "Edit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Skill",
  "mcp__shaka__*",
];

export const claudeAgentExecution = {
  run(options, deps) {
    return runAgentProcess(
      "claude",
      {
        command: "claude",
        args: ["-p", "--allowedTools", STEP_TOOLS.join(",")],
        stdin: options.prompt,
        env: buildClaudeCliEnv(),
      },
      options,
      deps,
    );
  },
} satisfies ProviderAgentExecution;
