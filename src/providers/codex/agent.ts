import { runAgentProcess } from "../agent-runner";
import type { ProviderAgentExecution } from "../types";

export const codexAgentExecution = {
  run(options, deps) {
    const bypass = process.env.SHAKA_CODEX_BYPASS_SANDBOX === "1";
    const sandboxArgs = bypass
      ? ["--dangerously-bypass-approvals-and-sandbox"]
      : ["--sandbox", "workspace-write"];
    return runAgentProcess(
      "codex",
      {
        command: "codex",
        args: ["exec", ...sandboxArgs, "-"],
        stdin: options.prompt,
      },
      options,
      deps,
    );
  },
} satisfies ProviderAgentExecution;
