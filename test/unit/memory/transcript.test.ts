import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  excerptTranscript,
  MAX_MESSAGE_CHARS,
  type NormalizedMessage,
  parseClaudeCodeTranscript,
  parseCodexTranscript,
  parseOpencodeTranscript,
  parsePiTranscript,
  readCodexTranscript,
  transcriptSkipReason,
} from "../../../src/memory/transcript";

// --- Inline fixtures derived from Experiment 09 ---

/** Claude Code JSONL: a user text message */
const claudeUserLine = JSON.stringify({
  type: "user",
  uuid: "user-001",
  message: { role: "user", content: "What files are in the src/ directory?" },
});

/** Claude Code JSONL: an assistant message with text content */
const claudeAssistantTextLine = JSON.stringify({
  type: "assistant",
  uuid: "asst-001",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "Here are the files in src/:" }],
  },
});

/** Claude Code JSONL: an assistant message with tool_use content */
const claudeAssistantToolLine = JSON.stringify({
  type: "assistant",
  uuid: "asst-002",
  message: {
    role: "assistant",
    content: [
      { type: "text", text: "Let me check the files." },
      { type: "tool_use", id: "toolu_123", name: "Bash", input: { command: "ls src/" } },
    ],
  },
});

/** Claude Code JSONL: an assistant message with thinking content (should be ignored) */
const claudeAssistantThinkingLine = JSON.stringify({
  type: "assistant",
  uuid: "asst-003",
  message: {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "I should look at the directory structure..." },
      { type: "text", text: "Let me analyze the project." },
    ],
  },
});

/** Claude Code JSONL: a system message (should be skipped) */
const claudeSystemLine = JSON.stringify({
  type: "system",
  uuid: "sys-001",
  message: { role: "system", content: "System initialization complete" },
});

/** Claude Code JSONL: a progress message (should be skipped) */
const claudeProgressLine = JSON.stringify({
  type: "progress",
  uuid: "prog-001",
  data: { type: "hook_progress", hookEvent: "SessionStart" },
});

/** Claude Code JSONL: a file-history-snapshot (should be skipped) */
const claudeSnapshotLine = JSON.stringify({
  type: "file-history-snapshot",
  messageId: "snap-001",
  snapshot: { trackedFileBackups: {} },
});

/** Claude Code JSONL: a user message with tool_result content (should be skipped — tool results are not user messages) */
const claudeToolResultLine = JSON.stringify({
  type: "user",
  uuid: "user-002",
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "toolu_123", content: "file1.ts\nfile2.ts" }],
  },
});

/** Claude Code JSONL: streamed duplicate — same uuid, progressively more content */
const claudeStreamedPartial = JSON.stringify({
  type: "assistant",
  uuid: "asst-streamed",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "Partial" }],
  },
});
const claudeStreamedFull = JSON.stringify({
  type: "assistant",
  uuid: "asst-streamed",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "Partial response, now complete." }],
  },
});

/** `opencode session export` JSON from OpenCode 2 (shape from experiment 112). */
const opencodeExport = JSON.stringify({
  info: { id: "ses_abc123", directory: "/projects/myapp" },
  messages: [
    { id: "msg_1", type: "user", text: "What files are in src/?", files: [] },
    {
      id: "msg_2",
      type: "assistant",
      agent: "build",
      content: [
        { type: "reasoning", text: "I should list the directory." },
        { type: "text", text: "Here are the files:" },
        {
          type: "tool",
          id: "call_1",
          name: "glob",
          state: { status: "completed", input: { pattern: "src/**/*" }, content: [] },
        },
      ],
    },
    {
      id: "msg_3",
      type: "assistant",
      agent: "build",
      content: [{ type: "text", text: "The src/ directory contains index.ts and main.ts." }],
    },
    { id: "msg_4", type: "idle", outcome: "succeeded" },
  ],
});

// --- Tests ---

describe("Transcript", () => {
  describe("parseClaudeCodeTranscript", () => {
    test("parses user text message", () => {
      const result = parseClaudeCodeTranscript(claudeUserLine);
      expect(result).toEqual([{ role: "user", content: "What files are in the src/ directory?" }]);
    });

    test("keeps the text of a user message sent with an attachment", () => {
      const line = JSON.stringify({
        type: "user",
        uuid: "user-attachment",
        message: {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "" } },
            { type: "text", text: "What does this screenshot show?" },
          ],
        },
      });

      expect(parseClaudeCodeTranscript(line)).toEqual([
        { role: "user", content: "What does this screenshot show?" },
      ]);
    });

    test("survives malformed content blocks without losing the session's other turns", () => {
      const lines = [
        {
          type: "user",
          uuid: "u1",
          message: { role: "user", content: [null, { type: "text", text: "Why?" }] },
        },
        {
          type: "assistant",
          uuid: "a1",
          message: { role: "assistant", content: [7, { type: "text", text: "Because." }] },
        },
        { type: "user", uuid: "u2", message: { role: "user", content: "   " } },
      ].map((line) => JSON.stringify(line));

      expect(parseClaudeCodeTranscript(lines.join("\n"))).toEqual([
        { role: "user", content: "Why?" },
        { role: "assistant", content: "Because." },
      ]);
    });

    test("skips messages Claude Code injects on the user's behalf", () => {
      const injected = [
        {
          type: "user",
          uuid: "meta-handback",
          isMeta: true,
          message: { role: "user", content: "Another Claude session sent a message: done" },
        },
        {
          type: "user",
          uuid: "meta-skill",
          isMeta: true,
          message: {
            role: "user",
            content: [{ type: "text", text: "Base directory for this skill: /skills/tdd" }],
          },
        },
      ];
      const lines = [...injected.map((line) => JSON.stringify(line)), claudeUserLine];

      expect(parseClaudeCodeTranscript(lines.join("\n"))).toEqual([
        { role: "user", content: "What files are in the src/ directory?" },
      ]);
    });

    test("keeps relayed agent messages and task notifications out of user turns", () => {
      const userString = (uuid: string, content: string) =>
        JSON.stringify({ type: "user", uuid, message: { role: "user", content } });
      const lines = [
        userString(
          "relay",
          '[T3 Code: the agent in T3 thread "worker" sent this message, not the user.]\n\nDone.',
        ),
        userString(
          "notification",
          "<task-notification>\n<task-id>b1</task-id>\n</task-notification>",
        ),
        claudeUserLine,
      ];

      expect(parseClaudeCodeTranscript(lines.join("\n"))).toEqual([
        { role: "user", content: "What files are in the src/ directory?" },
      ]);
    });

    test("parses assistant text message", () => {
      const result = parseClaudeCodeTranscript(claudeAssistantTextLine);
      expect(result).toEqual([{ role: "assistant", content: "Here are the files in src/:" }]);
    });

    test("parses assistant message with tool_use annotation", () => {
      const result = parseClaudeCodeTranscript(claudeAssistantToolLine);
      expect(result).toHaveLength(1);
      expect(result[0]!.role).toBe("assistant");
      expect(result[0]!.content).toContain("Let me check the files.");
      expect(result[0]!.content).toContain("[Tool: Bash]");
    });

    test("extracts text from assistant thinking messages, ignores thinking blocks", () => {
      const result = parseClaudeCodeTranscript(claudeAssistantThinkingLine);
      expect(result).toHaveLength(1);
      expect(result[0]!.content).toBe("Let me analyze the project.");
      expect(result[0]!.content).not.toContain("thinking");
    });

    test("skips system messages", () => {
      const result = parseClaudeCodeTranscript(claudeSystemLine);
      expect(result).toEqual([]);
    });

    test("skips progress messages", () => {
      const result = parseClaudeCodeTranscript(claudeProgressLine);
      expect(result).toEqual([]);
    });

    test("skips file-history-snapshot messages", () => {
      const result = parseClaudeCodeTranscript(claudeSnapshotLine);
      expect(result).toEqual([]);
    });

    test("skips user messages that are tool results", () => {
      const result = parseClaudeCodeTranscript(claudeToolResultLine);
      expect(result).toEqual([]);
    });

    test("deduplicates streamed messages by uuid (keeps last)", () => {
      const input = [claudeStreamedPartial, claudeStreamedFull].join("\n");
      const result = parseClaudeCodeTranscript(input);
      expect(result).toHaveLength(1);
      expect(result[0]!.content).toBe("Partial response, now complete.");
    });

    test("handles multi-line transcript with mixed types", () => {
      const input = [
        claudeProgressLine,
        claudeSystemLine,
        claudeUserLine,
        claudeAssistantTextLine,
        claudeAssistantToolLine,
        claudeSnapshotLine,
      ].join("\n");
      const result = parseClaudeCodeTranscript(input);
      expect(result).toHaveLength(3);
      expect(result[0]!.role).toBe("user");
      expect(result[1]!.role).toBe("assistant");
      expect(result[2]!.role).toBe("assistant");
    });

    test("returns empty array for empty input", () => {
      expect(parseClaudeCodeTranscript("")).toEqual([]);
    });

    test("handles malformed lines gracefully (no throw)", () => {
      const input = ["not valid json", claudeUserLine, "{incomplete"].join("\n");
      const result = parseClaudeCodeTranscript(input);
      expect(result).toHaveLength(1);
      expect(result[0]!.role).toBe("user");
    });

    test("skips assistant messages with empty content after filtering", () => {
      const emptyAssistant = JSON.stringify({
        type: "assistant",
        uuid: "asst-empty",
        message: {
          role: "assistant",
          content: [{ type: "thinking", thinking: "hmm..." }],
        },
      });
      const result = parseClaudeCodeTranscript(emptyAssistant);
      expect(result).toEqual([]);
    });
  });

  describe("parseOpencodeTranscript", () => {
    test("survives malformed messages and content without losing the other turns", () => {
      const input = JSON.stringify({
        messages: [
          null,
          { type: "user", text: "Hello" },
          { type: "assistant", content: [null, { type: "text", text: "Hi" }] },
        ],
      });

      expect(parseOpencodeTranscript(input)).toEqual([
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi" },
      ]);
    });

    test("keeps assistant text and annotates tool calls as [Tool: name]", () => {
      const result = parseOpencodeTranscript(opencodeExport);
      expect(result[1]).toEqual({
        role: "assistant",
        content: "Here are the files:\n[Tool: glob]",
      });
    });

    test("leaves out reasoning", () => {
      const result = parseOpencodeTranscript(opencodeExport);
      for (const msg of result) expect(msg.content).not.toContain("I should list the directory");
    });

    test("reads the user's turns and the assistant's replies in order", () => {
      expect(parseOpencodeTranscript(opencodeExport)).toEqual([
        { role: "user", content: "What files are in src/?" },
        { role: "assistant", content: "Here are the files:\n[Tool: glob]" },
        { role: "assistant", content: "The src/ directory contains index.ts and main.ts." },
      ]);
    });

    test("skips records nobody typed: synthetic and system messages, shells, compactions, idle markers", () => {
      const input = JSON.stringify({
        messages: [
          { type: "synthetic", text: "OpenCode added this" },
          { type: "system", text: "Instructions changed" },
          { type: "shell", command: "ls", status: "completed" },
          { type: "compaction", status: "completed", summary: "Earlier work" },
          { type: "agent-switched", agent: "plan" },
          { type: "idle", outcome: "succeeded" },
          { type: "user", text: "Only this counts" },
        ],
      });

      expect(parseOpencodeTranscript(input)).toEqual([
        { role: "user", content: "Only this counts" },
      ]);
    });

    test("returns empty array for empty input", () => {
      expect(parseOpencodeTranscript("")).toEqual([]);
    });

    test("returns empty array for empty messages array", () => {
      expect(parseOpencodeTranscript(JSON.stringify({ messages: [] }))).toEqual([]);
    });

    test("handles malformed JSON gracefully (no throw)", () => {
      expect(parseOpencodeTranscript("not json")).toEqual([]);
    });

    test("handles missing messages field gracefully", () => {
      expect(parseOpencodeTranscript(JSON.stringify({ info: {} }))).toEqual([]);
    });

    test("skips assistant messages left empty once reasoning is filtered out", () => {
      const input = JSON.stringify({
        messages: [{ type: "assistant", content: [{ type: "reasoning", text: "Thinking..." }] }],
      });
      const result = parseOpencodeTranscript(input);
      expect(result).toEqual([]);
    });

    test("joins multiple text parts with newline", () => {
      const input = JSON.stringify({
        messages: [
          {
            type: "assistant",
            content: [
              { type: "text", text: "First paragraph." },
              { type: "text", text: "Second paragraph." },
            ],
          },
        ],
      });
      const result = parseOpencodeTranscript(input);
      expect(result).toHaveLength(1);
      expect(result[0]!.content).toBe("First paragraph.\nSecond paragraph.");
    });
  });

  describe("parseCodexTranscript", () => {
    test("parses user_message as user role", () => {
      const input = `{"type":"event_msg","payload":{"type":"user_message","message":"read the file README.md"}}`;
      const result = parseCodexTranscript(input);
      expect(result).toEqual([{ role: "user", content: "read the file README.md" }]);
    });

    test("parses agent_message commentary as assistant role", () => {
      const input = `{"type":"event_msg","payload":{"type":"agent_message","message":"Reading README.md now.","phase":"commentary"}}`;
      const result = parseCodexTranscript(input);
      expect(result).toEqual([{ role: "assistant", content: "Reading README.md now." }]);
    });

    test("parses agent_message final_answer as assistant role", () => {
      const input = `{"type":"event_msg","payload":{"type":"agent_message","message":"Here is the content.","phase":"final_answer"}}`;
      const result = parseCodexTranscript(input);
      expect(result).toEqual([{ role: "assistant", content: "Here is the content." }]);
    });

    test("folds function_call as [Tool: name]", () => {
      const input = `{"type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\\"cmd\\":\\"ls\\"}"}}`;
      const result = parseCodexTranscript(input);
      expect(result).toEqual([{ role: "assistant", content: "[Tool: exec_command]" }]);
    });

    test("skips function_call_output lines", () => {
      const input = `{"type":"response_item","payload":{"type":"function_call_output","call_id":"call_xxx","output":"# Shaka\\n"}}`;
      const result = parseCodexTranscript(input);
      expect(result).toEqual([]);
    });

    test("parses full multi-line Codex transcript", () => {
      const lines = [
        `{"type":"event_msg","payload":{"type":"user_message","message":"read the file README.md"}}`,
        `{"type":"event_msg","payload":{"type":"agent_message","message":"Reading README.md now.","phase":"commentary"}}`,
        `{"type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\\"cmd\\":\\"head -n 1 README.md\\"}"}}`,
        `{"type":"response_item","payload":{"type":"function_call_output","call_id":"call_xxx","output":"# Shaka\\n"}}`,
        `{"type":"event_msg","payload":{"type":"agent_message","message":"\`# Shaka\`","phase":"final_answer"}}`,
      ];
      const result = parseCodexTranscript(lines.join("\n"));
      expect(result).toHaveLength(4); // user, commentary, tool, final_answer
      expect(result[0]!.role).toBe("user");
      expect(result[0]!.content).toBe("read the file README.md");
      expect(result[1]!.role).toBe("assistant");
      expect(result[1]!.content).toBe("Reading README.md now.");
      expect(result[2]!.role).toBe("assistant");
      expect(result[2]!.content).toBe("[Tool: exec_command]");
      expect(result[3]!.role).toBe("assistant");
      expect(result[3]!.content).toBe("`# Shaka`");
    });

    test("returns empty array for empty input", () => {
      expect(parseCodexTranscript("")).toEqual([]);
    });

    test("handles malformed lines gracefully (no throw)", () => {
      const input = [
        "not valid json",
        `{"type":"event_msg","payload":{"type":"user_message","message":"hello"}}`,
        "{incomplete",
      ].join("\n");
      const result = parseCodexTranscript(input);
      expect(result).toHaveLength(1);
      expect(result[0]!.role).toBe("user");
    });

    test("skips lines with unknown payload types", () => {
      const input = `{"type":"event_msg","payload":{"type":"system_init","data":{}}}`;
      const result = parseCodexTranscript(input);
      expect(result).toEqual([]);
    });

    test("skips agent_message with empty message", () => {
      const input = `{"type":"event_msg","payload":{"type":"agent_message","message":"","phase":"commentary"}}`;
      const result = parseCodexTranscript(input);
      expect(result).toEqual([]);
    });
  });

  describe("readCodexTranscript", () => {
    // Sanitized excerpts of real rollouts; shapes verified by experiment 93.
    const fixture = (name: string) =>
      Bun.file(join(import.meta.dir, "../../fixtures/codex", name)).text();

    test.each([
      ["T3 Code", "t3-0.172.0.jsonl", "spawn_agent"],
      ["codex-tui", "codex-tui-0.167.0.jsonl", "request_user_input_async"],
    ])(
      "reads the conversation and tool calls of a %s rollout",
      async (_surface, file, functionTool) => {
        const transcript = readCodexTranscript(await fixture(file));

        expect(transcript).toEqual({
          delegated: false,
          messages: [
            { role: "user", content: "Review the example." },
            { role: "assistant", content: "I will review the example." },
            { role: "assistant", content: "[Tool: exec]" },
            { role: "assistant", content: `[Tool: ${functionTool}]` },
          ],
        });
      },
    );

    test("marks a spawned subagent rollout as delegated", async () => {
      const transcript = readCodexTranscript(await fixture("spawned-child-0.172.0.jsonl"));

      expect(transcript.delegated).toBe(true);
    });

    test("keeps a session the user forked as their own", () => {
      const lines = [
        `{"type":"session_meta","payload":{"source":"cli","forked_from_id":"parent-id"}}`,
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: { type: "UserMessage", content: [{ type: "text", text: "Try the other fix." }] },
          },
        }),
      ];

      expect(readCodexTranscript(lines.join("\n"))).toEqual({
        delegated: false,
        messages: [{ role: "user", content: "Try the other fix." }],
      });
    });

    test("marks a rollout opened by a T3 agent relay as delegated", async () => {
      const transcript = readCodexTranscript(await fixture("t3-delegate-0.172.0.jsonl"));

      expect(transcript.delegated).toBe(true);
    });

    test("a T3 completion notice cannot turn the parent session into a delegated session", () => {
      const lines = [
        'Delegated task finished. Read the result with task_status {"taskId":"one"}',
        "Please continue.",
      ].map((message) =>
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message } }),
      );

      const transcript = readCodexTranscript(lines.join("\n"));

      expect(transcript.delegated).toBe(false);
      expect(transcript.messages).toContainEqual({ role: "user", content: "Please continue." });
    });

    test("keeps agent messages relayed into a parent session out of its user turns", () => {
      const userMessage = (text: string) =>
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: { type: "UserMessage", content: [{ type: "text", text }] },
          },
        });
      const lines = [
        `{"type":"session_meta","payload":{"source":"vscode"}}`,
        userMessage("Run the experiment."),
        userMessage(
          '[T3 Code: the agent in T3 thread "worker" sent this message, not the user.]\n\nDone.',
        ),
      ];

      expect(readCodexTranscript(lines.join("\n"))).toEqual({
        delegated: false,
        messages: [{ role: "user", content: "Run the experiment." }],
      });
    });

    test("keeps every turn in order, repeats and final answers included", () => {
      const completed = (id: string, item: Record<string, unknown>) =>
        JSON.stringify({
          type: "event_msg",
          payload: { type: "item_completed", turn_id: "turn", item: { id, ...item } },
        });
      const ask = (id: string) =>
        completed(id, { type: "UserMessage", content: [{ type: "text", text: "Run it again." }] });
      const say = (id: string, phase: string, text: string) =>
        completed(id, { type: "AgentMessage", phase, content: [{ type: "Text", text }] });
      const lines = [
        ask("u1"),
        say("a1", "commentary", "Running it."),
        say("a2", "final_answer", "It passed."),
        ask("u2"),
      ];

      expect(readCodexTranscript(lines.join("\n")).messages).toEqual([
        { role: "user", content: "Run it again." },
        { role: "assistant", content: "Running it." },
        { role: "assistant", content: "It passed." },
        { role: "user", content: "Run it again." },
      ]);
    });

    test("ignores legacy events whose message is not text", () => {
      const lines = [
        `{"type":"event_msg","payload":{"type":"user_message","message":42}}`,
        `{"type":"event_msg","payload":{"type":"user_message","message":"Real request"}}`,
      ];

      expect(readCodexTranscript(lines.join("\n")).messages).toEqual([
        { role: "user", content: "Real request" },
      ]);
    });

    test("reads legacy user_message and agent_message events", () => {
      const lines = [
        `{"type":"event_msg","payload":{"type":"user_message","message":"read README.md"}}`,
        `{"type":"event_msg","payload":{"type":"agent_message","message":"Reading it now."}}`,
      ];

      expect(readCodexTranscript(lines.join("\n")).messages).toEqual([
        { role: "user", content: "read README.md" },
        { role: "assistant", content: "Reading it now." },
      ]);
    });
  });

  describe("transcriptSkipReason", () => {
    const user = { role: "user", content: "Fix the bug." } as const;
    const reply = { role: "assistant", content: "Fixed." } as const;
    const tool = { role: "assistant", content: "[Tool: exec]" } as const;

    test("summarizes a session in which the user said something", () => {
      expect(transcriptSkipReason({ messages: [user, reply], delegated: false })).toBeNull();
      expect(transcriptSkipReason({ messages: [user], delegated: false })).toBeNull();
    });

    test("skips a session another agent delegated, whatever it contains", () => {
      expect(transcriptSkipReason({ messages: [user, reply], delegated: true })).toBe("delegated");
    });

    test("skips an empty session", () => {
      expect(transcriptSkipReason({ messages: [], delegated: false })).toBe("empty");
    });

    test("skips a session with tool activity but no human turn", () => {
      expect(transcriptSkipReason({ messages: [tool, reply], delegated: false })).toBe(
        "no_human_turn",
      );
    });

    test("counts a human turn that quotes a tool annotation", () => {
      const quoting = { role: "user", content: "[Tool: exec] failed, why?" } as const;

      expect(transcriptSkipReason({ messages: [quoting], delegated: false })).toBeNull();
    });

    test("does not count a blank user turn as a human turn", () => {
      const blank = { role: "user", content: " \n\t" } as const;

      expect(transcriptSkipReason({ messages: [blank, reply], delegated: false })).toBe(
        "no_human_turn",
      );
    });
  });

  describe("parsePiTranscript", () => {
    // Pi session JSONL: header + message lines wrapping AgentMessage.
    // Roles + top-level types verified by Exp 45 + 48.
    test("parses a user message", () => {
      const input = `{"type":"message","id":"m1","message":{"role":"user","content":[{"type":"text","text":"hi"}],"timestamp":1}}`;
      expect(parsePiTranscript(input)).toEqual([{ role: "user", content: "hi" }]);
    });

    test("parses an assistant message with text and folds toolCall blocks", () => {
      const input = `{"type":"message","id":"m2","message":{"role":"assistant","content":[{"type":"text","text":"Reading file."},{"type":"toolCall","id":"c1","name":"read","arguments":"{}"}]}}`;
      expect(parsePiTranscript(input)).toEqual([
        { role: "assistant", content: "Reading file.\n[Tool: read]" },
      ]);
    });

    test("emits branchSummary as assistant with [Branch Summary] prefix", () => {
      const input = `{"type":"message","id":"m3","message":{"role":"branchSummary","content":[{"type":"text","text":"Branched at turn 5"}]}}`;
      expect(parsePiTranscript(input)).toEqual([
        { role: "assistant", content: "[Branch Summary] Branched at turn 5" },
      ]);
    });

    test("emits compactionSummary as assistant with [Compaction Summary] prefix", () => {
      const input = `{"type":"message","id":"m4","message":{"role":"compactionSummary","content":[{"type":"text","text":"Earlier turns summarised"}]}}`;
      expect(parsePiTranscript(input)).toEqual([
        { role: "assistant", content: "[Compaction Summary] Earlier turns summarised" },
      ]);
    });

    test("skips toolResult, bashExecution, custom roles", () => {
      const lines = [
        `{"type":"message","id":"m1","message":{"role":"toolResult","content":[{"type":"text","text":"file contents"}]}}`,
        `{"type":"message","id":"m2","message":{"role":"bashExecution","content":[{"type":"text","text":"ls output"}]}}`,
        `{"type":"message","id":"m3","message":{"role":"custom","content":[{"type":"text","text":"extension data"}]}}`,
      ].join("\n");
      expect(parsePiTranscript(lines)).toEqual([]);
    });

    test("skips session header and other non-message top-level types", () => {
      const lines = [
        `{"type":"session","version":3,"id":"abc"}`,
        `{"type":"compaction","at":1}`,
        `{"type":"model_change","model":"sonnet"}`,
        `{"type":"label","value":"v1"}`,
      ].join("\n");
      expect(parsePiTranscript(lines)).toEqual([]);
    });

    test("skips malformed JSON without throwing", () => {
      const input = [
        `{"type":"message","id":"m1","message":{"role":"user","content":[{"type":"text","text":"valid"}]}}`,
        "not valid json",
        `{"oops":"unterminated`,
      ].join("\n");
      expect(parsePiTranscript(input)).toEqual([{ role: "user", content: "valid" }]);
    });

    test("does not abort when a message's content is the wrong shape", () => {
      // JSON.parse output isn't type-safe; a message could ship `content`
      // as an object or number if Pi's transcript format ever drifts. The
      // parser must skip the malformed message rather than throw — losing
      // one entry beats losing the whole transcript.
      const input = [
        `{"type":"message","id":"m1","message":{"role":"user","content":{"unexpected":"object"}}}`,
        `{"type":"message","id":"m2","message":{"role":"user","content":[{"type":"text","text":"recovered"}]}}`,
      ].join("\n");
      expect(parsePiTranscript(input)).toEqual([{ role: "user", content: "recovered" }]);
    });

    test("ignores roles that resolve to inherited Object.prototype methods", () => {
      // `role` comes from JSON.parse — an attacker (or a malformed Pi
      // transcript) could ship `role: "toString"` and an object lookup
      // would resolve to `Object.prototype.toString`, then call it as a
      // formatter. The lookup must reject prototype-chain hits.
      const inheritedMethods = ["toString", "constructor", "hasOwnProperty", "valueOf"];
      for (const role of inheritedMethods) {
        const input = `{"type":"message","id":"m1","message":{"role":"${role}","content":[{"type":"text","text":"x"}]}}`;
        expect(parsePiTranscript(input)).toEqual([]);
      }
    });

    test("skips non-object items inside a message's content array", () => {
      // Per-item shape isn't guaranteed either. `content: [null]` or
      // `content: [1, "text"]` would crash on `block.type` access. Skip
      // the bad items, keep the good ones.
      const input = [
        `{"type":"message","id":"m1","message":{"role":"user","content":[null,{"type":"text","text":"hello"},42]}}`,
      ].join("\n");
      expect(parsePiTranscript(input)).toEqual([{ role: "user", content: "hello" }]);
    });

    test("assistant message with only a toolCall block produces [Tool: name] without leading newline", () => {
      // Folding logic mixes text and toolCall parts with `\n` separators.
      // A toolCall-only message must NOT emit "\n[Tool: bash]" (the
      // separator would only matter if a text part preceded it).
      const input = `{"type":"message","id":"m1","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"bash","arguments":"{}"}]}}`;
      expect(parsePiTranscript(input)).toEqual([{ role: "assistant", content: "[Tool: bash]" }]);
    });

    test("preserves leading and trailing whitespace in text blocks", () => {
      // The Claude/Codex/opencode parsers all pass content through verbatim;
      // Pi was the odd one out, eagerly trimming joined parts. Whitespace
      // around code-block fences and indented-block prefixes carries
      // semantic meaning for downstream consumers (search, knowledge-base
      // compilation) — keep it.
      const input = `{"type":"message","id":"m1","message":{"role":"user","content":[{"type":"text","text":"\\n\\nhello\\n\\n"}]}}`;
      expect(parsePiTranscript(input)).toEqual([{ role: "user", content: "\n\nhello\n\n" }]);
    });

    test("skips messages whose content array is empty after filtering", () => {
      // After all filtering/folding, an empty content array yields an
      // empty string. Emit nothing rather than `{ role: "user", content:
      // "" }` — matches parseClaudeCodeTranscript's behavior for
      // assistant messages that filter down to nothing.
      const input = `{"type":"message","id":"m1","message":{"role":"user","content":[]}}`;
      expect(parsePiTranscript(input)).toEqual([]);
    });

    test("parses a complete short Pi session", () => {
      const lines = [
        `{"type":"session","version":3,"id":"sess-1"}`,
        `{"type":"message","id":"m1","message":{"role":"user","content":[{"type":"text","text":"list files"}]}}`,
        `{"type":"message","id":"m2","message":{"role":"assistant","content":[{"type":"text","text":"Running ls."},{"type":"toolCall","id":"c1","name":"bash","arguments":"{}"}]}}`,
        `{"type":"message","id":"m3","message":{"role":"toolResult","content":[{"type":"text","text":"a.txt b.txt"}]}}`,
        `{"type":"message","id":"m4","message":{"role":"assistant","content":[{"type":"text","text":"Two files."}]}}`,
        `{"type":"compaction"}`,
      ].join("\n");
      expect(parsePiTranscript(lines)).toEqual([
        { role: "user", content: "list files" },
        { role: "assistant", content: "Running ls.\n[Tool: bash]" },
        { role: "assistant", content: "Two files." },
      ]);
    });
  });

  describe("excerptTranscript", () => {
    const say = (role: NormalizedMessage["role"], label: string, size = 1_000) => ({
      role,
      content: label.padEnd(size, "."),
    });
    const rendered = (excerpt: ReturnType<typeof excerptTranscript>) =>
      excerpt.entries.reduce(
        (sum, entry) =>
          sum +
          ("omitted" in entry
            ? `[${entry.omitted} messages omitted]`.length
            : entry.content.length),
        0,
      );

    test("keeps a transcript that fits whole", () => {
      const messages = [say("user", "ask"), say("assistant", "answer")];

      expect(excerptTranscript(messages, 10_000)).toEqual({ entries: messages });
    });

    test("keeps the opening request and the most recent messages, noting the gap", () => {
      const [ask, a, b, c, d] = [
        say("user", "ask"),
        say("assistant", "a"),
        say("user", "b"),
        say("assistant", "c"),
        say("user", "d"),
      ];

      expect(excerptTranscript([ask, a, b, c, d], 3_200)).toEqual({
        entries: [ask, { omitted: 2 }, c, d],
      });
    });

    test("opens with the first request that says something", () => {
      const request = { role: "user", content: "Fix billing." } as const;
      const messages = [
        { role: "user", content: "   " } as const,
        request,
        ...["a", "b", "c", "d"].map((label) => say("assistant", label)),
      ];

      expect(excerptTranscript(messages, 2_500).entries).toContainEqual(request);
    });

    test("stays within budget when many messages precede the first human turn", () => {
      const messages = [
        ...Array.from({ length: 6 }, (_, i) => say("assistant", `context ${i}`, 20_000)),
        say("user", "ask", 20_000),
        say("assistant", "reply", 20_000),
      ];

      const excerpt = excerptTranscript(messages, 100_000);

      expect(rendered(excerpt)).toBeLessThanOrEqual(100_000);
      expect(excerpt.entries.slice(0, 2)).toEqual([{ omitted: 6 }, say("user", "ask", 20_000)]);
    });

    test("cuts an oversized message to MAX_MESSAGE_CHARS, marker included", () => {
      const excerpt = excerptTranscript(
        [say("user", "Summarize the logs.", 10), say("assistant", "x", 110_000)],
        100_000,
      );
      const reply = excerpt.entries[1];

      expect(reply && "content" in reply ? reply.content.length : 0).toBeLessThanOrEqual(
        MAX_MESSAGE_CHARS,
      );
      expect(reply && "content" in reply ? reply.content : "").toContain(
        "more characters omitted]",
      );
    });

    test("keeps only the most recent messages when no human turn opens the session", () => {
      const [a, b, c] = [say("assistant", "a"), say("assistant", "b"), say("assistant", "c")];

      expect(excerptTranscript([a, b, c], 2_200)).toEqual({ entries: [{ omitted: 1 }, b, c] });
    });

    test("always keeps the most recent message", () => {
      const last = say("user", "last");

      expect(excerptTranscript([say("user", "first"), last], 1).entries.at(-1)).toEqual(last);
    });

    test("returns no entries for an empty transcript", () => {
      expect(excerptTranscript([], 10_000)).toEqual({ entries: [] });
    });
  });
});
