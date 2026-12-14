import { DEFAULT_SETUP_TIMEOUT_MS } from "../setup-defaults";
import type { ProviderSetupSession } from "../types";
import { OPENCODE_AUTORESEARCH_SETUP_AGENT } from "./agents";

export const opencodeSetupSession = {
  // OpenCode 2's default interface takes no --agent; `mini` does. The caller
  // spawns it in the worktree, which sets the session's directory.
  buildInteractiveArgs({ objective }) {
    return [
      "opencode",
      "mini",
      "--agent",
      OPENCODE_AUTORESEARCH_SETUP_AGENT,
      "--prompt",
      objective,
    ];
  },
  async runOneshot({ worktreePath, prompt }, deps) {
    const result = await deps.processRunner({
      command: "opencode",
      args: ["run", "--standalone", "--agent", OPENCODE_AUTORESEARCH_SETUP_AGENT, "--", prompt],
      cwd: worktreePath,
      timeout: DEFAULT_SETUP_TIMEOUT_MS,
    });
    return {
      exitCode: result.exitCode,
      provider: "opencode",
      ...(result.stdout ? { stdout: result.stdout } : {}),
      ...(result.stderr ? { stderr: result.stderr } : {}),
    };
  },
} satisfies ProviderSetupSession;
