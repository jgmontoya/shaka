import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse } from "node:path";
import { pathToFileURL } from "node:url";
import { defaultRunCommand, enableHooksFeature } from "../../../../src/providers/codex/cli";

async function runBunScriptWithTimeout(
  scriptPath: string,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  const proc = Bun.spawn([process.argv[0] ?? "bun", scriptPath], {
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, timeoutMs);
  timer.unref?.();

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

describe("codex cli helpers", () => {
  test("enableHooksFeature logs success to stdout, not stderr", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;

    try {
      console.log = (...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      };
      console.error = (...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      };

      await enableHooksFeature(async (args) => {
        expect(args).toEqual(["codex", "features", "enable", "hooks"]);
        return { exitCode: 0, stderr: "" };
      });

      expect(logs).toEqual(["Enabled the hooks feature in Codex's config.toml"]);
      expect(errors).toEqual([]);
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
  });

  test("a command given Codex's home uses it from outside every project, even if CODEX_HOME is relative", async () => {
    const codexHome = await realpath(await mkdtemp(join(tmpdir(), "shaka-codex-home-")));
    const original = process.env.CODEX_HOME;
    try {
      process.env.CODEX_HOME = "codex";
      const report =
        'console.error(JSON.stringify([process.cwd(), require("node:path").resolve(process.env.CODEX_HOME)]))';

      const { stderr } = await defaultRunCommand([process.execPath, "-e", report], codexHome);

      expect(JSON.parse(stderr)).toEqual([parse(codexHome).root, codexHome]);
    } finally {
      if (original === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = original;
      await rm(codexHome, { recursive: true, force: true });
    }
  });

  test("a command given Codex's home is found through a relative PATH entry", async () => {
    const bunFolder = dirname(process.execPath);
    const cwd = process.cwd();
    const { PATH } = process.env;
    try {
      process.chdir(dirname(bunFolder));
      process.env.PATH = basename(bunFolder);

      const { exitCode } = await defaultRunCommand([basename(process.execPath), "-v"], tmpdir());

      expect(exitCode).toBe(0);
    } finally {
      process.chdir(cwd);
      process.env.PATH = PATH;
    }
  });

  test.skipIf(process.platform === "win32")(
    "defaultRunCommand completes when the child writes noisy stdout",
    async () => {
      const root = join(
        tmpdir(),
        `shaka-codex-cli-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      );
      const runnerPath = join(root, "run-default-command.ts");
      try {
        await mkdir(root, { recursive: true });
        await Bun.write(
          runnerPath,
          [
            `import { defaultRunCommand } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "src/providers/codex/cli.ts")).href)};`,
            "const result = await defaultRunCommand([",
            '  "sh",',
            '  "-c",',
            '  "dd if=/dev/zero bs=1024 count=16384 2>/dev/null; printf codex-stderr >&2",',
            "]);",
            "console.log(JSON.stringify(result));",
            "",
          ].join("\n"),
        );

        const result = await runBunScriptWithTimeout(runnerPath, 2000);

        expect(result.timedOut).toBe(false);
        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe("");
        expect(JSON.parse(result.stdout)).toEqual({ exitCode: 0, stderr: "codex-stderr" });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
