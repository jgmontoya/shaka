import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_RULES,
  type ClaudePermissions,
  type ClaudeRuleLedger,
  type RuleLedger,
  parseClaudePermissions,
  readRuleLedger,
  reconcileRules,
  removeRuleLedger,
  reviseRules,
  rulesAreCurrent,
  withoutWrittenRules,
  writeRuleLedger,
} from "../../../../src/providers/claude/permissions";

const NOTHING_WRITTEN: RuleLedger = { written: [], declined: [] };

describe("reconcileRules", () => {
  test("adds the rules Shaka wants and records them as written", () => {
    const result = reconcileRules([], ["Bash(a *)", "Bash(b *)"], NOTHING_WRITTEN);

    expect(result.rules).toEqual(["Bash(a *)", "Bash(b *)"]);
    expect(result.ledger).toEqual({ written: ["Bash(a *)", "Bash(b *)"], declined: [] });
  });

  test("keeps the user's own rules, in their order, ahead of Shaka's", () => {
    const result = reconcileRules(
      ["Bash(mine *)", "Read(~/notes)"],
      ["Bash(a *)"],
      NOTHING_WRITTEN,
    );

    expect(result.rules).toEqual(["Bash(mine *)", "Read(~/notes)", "Bash(a *)"]);
  });

  test("does not claim a rule the user already had", () => {
    const result = reconcileRules(["Bash(a *)"], ["Bash(a *)"], NOTHING_WRITTEN);

    expect(result.rules).toEqual(["Bash(a *)"]);
    expect(result.ledger.written).toEqual([]);
  });

  test("leaves out a rule the user removed, and remembers that", () => {
    const result = reconcileRules([], ["Bash(a *)", "Bash(b *)"], {
      written: ["Bash(a *)", "Bash(b *)"],
      declined: [],
    });

    expect(result.rules).toEqual([]);
    expect(result.ledger).toEqual({ written: [], declined: ["Bash(a *)", "Bash(b *)"] });
  });

  test("keeps a removed rule out on every later run", () => {
    const result = reconcileRules([], ["Bash(a *)"], { written: [], declined: ["Bash(a *)"] });

    expect(result.rules).toEqual([]);
    expect(result.ledger.declined).toEqual(["Bash(a *)"]);
  });

  test("treats a removed rule the user put back as the user's own", () => {
    const result = reconcileRules(["Bash(a *)"], ["Bash(a *)"], {
      written: [],
      declined: ["Bash(a *)"],
    });

    expect(result.rules).toEqual(["Bash(a *)"]);
    expect(result.ledger).toEqual(NOTHING_WRITTEN);
  });

  test("removes a rule Shaka wrote once Shaka no longer wants it", () => {
    const result = reconcileRules(["Bash(mine *)", "Bash(old *)"], ["Bash(new *)"], {
      written: ["Bash(old *)"],
      declined: [],
    });

    expect(result.rules).toEqual(["Bash(mine *)", "Bash(new *)"]);
    expect(result.ledger).toEqual({ written: ["Bash(new *)"], declined: [] });
  });

  test("leaves a rule Shaka no longer wants alone when Shaka never wrote it", () => {
    const result = reconcileRules(["Bash(old *)"], [], NOTHING_WRITTEN);

    expect(result.rules).toEqual(["Bash(old *)"]);
  });

  test("forgets a removed rule once Shaka no longer wants it either", () => {
    const result = reconcileRules([], [], { written: [], declined: ["Bash(old *)"] });

    expect(result.ledger).toEqual(NOTHING_WRITTEN);
  });

  test("changes nothing when run again on its own result", () => {
    const wanted = ["Bash(a *)", "Bash(b *)"];
    const first = reconcileRules(["Bash(mine *)"], wanted, NOTHING_WRITTEN);

    const second = reconcileRules(first.rules, wanted, first.ledger);

    expect(second).toEqual(first);
  });
});

describe("Shaka's rules in Claude Code settings", () => {
  /** Runs installs one after another, the way reloads do: each sees the record the last one left. */
  function installer() {
    let ledger: ClaudeRuleLedger | null = null;
    return (permissions: ClaudePermissions) => {
      const revision = reviseRules(permissions, ledger);
      ledger = revision.ledger;
      return revision;
    };
  }

  test("a first install adds every rule, and allows nothing but Shaka's own tools", () => {
    const { permissions } = installer()({});

    expect(permissions.allow).toEqual(["mcp__shaka__*"]);
    expect(permissions.ask).toEqual([...CLAUDE_RULES.ask]);
  });

  test("an install leaves the user's other permission settings alone", () => {
    const { permissions } = installer()({
      allow: ["Bash(npm test *)"],
      deny: ["WebFetch"],
      defaultMode: "acceptEdits",
      additionalDirectories: ["../docs"],
    });

    expect(permissions.deny).toEqual(["WebFetch"]);
    expect(permissions.defaultMode).toBe("acceptEdits");
    expect(permissions.additionalDirectories).toEqual(["../docs"]);
    expect(permissions.allow).toEqual(["Bash(npm test *)", "mcp__shaka__*"]);
  });

  test("a rule the user deleted stays deleted, and the install that notices says so once", () => {
    const install = installer();
    const first = install({});
    const deleted = "Bash(gh repo delete *)";

    const second = install({
      ...first.permissions,
      ask: first.permissions.ask?.filter((rule) => rule !== deleted),
    });
    const third = install(second.permissions);

    expect(second.permissions.ask).not.toContain(deleted);
    expect(second.newlyDeclined).toEqual([deleted]);
    expect(third.permissions.ask).not.toContain(deleted);
    expect(third.newlyDeclined).toEqual([]);
  });

  test("settings that were reset get every rule again, not a record of all of them as deleted", () => {
    const install = installer();
    install({});

    const afterReset = install({ allow: ["Bash(npm test *)"] });

    expect(afterReset.permissions.allow).toEqual(["Bash(npm test *)", "mcp__shaka__*"]);
    expect(afterReset.permissions.ask).toEqual([...CLAUDE_RULES.ask]);
    expect(afterReset.newlyDeclined).toEqual([]);
  });

  test("upgrading from a version that kept no record replaces the rules that version wrote", () => {
    const { permissions } = installer()({
      allow: ["Bash", "Read", "mcp__*", "mcp__shaka__*"],
      ask: ["Bash(rm -rf /:*)", "Bash(git push --force:*)", "Write(~/.ssh/*)", "Bash(mine:*)"],
    });

    expect(permissions.ask).not.toContain("Bash(rm -rf /:*)");
    expect(permissions.ask).not.toContain("Bash(git push --force:*)");
    expect(permissions.ask).not.toContain("Write(~/.ssh/*)");
    expect(permissions.ask).toContain("Bash(mine:*)");
    expect(permissions.ask).toContain("Bash(git push --force *)");
    // The tool names an older Shaka allowed could just as well be the user's
    // own, so they stay; the wildcard Claude Code rejects goes.
    expect(permissions.allow).toEqual(["Bash", "Read", "mcp__shaka__*"]);
  });

  test("uninstall removes exactly the rules Shaka wrote", () => {
    const { permissions, ledger } = installer()({
      allow: ["Bash(npm test *)"],
      ask: ["Bash(mine *)", "Bash(gh repo delete *)"],
      deny: ["WebFetch"],
    });

    expect(withoutWrittenRules(permissions, ledger)).toEqual({
      allow: ["Bash(npm test *)"],
      ask: ["Bash(mine *)", "Bash(gh repo delete *)"],
      deny: ["WebFetch"],
    });
  });

  test("uninstall does not create a rule list the settings never had", () => {
    const { ledger } = installer()({});

    expect(withoutWrittenRules({ deny: ["WebFetch"] }, ledger)).toEqual({ deny: ["WebFetch"] });
  });

  test("settings are out of date until an install, and current after it", () => {
    const { permissions, ledger } = installer()({ allow: ["Bash(npm test *)"] });

    expect(rulesAreCurrent({ allow: ["Bash(npm test *)"] }, null)).toBe(false);
    expect(rulesAreCurrent(permissions, ledger)).toBe(true);
  });

  test("settings an older version wrote are out of date", () => {
    expect(rulesAreCurrent({ allow: ["mcp__shaka__*"], ask: ["Bash(rm -rf /:*)"] }, null)).toBe(
      false,
    );
  });

  test("settings stay current when the user removes one of Shaka's rules", () => {
    const { permissions, ledger } = installer()({});
    const edited = { ...permissions, ask: permissions.ask?.slice(1) };

    expect(rulesAreCurrent(edited, ledger)).toBe(true);
  });
});

describe("the permissions in a settings file", () => {
  test("are empty when the file has none", () => {
    expect(parseClaudePermissions(undefined)).toEqual({});
  });

  test("come back as they are when well formed", () => {
    const permissions = { allow: ["Bash"], ask: [], defaultMode: "plan" };

    expect(parseClaudePermissions(permissions)).toEqual(permissions);
  });

  test("are refused when they are not an object", () => {
    expect(() => parseClaudePermissions(["Bash"])).toThrow("`permissions` must be an object");
  });

  test("are refused when a rule list is not a list of rules", () => {
    expect(() => parseClaudePermissions({ ask: "Bash(rm *)" })).toThrow(
      "`permissions.ask` must be a list of rules",
    );
    expect(() => parseClaudePermissions({ allow: ["Bash", 7] })).toThrow(
      "`permissions.allow` must be a list of rules",
    );
  });
});

describe("the record of what Shaka wrote", () => {
  let shakaHome: string;

  beforeEach(async () => {
    shakaHome = await mkdtemp(join(tmpdir(), "shaka-claude-permissions-"));
  });

  afterEach(async () => {
    await rm(shakaHome, { recursive: true, force: true });
  });

  test("is absent before the first install", async () => {
    expect(await readRuleLedger(shakaHome)).toBeNull();
  });

  test("reads back what was written", async () => {
    const ledger: ClaudeRuleLedger = {
      allow: { written: ["mcp__shaka__*"], declined: [] },
      ask: { written: ["Bash(a *)"], declined: ["Bash(b *)"] },
    };

    await writeRuleLedger(shakaHome, ledger);

    expect(await readRuleLedger(shakaHome)).toEqual(ledger);
  });

  test("is absent again once removed", async () => {
    await writeRuleLedger(shakaHome, {
      allow: { written: [], declined: [] },
      ask: { written: [], declined: [] },
    });

    await removeRuleLedger(shakaHome);

    expect(await readRuleLedger(shakaHome)).toBeNull();
  });

  test.each(["not json", '{"ask": "not a ledger"}', '{"allow": {"written": [1], "declined": []}}'])(
    "refuses to guess from an unreadable record: %s",
    async (content) => {
      await Bun.write(join(shakaHome, "claude-permissions.json"), content);

      await expect(readRuleLedger(shakaHome)).rejects.toThrow("claude-permissions.json");
    },
  );
});

describe("the rules Shaka ships", () => {
  test("never deny, and allow nothing but Shaka's own tools", () => {
    expect(Object.keys(CLAUDE_RULES).sort()).toEqual(["allow", "ask"]);
    expect(CLAUDE_RULES.allow).toEqual(["mcp__shaka__*"]);
  });

  test("ask about a force push wherever the flag sits (experiment 103)", () => {
    expect(CLAUDE_RULES.ask).toEqual(
      expect.arrayContaining([
        "Bash(git push --force *)",
        "Bash(git push -f *)",
        "Bash(git push * --force)",
        "Bash(git push * --force *)",
        "Bash(git push * -f)",
        "Bash(git push * -f *)",
      ]),
    );
  });

  test("ask about writing to a disk device whichever operand comes first (experiment 110)", () => {
    for (const device of ["disk", "rdisk", "sd", "nvme"]) {
      expect(CLAUDE_RULES.ask).toEqual(
        expect.arrayContaining([`Bash(dd * of=/dev/${device}*)`, `Bash(dd of=/dev/${device}*)`]),
      );
    }
  });

  test("ask about making a repository public wherever the flag sits (experiment 110)", () => {
    expect(CLAUDE_RULES.ask).toEqual(
      expect.arrayContaining([
        "Bash(gh repo edit --visibility public *)",
        "Bash(gh repo edit * --visibility public *)",
        "Bash(gh repo edit * --visibility public)",
        "Bash(gh repo edit --visibility=public *)",
        "Bash(gh repo edit * --visibility=public *)",
        "Bash(gh repo edit * --visibility=public)",
      ]),
    );
  });

  test("hold no rule Claude Code never matches", () => {
    // Claude Code accepts Write(path) rules and never matches them; Edit covers writes.
    expect(CLAUDE_RULES.ask.filter((rule) => rule.startsWith("Write("))).toEqual([]);
  });

  test("hold no duplicates", () => {
    expect(new Set(CLAUDE_RULES.ask).size).toBe(CLAUDE_RULES.ask.length);
  });
});
