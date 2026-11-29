import { describe, expect, test } from "bun:test";
import { buildClaudeCliEnv } from "../../../../src/providers/claude/env";

describe("buildClaudeCliEnv", () => {
  test("inherits the environment when Shaka's token alias is absent", () => {
    expect(buildClaudeCliEnv({})).toBeUndefined();
    expect(buildClaudeCliEnv({ CLAUDE_CODE_OAUTH_TOKEN: "inherited" })).toBeUndefined();
  });

  test("passes Shaka's token alias to the child CLI", () => {
    expect(buildClaudeCliEnv({ SHAKA_CLAUDE_CODE_OAUTH_TOKEN: "shaka" })).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "shaka",
    });
  });

  test("prefers Shaka's token alias over an inherited Claude token", () => {
    const env = {
      CLAUDE_CODE_OAUTH_TOKEN: "stale-inherited",
      SHAKA_CLAUDE_CODE_OAUTH_TOKEN: "shaka",
    };

    expect(buildClaudeCliEnv(env)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "shaka" });
  });

  test("ignores a blank token alias", () => {
    expect(buildClaudeCliEnv({ SHAKA_CLAUDE_CODE_OAUTH_TOKEN: "  " })).toBeUndefined();
  });
});
