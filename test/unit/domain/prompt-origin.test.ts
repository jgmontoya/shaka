import { describe, expect, test } from "bun:test";
import { isClaudeTaskNotification } from "../../../src/domain/prompt-origin";

describe("isClaudeTaskNotification", () => {
  test.each([
    ["<task-notification>\n<task-id>b1</task-id>\n</task-notification>"],
    ["\n  <task-notification>\n</task-notification>"],
  ])("recognizes a Claude task notification: %j", (prompt) => {
    expect(isClaudeTaskNotification(prompt)).toBe(true);
  });

  test("ignores the tag inside a question", () => {
    expect(isClaudeTaskNotification("Why did I get a <task-notification> twice?")).toBe(false);
  });
});
