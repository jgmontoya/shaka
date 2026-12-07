/**
 * Stands in for `codex app-server` in tests. The first argument picks its behaviour:
 *
 * - `echo`: answers the request with `{ method, params }`.
 * - `linger`: answers like `echo`, then keeps running after stdin closes.
 * - `result <json>`: answers the request with the given JSON.
 * - `record <file>`: writes the request's params to the file and answers with an empty hook list.
 * - `error`: answers the request with a JSON-RPC error.
 * - `exit`: writes to stderr and exits with code 3 before reading anything.
 * - `hang`: never answers, and starts a child that keeps stdout and stderr open for 6 s.
 *
 * Like the real server, it answers `initialize` after a delay, fails if a message arrives before
 * that answer, rejects requests sent before `initialized`, sends notifications and requests of
 * its own, and exits when stdin closes.
 */

const [scenario = "echo", argument = "null"] = process.argv.slice(2);
let initializeAnswered = false;
let initialized = false;

if (scenario === "exit") {
  console.error("codex: cannot start the app server");
  process.exit(3);
}
if (scenario === "hang") {
  Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 6_000)"], {
    stdout: "inherit",
    stderr: "inherit",
  });
  setInterval(() => {}, 1_000);
} else {
  await serve();
  if (scenario === "linger") setInterval(() => {}, 1_000);
}

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function serve(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
      handle(JSON.parse(buffer.slice(0, newline)));
      buffer = buffer.slice(newline + 1);
    }
  }
}

function handle(message: { id: number; method: string; params: unknown }): void {
  if (message.method === "initialize") {
    setTimeout(() => {
      send({ id: message.id, result: { userAgent: "fake" } });
      initializeAnswered = true;
    }, 50);
  } else if (!initializeAnswered) {
    console.error(`received ${message.method} before the initialize answer`);
    process.exit(2);
  } else if (message.method === "initialized") {
    initialized = true;
  } else if (!initialized) {
    send({ id: message.id, error: { code: -32600, message: "Not initialized" } });
  } else {
    send({ method: "thread/started", params: {} });
    send({ id: message.id, method: "item/permissions/requestApproval", params: {} });
    void answer(message).then(send);
  }
}

async function answer(request: { id: number; method: string; params: unknown }): Promise<unknown> {
  switch (scenario) {
    case "echo":
    case "linger":
      return { id: request.id, result: { method: request.method, params: request.params } };
    case "result":
      return { id: request.id, result: JSON.parse(argument) };
    case "record":
      await Bun.write(argument, JSON.stringify(request.params));
      return { id: request.id, result: { data: [] } };
    default:
      return { id: request.id, error: { code: -32603, message: "hooks unavailable" } };
  }
}
