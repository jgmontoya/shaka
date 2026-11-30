import { describe, expect, test } from "bun:test";
import {
  type KnowledgeFragment,
  type SessionMetadata,
  type SessionSummary,
  buildSummarizationPrompt,
  parseExtractedKnowledge,
  parseGeneratedLearnings,
  parseGeneratedSummary,
  parseSummaryOutput,
} from "../../../src/memory/summarize";
import type { NormalizedMessage } from "../../../src/memory/transcript";

const sampleMetadata: SessionMetadata = {
  date: "2026-02-09",
  cwd: "/projects/myapp",
  provider: "claude",
  sessionId: "ses-abc123",
};

const sampleMessages: NormalizedMessage[] = [
  { role: "user", content: "Fix the auth bug in login.ts" },
  {
    role: "assistant",
    content: "I found the issue. The token validation was skipping expiry checks.\n[Tool: Edit]",
  },
  { role: "user", content: "Run the tests" },
  { role: "assistant", content: "All 42 tests pass.\n[Tool: Bash]" },
];

/** A realistic LLM summary output with proper frontmatter */
const validSummaryOutput = `---
date: "2026-02-09"
cwd: /projects/myapp
tags: [auth, bug-fix, testing]
provider: claude
session_id: ses-abc123
---

# Fix auth token expiry validation

## Summary
Fixed a bug in login.ts where token validation was skipping expiry checks. All 42 tests pass after the fix.

## Decisions
- Used strict expiry comparison instead of lenient check

## Files Modified
- src/auth/login.ts

## Problems Solved
- Token expiry validation was being skipped, allowing expired tokens

## Open Questions
- Should we add refresh token support?
`;

describe("Summarize", () => {
  describe("buildSummarizationPrompt", () => {
    test("notes omitted messages between turns, attributed to no one", () => {
      const [opening, ...recent] = sampleMessages;
      const prompt = buildSummarizationPrompt(
        { entries: [...(opening ? [opening] : []), { omitted: 7 }, ...recent] },
        sampleMetadata,
      );

      expect(prompt).toContain(
        "user: Fix the auth bug in login.ts\n\n[7 messages omitted]\n\nassistant: I found the issue.",
      );
    });

    test("includes transcript messages in output", () => {
      const prompt = buildSummarizationPrompt({ entries: sampleMessages }, sampleMetadata);
      expect(prompt).toContain("Fix the auth bug in login.ts");
      expect(prompt).toContain("token validation was skipping expiry checks");
      expect(prompt).toContain("[Tool: Bash]");
    });

    test("includes metadata in template", () => {
      const prompt = buildSummarizationPrompt({ entries: sampleMessages }, sampleMetadata);
      expect(prompt).toContain("2026-02-09");
      expect(prompt).toContain("/projects/myapp");
      expect(prompt).toContain("claude");
      expect(prompt).toContain("ses-abc123");
    });

    test("includes message roles", () => {
      const prompt = buildSummarizationPrompt({ entries: sampleMessages }, sampleMetadata);
      expect(prompt).toContain("user:");
      expect(prompt).toContain("assistant:");
    });

    test("asks for YAML frontmatter in output format", () => {
      const prompt = buildSummarizationPrompt({ entries: sampleMessages }, sampleMetadata);
      expect(prompt).toContain("---");
      expect(prompt).toContain("tags:");
    });

    test("handles empty messages array", () => {
      const prompt = buildSummarizationPrompt({ entries: [] }, sampleMetadata);
      expect(prompt).toContain("2026-02-09");
      // Should still produce a valid prompt, just with empty transcript
    });

    test("works with opencode provider", () => {
      const metadata: SessionMetadata = { ...sampleMetadata, provider: "opencode" };
      const prompt = buildSummarizationPrompt({ entries: sampleMessages }, metadata);
      expect(prompt).toContain("opencode");
    });

    test("includes learnings extraction section", () => {
      const prompt = buildSummarizationPrompt({ entries: sampleMessages }, sampleMetadata);
      expect(prompt).toContain("## Learnings");
      expect(prompt).toContain("None.");
      expect(prompt).toContain("Do NOT extract");
      expect(prompt).toContain("DO extract");
    });

    test("includes existing learning titles when provided", () => {
      const prompt = buildSummarizationPrompt({ entries: sampleMessages }, sampleMetadata, [
        "Use Bun.file()",
        "No emojis",
      ]);
      expect(prompt).toContain("- Use Bun.file()");
      expect(prompt).toContain("- No emojis");
    });

    test("shows placeholder when no existing learnings", () => {
      const prompt = buildSummarizationPrompt({ entries: sampleMessages }, sampleMetadata, []);
      expect(prompt).toContain("No existing learnings yet.");
    });

    test("includes knowledge extraction section", () => {
      const prompt = buildSummarizationPrompt({ entries: sampleMessages }, sampleMetadata);
      expect(prompt).toContain("## Knowledge");
      expect(prompt).toContain("SUBSTANTIVE");
      expect(prompt).toContain("DURABLE");
      expect(prompt).toContain("NON-OBVIOUS");
      expect(prompt).toContain("Topics:");
    });

    test("includes existing topic titles when provided", () => {
      const prompt = buildSummarizationPrompt(
        { entries: sampleMessages },
        sampleMetadata,
        [],
        ["auth-system", "deployment-pipeline"],
      );
      expect(prompt).toContain("auth-system");
      expect(prompt).toContain("deployment-pipeline");
    });

    test("requires portable ASCII kebab-case knowledge topic tags", () => {
      const prompt = buildSummarizationPrompt({ entries: sampleMessages }, sampleMetadata);

      expect(prompt).toContain(
        "Topic tags must use lowercase ASCII letters and digits separated by single hyphens",
      );
    });

    test("knowledge section distinguishes behavioral nudges from domain knowledge", () => {
      const prompt = buildSummarizationPrompt({ entries: sampleMessages }, sampleMetadata);
      expect(prompt).toContain("behavioral nudges");
      expect(prompt).toContain("Learnings");
    });
  });

  describe("parseGeneratedSummary", () => {
    test("accepts a report without frontmatter, taking metadata from the session", () => {
      const output = [
        "# Fix token expiry",
        "",
        "## Summary",
        "Fixed the expiry check in login.ts.",
        "",
        "## Decisions",
        "- Validate expiry before signature.",
      ].join("\n");

      expect(parseGeneratedSummary(output, sampleMetadata)).toEqual({
        metadata: sampleMetadata,
        tags: [],
        title: "Fix token expiry",
        body: "## Summary\nFixed the expiry check in login.ts.\n\n## Decisions\n- Validate expiry before signature.",
      });
    });

    test("titles an untitled report with the first sentence of its summary", () => {
      const output = [
        "## Summary",
        "Fixed the expiry check in login.ts. Tests pass.",
        "",
        "## Decisions",
        "- Validate expiry before signature.",
      ].join("\n");

      expect(parseGeneratedSummary(output, sampleMetadata)).toMatchObject({
        title: "Fixed the expiry check in login.ts.",
        body: output,
      });
    });

    test("accepts a short titled report of a session that ended before any reply", () => {
      const output =
        "# Ask when 0.17 ships\n\n## Summary\nThe user asked when 0.17 ships; no reply followed.";

      expect(parseGeneratedSummary(output, sampleMetadata)).toMatchObject({
        title: "Ask when 0.17 ships",
        body: "## Summary\nThe user asked when 0.17 ships; no reply followed.",
      });
    });

    test("keeps a report's own closing fence, whether or not the reply is wrapped", () => {
      const report = [
        "# Run the suite",
        "",
        "## Summary",
        "Ran the suite.",
        "",
        "## Commands",
        "```sh",
        "bun test",
        "```",
      ].join("\n");

      for (const output of [report, `\`\`\`markdown\n${report}\n\`\`\``]) {
        expect(parseGeneratedSummary(output, sampleMetadata)?.body).toEndWith(
          "```sh\nbun test\n```",
        );
      }
    });

    test("keeps a fenced example that shows a Learnings heading", () => {
      const output = [
        "# Document the summary format",
        "",
        "## Summary",
        "Documented the report layout.",
        "",
        "## Example",
        "```markdown",
        "## Learnings",
        "### (pattern) An example entry",
        "```",
        "The example above shows the layout.",
        "",
        "## Decisions",
        "- Keep the layout.",
        "",
        "## Learnings",
        "",
        "None.",
      ].join("\n");

      expect(parseGeneratedSummary(output, sampleMetadata)?.body).toBe(
        [
          "## Summary",
          "Documented the report layout.",
          "",
          "## Example",
          "```markdown",
          "## Learnings",
          "### (pattern) An example entry",
          "```",
          "The example above shows the layout.",
          "",
          "## Decisions",
          "- Keep the layout.",
        ].join("\n"),
      );
    });

    test("accepts a report with Windows line endings", () => {
      const output =
        "# Fix login\r\n\r\n## Summary\r\nFixed the login bug.\r\n\r\n## Learnings\r\n\r\nNone.";

      expect(parseGeneratedSummary(output, sampleMetadata)).toMatchObject({
        title: "Fix login",
        body: "## Summary\nFixed the login bug.",
      });
    });

    test("accepts a summary written in a non-Latin script", () => {
      const output = "# 修复登录\n\n## Summary\n修复了登录错误。";

      expect(parseGeneratedSummary(output, sampleMetadata)).toMatchObject({
        title: "修复登录",
        body: "## Summary\n修复了登录错误。",
      });
    });

    test("accepts an untitled report whose sections use their own names", () => {
      const output = [
        "## Summary",
        "Shipped the balance sync.",
        "",
        "## Key technical decisions",
        "- Poll every minute.",
        "",
        "## Files Created, Modified, or Deleted",
        "- app/sync.rb",
      ].join("\n");

      expect(parseGeneratedSummary(output, sampleMetadata)).toMatchObject({
        title: "Shipped the balance sync.",
      });
    });

    test("rejects an untitled report whose only other section is its tags", () => {
      expect(
        parseGeneratedSummary(
          "## Summary\nCannot be determined.\n\n## Tags\nempty",
          sampleMetadata,
        ),
      ).toBeNull();
    });

    test("accepts a report whose sections are numbered", () => {
      const output = "## 1. Summary\nGraded six cases.\n\n## 2. Decisions\n- Blind graders only.";

      expect(parseGeneratedSummary(output, sampleMetadata)).toMatchObject({
        title: "Graded six cases.",
      });
    });

    test("strips a numbered Learnings section and keeps a numbered Knowledge section", () => {
      const output = [
        "## 1. Summary",
        "Graded six cases.",
        "",
        "## 2. Decisions",
        "- Blind graders only.",
        "",
        "## 7. Learnings",
        "",
        "None.",
        "",
        "## 8. Knowledge",
        "",
        "### Blind Grading",
        "Graders never see which arm produced an output.",
        "Topics: evaluation",
      ].join("\n");

      const body = parseGeneratedSummary(output, sampleMetadata)?.body ?? "";

      expect(body).not.toContain("Learnings");
      const fragments = parseExtractedKnowledge(body, {
        date: "2026-11-29",
        cwd: "/projects/myapp",
        sessionHash: "abc12345",
      });
      expect(fragments.map(({ title }) => title)).toEqual(["Blind Grading"]);
    });

    test("reads the report that follows a preamble, leaving the preamble out", () => {
      const output =
        "I'll analyze this transcript systematically.\n\n# Fix login\n\n## Summary\nFixed the login bug.";

      expect(parseGeneratedSummary(output, sampleMetadata)).toMatchObject({
        title: "Fix login",
        body: "## Summary\nFixed the login bug.",
      });
    });

    test("takes tags only from frontmatter that opens the reply", () => {
      const output = [
        "Here is the extraction.",
        "",
        "---",
        "date: 2026-11-29",
        "session_id: ses-abc123",
        "tags: [auth]",
        "---",
        "",
        "# Fix login",
        "",
        "## Summary",
        "Fixed the login bug.",
      ].join("\n");

      expect(parseGeneratedSummary(output, sampleMetadata)).toMatchObject({
        tags: [],
        title: "Fix login",
        body: "## Summary\nFixed the login bug.",
      });
    });

    test("keeps a fenced frontmatter block that follows the title as part of the report", () => {
      const output = [
        "# Review the spec",
        "",
        "```yaml",
        "---",
        "date: 2026-03-02",
        "session_id: ses-abc123",
        "---",
        "```",
        "",
        "## Summary",
        "Reviewed the spec for consistency.",
      ].join("\n");

      expect(parseGeneratedSummary(output, sampleMetadata)).toMatchObject({
        title: "Review the spec",
      });
    });

    test("reads a report whose frontmatter the model fenced", () => {
      const output = [
        "```yaml",
        "---",
        "date: 2026-11-29",
        "tags: [workflows]",
        "---",
        "```",
        "",
        "# Add loop steps",
        "",
        "## Summary",
        "Added loop steps to workflows.",
      ].join("\n");

      expect(parseGeneratedSummary(output, sampleMetadata)).toMatchObject({
        tags: ["workflows"],
        title: "Add loop steps",
        body: "## Summary\nAdded loop steps to workflows.",
      });
    });

    test("reads tags from legacy frontmatter but never the model's echo of the metadata", () => {
      const session: SessionMetadata = {
        ...sampleMetadata,
        cwd: "/projects/real",
        sessionId: "ses-real",
      };

      expect(parseGeneratedSummary(validSummaryOutput, session)).toMatchObject({
        metadata: session,
        tags: ["auth", "bug-fix", "testing"],
        title: "Fix auth token expiry validation",
      });
    });

    test.each([
      [
        "a refusal written before the report",
        "I can't produce this extraction as requested.\n\n## Summary\nCannot be determined.",
      ],
      ["a learnings-only stub", "## Learnings\n\nNone.\n\n## Knowledge\n\nNone."],
      ["a titled report with an empty summary", "# Session\n\n## Summary\n\n## Decisions\n- None."],
      ["a summary that only says None", "## Summary\nNone.\n\n## Decisions\n- None."],
      [
        "a summary heading that appears only inside a quoted example",
        "# Session\n\n```markdown\n## Summary\nWhat the session did.\n```",
      ],
      [
        "a summary heading inside a tilde-fenced example",
        "# Session\n\n~~~markdown\n## Summary\nWhat the session did.\n~~~",
      ],
      ["a titled report whose summary is a placeholder", "# Report\n\n## Summary\n[...]"],
      ["an untitled report with nothing beyond its summary", "## Summary\nCannot be determined."],
      [
        "a report heading that appears only inside a quoted example after a preamble",
        "Here is an example.\n\n```markdown\n# Session\n\n## Summary\nWhat the session did.\n```",
      ],
    ])("rejects %s", (_case, output) => {
      expect(parseGeneratedSummary(output, sampleMetadata)).toBeNull();
    });

    test("takes a title only from the heading that opens the report", () => {
      const output = [
        "## Summary",
        "Added a health check.",
        "",
        "## Decisions",
        "- Check on startup:",
        "",
        "```sh",
        "# example",
        "true",
        "```",
      ].join("\n");

      expect(parseGeneratedSummary(output, sampleMetadata)).toMatchObject({
        title: "Added a health check.",
        body: output,
      });
    });
  });

  describe("parseGeneratedLearnings", () => {
    const reply = (learnings: string) =>
      `# Fix login\n\n## Summary\nFixed the login bug.\n\n## Learnings\n\n${learnings}`;

    test("reads the report's Learnings section", () => {
      expect(parseGeneratedLearnings(reply("### (fact) Tokens expire\n\nAfter an hour."))).toEqual({
        status: "valid",
        entries: [{ category: "fact", title: "Tokens expire", body: "After an hour." }],
      });
    });

    test("reads a reply wrapped in a fence", () => {
      expect(parseGeneratedLearnings(`\`\`\`markdown\n${reply("None.")}\n\`\`\``)).toEqual({
        status: "valid",
        entries: [],
      });
    });

    test("reads a numbered Learnings heading", () => {
      const output = "## 1. Summary\nFixed the login bug.\n\n## 7. Learnings\n\nNone.";

      expect(parseGeneratedLearnings(output)).toEqual({ status: "valid", entries: [] });
    });

    test("finds no Learnings section in one that is only quoted in an example", () => {
      const output = [
        "# Document the format",
        "",
        "## Summary",
        "Documented the report layout.",
        "",
        "## Example",
        "```markdown",
        "## Learnings",
        "None.",
        "",
        "## Knowledge",
        "```",
      ].join("\n");

      expect(parseGeneratedLearnings(output)).toEqual({ status: "missing" });
    });

    test("finds no Learnings section in a reply that is not a report", () => {
      expect(parseGeneratedLearnings("I can't do that.\n\n```\n## Learnings\nNone.\n```")).toEqual({
        status: "missing",
      });
    });
  });

  describe("parseSummaryOutput", () => {
    test("parses valid summary with all sections", () => {
      const result = parseSummaryOutput(validSummaryOutput);
      expect(result).not.toBeNull();
      expect(result?.metadata.date).toBe("2026-02-09");
      expect(result?.metadata.cwd).toBe("/projects/myapp");
      expect(result?.metadata.provider).toBe("claude");
      expect(result?.metadata.sessionId).toBe("ses-abc123");
      expect(result?.tags).toEqual(["auth", "bug-fix", "testing"]);
      expect(result?.title).toBe("Fix auth token expiry validation");
    });

    test("body contains the markdown content after the title", () => {
      const result = parseSummaryOutput(validSummaryOutput);
      expect(result).not.toBeNull();
      expect(result?.body).toContain("## Summary");
      expect(result?.body).toContain("## Decisions");
      expect(result?.body).toContain("## Files Modified");
      expect(result?.body).toContain("## Problems Solved");
      expect(result?.body).toContain("## Open Questions");
    });

    test("body does not include the title heading", () => {
      const result = parseSummaryOutput(validSummaryOutput);
      expect(result).not.toBeNull();
      expect(result?.body).not.toContain("# Fix auth token expiry validation");
    });

    test("returns null for empty input", () => {
      expect(parseSummaryOutput("")).toBeNull();
    });

    test("returns null for input without frontmatter", () => {
      expect(parseSummaryOutput("Just some text without frontmatter")).toBeNull();
    });

    test("returns null for input with invalid frontmatter", () => {
      const bad = `---
not: [valid: yaml: {{
---
# Title
Body text`;
      expect(parseSummaryOutput(bad)).toBeNull();
    });

    test("returns null when required frontmatter fields are missing", () => {
      const missingFields = `---
tags: [test]
---
# Title
Body`;
      expect(parseSummaryOutput(missingFields)).toBeNull();
    });

    test("tolerates missing optional body sections", () => {
      const minimal = `---
date: "2026-02-09"
cwd: /projects/myapp
tags: [test]
provider: claude
session_id: ses-abc123
---

# Minimal session

## Summary
Did some work.
`;
      const result = parseSummaryOutput(minimal);
      expect(result).not.toBeNull();
      expect(result?.title).toBe("Minimal session");
      expect(result?.body).toContain("## Summary");
    });

    test("handles tags as empty array", () => {
      const noTags = `---
date: "2026-02-09"
cwd: /projects/myapp
tags: []
provider: opencode
session_id: ses-xyz789
---

# Session with no tags

## Summary
Quick session.
`;
      const result = parseSummaryOutput(noTags);
      expect(result).not.toBeNull();
      expect(result?.tags).toEqual([]);
    });

    test("handles frontmatter with extra whitespace", () => {
      const extraSpace = `---
date:   "2026-02-09"
cwd:    /projects/myapp
tags:   [test, spaces]
provider:  claude
session_id:  ses-abc123
---

# Spaced out

## Summary
Works with extra spaces.
`;
      const result = parseSummaryOutput(extraSpace);
      expect(result).not.toBeNull();
      expect(result?.metadata.date).toBe("2026-02-09");
      expect(result?.tags).toEqual(["test", "spaces"]);
    });

    test("handles frontmatter where date is not quoted", () => {
      const unquotedDate = `---
date: 2026-02-09
cwd: /projects/myapp
tags: [test]
provider: claude
session_id: ses-abc123
---

# Unquoted date

## Summary
Date without quotes.
`;
      const result = parseSummaryOutput(unquotedDate);
      expect(result).not.toBeNull();
      expect(result?.metadata.date).toBe("2026-02-09");
    });

    test("handles output wrapped in markdown code fences", () => {
      const fenced = `\`\`\`markdown
---
date: 2026-02-09
cwd: /projects/myapp
tags: [auth, bug-fix]
provider: claude
session_id: ses-abc123
---

# Fix auth token expiry

## Summary
Fixed the token expiry bug.

## Decisions
- Used strict comparison
\`\`\``;
      const result = parseSummaryOutput(fenced);
      expect(result).not.toBeNull();
      expect(result?.title).toBe("Fix auth token expiry");
      expect(result?.tags).toEqual(["auth", "bug-fix"]);
    });

    test("handles output wrapped in yaml code fences", () => {
      const fenced = `\`\`\`yaml
---
date: 2026-02-09
cwd: /projects/myapp
tags: [memory]
provider: claude
session_id: ses-yaml-test
---

# Yaml fenced output

## Summary
Works with yaml language tag.
\`\`\``;
      const result = parseSummaryOutput(fenced);
      expect(result).not.toBeNull();
      expect(result?.title).toBe("Yaml fenced output");
    });

    test("handles output wrapped in plain code fences", () => {
      const fenced = `\`\`\`
---
date: 2026-02-09
cwd: /projects/myapp
tags: [test]
provider: opencode
session_id: ses-xyz789
---

# Plain fenced output

## Summary
Works without language tag.
\`\`\``;
      const result = parseSummaryOutput(fenced);
      expect(result).not.toBeNull();
      expect(result?.title).toBe("Plain fenced output");
    });

    test("strips ## Learnings section from body", () => {
      const withLearnings = `---
date: "2026-02-09"
cwd: /projects/myapp
tags: [test]
provider: claude
session_id: ses-abc123
---

# Session with learnings

## Summary
Did some work.

## Decisions
- Chose option A.

## Learnings

### (correction) Use Bun.file()

This project uses Bun runtime.

### (preference) No emojis

User prefers no emojis.
`;
      const result = parseSummaryOutput(withLearnings);
      expect(result).not.toBeNull();
      expect(result?.body).toContain("## Summary");
      expect(result?.body).toContain("## Decisions");
      expect(result?.body).not.toContain("## Learnings");
      expect(result?.body).not.toContain("Use Bun.file()");
      expect(result?.body).not.toContain("No emojis");
    });

    test("strips ## Learnings but preserves ## Knowledge after it", () => {
      const withBoth = `---
date: "2026-02-09"
cwd: /projects/myapp
tags: [test]
provider: claude
session_id: ses-abc123
---

# Session with both sections

## Summary
Did some work.

## Learnings

### (correction) Use Bun.file()

This project uses Bun runtime.

## Knowledge

### Auth System

The auth layer uses JWT with rotating refresh tokens.
Topics: auth, architecture
`;
      const result = parseSummaryOutput(withBoth);
      expect(result).not.toBeNull();
      expect(result?.body).toContain("## Summary");
      expect(result?.body).not.toContain("## Learnings");
      expect(result?.body).not.toContain("Use Bun.file()");
      // Knowledge section stays in the body — compilation reads it from session files
      expect(result?.body).toContain("## Knowledge");
      expect(result?.body).toContain("Auth System");
    });

    test("strips Learnings but preserves Knowledge regardless of order", () => {
      const knowledgeFirst = `---
date: "2026-02-09"
cwd: /projects/myapp
tags: [test]
provider: claude
session_id: ses-abc123
---

# Session with reversed order

## Summary
Did some work.

## Decisions
- Chose option A.

## Knowledge

### Deploy Pipeline

Docker to ECS with blue-green.
Topics: deployment

## Learnings

### (pattern) Use atomic writes

Always use tmp + rename.
`;
      const result = parseSummaryOutput(knowledgeFirst);
      expect(result).not.toBeNull();
      expect(result?.body).toContain("## Summary");
      expect(result?.body).toContain("## Decisions");
      expect(result?.body).toContain("## Knowledge");
      expect(result?.body).toContain("Deploy Pipeline");
      expect(result?.body).not.toContain("## Learnings");
      expect(result?.body).not.toContain("Use atomic writes");
    });

    test("handles LLM using ```yaml code fence instead of --- frontmatter", () => {
      const codeFenceFrontmatter = `\`\`\`yaml
date: 2026-02-09
cwd: /projects/myapp
tags: [drafts, schema]
provider: opencode
session_id: ses-abc123
\`\`\`

# Drafts Feature Implementation Plan

## Summary
Created a drafts specification.

## Decisions
- Used autoincrement id column
`;
      const result = parseSummaryOutput(codeFenceFrontmatter);
      expect(result).not.toBeNull();
      expect(result?.metadata.date).toBe("2026-02-09");
      expect(result?.metadata.cwd).toBe("/projects/myapp");
      expect(result?.metadata.provider).toBe("opencode");
      expect(result?.tags).toEqual(["drafts", "schema"]);
      expect(result?.title).toBe("Drafts Feature Implementation Plan");
      expect(result?.body).toContain("## Summary");
    });

    test("handles double-wrapped output (outer markdown + inner yaml fence)", () => {
      const doubleWrapped = `\`\`\`markdown
\`\`\`yaml
date: 2026-02-09
cwd: /projects/myapp
tags: [auth]
provider: claude
session_id: ses-abc123
\`\`\`

# Fix auth flow

## Summary
Fixed the auth flow.
\`\`\``;
      const result = parseSummaryOutput(doubleWrapped);
      expect(result).not.toBeNull();
      expect(result?.title).toBe("Fix auth flow");
      expect(result?.metadata.provider).toBe("claude");
    });

    test("handles ```yaml with single --- delimiter (no opening ---)", () => {
      const singleDash = `\`\`\`yaml
date: 2026-02-12
cwd: /projects/myapp
tags: [review, architecture]
provider: opencode
session_id: ses-xyz789
---

# Pattern Alignment Review

## Summary
Conducted pattern analysis.

## Decisions
- Used autoincrement id
`;
      const result = parseSummaryOutput(singleDash);
      expect(result).not.toBeNull();
      expect(result?.metadata.date).toBe("2026-02-12");
      expect(result?.title).toBe("Pattern Alignment Review");
      expect(result?.body).toContain("## Summary");
    });

    test("handles SHAKA-wrapped output with embedded frontmatter", () => {
      const shakaWrapped = `🤖 SHAKA ═══════════════════════════════════
   Task: Extract session info

━━━ 👁️ OBSERVE ━━━ 1/7
Some observation text.

━━━ 🔨 BUILD ━━━ 4/7

---
date: 2026-02-10
cwd: /projects/myapp
tags: [inference, agent]
provider: opencode
session_id: ses-build123
---

# Fix Spurious File Creation

## Summary
Fixed spurious file creation issue.

## Decisions
- Used custom agent approach

━━━ ✅ VERIFY ━━━ 6/7
All good.`;
      const result = parseSummaryOutput(shakaWrapped);
      expect(result).not.toBeNull();
      expect(result?.metadata.date).toBe("2026-02-10");
      expect(result?.title).toBe("Fix Spurious File Creation");
      expect(result?.body).toContain("## Summary");
      expect(result?.body).toContain("## Decisions");
      // SHAKA wrapper sections after the summary should be stripped or included
      // The body captures everything after the title within the frontmatter block
    });

    test("preserves any non-empty provider string", () => {
      const nonStandardProvider = `---
date: 2026-02-10
cwd: /projects/myapp
tags: [test]
provider: openrouter/anthropic/claude-haiku-4.5
session_id: ses-abc123
---

# Session with custom provider

## Summary
Works with non-standard provider string.
`;
      const result = parseSummaryOutput(nonStandardProvider);
      expect(result).not.toBeNull();
      // Provider string is preserved as-is — session-end.ts overrides with
      // the real provider from hook input anyway (line 289: { ...parsed, metadata })
      expect(result?.metadata.provider).toBe("openrouter/anthropic/claude-haiku-4.5");
      expect(result?.title).toBe("Session with custom provider");
    });

    test("parses codex provider in frontmatter", () => {
      const codexOutput = `---
date: 2026-04-12
cwd: /projects/myapp
tags: [codex, test]
provider: codex
session_id: ses-codex-001
---

# Codex session summary

## Summary
Session ran on Codex provider.
`;
      const result = parseSummaryOutput(codexOutput);
      expect(result).not.toBeNull();
      expect(result?.metadata.provider).toBe("codex");
      expect(result?.metadata.sessionId).toBe("ses-codex-001");
    });

    test("returns null when title heading is missing", () => {
      const noTitle = `---
date: "2026-02-09"
cwd: /projects/myapp
tags: [test]
provider: claude
session_id: ses-abc123
---

Just body text without a heading.
`;
      expect(parseSummaryOutput(noTitle)).toBeNull();
    });
  });

  describe("parseExtractedKnowledge", () => {
    const metadata = { date: "2026-04-15", cwd: "/projects/myapp", sessionHash: "abc12345" };

    test("extracts fragments from a well-formed Knowledge section", () => {
      const raw = `## Summary
Some summary text.

## Knowledge

### Auth Middleware Architecture

The auth layer uses JWT with rotating refresh tokens. Session state is stateless
on the server side — all state lives in the token.
Topics: auth, architecture, scaling

### Why FTS5 Over Vector Search

FTS5 was chosen for memory search because it's deterministic.
Topics: search, architecture-decisions
`;
      const fragments = parseExtractedKnowledge(raw, metadata);
      expect(fragments).toHaveLength(2);
      expect(fragments[0]?.title).toBe("Auth Middleware Architecture");
      expect(fragments[0]?.body).toContain("JWT with rotating refresh tokens");
      expect(fragments[0]?.topics).toEqual(["auth", "architecture", "scaling"]);
      expect(fragments[0]?.sourceSession).toBe("abc12345");
      expect(fragments[1]?.title).toBe("Why FTS5 Over Vector Search");
      expect(fragments[1]?.topics).toEqual(["search", "architecture-decisions"]);
    });

    test("reads the Knowledge section, not one quoted in a fenced example", () => {
      const raw = [
        "## Summary",
        "Explained the format.",
        "",
        "## Example",
        "```markdown",
        "## Knowledge",
        "### Quoted Fragment",
        "Only an example.",
        "```",
        "",
        "## Knowledge",
        "",
        "### Real Fragment",
        "What the session learned.",
        "Topics: format",
      ].join("\n");

      expect(parseExtractedKnowledge(raw, metadata).map((fragment) => fragment.title)).toEqual([
        "Real Fragment",
      ]);
    });

    test("keeps a fenced example inside its fragment", () => {
      const raw = [
        "## Knowledge",
        "",
        "### Fragment Format",
        "A fragment looks like this:",
        "```markdown",
        "### Sample",
        "Topics: quoted",
        "```",
        "Topics: format",
      ].join("\n");

      expect(parseExtractedKnowledge(raw, metadata)).toEqual([
        {
          title: "Fragment Format",
          body: "A fragment looks like this:\n```markdown\n### Sample\nTopics: quoted\n```",
          topics: ["format"],
          sourceSession: "abc12345",
        },
      ]);
    });

    test("returns empty array when no Knowledge section exists", () => {
      const raw = "## Summary\nSome summary.\n\n## Learnings\n\n### (fact) Something\n\nA fact.";
      expect(parseExtractedKnowledge(raw, metadata)).toEqual([]);
    });

    test("returns empty array when Knowledge section is empty", () => {
      const raw = "## Summary\nSome summary.\n\n## Knowledge\n";
      expect(parseExtractedKnowledge(raw, metadata)).toEqual([]);
    });

    test("handles fragment without Topics line", () => {
      const raw = `## Knowledge

### Orphan Fragment

This fragment has no topics line.
`;
      const fragments = parseExtractedKnowledge(raw, metadata);
      expect(fragments).toHaveLength(1);
      expect(fragments[0]?.title).toBe("Orphan Fragment");
      expect(fragments[0]?.topics).toEqual([]);
      expect(fragments[0]?.body).toContain("no topics line");
    });

    test("stops at the next ## heading after Knowledge", () => {
      const raw = `## Knowledge

### Something Useful

Useful content.
Topics: useful

## Learnings

### (correction) Not a knowledge fragment

This should not be parsed as knowledge.
`;
      const fragments = parseExtractedKnowledge(raw, metadata);
      expect(fragments).toHaveLength(1);
      expect(fragments[0]?.title).toBe("Something Useful");
    });

    test("normalizes topic tags to lowercase and trimmed", () => {
      const raw = `## Knowledge

### Mixed Case Tags

Content here.
Topics: Auth, ARCHITECTURE, Scaling
`;
      const fragments = parseExtractedKnowledge(raw, metadata);
      expect(fragments[0]?.topics).toEqual(["auth", "architecture", "scaling"]);
    });
  });
});
