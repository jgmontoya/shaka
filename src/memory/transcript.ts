/**
 * Transcript parsing and normalization for every supported provider.
 *
 * Claude Code: JSONL — one JSON object per line, streamed (deduped by uuid).
 * Codex:       JSONL rollout — completed conversation items plus tool calls.
 * opencode:    Single JSON object from `opencode session export` — messages[] array.
 * Pi:          JSONL — session records; only `type:"message"` lines carry conversation content.
 *
 * Each parser normalizes its input to NormalizedMessage[] for downstream consumption.
 */

import { isMachinePrompt } from "../domain/prompt-origin";

export interface NormalizedMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

/** A session's conversation, ready for summarization. */
export interface SessionTranscript {
  readonly messages: NormalizedMessage[];
  /** Started by another agent: a spawned subagent or a relayed T3 delegation. */
  readonly delegated: boolean;
}

/** Why a session has nothing worth summarizing, or null when it does. */
export function transcriptSkipReason(
  transcript: SessionTranscript,
): "delegated" | "empty" | "no_human_turn" | null {
  if (transcript.delegated) return "delegated";
  if (transcript.messages.length === 0) return "empty";
  if (!transcript.messages.some(isHumanTurn)) return "no_human_turn";
  return null;
}

/** A user message that says something; a blank one is not a turn the user took. */
function isHumanTurn(message: NormalizedMessage): boolean {
  return message.role === "user" && message.content.trim() !== "";
}

/** Each JSON object in a JSONL document; blank, malformed and non-object lines are skipped. */
function* jsonLines<T>(content: string): Generator<T> {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof parsed === "object" && parsed !== null) yield parsed as T;
  }
}

// --- Claude Code JSONL Parser ---

interface ClaudeLine {
  type: string;
  uuid?: string;
  /** Set on messages Claude Code injects: hand-backs, command caveats, skill bodies. */
  isMeta?: boolean;
  message?: {
    role?: string;
    content?: string | ClaudeContentBlock[];
  };
}

interface ClaudeContentBlock {
  type: string;
  text?: string;
  name?: string;
}

/**
 * Parse a Claude Code JSONL transcript into normalized messages.
 *
 * Handles:
 * - Streamed deduplication (same uuid appears multiple times; keep last)
 * - User messages (string content, or text blocks sent with attachments)
 * - Assistant messages (array of text/tool_use/thinking blocks)
 * - Skips system, progress, file-history-snapshot lines
 * - Skips user messages that are tool results (array content with tool_result type)
 * - Skips messages Claude Code injects (`isMeta`)
 * - Skips malformed lines gracefully
 */
export function parseClaudeCodeTranscript(jsonlContent: string): NormalizedMessage[] {
  if (!jsonlContent.trim()) return [];

  // First pass: parse all lines and deduplicate by uuid (keep last occurrence)
  const linesByUuid = new Map<string, ClaudeLine>();
  const orderedUuids: string[] = [];

  for (const parsed of jsonLines<ClaudeLine>(jsonlContent)) {
    const uuid = parsed.uuid;
    if (!uuid) continue;

    if (!linesByUuid.has(uuid)) {
      orderedUuids.push(uuid);
    }
    linesByUuid.set(uuid, parsed);
  }

  // Second pass: convert deduplicated lines to normalized messages
  const messages: NormalizedMessage[] = [];

  for (const uuid of orderedUuids) {
    const parsed = linesByUuid.get(uuid);
    if (!parsed) continue;

    const msg = normalizeClaudeLine(parsed);
    if (msg) messages.push(msg);
  }

  return messages;
}

function normalizeClaudeLine(parsed: ClaudeLine): NormalizedMessage | null {
  // Only process user and assistant messages
  if (parsed.type !== "user" && parsed.type !== "assistant") return null;
  if (!parsed.message || parsed.isMeta) return null;

  if (parsed.type === "user") {
    return normalizeClaudeUserMessage(parsed.message);
  }

  return normalizeClaudeAssistantMessage(parsed.message);
}

function normalizeClaudeUserMessage(
  message: NonNullable<ClaudeLine["message"]>,
): NormalizedMessage | null {
  const text = claudeUserText(message.content);
  return text.trim() && !isMachinePrompt(text) ? { role: "user", content: text } : null;
}

/** A plain string, or text blocks sent alongside attachments. Tool results carry no user text. */
function claudeUserText(content: NonNullable<ClaudeLine["message"]>["content"]): string {
  if (typeof content === "string") return content;
  const blocks = claudeBlocks(content);
  if (blocks.some((block) => block.type === "tool_result")) return "";
  return blocks
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

/** The well-formed blocks of message content that crossed a JSON boundary. */
function claudeBlocks(content: unknown): ClaudeContentBlock[] {
  if (!Array.isArray(content)) return [];
  return content.filter(
    (block): block is ClaudeContentBlock => typeof block === "object" && block !== null,
  );
}

function normalizeClaudeAssistantMessage(
  message: NonNullable<ClaudeLine["message"]>,
): NormalizedMessage | null {
  const textParts: string[] = [];
  const toolParts: string[] = [];

  for (const block of claudeBlocks(message.content)) {
    if (block.type === "text" && block.text) {
      textParts.push(block.text);
    } else if (block.type === "tool_use" && block.name) {
      toolParts.push(`[Tool: ${block.name}]`);
    }
    // thinking blocks are intentionally ignored
  }

  const combined = [...textParts, ...toolParts].filter(Boolean).join("\n");
  if (!combined) return null;

  return { role: "assistant", content: combined };
}

// --- Codex JSONL Parser ---

interface CodexRolloutLine {
  type?: string;
  payload?: CodexPayload;
}

type CodexPayload = CodexSessionMeta & {
  type?: string;
  message?: unknown;
  name?: string;
  item?: CodexItem;
};

interface CodexItem {
  type?: string;
  content?: CodexContentBlock[];
}

interface CodexSessionMeta {
  source?: unknown;
}

interface CodexContentBlock {
  type?: string;
  text?: string;
}

/**
 * Read a Codex rollout into normalized messages.
 *
 * Conversation text comes from `item_completed` UserMessage and AgentMessage
 * items, or from the `user_message` and `agent_message` events of older
 * rollouts. `response_item/message` records only mirror that text, alongside
 * injected AGENTS.md, environment and developer context, so they are skipped.
 * Tool calls fold to `[Tool: <name>]`; their arguments and outputs are noise.
 * Prompts written by a harness or another agent are not user turns; when one
 * opens the rollout, the session is delegated. Malformed lines are skipped.
 */
export function readCodexTranscript(jsonlContent: string): SessionTranscript {
  const messages: NormalizedMessage[] = [];
  let session: CodexSessionMeta | undefined;
  let firstPrompt: string | undefined;

  for (const parsed of jsonLines<CodexRolloutLine>(jsonlContent)) {
    // A spawned child records its own session first, then its parent's.
    if (parsed.type === "session_meta") {
      session ??= parsed.payload;
      continue;
    }

    const message = normalizeCodexRolloutLine(parsed);
    if (!message) continue;
    if (message.role === "user") {
      firstPrompt ??= message.content;
      if (isMachinePrompt(message.content)) continue;
    }
    messages.push(message);
  }

  const relayed = firstPrompt !== undefined && isMachinePrompt(firstPrompt);
  return { messages, delegated: relayed || isSpawnedCodexSession(session) };
}

export function parseCodexTranscript(jsonlContent: string): NormalizedMessage[] {
  return readCodexTranscript(jsonlContent).messages;
}

/** An agent spawned the session; a session the user forked is still theirs. */
function isSpawnedCodexSession(session: CodexSessionMeta | undefined): boolean {
  const source = session?.source;
  return typeof source === "object" && source !== null && "subagent" in source;
}

function normalizeCodexRolloutLine(line: CodexRolloutLine): NormalizedMessage | null {
  if (!line.payload) return null;
  if (line.type === "event_msg") return normalizeCodexEvent(line.payload);
  if (line.type === "response_item") return normalizeCodexToolCall(line.payload);
  return null;
}

function normalizeCodexEvent(payload: CodexPayload): NormalizedMessage | null {
  switch (payload.type) {
    case "item_completed":
      return normalizeCodexItem(payload.item);
    case "user_message":
      return legacyCodexText("user", payload.message);
    case "agent_message":
      return legacyCodexText("assistant", payload.message);
    default:
      return null;
  }
}

function legacyCodexText(
  role: NormalizedMessage["role"],
  message: unknown,
): NormalizedMessage | null {
  return typeof message === "string" && message.trim() ? { role, content: message } : null;
}

function normalizeCodexItem(item: CodexItem | undefined): NormalizedMessage | null {
  if (item?.type === "UserMessage") return codexText("user", item.content, "text");
  if (item?.type === "AgentMessage") return codexText("assistant", item.content, "Text");
  return null;
}

function normalizeCodexToolCall(payload: CodexPayload): NormalizedMessage | null {
  const isToolCall = payload.type === "function_call" || payload.type === "custom_tool_call";
  return isToolCall && payload.name
    ? { role: "assistant", content: `[Tool: ${payload.name}]` }
    : null;
}

function codexText(
  role: NormalizedMessage["role"],
  content: CodexContentBlock[] | undefined,
  textBlockType: string,
): NormalizedMessage | null {
  if (!Array.isArray(content)) return null;
  const text = content
    .filter((block) => block?.type === textBlockType && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
  return text.trim() ? { role, content: text } : null;
}

// --- opencode Export JSON Parser ---

// Arrays cross a JSON boundary, so any element may be malformed.
interface OpencodeExport {
  messages?: (OpencodeMessage | null)[];
}

/** One OpenCode 2 session record; only `user` and `assistant` records are conversation. */
interface OpencodeMessage {
  type?: string;
  text?: string;
  content?: (OpencodeContent | null)[];
}

interface OpencodeContent {
  type?: string;
  text?: string;
  name?: string;
}

/**
 * Parse an OpenCode 2 `session export` JSON string into normalized messages.
 *
 * Handles:
 * - `user` records: the text the user typed
 * - `assistant` records: text parts, and tool calls annotated as [Tool: name];
 *   reasoning is left out
 * - Every other record (synthetic and system messages, shells, compactions,
 *   agent and model switches, idle markers) is skipped: nobody typed it
 * - Malformed JSON handled gracefully
 */
export function parseOpencodeTranscript(exportJson: string): NormalizedMessage[] {
  if (!exportJson.trim()) return [];

  let parsed: OpencodeExport;
  try {
    parsed = JSON.parse(exportJson);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed.messages)) return [];

  const messages: NormalizedMessage[] = [];

  for (const msg of parsed.messages) {
    const normalized = normalizeOpencodeMessage(msg);
    if (normalized) messages.push(normalized);
  }

  return messages;
}

function normalizeOpencodeMessage(msg: OpencodeMessage | null): NormalizedMessage | null {
  if (msg?.type === "user") {
    return msg.text ? { role: "user", content: msg.text } : null;
  }
  if (msg?.type !== "assistant" || !Array.isArray(msg.content)) return null;

  const textParts: string[] = [];
  const toolParts: string[] = [];

  for (const part of msg.content) {
    if (part?.type === "text" && part.text) {
      textParts.push(part.text);
    } else if (part?.type === "tool" && part.name) {
      toolParts.push(`[Tool: ${part.name}]`);
    }
    // reasoning is intentionally skipped
  }

  const combined = [...textParts, ...toolParts].join("\n");
  if (!combined) return null;

  return { role: "assistant", content: combined };
}

// --- Pi JSONL Parser ---

/**
 * Pi (`@earendil-works/pi-coding-agent`) writes session JSONL where each line
 * is one of: a session header, a `message` line wrapping an `AgentMessage`,
 * or a side-band record (`compaction`, `model_change`, ...). Empirical shape
 * sources: experiments 45 and 48.
 *
 * Handled message roles (the only ones that carry conversational content):
 * - `user` → `role: "user"` with concatenated text blocks
 * - `assistant` → `role: "assistant"`; `toolCall` content blocks fold to `[Tool: name]`
 * - `branchSummary` / `compactionSummary` → `role: "assistant"` with the
 *   text prefixed `[Branch Summary]` / `[Compaction Summary]` so the
 *   2-role NormalizedMessage union doesn't lose the signal
 *
 * Skipped roles: `toolResult`, `bashExecution`, `custom` (extension/tool
 * noise — handled at the assistant turn boundary instead).
 *
 * Skipped top-level types: `session`, `model_change`, `thinking_level_change`,
 * `compaction`, `branch_summary`, `custom`, `custom_message`, `label`,
 * `session_info`. These are session metadata, not conversation content.
 *
 * Malformed JSON lines and unknown shapes are silently skipped.
 */
export function parsePiTranscript(jsonlContent: string): NormalizedMessage[] {
  if (!jsonlContent.trim()) return [];

  const messages: NormalizedMessage[] = [];

  for (const parsed of jsonLines<unknown>(jsonlContent)) {
    const message = normalizePiLine(parsed);
    if (message) messages.push(message);
  }

  return messages;
}

interface PiContentBlock {
  type?: string;
  text?: string;
  name?: string;
}

interface PiAgentMessage {
  role?: string;
  content?: PiContentBlock[] | string;
}

interface PiLine {
  type?: string;
  message?: PiAgentMessage;
}

/**
 * Per-role formatter for Pi AgentMessage. Roles outside this table — including
 * toolResult, bashExecution, custom, and unknowns — are intentionally dropped.
 *
 * `Map` rather than a plain object so a role from JSON.parse can't resolve
 * through `Object.prototype` (e.g. `"toString"` → `Object.prototype.toString`)
 * and then get invoked as a formatter.
 */
const PI_ROLE_FORMATTERS = new Map<string, (text: string) => NormalizedMessage>([
  ["user", (text) => ({ role: "user", content: text })],
  ["assistant", (text) => ({ role: "assistant", content: text })],
  ["branchSummary", (text) => ({ role: "assistant", content: `[Branch Summary] ${text}` })],
  ["compactionSummary", (text) => ({ role: "assistant", content: `[Compaction Summary] ${text}` })],
]);

function normalizePiLine(parsed: unknown): NormalizedMessage | null {
  if (typeof parsed !== "object" || parsed === null) return null;
  const line = parsed as PiLine;
  if (line.type !== "message" || !line.message) return null;

  const { role, content } = line.message;
  if (typeof role !== "string") return null;

  const formatter = PI_ROLE_FORMATTERS.get(role);
  if (formatter === undefined) return null;

  const text = piContentToText(content);
  // `text.trim()` gates the empty case without losing semantic whitespace
  // around the message body itself — the formatter receives the raw join.
  return text.trim() ? formatter(text) : null;
}

function piContentToText(content: PiContentBlock[] | string | undefined): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  // `content` crosses a JSON-parse boundary; the static type is hopeful, not
  // guaranteed. Bail out cleanly on any other shape so a single malformed
  // line can't abort the whole transcript walk.
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    // Per-item shape also crosses the JSON-parse boundary; `[null]` or
    // `[1, ...]` would crash on `block.type` without this guard. Skip
    // anything that isn't a plain object.
    if (typeof block !== "object" || block === null) continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "toolCall" && typeof block.name === "string") {
      parts.push(`[Tool: ${block.name}]`);
    }
  }
  return parts.join("\n");
}

// --- Excerpting ---

/** Longest message kept, its truncation marker included. */
export const MAX_MESSAGE_CHARS = 20_000;

/** Room kept for a truncation marker or a gap note. */
const NOTE_CHARS = 64;

/** A run of messages left out of an excerpt. */
export interface OmittedMessages {
  readonly omitted: number;
}

/** The transcript sent for summarization: its messages in order, with gaps where some were left out. */
export interface TranscriptExcerpt {
  readonly entries: readonly (NormalizedMessage | OmittedMessages)[];
}

/**
 * Fit a transcript within a character budget for summarization.
 *
 * Messages longer than MAX_MESSAGE_CHARS are cut. When the transcript is still
 * too long, the excerpt keeps the first human turn (what the session was for)
 * and the most recent messages that fit, noting each gap. The most recent
 * message is always kept.
 */
export function excerptTranscript(
  messages: NormalizedMessage[],
  maxChars: number,
): TranscriptExcerpt {
  const capped = messages.map(capMessage);
  if (totalChars(capped) <= maxChars) return { entries: capped };

  // The first human turn says what the session was for; without one, only recent messages remain.
  const first = capped.findIndex(isHumanTurn);
  const opening = first === -1 ? [] : capped.slice(first, first + 1);
  const rest = first === -1 ? capped : capped.slice(first + 1);

  const recent: NormalizedMessage[] = [];
  let budget = maxChars - totalChars(opening) - 2 * NOTE_CHARS;
  for (const message of [...rest].reverse()) {
    if (recent.length > 0 && message.content.length > budget) break;
    recent.unshift(message);
    budget -= message.content.length;
  }

  const entries: (NormalizedMessage | OmittedMessages)[] = [];
  if (first > 0) entries.push({ omitted: first });
  entries.push(...opening);
  if (rest.length > recent.length) entries.push({ omitted: rest.length - recent.length });
  entries.push(...recent);
  return { entries };
}

function capMessage(message: NormalizedMessage): NormalizedMessage {
  if (message.content.length <= MAX_MESSAGE_CHARS) return message;
  const kept = MAX_MESSAGE_CHARS - NOTE_CHARS;
  const excess = message.content.length - kept;
  return {
    ...message,
    content: `${message.content.slice(0, kept)}\n[… ${excess} more characters omitted]`,
  };
}

function totalChars(messages: readonly NormalizedMessage[]): number {
  return messages.reduce((sum, message) => sum + message.content.length, 0);
}
