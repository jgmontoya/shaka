import { runAgentProcess } from "../agent-runner";
import type { ProviderAgentExecution } from "../types";

export const opencodeAgentExecution = {
  run(options, deps) {
    // A private server (`--standalone`) keeps Shaka's runs out of the user's
    // background service, where their idle timers would capture them as user
    // sessions (experiment 113). The spawn's cwd sets the session's directory.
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
