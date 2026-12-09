import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CodexCommandRunner } from "../../../../src/providers/codex/cli";
import {
  CODEX_RULES,
  checkCodexRules,
  installCodexRules,
  uninstallCodexRules,
} from "../../../../src/providers/codex/rules";

const codexAccepts: CodexCommandRunner = async () => ({ exitCode: 0, stderr: "" });
const codexRejects: CodexCommandRunner = async () => ({
  exitCode: 1,
  stderr: "Error: failed to parse policy",
});

describe("Shaka's rules file for Codex", () => {
  let codexHome: string;
  const rulesFile = () => join(codexHome, "rules", "shaka.rules");
  const userRulesFile = () => join(codexHome, "rules", "default.rules");

  beforeEach(async () => {
    codexHome = await mkdtemp(join(tmpdir(), "shaka-codex-rules-test-"));
  });

  afterEach(async () => {
    await rm(codexHome, { recursive: true, force: true });
  });

  test("every rule asks, and none allows or forbids", () => {
    const decisions = [...CODEX_RULES.matchAll(/decision = "(\w+)"/g)].map(([, value]) => value);

    expect(decisions.length).toBeGreaterThan(0);
    expect(new Set(decisions)).toEqual(new Set(["prompt"]));
    expect(decisions.length).toBe(CODEX_RULES.split("prefix_rule(").length - 1);
  });

  test("install puts the rules next to the user's own, as a regular file", async () => {
    await mkdir(dirname(userRulesFile()), { recursive: true });
    await Bun.write(userRulesFile(), "# mine\n");

    const result = await installCodexRules(codexHome, codexAccepts);

    expect(result.ok).toBe(true);
    expect(await Bun.file(rulesFile()).text()).toBe(CODEX_RULES);
    expect(await Bun.file(userRulesFile()).text()).toBe("# mine\n");
    expect(await checkCodexRules(codexHome)).toEqual({ ok: true });
  });

  test("install asks Codex to load the rules before they reach its rules directory", async () => {
    const seen: { args: string[]; candidate: string; inRulesDirectory: string[] }[] = [];
    const recordingCodex: CodexCommandRunner = async (args) => {
      const candidate = args[args.indexOf("--rules") + 1] ?? "";
      seen.push({
        args,
        candidate: await Bun.file(candidate).text(),
        inRulesDirectory: await readdir(join(codexHome, "rules")).catch(() => []),
      });
      return { exitCode: 0, stderr: "" };
    };

    await installCodexRules(codexHome, recordingCodex);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.args.slice(0, 3)).toEqual(["codex", "execpolicy", "check"]);
    expect(seen[0]?.candidate).toBe(CODEX_RULES);
    expect(seen[0]?.inRulesDirectory).toEqual([]);
  });

  test("install leaves no rules behind when Codex will not load them", async () => {
    await installCodexRules(codexHome, codexAccepts);

    const result = await installCodexRules(codexHome, codexRejects);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.message).toBe("Error: failed to parse policy");
    expect(await Bun.file(rulesFile()).exists()).toBe(false);
  });

  test("uninstall removes Shaka's rules and keeps the user's", async () => {
    await installCodexRules(codexHome, codexAccepts);
    await Bun.write(userRulesFile(), "# mine\n");

    await uninstallCodexRules(codexHome);

    expect(await readdir(join(codexHome, "rules"))).toEqual(["default.rules"]);
  });

  test("uninstall succeeds when nothing was installed", async () => {
    await uninstallCodexRules(codexHome);

    expect(await Bun.file(rulesFile()).exists()).toBe(false);
  });

  test("the rules are reported missing before an install", async () => {
    expect(await checkCodexRules(codexHome)).toEqual({
      ok: false,
      issue: "rules/shaka.rules not found; run `shaka reload`",
    });
  });

  test("rules that differ from the ones Shaka ships are reported out of date", async () => {
    await installCodexRules(codexHome, codexAccepts);
    await Bun.write(rulesFile(), "# edited\n");

    expect(await checkCodexRules(codexHome)).toEqual({
      ok: false,
      issue: "rules/shaka.rules is out of date; run `shaka reload`",
    });
  });

  test.skipIf(process.platform === "win32")(
    "install puts a regular file in place of a link, because Codex skips linked rules files",
    async () => {
      const elsewhere = join(codexHome, "elsewhere.rules");
      await Bun.write(elsewhere, "# someone else's\n");
      await mkdir(dirname(rulesFile()), { recursive: true });
      await symlink(elsewhere, rulesFile());

      const result = await installCodexRules(codexHome, codexAccepts);

      expect(result.ok).toBe(true);
      expect((await lstat(rulesFile())).isFile()).toBe(true);
      expect(await Bun.file(elsewhere).text()).toBe("# someone else's\n");
      expect(await checkCodexRules(codexHome)).toEqual({ ok: true });
    },
  );

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a rules file that can't be read is reported",
    async () => {
      await installCodexRules(codexHome, codexAccepts);
      await chmod(rulesFile(), 0o000);

      const status = await checkCodexRules(codexHome);

      expect(status.ok).toBe(false);
      expect(status.issue).toContain("could not be read");
    },
  );

  test("a link in the rules' place is reported, because Codex skips linked rules files", async () => {
    const elsewhere = join(codexHome, "elsewhere.rules");
    await Bun.write(elsewhere, CODEX_RULES);
    await mkdir(dirname(rulesFile()), { recursive: true });
    await symlink(elsewhere, rulesFile());

    const status = await checkCodexRules(codexHome);

    expect(status.ok).toBe(false);
    expect(status.issue).toContain("not a regular file");
  });
});
