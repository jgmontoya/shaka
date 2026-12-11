/**
 * The part of OpenCode 2's plugin context Shaka's plugin uses, recorded so a
 * test can drive it: hooks are kept by name, tools added through
 * `tool.transform` are collected, and `emit` feeds `event.subscribe`.
 * Shapes follow `@opencode/plugin` 2.5.1 as observed in experiments 112-119.
 */

export interface FakeTool {
  name: string;
  description: string;
  input: unknown;
  execute(input: unknown): Promise<{ content: string }>;
}

export interface SystemPart {
  type: string;
  text: string;
}

type Hook = (event: never) => Promise<void> | void;

interface StreamEvent {
  type: string;
  data: { sessionID: string };
}

/** A permission check as OpenCode's `permission.evaluate` hook gets it. */
export interface PermissionEvaluation {
  action: string;
  resources: string[];
  metadata?: Record<string, unknown>;
  effect: "allow" | "ask" | "deny";
  message?: string;
}

export interface FakeOpencode {
  readonly ctx: unknown;
  readonly tools: FakeTool[];
  /** Child sessions by ID, mapped to their parent. */
  readonly parents: Map<string, string>;
  /** Sessions of other directories on the same server, by ID, mapped to their directory. */
  readonly elsewhere: Map<string, string>;
  /** Sessions whose `session.get` rejects while they are in the set. */
  readonly unreachable: Set<string>;
  /**
   * Holds later `session.get` calls until `release` runs; `arrived` settles
   * once one is held. Each answers as its session was when it was called.
   * Only one hold at a time.
   */
  holdLookups(): { arrived: Promise<void>; release(): void };
  /** Every `permission.assert` input, in order. */
  readonly asks: unknown[];
  /** Makes later `permission.assert` calls reject with `error`, as a user's rejection does. */
  rejectAsks(error: Error): void;
  /** Runs the plugin's `permission.evaluate` hook on `evaluation`, which it may change. */
  evaluate(evaluation: PermissionEvaluation): Promise<void>;
  hook(domain: "session" | "tool" | "permission", name: string): Hook | undefined;
  emit(type: string, sessionID: string): void;
  /** Whether something is reading `event.subscribe`. */
  subscribed(): boolean;
  /** Admits a prompt, which the session's next model call delivers. */
  prompt(sessionID: string, text: string): Promise<void>;
  /** Admits a prompt queued behind the running turn; after `deliver`, the next model call delivers it. */
  queue(sessionID: string, text: string): Promise<{ deliver(): void }>;
  /** Runs the context hook as OpenCode does before each model call, returning the system parts. */
  context(sessionID: string): Promise<string[]>;
  toolBefore(tool: string, input: unknown, sessionID?: string): Promise<void>;
  toolAfter(tool: string, input: unknown, sessionID?: string): Promise<void>;
}

export function fakeOpencode(directory: string): FakeOpencode {
  const hooks = new Map<string, Hook>();
  const tools: FakeTool[] = [];
  const parents = new Map<string, string>();
  const elsewhere = new Map<string, string>();
  const unreachable = new Set<string>();
  let heldLookups: { arrive(): void; released: Promise<void> } | undefined;
  const asks: unknown[] = [];
  let askRejection: Error | undefined;
  const queued: StreamEvent[] = [];
  // Each session's delivered user messages, as model calls carry them.
  const transcripts = new Map<string, Array<{ role: "user"; id: string; content: string }>>();
  let messageCount = 0;
  let wake: (() => void) | undefined;
  let reading = false;

  const register = (domain: string) => async (name: string, callback: Hook) => {
    hooks.set(`${domain}:${name}`, callback);
    return { dispose: async () => {} };
  };

  async function* subscribe(options: { types: string[]; signal: AbortSignal }) {
    reading = true;
    const aborted = new Promise<void>((resolve) =>
      options.signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    try {
      while (!options.signal.aborted) {
        const next = queued.shift();
        if (next) {
          if (options.types.includes(next.type)) yield next;
          continue;
        }
        const woken = new Promise<void>((resolve) => {
          wake = resolve;
        });
        await Promise.race([woken, aborted]);
      }
    } finally {
      reading = false;
    }
  }

  const ctx = {
    location: { directory },
    session: {
      hook: register("session"),
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = !unreachable.has(sessionID) && {
          id: sessionID,
          location: { directory: elsewhere.get(sessionID) ?? directory },
          ...(parents.has(sessionID) && { parentID: parents.get(sessionID) }),
        };
        if (heldLookups) {
          heldLookups.arrive();
          await heldLookups.released;
        }
        if (!session) throw new Error(`session ${sessionID} could not be read`);
        return session;
      },
    },
    tool: {
      hook: register("tool"),
      transform: async (callback: (editor: { add(tool: FakeTool): void }) => void) => {
        callback({ add: (tool) => tools.push(tool) });
        return { dispose: async () => {} };
      },
    },
    event: { subscribe },
    permission: {
      hook: register("permission"),
      assert: async (input: unknown) => {
        asks.push(input);
        if (askRejection) throw askRejection;
      },
    },
  };

  type Domain = "session" | "tool" | "permission";
  const hook = (domain: Domain, name: string) => hooks.get(`${domain}:${name}`);
  const call = async (domain: Domain, name: string, event: unknown) => {
    const callback = hook(domain, name) as ((event: unknown) => Promise<void>) | undefined;
    await callback?.(event);
  };

  /** Runs the prompt hook as OpenCode does when it admits a prompt; returns its delivery. */
  async function admit(sessionID: string, text: string, delivery: "steer" | "queue") {
    const messageID = `msg-${++messageCount}`;
    await call("session", "prompt", { sessionID, messageID, prompt: { text }, delivery });
    return () => {
      const transcript = transcripts.get(sessionID) ?? [];
      transcript.push({ role: "user", id: messageID, content: text });
      transcripts.set(sessionID, transcript);
    };
  }

  return {
    ctx,
    tools,
    parents,
    elsewhere,
    unreachable,
    holdLookups() {
      if (heldLookups) throw new Error("lookups are already held");
      let arrive = () => {};
      let release = () => {};
      const arrived = new Promise<void>((resolve) => {
        arrive = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      heldLookups = { arrive, released };
      return {
        arrived,
        release() {
          heldLookups = undefined;
          release();
        },
      };
    },
    asks,
    rejectAsks(error) {
      askRejection = error;
    },
    evaluate: (evaluation) => call("permission", "evaluate", evaluation),
    hook,
    emit(type, sessionID) {
      queued.push({ type, data: { sessionID } });
      wake?.();
    },
    subscribed: () => reading,
    async prompt(sessionID, text) {
      const deliver = await admit(sessionID, text, "steer");
      deliver();
    },
    async queue(sessionID, text) {
      return { deliver: await admit(sessionID, text, "queue") };
    },
    async context(sessionID) {
      const system: SystemPart[] = [{ type: "text", text: "OpenCode's own system prompt" }];
      await call("session", "context", {
        sessionID,
        agent: "build",
        system,
        messages: [...(transcripts.get(sessionID) ?? [])],
        tools: {},
      });
      return system.slice(1).map((part) => part.text);
    },
    toolBefore: (tool, input, sessionID = "session-1") =>
      call("tool", "execute.before", {
        tool,
        input,
        sessionID,
        agent: "build",
        messageID: "msg-1",
        id: "call-1",
      }),
    toolAfter: (tool, input, sessionID = "session-1") =>
      call("tool", "execute.after", {
        tool,
        input,
        sessionID,
        agent: "build",
        messageID: "msg-1",
        id: "call-1",
        status: "completed",
        result: { content: "ok" },
      }),
  };
}
