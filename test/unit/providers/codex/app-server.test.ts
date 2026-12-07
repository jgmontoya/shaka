import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { listCodexHooks, requestCodexAppServer } from "../../../../src/providers/codex/app-server";

const FAKE_SERVER = fileURLToPath(
  new URL("../../../fixtures/codex/fake-app-server.ts", import.meta.url),
);
const CLIENT = fileURLToPath(
  new URL("../../../../src/providers/codex/app-server.ts", import.meta.url),
);

function fakeServer(...args: string[]): string[] {
  return [process.execPath, FAKE_SERVER, ...args];
}

describe("requestCodexAppServer", () => {
  test("sends the request after the handshake and returns its result", async () => {
    const result = await requestCodexAppServer(
      "hooks/list",
      { cwds: ["/work"] },
      { command: fakeServer("echo"), timeoutMs: 5_000 },
    );

    expect(result).toEqual({ method: "hooks/list", params: { cwds: ["/work"] } });
  });

  test("reports an error answer", async () => {
    const request = requestCodexAppServer(
      "hooks/list",
      {},
      {
        command: fakeServer("error"),
        timeoutMs: 5_000,
      },
    );

    await expect(request).rejects.toThrow("codex app-server returned an error: hooks unavailable");
  });

  test("reports the exit code and stderr when the server exits without answering", async () => {
    const request = requestCodexAppServer(
      "hooks/list",
      {},
      {
        command: fakeServer("exit"),
        timeoutMs: 5_000,
      },
    );

    await expect(request).rejects.toThrow(
      "codex app-server exited with code 3 before answering: codex: cannot start the app server",
    );
  });

  test("lets the caller exit once the answer arrives, even if the server keeps running", async () => {
    const script = `
      const { requestCodexAppServer } = await import(${JSON.stringify(CLIENT)});
      const result = await requestCodexAppServer("hooks/list", {}, {
        command: ${JSON.stringify(fakeServer("linger"))},
        timeoutMs: 5_000,
      });
      console.log(JSON.stringify(result));
    `;
    const startedAt = performance.now();
    const caller = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    const [exitCode, stdout] = await Promise.all([
      caller.exited,
      new Response(caller.stdout).text(),
    ]);

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ method: "hooks/list", params: {} });
    expect(performance.now() - startedAt).toBeLessThan(3_000);
  });

  test("gives up at the deadline even when a child of the server keeps its pipes open", async () => {
    // The child holds the pipes for 6 s; the deadline leaves the server time to start it.
    const startedAt = performance.now();
    const request = requestCodexAppServer(
      "hooks/list",
      {},
      { command: fakeServer("hang"), timeoutMs: 1_000 },
    );

    await expect(request).rejects.toThrow("codex app-server did not answer within 1000 ms");
    expect(performance.now() - startedAt).toBeLessThan(4_000);
  });
});

describe("listCodexHooks", () => {
  const listed = {
    data: [
      {
        cwd: "/work",
        hooks: [
          {
            key: "/home/u/.codex/hooks.json:session_start:0:0",
            eventName: "sessionStart",
            command: "bun /home/u/.codex/shaka-hook-wrapper.ts session.start",
            enabled: true,
            trustStatus: "modified",
            sourcePath: "/home/u/.codex/hooks.json",
          },
          {
            key: "plugin:hook",
            eventName: "stop",
            command: null,
            enabled: false,
            trustStatus: "managed",
            sourcePath: "/plugins/p/hooks.json",
          },
        ],
        warnings: ["failed to parse plugin hooks config /plugins/q/hooks.json: EOF"],
        errors: [{ path: "/work", message: "invalid type: string, expected a table" }],
      },
    ],
  };

  test("returns each hook's command, enabled flag, trust status and file, and Codex's warnings and errors", async () => {
    const list = await listCodexHooks(fakeServer("result", JSON.stringify(listed)));

    expect(list).toEqual({
      hooks: [
        {
          command: "bun /home/u/.codex/shaka-hook-wrapper.ts session.start",
          enabled: true,
          trustStatus: "modified",
          sourcePath: "/home/u/.codex/hooks.json",
        },
        {
          command: null,
          enabled: false,
          trustStatus: "managed",
          sourcePath: "/plugins/p/hooks.json",
        },
      ],
      warnings: ["failed to parse plugin hooks config /plugins/q/hooks.json: EOF"],
      errors: [{ path: "/work", message: "invalid type: string, expected a table" }],
    });
  });

  test("asks about the home directory, where no project's configuration applies", async () => {
    const dir = await mkdtemp(join(tmpdir(), "shaka-hooks-list-"));
    try {
      const paramsFile = join(dir, "params.json");

      await listCodexHooks(fakeServer("record", paramsFile));

      expect(await Bun.file(paramsFile).json()).toEqual({ cwds: [homedir()] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects a trust status it does not know instead of guessing", async () => {
    const hook = {
      command: "x",
      enabled: true,
      trustStatus: "approved-elsewhere",
      sourcePath: "/h",
    };
    const unknown = { data: [{ cwd: "/work", hooks: [hook], warnings: [], errors: [] }] };

    await expect(listCodexHooks(fakeServer("result", JSON.stringify(unknown)))).rejects.toThrow(
      "codex app-server listed a hook in an unexpected shape",
    );
  });

  test("rejects a result without a data list", async () => {
    await expect(listCodexHooks(fakeServer("result", "{}"))).rejects.toThrow(
      "codex app-server sent an unexpected hooks/list result",
    );
  });

  test.each(["warnings", "errors"])("rejects an entry without a %s list", async (field) => {
    const entry: Record<string, unknown> = { cwd: "/work", hooks: [], warnings: [], errors: [] };
    delete entry[field];
    const result = JSON.stringify({ data: [entry] });

    await expect(listCodexHooks(fakeServer("result", result))).rejects.toThrow(
      "codex app-server sent an unexpected hooks/list result",
    );
  });

  test("rejects a warning that is not text", async () => {
    const result = JSON.stringify({ data: [{ cwd: "/w", hooks: [], warnings: [3], errors: [] }] });

    await expect(listCodexHooks(fakeServer("result", result))).rejects.toThrow(
      "codex app-server sent a hook warning in an unexpected shape: 3",
    );
  });
});
