import { cliFailure, parseResponse } from "../inference-response";
import type { ProviderInference } from "../types";
import { OPENCODE_INFERENCE_AGENT } from "./agents";

/**
 * Whether inference passes this model to opencode. opencode takes only a
 * `provider/model` id, which may pick a variant: `provider/model#low`. With
 * anything else, "auto" included, it runs its own default model.
 */
export function isOpencodeModelId(model: string | undefined): model is string {
  return model?.includes("/") ?? false;
}

export function parseOpencodeJsonStream(stdout: string): {
  sessionId: string | null;
  text: string;
  /** The message of the first error event: OpenCode 2 reports a failed run there, not on stderr. */
  error: string | null;
} {
  const lines = stdout.split("\n");
  let sessionId: string | null = null;
  let error: string | null = null;
  const textParts: string[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const evt = JSON.parse(line);
      // A run that fails before its first step emits only an error event, and
      // its session still needs deleting. One refused before it has a session
      // names it "".
      if (sessionId === null && typeof evt.sessionID === "string" && evt.sessionID !== "") {
        sessionId = evt.sessionID;
      }
      if (evt.type === "text" && typeof evt.part?.text === "string") {
        textParts.push(evt.part.text);
      }
      if (error === null && evt.type === "error" && typeof evt.error?.message === "string") {
        error = evt.error.message;
      }
    } catch {
      // Skip malformed event lines; opencode output is best-effort.
    }
  }
  return { sessionId, text: textParts.join(""), error };
}

export const opencodeInference = {
  async run(options, deps) {
    const prompt = options.systemPrompt
      ? `${options.systemPrompt}\n\n${options.userPrompt}`
      : options.userPrompt;

    // `--standalone` runs a private server that inherits this environment, so
    // the guard reaches Shaka's plugin there and it stays inert; without it,
    // a running background service would take the run with its own
    // environment (experiment 113). `--archived` keeps the session out of the
    // app's session list if the cleanup below never runs; `opencode session
    // list` still shows it.
    const args = [
      "run",
      "--standalone",
      "--archived",
      "--format",
      "json",
      "--agent",
      OPENCODE_INFERENCE_AGENT,
    ];
    if (isOpencodeModelId(options.model)) args.push("--model", options.model);
    args.push("--", prompt);

    const result = await deps.processRunner({
      command: "opencode",
      args,
      env: { SHAKA_OPENCODE_SUBAGENT: "true" },
      timeout: options.timeout,
    });

    const { sessionId, text, error } = parseOpencodeJsonStream(result.stdout);
    if (sessionId) {
      // `--standalone` keeps the cleanup from starting the user's background
      // service (experiment 117).
      Bun.spawn(["opencode", "session", "delete", "--standalone", sessionId], {
        env: { ...process.env, SHAKA_OPENCODE_SUBAGENT: "true" },
        stdout: "ignore",
        stderr: "ignore",
      }).unref();
    }

    if (result.exitCode !== 0) {
      return cliFailure(result, `OpenCode CLI error: ${error ?? result.stderr}`, "opencode-cli");
    }

    return parseResponse(text, options.expectJson, "opencode-cli");
  },
} satisfies ProviderInference;
