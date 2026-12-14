import { describe, expect, test } from "bun:test";
import type { ProcessInvocation } from "../../../../src/platform/process-runner";
import { opencodeAgentExecution } from "../../../../src/providers/opencode/agent";

async function runStep(options: { prompt: string; cwd?: string }): Promise<ProcessInvocation> {
  let invocation: ProcessInvocation | undefined;
  await opencodeAgentExecution.run(options, {
    processRunner: async (next) => {
      invocation = next;
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  });
  if (!invocation) throw new Error("the step started no process");
  return invocation;
}

describe("opencodeAgentExecution", () => {
  test("runs the step in a private OpenCode server in the step's directory", async () => {
    const invocation = await runStep({ prompt: "build this", cwd: "/tmp/work" });

    // A private server keeps Shaka's runs out of the user's background service,
    // where their idle timers would capture them as user sessions (experiment 113).
    expect(invocation.args).toEqual(["run", "--standalone", "--", "build this"]);
    expect(invocation.cwd).toBe("/tmp/work");
  });
});
