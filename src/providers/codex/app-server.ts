/**
 * Use `codex app-server` over stdio for hook status and version-checked MCP registration.
 */

import { homedir } from "node:os";
import { getCurrentVersion } from "../../domain/version";
import { codexInvocation } from "./cli";

const CODEX_APP_SERVER = ["codex", "app-server"];
// `hooks/list` answered in 0.6 s in experiment 101; the margin covers a cold start.
const REQUEST_TIMEOUT_MS = 10_000;
const INITIALIZE_ID = 1;
const REQUEST_ID = 2;

const TRUST_STATUSES = ["managed", "untrusted", "trusted", "modified"] as const;
export type CodexHookTrustStatus = (typeof TRUST_STATUSES)[number];

export interface CodexListedHook {
  /** The command a command hook runs; null for other handler types. */
  command: string | null;
  enabled: boolean;
  trustStatus: CodexHookTrustStatus;
  /** The file Codex read the hook from. */
  sourcePath: string;
}

/** Codex could not load its configuration for the directory at `path`; it lists no hooks there. */
export interface CodexHookError {
  path: string;
  message: string;
}

export interface CodexHookList {
  hooks: CodexListedHook[];
  /** Notes on hook files, each naming its file, such as a hooks.json Codex could not parse. */
  warnings: string[];
  errors: CodexHookError[];
}

export type CodexHookLister = () => Promise<CodexHookList>;

type JsonRpcResponse = Record<string, unknown>;

/** The part of a subprocess pipe reader that the stream helpers use. */
interface ByteReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTrustStatus(value: unknown): value is CodexHookTrustStatus {
  return TRUST_STATUSES.some((status) => status === value);
}

/**
 * List the hooks Codex loads, with whether each is enabled and approved. Codex is asked about the
 * home directory, where no project's configuration applies, so the answer does not depend on
 * where Shaka runs.
 */
export async function listCodexHooks(command = CODEX_APP_SERVER): Promise<CodexHookList> {
  const result = await requestCodexAppServer(
    "hooks/list",
    { cwds: [homedir()] },
    { command, timeoutMs: REQUEST_TIMEOUT_MS },
  );
  if (!isRecord(result) || !Array.isArray(result.data)) {
    throw new Error("codex app-server sent an unexpected hooks/list result");
  }
  const list: CodexHookList = { hooks: [], warnings: [], errors: [] };
  for (const entry of result.data) {
    if (
      !isRecord(entry) ||
      !Array.isArray(entry.hooks) ||
      !Array.isArray(entry.warnings) ||
      !Array.isArray(entry.errors)
    ) {
      throw new Error("codex app-server sent an unexpected hooks/list result");
    }
    list.hooks.push(...entry.hooks.map(parseListedHook));
    list.warnings.push(...entry.warnings.map(parseWarning));
    list.errors.push(...entry.errors.map(parseHookError));
  }
  return list;
}

function parseListedHook(hook: unknown): CodexListedHook {
  if (
    !isRecord(hook) ||
    typeof hook.enabled !== "boolean" ||
    !isTrustStatus(hook.trustStatus) ||
    typeof hook.sourcePath !== "string"
  ) {
    throw new Error(
      `codex app-server listed a hook in an unexpected shape: ${JSON.stringify(hook)}`,
    );
  }
  return {
    command: typeof hook.command === "string" ? hook.command : null,
    enabled: hook.enabled,
    trustStatus: hook.trustStatus,
    sourcePath: hook.sourcePath,
  };
}

function parseWarning(warning: unknown): string {
  if (typeof warning !== "string") {
    throw new Error(
      `codex app-server sent a hook warning in an unexpected shape: ${JSON.stringify(warning)}`,
    );
  }
  return warning;
}

function parseHookError(error: unknown): CodexHookError {
  if (!isRecord(error) || typeof error.path !== "string" || typeof error.message !== "string") {
    throw new Error(
      `codex app-server reported a hook error in an unexpected shape: ${JSON.stringify(error)}`,
    );
  }
  return { path: error.path, message: error.message };
}

/**
 * `codex mcp add` replaces an existing server, including saved tool approvals.
 * Skip an existing entry. Ask Codex to reject a stale version when adding one.
 * Codex 0.179.0 checks the version before writing, without locking out other writers.
 */
export async function registerCodexMcpServer(
  codexHome: string,
  shakaHome: string,
  request = requestCodexAppServer,
): Promise<"existing" | "ok" | "okOverridden"> {
  const options = { command: CODEX_APP_SERVER, codexHome, timeoutMs: REQUEST_TIMEOUT_MS };
  const result = await request("config/read", { includeLayers: true }, options);
  if (!isRecord(result) || !Array.isArray(result.layers)) {
    throw new Error("Codex did not return configuration layers");
  }
  // A project or named profile can have its own server. Only the base user layer counts.
  const user = result.layers.find(
    (layer: unknown) =>
      isRecord(layer) &&
      isRecord(layer.name) &&
      layer.name.type === "user" &&
      layer.name.profile == null,
  );
  if (
    !isRecord(user) ||
    !isRecord(user.config) ||
    typeof user.version !== "string" ||
    !user.version
  ) {
    throw new Error("Codex did not return a versioned user configuration");
  }
  const servers = user.config.mcp_servers;
  if (servers !== undefined) {
    if (!isRecord(servers)) throw new Error("Codex returned invalid MCP server settings");
    if (Object.hasOwn(servers, "shaka")) return "existing";
  }

  const written = await request(
    "config/value/write",
    {
      keyPath: "mcp_servers.shaka",
      value: { command: "shaka", args: ["mcp", "serve"], env: { SHAKA_HOME: shakaHome } },
      expectedVersion: user.version,
      mergeStrategy: "replace",
    },
    options,
  );
  if (!isRecord(written) || (written.status !== "ok" && written.status !== "okOverridden")) {
    throw new Error("Codex did not confirm the Shaka MCP registration");
  }
  return written.status;
}

/**
 * Start the app server, send one request after the `initialize` handshake, and return its result.
 * The server may handle requests concurrently, so the request waits for the `initialize` answer;
 * `runProcess` cannot wait like that, as it writes all of stdin at once.
 */
export async function requestCodexAppServer(
  method: string,
  params: unknown,
  options: { command: string[]; timeoutMs: number; codexHome?: string },
): Promise<unknown> {
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const proc = Bun.spawn({
    ...codexInvocation(options.command, options.codexHome),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    signal: deadline,
    killSignal: "SIGKILL",
  });
  const stdout = proc.stdout.getReader();
  const stderr = proc.stderr.getReader();
  const stopReading = () => Promise.all([stdout.cancel(), stderr.cancel()]);
  // A child of the server can keep its pipes open after the server is killed.
  deadline.addEventListener("abort", () => void stopReading());
  const stderrText = readText(stderr);

  try {
    const response = await exchange(proc.stdin, stdout, method, params);
    if (response?.error !== undefined) {
      throw new Error(`codex app-server returned an error: ${describeError(response.error)}`);
    }
    if (response) return response.result;

    const [exitCode, output] = await Promise.all([proc.exited, stderrText]);
    if (deadline.aborted) {
      throw new Error(`codex app-server did not answer within ${options.timeoutMs} ms`);
    }
    throw new Error(
      `codex app-server exited with code ${exitCode} before answering: ${output.trim() || "no output"}`,
    );
  } finally {
    // The exchange is over: ask the server to stop, and stop reading what it still writes.
    proc.stdin.end();
    proc.kill();
    await stopReading();
  }
}

/** Run the handshake and the request; returns the answer, or undefined if stdout closes first. */
async function exchange(
  stdin: Bun.FileSink,
  stdout: ByteReader,
  method: string,
  params: unknown,
): Promise<JsonRpcResponse | undefined> {
  const send = (message: unknown) => {
    stdin.write(`${JSON.stringify(message)}\n`);
    stdin.flush();
  };

  send({
    id: INITIALIZE_ID,
    method: "initialize",
    params: { clientInfo: { name: "shaka", version: getCurrentVersion() } },
  });
  for await (const response of readResponses(stdout)) {
    if (response.id === INITIALIZE_ID && response.error === undefined) {
      send({ method: "initialized" });
      send({ id: REQUEST_ID, method, params });
    } else if (response.id === INITIALIZE_ID || response.id === REQUEST_ID) {
      return response;
    }
  }
  return undefined;
}

/** Yield the responses on stdout, skipping the server's own notifications and requests. */
async function* readResponses(reader: ByteReader): AsyncGenerator<JsonRpcResponse> {
  const decoder = new TextDecoder();
  let buffer = "";
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    buffer += decoder.decode(chunk.value, { stream: true });
    for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const message = parseJsonLine(line);
      if (isRecord(message) && !("method" in message)) yield message;
    }
  }
}

function parseJsonLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    throw new Error(`codex app-server wrote a line that is not JSON: ${line.slice(0, 200)}`);
  }
}

async function readText(reader: ByteReader): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text + decoder.decode();
}

function describeError(error: unknown): string {
  return isRecord(error) && typeof error.message === "string"
    ? error.message
    : JSON.stringify(error);
}
