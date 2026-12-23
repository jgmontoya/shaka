import { describe, expect, test } from "bun:test";
import { isMachinePrompt } from "../../../src/domain/prompt-origin";

describe("isMachinePrompt", () => {
  test.each([
    ['[T3 Code: the agent in T3 thread "worker" sent this message, not the user.]\n\nDone.'],
    ["<task-notification>\n<task-id>b1</task-id>\n</task-notification>"],
    ["\n  <task-notification>\n</task-notification>"],
  ])("recognizes a harness-written prompt: %j", (prompt) => {
    expect(isMachinePrompt(prompt)).toBe(true);
  });

  test("treats a human message that quotes a harness opener as human", () => {
    expect(isMachinePrompt("Why did I get a <task-notification> twice?")).toBe(false);
  });
});
