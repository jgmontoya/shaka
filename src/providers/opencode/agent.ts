import { runAgentProcess } from "../agent-runner";
import type { ProviderAgentExecution } from "../types";

export const opencodeAgentExecution = {
  run(options, deps) {
    // `--standalone` runs the step on a private server that starts with the
    // step's environment and stops with it. Through the user's background
    // service, the step would run with the service's environment instead
    // (experiment 113). The spawn's cwd sets the session's directory.
    return runAgentProcess(
      "opencode",
      {
        command: "opencode",
        args: ["run", "--standalone", "--", options.prompt],
        stdin: "",
      },
      options,
      deps,
    );
  },
} satisfies ProviderAgentExecution;
