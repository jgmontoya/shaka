// Shaka's OpenCode 2 plugin template. `shaka init` and `shaka reload` copy it to
// <opencode config>/plugins/shaka.ts and fill in the install's Shaka home,
// hooks and tools. Don't edit the copy: `shaka reload` overwrites it. Edit
// `defaults/opencode/plugin.ts` instead.
//
// OpenCode 2 plugin shape and behavior: experiments 112-119.

// The part of OpenCode 2's plugin API (`@opencode/plugin`) this file uses,
// declared here so Shaka needs no OpenCode package to type-check it.
interface Registration {
  dispose(): Promise<void>;
}
interface ToolManifest {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
}
interface ToolDefinition {
  name: string;
  description: string;
  input: ToolManifest["inputSchema"];
  execute(input: unknown): Promise<{ content: string }>;
}
interface ToolEvent {
  tool: string;
  sessionID: string;
  agent: string;
  messageID: string;
  id: string;
  input: unknown;
}
interface PermissionEvaluation {
  action: string;
  metadata?: Record<string, unknown>;
  effect: "allow" | "ask" | "deny";
  message?: string;
}
interface PermissionRequest {
  sessionID: string;
  agent: string;
  action: string;
  resources: string[];
  metadata: Record<string, unknown>;
  source: { type: "tool"; id: string; messageID: string };
}
interface PromptEvent {
  sessionID: string;
  messageID: string;
  prompt: { text: string };
}
interface ContextEvent {
  sessionID: string;
  system: Array<{ type: "text"; text: string }>;
  messages: Array<{ id?: string }>;
}
interface ExecutionEvent {
  type: string;
  data: { sessionID: string };
}
interface Location {
  directory: string;
  workspaceID?: string;
}
interface SessionInfo {
  parentID?: string;
  location: Location;
}
interface PluginContext {
  location: Location;
  event: {
    subscribe(options: { types: string[]; signal: AbortSignal }): AsyncIterable<ExecutionEvent>;
  };
  permission: {
    hook(
      name: "evaluate",
      callback: (event: PermissionEvaluation) => Promise<void>,
    ): Promise<Registration>;
    /** Resolves when allowed; rejects when denied or the user rejects. */
    assert(request: PermissionRequest): Promise<void>;
  };
  session: {
    hook(name: "prompt", callback: (event: PromptEvent) => Promise<void>): Promise<Registration>;
    hook(name: "context", callback: (event: ContextEvent) => Promise<void>): Promise<Registration>;
    get(input: { sessionID: string }): Promise<SessionInfo>;
  };
  tool: {
    hook(
      name: "execute.before" | "execute.after",
      callback: (event: ToolEvent) => Promise<void>,
    ): Promise<Registration>;
    transform(
      callback: (editor: { add(tool: ToolDefinition): void }) => void,
    ): Promise<Registration>;
  };
}

/** A tool hook; `matchers: null` runs it for every tool. */
interface ToolHook {
  path: string;
  matchers: string[] | null;
}
interface InstalledHooks {
  sessionStart: string[];
  promptSubmit: string[];
  toolBefore: ToolHook[];
  toolAfter: ToolHook[];
  sessionEnd: string[];
}

const SHAKA_HOME = "__SHAKA_INSTALLED_HOME__";
const INSTALLED_JSON = "__SHAKA_INSTALLED_HOOKS_AND_TOOLS__";
const { hooks: HOOKS, tools: TOOLS }: { hooks: InstalledHooks; tools: ToolManifest[] } =
  JSON.parse(INSTALLED_JSON);

interface BoundedProcessOptions {
  stdin: string;
  /** Required: an OpenCode service's own directory is not the session's. */
  cwd: string;
  timeoutMs: number;
  killGraceMs: number;
}

interface BoundedProcessResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

interface BufferedReadableStream {
  done: Promise<void>;
  text(): string;
  cancel(): Promise<void>;
}

function bufferReadableStream(stream: ReadableStream<Uint8Array> | null): BufferedReadableStream {
  const reader = stream?.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let settled = false;

  const done = (async () => {
    if (!reader) return;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(decoder.decode(value, { stream: true }));
      }
    } catch {
      // Reader cancellation is the expected timeout path.
    } finally {
      chunks.push(decoder.decode());
      settled = true;
    }
  })();

  return {
    done,
    text: () => chunks.join(""),
    cancel: async () => {
      if (!reader || settled) return;
      await reader.cancel().catch(() => {});
    },
  };
}

/**
 * Runs a command with the install's SHAKA_HOME, so a hook or tool resolves
 * the Shaka install this plugin was generated for whatever environment
 * OpenCode's server has. SIGTERM at the deadline, SIGKILL after the grace
 * period; a descendant that keeps the pipes open cannot hold the caller past
 * that.
 */
async function runBoundedProcess(
  command: string[],
  options: BoundedProcessOptions,
): Promise<BoundedProcessResult> {
  const proc = Bun.spawn(command, {
    cwd: options.cwd,
    env: { ...process.env, SHAKA_HOME },
    stdin: new Blob([options.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  let exited = false;
  let exitCode = 1;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const stdout = bufferReadableStream(proc.stdout);
  const stderr = bufferReadableStream(proc.stderr);

  const processExited = proc.exited
    .then((code) => {
      exited = true;
      exitCode = code ?? 1;
    })
    .catch(() => {
      exited = true;
      exitCode = 1;
    });

  let settleAfterKillGrace: (result: "timedOut") => void = () => {};
  const killedAndSettled = new Promise<"timedOut">((resolve) => {
    settleAfterKillGrace = resolve;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    if (!exited) proc.kill("SIGTERM");
    killTimer = setTimeout(() => {
      if (!exited) proc.kill("SIGKILL");
      settleAfterKillGrace("timedOut");
    }, options.killGraceMs);
    killTimer.unref?.();
  }, options.timeoutMs);
  timer.unref?.();

  try {
    const completed = Promise.all([processExited, stdout.done, stderr.done]).then(
      () => "completed" as const,
    );
    const settled = await Promise.race([completed, killedAndSettled]);
    if (settled === "timedOut") await Promise.all([stdout.cancel(), stderr.cancel()]);
    if (timedOut) exitCode = 1;
    return { stdout: stdout.text(), stderr: stderr.text(), exitCode, timedOut };
  } finally {
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
  }
}

// Honors SHAKA_BIN, as Pi's extension does: Shaka can pin the bridge to its
// own binary, and tests point it at a stub.
const SHAKA_BIN = process.env.SHAKA_BIN ?? "shaka";

// Generous enough for a real `inference` call, short enough that a hung
// subprocess never holds a model turn.
const TOOL_TIMEOUT_MS = 60_000;
const TOOL_KILL_GRACE_MS = 500;

/** A Shaka tool's result: `shaka tool <name>`'s stdout, or why it failed. */
async function runShakaTool(name: string, input: unknown, cwd: string): Promise<string> {
  try {
    const result = await runBoundedProcess([SHAKA_BIN, "tool", name], {
      cwd,
      stdin: JSON.stringify(input ?? {}),
      timeoutMs: TOOL_TIMEOUT_MS,
      killGraceMs: TOOL_KILL_GRACE_MS,
    });
    if (result.timedOut) return `Error: shaka tool ${name} timed out after ${TOOL_TIMEOUT_MS}ms`;
    if (result.exitCode !== 0) {
      return `Error: shaka tool ${name} exited ${result.exitCode}: ${result.stderr.trim()}`;
    }
    return result.stdout;
  } catch (error) {
    return `Error: shaka tool ${name} spawn failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Shaka's tools as OpenCode tools; each call runs `shaka tool <name>` in the
 * plugin's directory, as hooks do, so `memory-search` defaults to its project.
 */
async function addShakaTools(ctx: PluginContext): Promise<void> {
  await ctx.tool.transform((editor) => {
    for (const tool of TOOLS) {
      editor.add({
        name: tool.name,
        description: tool.description,
        input: tool.inputSchema,
        execute: async (input) => ({
          content: await runShakaTool(tool.name, input, ctx.location.directory),
        }),
      });
    }
  });
}

const HOOK_TIMEOUT_MS = 30_000;
const HOOK_KILL_GRACE_MS = 500;

/** A hook's JSON output, as Claude Code reads it. Its fields are whatever the hook printed. */
interface HookOutput {
  hookSpecificOutput?: Record<string, unknown>;
}

interface HookRun {
  exitCode: number;
  output: HookOutput | null;
  rawOutput: string;
  stderr: string;
}

/** A hook's output as a JSON object, or null when the hook printed plain text. */
function parseHookOutput(text: string): HookOutput | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { hookSpecificOutput } = value;
  return isRecord(hookSpecificOutput) ? { hookSpecificOutput } : {};
}

/** Runs a hook in the session's directory with Claude Code's JSON on stdin. A failed run exits 1. */
async function runHook(hookPath: string, input: unknown, cwd: string): Promise<HookRun> {
  try {
    const result = await runBoundedProcess(["bun", hookPath], {
      stdin: JSON.stringify(input),
      cwd,
      timeoutMs: HOOK_TIMEOUT_MS,
      killGraceMs: HOOK_KILL_GRACE_MS,
    });
    if (result.stderr.trim()) {
      console.error(`[shaka] hook stderr (${hookPath}): ${result.stderr.trimEnd()}`);
    }
    if (result.timedOut) {
      return { exitCode: 1, output: null, rawOutput: "", stderr: result.stderr };
    }
    const rawOutput = result.stdout.trim();
    const output = parseHookOutput(rawOutput);
    return { exitCode: result.exitCode, output, rawOutput, stderr: result.stderr };
  } catch (error) {
    console.error(`[shaka] Error running hook ${hookPath}:`, error);
    return { exitCode: 1, output: null, rawOutput: "", stderr: "" };
  }
}

interface ToolDecision {
  decision: "deny" | "ask";
  reason: string;
}

/**
 * What a tool.before hook decided, or null when it let the tool run. A hook
 * stops the tool by exiting 2 or answering "deny", and asks the user by
 * answering "ask", the way a Claude Code PreToolUse hook does. Claude Code's
 * order decides between them: a printed "deny", then exit 2 with stderr as
 * the reason, then a printed "ask" (experiment 111).
 */
function toolDecision({ exitCode, output, stderr }: HookRun): ToolDecision | null {
  const decision = output?.hookSpecificOutput?.permissionDecision;
  const reason = output?.hookSpecificOutput?.permissionDecisionReason;
  const printedReason =
    typeof reason === "string" && reason ? reason : "A Shaka hook refused this tool call.";
  if (decision === "deny") return { decision: "deny", reason: printedReason };
  if (exitCode === 2) {
    return { decision: "deny", reason: stderr.trim() || "A Shaka hook blocked this tool call." };
  }
  if (decision === "ask") return { decision: "ask", reason: printedReason };
  return null;
}

/** The permission action Shaka's asks use; the evaluate hook makes it ask. */
const SHAKA_ASK_ACTION = "shaka";

/** What the permission prompt names: the command, the file, or the tool. */
function askResource({ tool_name, tool_input }: ReturnType<typeof claudeToolCall>): string {
  const subject = tool_input.command ?? tool_input.file_path;
  return typeof subject === "string" ? `${tool_name}: ${subject}` : tool_name;
}

/**
 * OpenCode 2's tools that Claude Code has, with the input keys Claude Code
 * names differently. Hooks are written for Claude Code; other tools keep
 * OpenCode's names.
 */
const CLAUDE_TOOLS: ReadonlyMap<string, { name: string; keys: ReadonlyMap<string, string> }> =
  new Map([
    ["shell", { name: "Bash", keys: new Map() }],
    ["read", { name: "Read", keys: new Map([["path", "file_path"]]) }],
    ["write", { name: "Write", keys: new Map([["path", "file_path"]]) }],
    [
      "edit",
      {
        name: "Edit",
        keys: new Map([
          ["path", "file_path"],
          ["oldString", "old_string"],
          ["newString", "new_string"],
          ["replaceAll", "replace_all"],
        ]),
      },
    ],
  ]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A tool call as a Claude Code tool hook reads it. */
function claudeToolCall(event: ToolEvent, cwd: string) {
  const claude = CLAUDE_TOOLS.get(event.tool);
  const input = isRecord(event.input) ? event.input : {};
  return {
    session_id: event.sessionID,
    cwd,
    tool_name: claude?.name ?? event.tool,
    tool_input: Object.fromEntries(
      Object.entries(input).map(([key, value]) => [claude?.keys.get(key) ?? key, value]),
    ),
  };
}

function hooksFor(hooks: ToolHook[], toolName: string): ToolHook[] {
  return hooks.filter((hook) => hook.matchers === null || hook.matchers.includes(toolName));
}

async function addToolHooks(ctx: PluginContext): Promise<void> {
  const directory = ctx.location.directory;
  if (HOOKS.toolBefore.length > 0) {
    // OpenCode passes the rules the user configured and saved before this
    // hook runs, so a Shaka ask asks even where those rules allow everything.
    await ctx.permission.hook("evaluate", async (event) => {
      if (event.action !== SHAKA_ASK_ACTION) return;
      event.effect = "ask";
      const reason = event.metadata?.reason;
      event.message =
        typeof reason === "string" ? reason : "A Shaka hook asks before this tool call.";
    });
    await ctx.tool.hook("execute.before", async (event) => {
      const call = claudeToolCall(event, directory);
      // A deny outranks an ask, so the user is asked once every hook has run.
      const askReasons: string[] = [];
      for (const hook of hooksFor(HOOKS.toolBefore, call.tool_name)) {
        // Throwing is how a plugin stops a tool. A hook that timed out, or
        // crashed before it printed a decision, decides nothing, so the tool runs.
        const decided = toolDecision(await runHook(hook.path, call, directory));
        if (decided?.decision === "deny") throw new Error(decided.reason);
        if (decided?.decision === "ask") askReasons.push(decided.reason);
      }
      if (askReasons.length === 0) return;
      // Rejects when the user rejects, or in `opencode run` without `--auto`,
      // which cannot ask (experiment 116). The rejection ends the step, so it
      // is rethrown as it is. Without `save`, an "always" reply saves nothing
      // and every ask asks again, as a Claude Code hook's ask does.
      await ctx.permission.assert({
        sessionID: event.sessionID,
        agent: event.agent,
        action: SHAKA_ASK_ACTION,
        resources: [askResource(call)],
        metadata: { reason: askReasons.join("\n") },
        source: { type: "tool", id: event.id, messageID: event.messageID },
      });
    });
  }
  if (HOOKS.toolAfter.length > 0) {
    await ctx.tool.hook("execute.after", async (event) => {
      const call = claudeToolCall(event, directory);
      for (const hook of hooksFor(HOOKS.toolAfter, call.tool_name)) {
        await runHook(hook.path, call, directory);
      }
    });
  }
}

/**
 * Whether a session is a subagent's. Shaka's session hooks skip those, as
 * Claude Code's do; tool hooks still run there. OpenCode's answer is kept for
 * the session.
 */
function childSessionLookup(ctx: PluginContext): (sessionID: string) => Promise<boolean> {
  const known = new Map<string, Promise<boolean>>();
  return (sessionID) => {
    let isChild = known.get(sessionID);
    if (!isChild) {
      // A failed lookup counts as a top-level session, so it never costs the
      // user their context, and is not kept, so the next call asks again.
      isChild = ctx.session.get({ sessionID }).then(
        (session) => session.parentID !== undefined,
        () => {
          known.delete(sessionID);
          return false;
        },
      );
      known.set(sessionID, isChild);
    }
    return isChild;
  };
}

/**
 * The context a hook gave: the additionalContext of its JSON output when that
 * is text, as Claude Code reads it, or its plain output.
 */
function hookContext({ output, rawOutput }: HookRun): string {
  if (output === null) return rawOutput;
  const context = output.hookSpecificOutput?.additionalContext;
  return typeof context === "string" ? context : "";
}

/**
 * Session-start context and prompt-hook context, added to each model call's
 * system prompt. OpenCode builds that prompt afresh for every call, so both
 * are kept: session-start context for the session (one plugin instance serves
 * a directory's sessions for up to an hour, experiment 113), prompt context
 * from the call that delivers a prompt until the call that delivers the
 * session's next one, so a turn's later steps keep it.
 */
async function addSessionContext(ctx: PluginContext): Promise<void> {
  const directory = ctx.location.directory;
  const isChildSession = childSessionLookup(ctx);
  const sessionContexts = new Map<string, Promise<string>>();
  // Admitted prompts no model call has delivered yet, by message ID. A
  // queued prompt is admitted while the turn before it still runs.
  const undeliveredPrompts = new Map<string, string>();
  const promptContexts = new Map<string, Promise<string[]>>();

  async function loadSessionContext(sessionID: string): Promise<string> {
    const parts: string[] = [];
    for (const hookPath of HOOKS.sessionStart) {
      const run = await runHook(hookPath, { session_id: sessionID, cwd: directory }, directory);
      if (run.exitCode === 0 && hookContext(run)) parts.push(hookContext(run));
    }
    return parts.join("\n\n");
  }

  function sessionContext(sessionID: string): Promise<string> {
    let context = sessionContexts.get(sessionID);
    if (!context) {
      context = loadSessionContext(sessionID);
      sessionContexts.set(sessionID, context);
    }
    return context;
  }

  async function loadPromptContext(sessionID: string, prompt: string): Promise<string[]> {
    const parts: string[] = [];
    for (const hookPath of prompt.trim() ? HOOKS.promptSubmit : []) {
      const input = { session_id: sessionID, cwd: directory, prompt };
      const context = hookContext(await runHook(hookPath, input, directory));
      if (context) parts.push(context);
    }
    return parts;
  }

  /**
   * The context of the latest prompt the session's model calls delivered. A
   * call carries the session's messages, and a prompt's message has the ID
   * its prompt hook got (experiment 119).
   */
  function promptContext({ sessionID, messages }: ContextEvent): Promise<string[]> {
    let delivered: string | undefined;
    for (const { id } of messages) {
      if (id === undefined || !undeliveredPrompts.has(id)) continue;
      delivered = undeliveredPrompts.get(id);
      undeliveredPrompts.delete(id);
    }
    if (delivered !== undefined) {
      promptContexts.set(sessionID, loadPromptContext(sessionID, delivered));
    }
    return promptContexts.get(sessionID) ?? Promise.resolve([]);
  }

  if (HOOKS.promptSubmit.length > 0) {
    await ctx.session.hook("prompt", async (event) => {
      if (await isChildSession(event.sessionID)) return;
      undeliveredPrompts.set(event.messageID, event.prompt.text);
    });
  }
  if (HOOKS.sessionStart.length > 0 || HOOKS.promptSubmit.length > 0) {
    await ctx.session.hook("context", async (event) => {
      if (await isChildSession(event.sessionID)) return;
      const parts = [await sessionContext(event.sessionID), ...(await promptContext(event))];
      for (const text of parts) {
        if (text) event.system.push({ type: "text", text });
      }
    });
  }
}

const IDLE_CAPTURE_DELAY_MS = 15_000;

/** How each run of a session starts and ends. */
const EXECUTION_EVENTS = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
];

/**
 * Runs the session-end hooks for each session that has stayed idle for
 * IDLE_CAPTURE_DELAY_MS after a run, which OpenCode reports on its event
 * stream. The returned stop function waits for captures already running, then
 * captures every session that ran since its last capture: OpenCode disposes
 * the plugin when its server stops, which for `opencode run` without a
 * background service is right after the run (experiment 112).
 */
function captureIdleSessions(ctx: PluginContext): () => Promise<void> {
  const { directory, workspaceID } = ctx.location;
  // Sessions that ran since their last capture, with the idle timer once a run ended.
  const uncaptured = new Map<string, ReturnType<typeof setTimeout> | undefined>();
  // Captures still running, so cleanup can wait for those an idle timer started.
  const capturing = new Set<Promise<void>>();
  const watching = new AbortController();

  /**
   * Whether this plugin captures a session: a top-level session of its own
   * directory. The event stream carries the sessions of every directory the
   * server serves (experiment 119), and each directory's plugin captures its
   * own. Read at capture time, since a session can move to another directory;
   * OpenCode still answers when it stops the plugin (experiment 120).
   */
  async function isOwnSession(sessionID: string): Promise<boolean> {
    const session = await ctx.session.get({ sessionID });
    if (session.parentID !== undefined) return false;
    const { location } = session;
    return location.directory === directory && location.workspaceID === workspaceID;
  }

  async function runSessionEndHooks(sessionID: string): Promise<void> {
    const input = { session_id: sessionID, reason: "idle", cwd: directory, provider: "opencode" };
    for (const hookPath of HOOKS.sessionEnd) await runHook(hookPath, input, directory);
  }

  /**
   * A session whose lookup failed stays uncaptured, so the stop function
   * tries again. One OpenCode no longer has fails there too and is dropped:
   * it could not be exported.
   */
  function keepUncaptured(sessionID: string): void {
    if (!uncaptured.has(sessionID)) uncaptured.set(sessionID, undefined);
  }

  function capture(sessionID: string): void {
    clearTimeout(uncaptured.get(sessionID));
    uncaptured.delete(sessionID);
    const run = isOwnSession(sessionID)
      .then(
        (own) => (own ? runSessionEndHooks(sessionID) : undefined),
        () => keepUncaptured(sessionID),
      )
      .finally(() => capturing.delete(run));
    capturing.add(run);
  }

  function track({ type, data: { sessionID } }: ExecutionEvent): void {
    clearTimeout(uncaptured.get(sessionID));
    const idleTimer =
      type === "session.execution.started"
        ? undefined
        : setTimeout(() => capture(sessionID), IDLE_CAPTURE_DELAY_MS);
    uncaptured.set(sessionID, idleTimer);
  }

  void (async () => {
    try {
      const events = ctx.event.subscribe({ types: EXECUTION_EVENTS, signal: watching.signal });
      for await (const event of events) track(event);
    } catch (error) {
      if (!watching.signal.aborted) console.error("[shaka] Stopped watching sessions:", error);
    }
  })();

  return async () => {
    watching.abort();
    for (const idleTimer of uncaptured.values()) clearTimeout(idleTimer);
    // Lets running captures finish first: one whose lookup fails leaves its session uncaptured.
    await Promise.all(capturing);
    for (const sessionID of [...uncaptured.keys()]) capture(sessionID);
    await Promise.all(capturing);
  };
}

export default {
  id: "shaka",
  async setup(ctx: PluginContext): Promise<(() => Promise<void>) | undefined> {
    // Set for Shaka's own inference runs, so they never trigger Shaka's hooks
    // again (the recursion guard); `--standalone` gives their server this
    // environment (experiment 113).
    if (process.env.SHAKA_OPENCODE_SUBAGENT === "true") return;

    await addShakaTools(ctx);
    await addSessionContext(ctx);
    await addToolHooks(ctx);
    if (HOOKS.sessionEnd.length > 0) return captureIdleSessions(ctx);
  },
};
