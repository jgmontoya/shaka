import { describe, expect, test } from "bun:test";
import { isDelegatedCompletionNotice, isMachinePrompt } from "../../../src/domain/prompt-origin";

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

  test("recognizes the relay opener even when T3 appends a user message", () => {
    const relay =
      '[T3 Code: the agent in T3 thread "worker" sent this message, not the user.]\n\nDone.';
    expect(isMachinePrompt(`${relay}\n\nUser message:\nWhat changed?`)).toBe(true);
  });
});

describe("isDelegatedCompletionNotice", () => {
  const single = "Delegated task finished. Read the result with task_status ";
  const batch = "Delegated tasks finished. Call task_status once per taskId in ";

  test.each([
    `${single}{"taskId":""}`,
    `${single}{"taskId":"one","question":"Why?"}`,
    `${batch}["only-one"]`,
    `${batch}["one",null]`,
    `${batch}["one","two"] What happened?`,
  ])("keeps messages outside the T3 completion format: %s", (message) => {
    expect(isDelegatedCompletionNotice(message)).toBe(false);
  });
});
