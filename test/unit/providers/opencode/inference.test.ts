import { type Mock, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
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

  test("takes the session ID from the error event of a run that fails before its first step", () => {
    // OpenCode 2.5.1 creates the session, then reports an unusable model with
    // this one event and no step_start.
    const stream = `${JSON.stringify({
      type: "error",
      timestamp: 1797258929023,
      sessionID: "ses_d8b051ddaffeP27Ik79KbCIasP",
      error: {
        type: "provider.no-route",
        message: "Model unavailable: openrouter/anthropic/claude-haiku-5.5",
      },
    })}\n`;
    const result = parseOpencodeJsonStream(stream);
    expect(result.sessionId).toBe("ses_d8b051ddaffeP27Ik79KbCIasP");
  });

  test("returns null sessionId for a run refused before it has a session", () => {
    // OpenCode 2.5.1's whole output for a malformed model reference.
    const stream = `${JSON.stringify({
      type: "error",
      timestamp: 1797273579336,
      sessionID: "",
      error: { type: "unknown", message: "Invalid model reference: nosuch/model#" },
    })}\n`;
    const result = parseOpencodeJsonStream(stream);
    expect(result.sessionId).toBeNull();
  });

  test("returns null sessionId when no event names a session", () => {
    const result = parseOpencodeJsonStream('{"type":"text","part":{"text":"hello"}}\n');
    expect(result.sessionId).toBeNull();
  });
});

describe("opencodeInference", () => {
  // The session cleanup is a detached `opencode` process; record it instead.
  let spawned: string[][];
  let spawnSpy: Mock<typeof Bun.spawn>;

  beforeEach(() => {
    spawned = [];
    spawnSpy = spyOn(Bun, "spawn").mockImplementation(((cmd: string[]) => {
      spawned.push(cmd);
      return { unref() {} };
    }) as unknown as typeof Bun.spawn);
  });

  afterEach(() => {
    spawnSpy.mockRestore();
  });

  test("deletes the session of a run that fails before its first step", async () => {
    // OpenCode 2.5.1's whole output for a model it has no route to: the
    // session exists by then, so it would be left behind.
    const errorEvent = JSON.stringify({
      type: "error",
      sessionID: "ses_d8b051ddaffeP27Ik79KbCIasP",
      error: {
        type: "provider.no-route",
        message: "Model unavailable: openrouter/anthropic/claude-haiku-5.5",
      },
    });
    await opencodeInference.run(
      { userPrompt: "summarize this", model: "openrouter/anthropic/claude-haiku-5.5" },
      {
        processRunner: async () => ({
          exitCode: 1,
          stdout: `${errorEvent}\n`,
          stderr: "",
          timedOut: false,
        }),
      },
    );

    expect(spawned).toEqual([
      ["opencode", "session", "delete", "--standalone", "ses_d8b051ddaffeP27Ik79KbCIasP"],
    ]);
  });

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
