import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { compileClaudeCommand } from "../../../src/providers/claude/commands";
import { compileCodexCommand } from "../../../src/providers/codex/commands";
import type { DiscoveredCommand } from "../../../src/providers/command-discovery";
import { compileOpencodeCommand } from "../../../src/providers/opencode/commands";
import { compilePiCommand } from "../../../src/providers/pi/commands";

function makeCommand(overrides: Partial<DiscoveredCommand> = {}): DiscoveredCommand {
  return {
    name: "commit",
    description: "Create a commit",
    body: "Analyze staged changes.\n\n$ARGUMENTS",
    sourcePath: "/home/test/.config/shaka/system/commands/commit.md",
    ...overrides,
  };
}

describe("compileForClaude", () => {
  test("produces correct SKILL.md path", () => {
    const targetDir = join("/home", "test", ".claude", "skills");
    const result = compileClaudeCommand(makeCommand(), targetDir);
    expect(result.path).toBe(join(targetDir, "commit", "SKILL.md"));
  });

  test("maps description to frontmatter", () => {
    const result = compileClaudeCommand(makeCommand(), "/home/test/.claude/skills");
    expect(result.content).toContain("description: Create a commit");
  });

  test("maps argument-hint", () => {
    const cmd = makeCommand({ argumentHint: "<message>" });
    const result = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    expect(result.content).toContain("argument-hint: <message>");
  });

  test("maps model", () => {
    const cmd = makeCommand({ model: "opus" });
    const result = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    expect(result.content).toContain("model: opus");
  });

  test("maps subtask to context: fork", () => {
    const cmd = makeCommand({ subtask: true });
    const result = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    expect(result.content).toContain("context: fork");
    expect(result.content).not.toContain("subtask");
  });

  test("maps user-invocable", () => {
    const cmd = makeCommand({ userInvocable: false });
    const result = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    expect(result.content).toContain("user-invocable: false");
  });

  test("defaults user-invocable to true", () => {
    const result = compileClaudeCommand(makeCommand(), "/home/test/.claude/skills");
    expect(result.content).toContain("user-invocable: true");
  });

  test("decrements positional args ($1 -> $0, $2 -> $1)", () => {
    const cmd = makeCommand({ body: "Migrate $1 from $2 to $3" });
    const result = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    expect(result.content).toContain("Migrate $0 from $1 to $2");
  });

  test("leaves $0 untouched (does not produce $-1)", () => {
    const cmd = makeCommand({ body: "Use $0 and $1" });
    const result = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    expect(result.content).toContain("Use $0 and $0");
    expect(result.content).not.toContain("$-1");
  });

  test("does not decrement $ARGUMENTS", () => {
    const cmd = makeCommand({ body: "Review: $ARGUMENTS" });
    const result = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    expect(result.content).toContain("Review: $ARGUMENTS");
  });

  test("skips $N inside shell injection blocks", () => {
    const cmd = makeCommand({ body: "Run: !`awk '{print $1}'`\nThen use $1" });
    const result = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    // $1 inside !`...` should be preserved, $1 outside should be decremented
    expect(result.content).toContain("!`awk '{print $1}'`");
    expect(result.content).toContain("Then use $0");
  });

  test("auto-appends $ARGUMENTS when no arg references", () => {
    const cmd = makeCommand({ body: "Just do something" });
    const result = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    expect(result.content).toContain("Just do something\n\n$ARGUMENTS");
  });

  test("does not auto-append when $ARGUMENTS is present", () => {
    const cmd = makeCommand({ body: "Do: $ARGUMENTS" });
    const result = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    const bodyPart = result.content.split("---\n").slice(-1)[0] ?? "";
    // Should only contain one $ARGUMENTS
    expect(bodyPart.match(/\$ARGUMENTS/g)?.length).toBe(1);
  });

  test("does not auto-append when $N is present", () => {
    const cmd = makeCommand({ body: "Deploy $1" });
    const result = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    expect(result.content).not.toContain("$ARGUMENTS");
  });

  test("auto-appends $ARGUMENTS when $N only appears in shell injection blocks", () => {
    const cmd = makeCommand({ body: "Run: !`awk '{print $1}'`" });
    const result = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    expect(result.content).toContain("$ARGUMENTS");
  });
});

describe("compileForOpencode", () => {
  test("produces correct flat file path", () => {
    const targetDir = join("/home", "test", ".config", "opencode", "commands");
    const result = compileOpencodeCommand(makeCommand(), targetDir);
    expect(result.path).toBe(join(targetDir, "commit.md"));
  });

  test("maps description to frontmatter", () => {
    const result = compileOpencodeCommand(makeCommand(), "/home/test/.config/opencode/commands");
    expect(result.content).toContain("description: Create a commit");
  });

  test("maps model", () => {
    const cmd = makeCommand({ model: "anthropic/claude-sonnet-4-5" });
    const result = compileOpencodeCommand(cmd, "/home/test/.config/opencode/commands");
    expect(result.content).toContain("model: anthropic/claude-sonnet-4-5");
  });

  test("maps subtask to OpenCode 2's subagent key", () => {
    const cmd = makeCommand({ subtask: true });
    const result = compileOpencodeCommand(cmd, "/home/test/.config/opencode/commands");
    expect(result.content).toContain("subagent: true");
    expect(result.content).not.toContain("subtask");
  });

  test("drops argument-hint (opencode does not support it)", () => {
    const cmd = makeCommand({ argumentHint: "<message>" });
    const result = compileOpencodeCommand(cmd, "/home/test/.config/opencode/commands");
    expect(result.content).not.toContain("argument-hint");
  });

  test("drops user-invocable (always true in opencode)", () => {
    const cmd = makeCommand({ userInvocable: false });
    const result = compileOpencodeCommand(cmd, "/home/test/.config/opencode/commands");
    expect(result.content).not.toContain("user-invocable");
  });

  test("copies body verbatim (no $N translation)", () => {
    const cmd = makeCommand({ body: "Deploy $1 to $2" });
    const result = compileOpencodeCommand(cmd, "/home/test/.config/opencode/commands");
    expect(result.content).toContain("Deploy $1 to $2");
  });

  test("auto-appends $ARGUMENTS when no arg references", () => {
    const cmd = makeCommand({ body: "Just do something" });
    const result = compileOpencodeCommand(cmd, "/home/test/.config/opencode/commands");
    expect(result.content).toContain("Just do something\n\n$ARGUMENTS");
  });

  test("does not auto-append when $ARGUMENTS is present", () => {
    const cmd = makeCommand({ body: "Do: $ARGUMENTS" });
    const result = compileOpencodeCommand(cmd, "/home/test/.config/opencode/commands");
    const bodyPart = result.content.split("---\n").slice(-1)[0] ?? "";
    expect(bodyPart.match(/\$ARGUMENTS/g)?.length).toBe(1);
  });
});

describe("compileForCodex", () => {
  test("produces SKILL.md path inside named directory", () => {
    const targetDir = join("/home", "test", ".agents", "skills");
    const result = compileCodexCommand(makeCommand(), targetDir);
    expect(result.path).toBe(join(targetDir, "commit", "SKILL.md"));
  });

  test("maps description and argument-hint into description", () => {
    const cmd = makeCommand({ argumentHint: "<message>" });
    const result = compileCodexCommand(cmd, "/home/test/.agents/skills");
    expect(result.content).toContain("description:");
    expect(result.content).toContain("<message>");
  });

  test("replaces $ARGUMENTS with natural-language instruction", () => {
    const cmd = makeCommand({ body: "Review this: $ARGUMENTS" });
    const result = compileCodexCommand(cmd, "/home/test/.agents/skills");
    expect(result.content).not.toContain("$ARGUMENTS");
    expect(result.content).toContain("Interpret the user's message");
  });

  test("replaces positional args with ordinal descriptions", () => {
    const cmd = makeCommand({ body: "Deploy $1 to $2" });
    const result = compileCodexCommand(cmd, "/home/test/.agents/skills");
    expect(result.content).not.toContain("$1");
    expect(result.content).not.toContain("$2");
    expect(result.content).toContain("first argument");
    expect(result.content).toContain("second argument");
  });

  test("preserves $N inside shell injection blocks", () => {
    const cmd = makeCommand({ body: "Run: !`awk '{print $1}'`\n\nAnalyze $1" });
    const result = compileCodexCommand(cmd, "/home/test/.agents/skills");
    // $1 inside shell block preserved, $1 outside replaced
    expect(result.content).toContain("!`awk '{print $1}'`");
    expect(result.content).toContain("first argument");
  });

  test("auto-appends $ARGUMENTS before replacing when no arg references", () => {
    const cmd = makeCommand({ body: "Just do something" });
    const result = compileCodexCommand(cmd, "/home/test/.agents/skills");
    // Should have been auto-appended then replaced
    expect(result.content).toContain("Interpret the user's message");
  });

  test("drops model, subtask, user-invocable from frontmatter", () => {
    const cmd = makeCommand({ model: "opus", subtask: true, userInvocable: false });
    const result = compileCodexCommand(cmd, "/home/test/.agents/skills");
    expect(result.content).not.toContain("model:");
    expect(result.content).not.toContain("subtask:");
    expect(result.content).not.toContain("user-invocable:");
  });

  test("applies codex provider overrides", () => {
    const cmd = makeCommand({
      providers: { codex: { description: "Codex-specific" } },
    });
    const result = compileCodexCommand(cmd, "/home/test/.agents/skills");
    expect(result.content).toContain("description: Codex-specific");
  });
});

describe("provider overrides", () => {
  test("claude override merges model", () => {
    const cmd = makeCommand({
      model: "sonnet",
      providers: { claude: { model: "opus" } },
    });
    const result = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    expect(result.content).toContain("model: opus");
    expect(result.content).not.toContain("model: sonnet");
  });

  test("opencode override merges model", () => {
    const cmd = makeCommand({
      model: "sonnet",
      providers: { opencode: { model: "anthropic/claude-sonnet-4-5" } },
    });
    const result = compileOpencodeCommand(cmd, "/home/test/.config/opencode/commands");
    expect(result.content).toContain("model: anthropic/claude-sonnet-4-5");
    expect(result.content).not.toContain("model: sonnet");
  });

  test("overrides don't leak between providers", () => {
    const cmd = makeCommand({
      model: "sonnet",
      providers: { claude: { model: "opus" } },
    });
    const result = compileOpencodeCommand(cmd, "/home/test/.config/opencode/commands");
    // opencode should use base model, not claude override
    expect(result.content).toContain("model: sonnet");
    expect(result.content).not.toContain("model: opus");
  });

  test("claude override merges description", () => {
    const cmd = makeCommand({
      providers: { claude: { description: "Claude-specific description" } },
    });
    const result = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    expect(result.content).toContain("description: Claude-specific description");
  });

  test("no overrides uses base fields", () => {
    const cmd = makeCommand({ model: "sonnet" });
    const claudeResult = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    const opcodeResult = compileOpencodeCommand(cmd, "/home/test/.config/opencode/commands");
    expect(claudeResult.content).toContain("model: sonnet");
    expect(opcodeResult.content).toContain("model: sonnet");
  });

  test("claude override for subtask → context: fork", () => {
    const cmd = makeCommand({
      providers: { claude: { subtask: true } },
    });
    const result = compileClaudeCommand(cmd, "/home/test/.claude/skills");
    expect(result.content).toContain("context: fork");
  });
});

describe("compileForPi", () => {
  const targetDir = join("/home", "test", ".pi", "agent", "prompts");

  test("writes to <targetDir>/shaka-<name>.md", () => {
    // Pi auto-loads ~/.agents/skills and ~/.pi/agent/prompts independently
    // of PI_CODING_AGENT_DIR (Exp 47); the shaka- prefix keeps Shaka
    // commands from colliding with user-installed templates of the same name.
    const result = compilePiCommand(makeCommand(), targetDir);
    expect(result.path).toBe(join(targetDir, "shaka-commit.md"));
  });

  test("maps description to frontmatter", () => {
    const result = compilePiCommand(makeCommand(), targetDir);
    expect(result.content).toContain("description: Create a commit");
  });

  test("maps argument-hint to frontmatter (Pi supports it natively per Exp 46)", () => {
    const cmd = makeCommand({ argumentHint: "<message>" });
    const result = compilePiCommand(cmd, targetDir);
    expect(result.content).toContain("argument-hint: <message>");
  });

  test("preserves $1, $@, $ARGUMENTS, ${@:N:L} verbatim (Pi handles them natively)", () => {
    const cmd = makeCommand({
      body: "Apply $1 to $2 with all=$@ first=$ARGUMENTS slice=${@:2:3}",
    });
    const result = compilePiCommand(cmd, targetDir);
    expect(result.content).toContain("Apply $1 to $2 with all=$@ first=$ARGUMENTS slice=${@:2:3}");
  });

  test("auto-appends $ARGUMENTS when no arg references", () => {
    const cmd = makeCommand({ body: "Just do something" });
    const result = compilePiCommand(cmd, targetDir);
    expect(result.content).toContain("Just do something\n\n$ARGUMENTS");
  });

  test("does not auto-append when $ARGUMENTS is already present", () => {
    const cmd = makeCommand({ body: "Do: $ARGUMENTS" });
    const result = compilePiCommand(cmd, targetDir);
    const bodyPart = result.content.split("---\n").slice(-1)[0] ?? "";
    expect(bodyPart.match(/\$ARGUMENTS/g)?.length).toBe(1);
  });

  test("does not auto-append when only Pi-native $@ is present", () => {
    // `$@` is a Pi-native arg expansion (Exp 46). The shared
    // `hasArgReferences` check only knows `$ARGUMENTS` and `$N`, so without
    // a Pi-aware variant the body silently gets `$ARGUMENTS` appended,
    // changing the command's prompt semantics.
    const cmd = makeCommand({ body: "Use all args: $@" });
    const result = compilePiCommand(cmd, targetDir);
    expect(result.content).not.toContain("$ARGUMENTS");
  });

  test("does not auto-append when only Pi-native ${@:N:L} slice is present", () => {
    const cmd = makeCommand({ body: "Slice: ${@:2:3}" });
    const result = compilePiCommand(cmd, targetDir);
    expect(result.content).not.toContain("$ARGUMENTS");
  });

  test("applies providers.pi override (description + model) over base fields", () => {
    // compilePiCommand runs through `applyOverrides(command, "pi")` so a Pi
    // override on the command must beat the base value — same contract the
    // claude/opencode/codex compilers honor for their respective providers.
    const cmd = makeCommand({
      description: "Base description",
      model: "anthropic/claude-sonnet-4-5",
      providers: {
        pi: {
          description: "Pi-specific description",
          model: "anthropic/claude-haiku-4.5",
        },
      },
    });
    const result = compilePiCommand(cmd, targetDir);
    expect(result.content).toContain("description: Pi-specific description");
    expect(result.content).toContain("model: anthropic/claude-haiku-4.5");
    expect(result.content).not.toContain("Base description");
    expect(result.content).not.toContain("anthropic/claude-sonnet-4-5");
  });
});
