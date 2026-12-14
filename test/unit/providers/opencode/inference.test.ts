import { describe, expect, test } from "bun:test";
import {
  opencodeInference,
  parseOpencodeJsonStream,
} from "../../../../src/providers/opencode/inference";

describe("parseOpencodeJsonStream", () => {
  test("extracts session ID from the first step_start event", () => {
    const stream =
      '{"type":"step_start","sessionID":"ses_abc123","part":{}}\n' +
      '{"type":"text","part":{"text":"hello"}}\n';
    const result = parseOpencodeJsonStream(stream);
    expect(result.sessionId).toBe("ses_abc123");
  });

  test("concatenates text from all type:text events in stream order", () => {
    const stream =
      '{"type":"step_start","sessionID":"ses_abc"}\n' +
      '{"type":"text","part":{"text":"hello "}}\n' +
      '{"type":"text","part":{"text":"world"}}\n' +
      '{"type":"step_finish"}\n';
    const result = parseOpencodeJsonStream(stream);
    expect(result.text).toBe("hello world");
  });

  test("ignores malformed JSON lines while preserving valid text events", () => {
    const stream =
      '{"type":"text","part":{"text":"hello "}}\n' +
      "not json\n" +
      '{"type":"text","part":{"text":"world"}}\n';
    const result = parseOpencodeJsonStream(stream);
    expect(result.text).toBe("hello world");
  });

  test("returns null sessionId when no step_start event is present", () => {
    const result = parseOpencodeJsonStream('{"type":"text","part":{"text":"hello"}}\n');
    expect(result.sessionId).toBeNull();
  });
});

describe("opencodeInference", () => {
  test("reports the error OpenCode writes to its event stream when the run fails", async () => {
    // OpenCode 2 reports a provider error as an event on stdout, exits 1 and
    // leaves stderr empty (experiment 114; this event is from a Docker run).
    const errorEvent = JSON.stringify({
      type: "error",
      sessionID: "ses_abc123",
      error: {
        type: "provider.free-limit",
        message: "Free usage limit reached.",
        status: 429,
      },
    });
    const result = await opencodeInference.run(
      { userPrompt: "summarize this" },
      {
        processRunner: async () => ({
          exitCode: 1,
          stdout: `${errorEvent}\n`,
          stderr: "",
          timedOut: false,
        }),
      },
    );

    expect(result).toMatchObject({
      success: false,
      provider: "opencode-cli",
      error: "OpenCode CLI error: Free usage limit reached.",
    });
  });
});
