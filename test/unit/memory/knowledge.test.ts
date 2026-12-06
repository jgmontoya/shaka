import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  appendToLog,
  bootstrapKnowledge,
  buildCreatePrompt,
  buildMergePrompt,
  compileKnowledge,
  extractFragmentsFromSummary,
  findUnprocessedSessions,
  groupFragmentsByTopic,
  listKnowledgeTopics,
  readExistingTopicTitles,
  readManifest,
  rebuildIndex,
  resolveKnowledgeProjectDir,
  writeManifest,
} from "../../../src/memory/knowledge";
import type { KnowledgeFragment } from "../../../src/memory/summarize";

describe("Knowledge", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "shaka-knowledge-test-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe("readExistingTopicTitles", () => {
    test("returns empty array when knowledge directory does not exist", async () => {
      const titles = await readExistingTopicTitles(join(tmpDir, "nonexistent"));
      expect(titles).toEqual([]);
    });

    test("returns topic slugs from .md files, excluding _index.md and log.md", async () => {
      const knowledgeDir = join(tmpDir, "knowledge");
      await mkdir(knowledgeDir, { recursive: true });
      await Bun.write(join(knowledgeDir, "auth-system.md"), "# Auth System\n");
      await Bun.write(join(knowledgeDir, "deployment-pipeline.md"), "# Deployment\n");
      await Bun.write(join(knowledgeDir, "_index.md"), "# Index\n");
      await Bun.write(join(knowledgeDir, "log.md"), "# Log\n");

      const titles = await readExistingTopicTitles(knowledgeDir);
      expect(titles.sort()).toEqual(["auth-system", "deployment-pipeline"]);
    });

    test("returns empty array for empty directory", async () => {
      const knowledgeDir = join(tmpDir, "empty-knowledge");
      await mkdir(knowledgeDir, { recursive: true });
      const titles = await readExistingTopicTitles(knowledgeDir);
      expect(titles).toEqual([]);
    });

    test("ignores non-.md files like .manifest.json", async () => {
      const knowledgeDir = join(tmpDir, "knowledge-mixed");
      await mkdir(knowledgeDir, { recursive: true });
      await Bun.write(join(knowledgeDir, "auth-system.md"), "# Auth\n");
      await Bun.write(join(knowledgeDir, ".manifest.json"), "{}");
      await Bun.write(join(knowledgeDir, ".lock"), "");

      const titles = await readExistingTopicTitles(knowledgeDir);
      expect(titles).toEqual(["auth-system"]);
    });

    test("omits noncanonical topic filenames while retaining canonical titles", async () => {
      const knowledgeDir = join(tmpDir, "knowledge-noncanonical-title");
      await mkdir(knowledgeDir, { recursive: true });
      await Bun.write(join(knowledgeDir, "auth-system.md"), "# Auth\n");
      await Bun.write(join(knowledgeDir, "`search`.md"), "# Search\n");

      expect(await readExistingTopicTitles(knowledgeDir)).toEqual(["auth-system"]);
    });

    test("omits canonical-named entries that are not regular files", async () => {
      const knowledgeDir = join(tmpDir, "knowledge-non-file-title");
      await mkdir(join(knowledgeDir, "auth-system.md"), { recursive: true });

      expect(await readExistingTopicTitles(knowledgeDir)).toEqual([]);
    });
  });

  describe("readManifest", () => {
    test("returns empty manifest when file does not exist", async () => {
      const manifest = await readManifest(join(tmpDir, "nonexistent"));
      expect(manifest).toEqual({ compiledSources: {}, lastCompilation: "" });
    });

    test("reads manifest from .manifest.json", async () => {
      const knowledgeDir = join(tmpDir, "knowledge");
      await mkdir(knowledgeDir, { recursive: true });
      await Bun.write(
        join(knowledgeDir, ".manifest.json"),
        JSON.stringify({
          compiledSources: { "2026-04-01-abc12345": "sha256hash1" },
          lastCompilation: "2026-04-06T15:30:00Z",
        }),
      );

      const manifest = await readManifest(knowledgeDir);
      expect(manifest.compiledSources).toEqual({ "2026-04-01-abc12345": "sha256hash1" });
      expect(manifest.lastCompilation).toBe("2026-04-06T15:30:00Z");
    });
  });

  describe("findUnprocessedSessions", () => {
    test("all sessions are unprocessed when manifest is empty", () => {
      const manifest = { compiledSources: {}, lastCompilation: "" };
      const sessions = [
        { filename: "2026-04-01-abc12345.md", contentHash: "hash1", content: "" },
        { filename: "2026-04-02-def67890.md", contentHash: "hash2", content: "" },
        { filename: "2026-04-03-ghi11111.md", contentHash: "hash3", content: "" },
      ];
      const unprocessed = findUnprocessedSessions(manifest, sessions);
      expect(unprocessed).toHaveLength(3);
    });

    test("returns only sessions not in manifest", () => {
      const manifest = {
        compiledSources: {
          "2026-04-01-abc12345.md": "hash1",
          "2026-04-02-def67890.md": "hash2",
        },
        lastCompilation: "2026-04-02T00:00:00Z",
      };
      const sessions = [
        { filename: "2026-04-01-abc12345.md", contentHash: "hash1", content: "" },
        { filename: "2026-04-02-def67890.md", contentHash: "hash2", content: "" },
        { filename: "2026-04-03-ghi11111.md", contentHash: "hash3", content: "" },
      ];
      const unprocessed = findUnprocessedSessions(manifest, sessions);
      expect(unprocessed).toHaveLength(1);
      expect(unprocessed[0]?.filename).toBe("2026-04-03-ghi11111.md");
    });

    test("returns sessions with changed content hash", () => {
      const manifest = {
        compiledSources: {
          "2026-04-01-abc12345.md": "old-hash",
        },
        lastCompilation: "2026-04-01T00:00:00Z",
      };
      const sessions = [
        { filename: "2026-04-01-abc12345.md", contentHash: "new-hash", content: "" },
      ];
      const unprocessed = findUnprocessedSessions(manifest, sessions);
      expect(unprocessed).toHaveLength(1);
      expect(unprocessed[0]?.contentHash).toBe("new-hash");
    });
  });

  describe("extractFragmentsFromSummary", () => {
    test("extracts fragments from session summary content with Knowledge section", () => {
      const content = `---
date: "2026-04-01"
cwd: /projects/myapp
tags: [auth]
provider: claude
session_id: ses-abc123
---

# Auth Session

## Summary
Worked on auth.

## Knowledge

### Auth Middleware Architecture

The auth layer uses JWT with rotating refresh tokens.
Topics: auth, architecture

### Why FTS5 Over Vector Search

FTS5 was chosen for deterministic search.
Topics: search, architecture-decisions
`;
      const fragments = extractFragmentsFromSummary(content, "2026-04-01-abc12345.md");
      expect(fragments).toHaveLength(2);
      expect(fragments[0]?.title).toBe("Auth Middleware Architecture");
      expect(fragments[0]?.topics).toEqual(["auth", "architecture"]);
      expect(fragments[0]?.sourceSession).toBe("2026-04-01-abc12345");
      expect(fragments[1]?.title).toBe("Why FTS5 Over Vector Search");
    });

    test("returns empty array when no Knowledge section exists", () => {
      const content = `---
date: "2026-04-01"
cwd: /projects/myapp
tags: [test]
provider: claude
session_id: ses-xyz789
---

# Simple Session

## Summary
Just a simple session.

## Learnings

### (fact) Something

A fact.
`;
      const fragments = extractFragmentsFromSummary(content, "2026-04-01-xyz78901.md");
      expect(fragments).toEqual([]);
    });
  });

  describe("groupFragmentsByTopic", () => {
    const makeFragment = (
      title: string,
      topics: string[],
      sourceSession = "ses-001",
    ): KnowledgeFragment => ({
      title,
      body: `Body of ${title}`,
      topics,
      sourceSession,
    });

    test("assigns fragment to existing topic when tag matches slug", () => {
      const fragments = [makeFragment("JWT Setup", ["auth-system", "jwt"])];
      const existingSlugs = ["auth-system", "deployment-pipeline"];
      const groups = groupFragmentsByTopic(fragments, existingSlugs);

      expect(groups.size).toBe(1);
      expect(groups.has("auth-system")).toBe(true);
      expect(groups.get("auth-system")).toHaveLength(1);
    });

    test("creates new group from shared tags when no existing topic matches", () => {
      const fragments = [
        makeFragment("FTS5 Performance", ["search", "performance"]),
        makeFragment("Search Index Design", ["search", "architecture"]),
      ];
      const groups = groupFragmentsByTopic(fragments, []);

      // Both fragments share "search" tag - should be grouped under "search"
      expect(groups.has("search")).toBe(true);
      const searchGroup = groups.get("search");
      expect(searchGroup).toHaveLength(2);
    });

    test("fragment with multiple matching existing topics goes to its first matching tag", () => {
      // "scaling" is last alphabetically and last in the slug list — only the
      // fragment's own tag order can select it
      const fragments = [makeFragment("Auth Scaling", ["scaling", "auth-system", "architecture"])];
      const existingSlugs = ["architecture", "auth-system", "scaling"];
      const groups = groupFragmentsByTopic(fragments, existingSlugs);

      expect(groups.size).toBe(1);
      expect(groups.get("scaling")).toHaveLength(1);
    });

    test("fragments with no tags are skipped", () => {
      const fragments = [makeFragment("Orphan", [])];
      const groups = groupFragmentsByTopic(fragments, []);
      expect(groups.size).toBe(0);
    });

    test("normalizes tags: lowercase, trim, hyphens for spaces", () => {
      const fragments = [makeFragment("Mixed Case", ["Ａｕｔｈ   System", " SCALING "])];
      const existingSlugs = ["auth-system"];
      const groups = groupFragmentsByTopic(fragments, existingSlugs);

      expect(groups.has("auth-system")).toBe(true);
    });

    test("rejects Windows reserved topic names", () => {
      const fragments = [makeFragment("Console", ["CON"], "session-reserved")];

      expect(() => groupFragmentsByTopic(fragments, [])).toThrow(
        'Invalid topic tag "CON" in session-reserved.',
      );
    });

    test("rejects topic names too long for temporary filename suffixes", () => {
      const overlong = "a".repeat(201);
      const fragments = [makeFragment("Long Topic", [overlong], "session-overlong")];

      expect(() => groupFragmentsByTopic(fragments, [])).toThrow(
        `Invalid topic tag ${JSON.stringify(overlong)} in session-overlong.`,
      );
    });

    test("rejects noncanonical existing topic slugs", () => {
      const fragments = [makeFragment("Auth", ["auth"])];

      expect(() => groupFragmentsByTopic(fragments, ["../auth"])).toThrow(
        'Noncanonical existing topic slug: "../auth".',
      );
    });
  });

  describe("buildCreatePrompt", () => {
    test("includes fragment content and source sessions", () => {
      const fragments: KnowledgeFragment[] = [
        {
          title: "Auth Middleware",
          body: "The auth layer uses JWT with rotating refresh tokens.",
          topics: ["auth", "architecture"],
          sourceSession: "2026-04-01-abc12345",
        },
        {
          title: "Token Rotation",
          body: "Refresh tokens rotate every 7 days.",
          topics: ["auth"],
          sourceSession: "2026-04-03-def67890",
        },
      ];

      const prompt = buildCreatePrompt(fragments);
      expect(prompt).toContain("Auth Middleware");
      expect(prompt).toContain("JWT with rotating refresh tokens");
      expect(prompt).toContain("2026-04-01-abc12345");
      expect(prompt).toContain("Token Rotation");
      expect(prompt).toContain("2026-04-03-def67890");
      // Should include structural instructions
      expect(prompt).toContain("## Overview");
      expect(prompt).toContain("## Key Decisions");
      expect(prompt).toContain("confidence");
    });
  });

  describe("buildMergePrompt", () => {
    test("includes existing page content and new fragments", () => {
      const existingPage = `---
title: Auth System
created: 2026-04-01
updated: 2026-04-01
confidence: medium
sources:
  - 2026-04-01-abc12345
summary: "JWT auth with rotating refresh tokens"
---

## Overview

The auth layer uses JWT.

## Key Decisions

- Uses stateless JWT (source: 2026-04-01-abc12345)
`;
      const fragments: KnowledgeFragment[] = [
        {
          title: "Token Rotation Policy",
          body: "Refresh tokens rotate every 7 days for compliance.",
          topics: ["auth"],
          sourceSession: "2026-04-03-def67890",
        },
      ];

      const prompt = buildMergePrompt(existingPage, fragments);
      expect(prompt).toContain("Auth System");
      expect(prompt).toContain("JWT auth with rotating refresh tokens");
      expect(prompt).toContain("Token Rotation Policy");
      expect(prompt).toContain("2026-04-03-def67890");
      expect(prompt).toContain("3500"); // soft size limit
    });
  });

  describe("rebuildIndex", () => {
    test("builds index from topic page frontmatter", async () => {
      const knowledgeDir = join(tmpDir, "knowledge-idx");
      await mkdir(knowledgeDir, { recursive: true });

      const authPage = `---
title: Auth System
created: 2026-04-01
updated: 2026-04-15
confidence: high
sources:
  - 2026-04-01-abc12345
  - 2026-04-15-def67890
summary: "JWT + rotating refresh tokens, stateless"
---

## Overview

The auth layer uses JWT.

## Key Decisions

- Uses stateless JWT (source: 2026-04-01-abc12345)
`;
      const searchPage = `---
title: Search Architecture
created: 2026-04-08
updated: 2026-04-08
confidence: medium
sources:
  - 2026-04-08-ghi11111
summary: "FTS5, local-only, deterministic"
---

## Overview

FTS5-based search.

## Key Decisions

- Chose FTS5 over vectors (source: 2026-04-08-ghi11111)
`;
      await Bun.write(join(knowledgeDir, "auth-system.md"), authPage);
      await Bun.write(join(knowledgeDir, "search-architecture.md"), searchPage);

      await rebuildIndex(knowledgeDir);

      const indexContent = await Bun.file(join(knowledgeDir, "_index.md")).text();
      expect(indexContent).toContain("# Knowledge Index");
      expect(indexContent).toContain("Auth System");
      expect(indexContent).toContain("high");
      expect(indexContent).toContain("2026-04-15");
      expect(indexContent).toContain("Search Architecture");
      expect(indexContent).toContain("medium");
      expect(indexContent).toContain("FTS5, local-only, deterministic");
    });

    test("writes minimal index for empty directory", async () => {
      const knowledgeDir = join(tmpDir, "knowledge-empty-idx");
      await mkdir(knowledgeDir, { recursive: true });

      await rebuildIndex(knowledgeDir);

      const indexContent = await Bun.file(join(knowledgeDir, "_index.md")).text();
      expect(indexContent).toContain("# Knowledge Index");
      // Table header should still be present
      expect(indexContent).toContain("Topic");
      expect(indexContent).toContain("Confidence");
    });

    test("omits pages that do not match the compiled topic schema", async () => {
      const knowledgeDir = join(tmpDir, "knowledge-invalid-schema-index");
      await mkdir(knowledgeDir, { recursive: true });
      await Bun.write(
        join(knowledgeDir, "invalid-topic.md"),
        `---
title: Invalid Topic
updated: 2026-04-15
confidence: high
summary: Missing created date and sources
---

## Overview

This is not a valid compiled topic.
`,
      );

      await rebuildIndex(knowledgeDir);

      const indexContent = await Bun.file(join(knowledgeDir, "_index.md")).text();
      expect(indexContent).not.toContain("Invalid Topic");
    });

    test("rejects noncanonical topic filenames instead of silently omitting them", async () => {
      const knowledgeDir = join(tmpDir, "knowledge-invalid-filename-index");
      await mkdir(knowledgeDir, { recursive: true });
      await Bun.write(join(knowledgeDir, "`auth`.md"), "# Invalid filename");

      await expect(rebuildIndex(knowledgeDir)).rejects.toThrow(
        'Noncanonical topic filename: "`auth`.md".',
      );
      expect(await Bun.file(join(knowledgeDir, "_index.md")).exists()).toBe(false);
    });
  });

  describe("appendToLog", () => {
    test("creates log file with header on first append", async () => {
      const knowledgeDir = join(tmpDir, "knowledge-log");
      await mkdir(knowledgeDir, { recursive: true });

      await appendToLog(knowledgeDir, {
        sessionCount: 2,
        topicsCreated: ["auth-system"],
        topicsUpdated: ["deployment-pipeline"],
      });

      const log = await Bun.file(join(knowledgeDir, "log.md")).text();
      expect(log).toContain("# Knowledge Compilation Log");
      expect(log).toContain("2 sessions");
      expect(log).toContain("auth-system");
      expect(log).toContain("deployment-pipeline");
    });

    test("appends to existing log file", async () => {
      const knowledgeDir = join(tmpDir, "knowledge-log2");
      await mkdir(knowledgeDir, { recursive: true });

      await appendToLog(knowledgeDir, {
        sessionCount: 1,
        topicsCreated: ["auth-system"],
        topicsUpdated: [],
      });

      await appendToLog(knowledgeDir, {
        sessionCount: 3,
        topicsCreated: [],
        topicsUpdated: ["auth-system", "search"],
      });

      const log = await Bun.file(join(knowledgeDir, "log.md")).text();
      expect(log).toContain("1 session");
      expect(log).toContain("3 sessions");
    });
  });

  describe("writeManifest", () => {
    test("writes manifest atomically", async () => {
      const knowledgeDir = join(tmpDir, "knowledge-manifest-write");
      await mkdir(knowledgeDir, { recursive: true });

      const manifest = {
        compiledSources: { "2026-04-01-abc12345.md": "hash1" },
        lastCompilation: "2026-04-06T15:30:00Z",
      };
      await writeManifest(knowledgeDir, manifest);

      const read = await readManifest(knowledgeDir);
      expect(read.compiledSources).toEqual({ "2026-04-01-abc12345.md": "hash1" });
      expect(read.lastCompilation).toBe("2026-04-06T15:30:00Z");
    });
  });

  describe("compileKnowledge", () => {
    const authSession = "2026-04-02-new12345.md";
    const authKnowledge = `## Knowledge

### Auth Design

Use signed tokens.
Topics: auth`;
    const validAuthTopic = `---
title: Auth
created: 2026-04-02
updated: 2026-04-02
confidence: low
sources:
  - 2026-04-02-new12345
summary: Signed token authentication
---

## Overview

Auth uses signed tokens.

## Key Decisions

- Use signed tokens (source: 2026-04-02-new12345)
`;

    /**
     * Helper: create a session summary file with a Knowledge section.
     */
    async function createSessionSummary(
      sessionsDir: string,
      filename: string,
      knowledgeContent: string,
    ): Promise<void> {
      const parts = filename.replace(".md", "").split("-");
      const date = parts.slice(0, 3).join("-");
      const content = `---
date: "${date}"
cwd: /projects/myapp
tags: [test]
provider: claude
session_id: ses-${parts[3] ?? "test"}
---

# Test Session ${filename}

## Summary
Test session summary.

${knowledgeContent}
`;
      await Bun.write(join(sessionsDir, filename), content);
    }

    async function createAuthCompilationFixture(name: string): Promise<{
      memoryDir: string;
      knowledgeDir: string;
    }> {
      const memoryDir = join(tmpDir, name);
      const sessionsDir = join(memoryDir, "sessions");
      await mkdir(sessionsDir, { recursive: true });
      await createSessionSummary(sessionsDir, authSession, authKnowledge);
      return {
        memoryDir,
        knowledgeDir: join(memoryDir, "knowledge", "-projects-myapp"),
      };
    }

    test("rejects invalid merge output without replacing the existing topic or manifest", async () => {
      const memoryDir = join(tmpDir, "memory-invalid-merge");
      const sessionsDir = join(memoryDir, "sessions");
      const knowledgeDir = join(memoryDir, "knowledge", "-projects-myapp");
      const topicPath = join(knowledgeDir, "auth.md");
      const existingTopic = `---
title: Auth
created: 2026-04-01
updated: 2026-04-01
confidence: low
sources:
  - 2026-04-01-original
summary: Existing auth decision
---

## Overview

Auth uses signed tokens.

## Key Decisions

- Keep tokens signed (source: 2026-04-01-original)
`;
      const existingManifest = {
        compiledSources: { "2026-04-01-original.md": "original-hash" },
        lastCompilation: "2026-04-01T12:00:00.000Z",
      };
      await mkdir(sessionsDir, { recursive: true });
      await mkdir(knowledgeDir, { recursive: true });
      await Bun.write(
        join(knowledgeDir, ".project.json"),
        JSON.stringify({ cwd: "/projects/myapp" }),
      );
      await Bun.write(topicPath, existingTopic);
      await writeManifest(knowledgeDir, existingManifest);
      await createSessionSummary(
        sessionsDir,
        "2026-04-02-new12345.md",
        `## Knowledge

### Auth Update

Rotate signing keys.
Topics: auth`,
      );

      await expect(
        compileKnowledge(
          memoryDir,
          "/projects/myapp",
          async () => "I cannot merge this page safely.",
        ),
      ).rejects.toThrow(/invalid compiled topic/i);

      expect(await Bun.file(topicPath).text()).toBe(existingTopic);
      expect(await readManifest(knowledgeDir)).toEqual(existingManifest);
      expect(await Bun.file(join(knowledgeDir, "_index.md")).exists()).toBe(false);
      expect(await Bun.file(join(knowledgeDir, "log.md")).exists()).toBe(false);
    });

    test("rejects invalid create output without creating a topic page", async () => {
      const memoryDir = join(tmpDir, "memory-invalid-create");
      const sessionsDir = join(memoryDir, "sessions");
      const knowledgeDir = join(memoryDir, "knowledge", "-projects-myapp");
      await mkdir(sessionsDir, { recursive: true });
      await createSessionSummary(
        sessionsDir,
        "2026-04-02-new12345.md",
        `## Knowledge

### Auth Design

Use signed tokens.
Topics: auth`,
      );

      await expect(
        compileKnowledge(
          memoryDir,
          "/projects/myapp",
          async () => "Analysis before an otherwise plausible topic page.",
        ),
      ).rejects.toThrow(/invalid compiled topic/i);

      expect(await Bun.file(join(knowledgeDir, "auth.md")).exists()).toBe(false);
      expect(await readManifest(knowledgeDir)).toEqual({
        compiledSources: {},
        lastCompilation: "",
      });
    });

    test("retries invalid generated output once with validation feedback", async () => {
      const { memoryDir } = await createAuthCompilationFixture("memory-corrected-create");

      const prompts: string[] = [];
      const result = await compileKnowledge(memoryDir, "/projects/myapp", async (prompt) => {
        prompts.push(prompt);
        if (prompts.length === 1) return "Analysis before the document.";
        return validAuthTopic;
      });

      expect(result.topicsCreated).toEqual(["auth"]);
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("invalid-frontmatter");
      expect(prompts[1]).toContain("Analysis before the document.");
      expect(prompts[1]).toContain("2026-04-02-new12345");
    });

    test("stops after one invalid correction without writing knowledge", async () => {
      const { memoryDir, knowledgeDir } = await createAuthCompilationFixture(
        "memory-invalid-correction",
      );

      const prompts: string[] = [];
      await expect(
        compileKnowledge(memoryDir, "/projects/myapp", async (prompt) => {
          prompts.push(prompt);
          return "Still not a compiled topic.";
        }),
      ).rejects.toThrow(/invalid compiled topic output/i);

      expect(prompts).toHaveLength(2);
      expect(await Bun.file(join(knowledgeDir, "auth.md")).exists()).toBe(false);
      expect(await Bun.file(join(knowledgeDir, "_index.md")).exists()).toBe(false);
      expect(await Bun.file(join(knowledgeDir, "log.md")).exists()).toBe(false);
      expect(await readManifest(knowledgeDir)).toEqual({
        compiledSources: {},
        lastCompilation: "",
      });
    });

    test("does not request a correction for valid generated output", async () => {
      const { memoryDir } = await createAuthCompilationFixture("memory-valid-first-output");

      const prompts: string[] = [];
      const result = await compileKnowledge(memoryDir, "/projects/myapp", async (prompt) => {
        prompts.push(prompt);
        return validAuthTopic;
      });

      expect(result.topicsCreated).toEqual(["auth"]);
      expect(prompts).toHaveLength(1);
    });

    test("does not retry when the existing topic is invalid", async () => {
      const { memoryDir, knowledgeDir } = await createAuthCompilationFixture(
        "memory-invalid-existing-topic",
      );
      await mkdir(knowledgeDir, { recursive: true });
      await Bun.write(
        join(knowledgeDir, ".project.json"),
        JSON.stringify({ cwd: "/projects/myapp" }),
      );
      await Bun.write(join(knowledgeDir, "auth.md"), "Invalid existing topic.");

      let inferenceCalls = 0;
      await expect(
        compileKnowledge(memoryDir, "/projects/myapp", async () => {
          inferenceCalls++;
          return "unused";
        }),
      ).rejects.toThrow(/invalid existing compiled topic/i);

      expect(inferenceCalls).toBe(0);
    });

    test("does not retry inference failures", async () => {
      const { memoryDir } = await createAuthCompilationFixture("memory-inference-failure");

      let inferenceCalls = 0;
      await expect(
        compileKnowledge(memoryDir, "/projects/myapp", async () => {
          inferenceCalls++;
          throw new Error("provider unavailable");
        }),
      ).rejects.toThrow("provider unavailable");

      expect(inferenceCalls).toBe(1);
    });

    test("rejects unsafe topic tags before inference or knowledge writes", async () => {
      const memoryDir = join(tmpDir, "memory-unsafe-topic-tag");
      const sessionsDir = join(memoryDir, "sessions");
      const knowledgeDir = join(memoryDir, "knowledge", "-projects-myapp");
      await mkdir(sessionsDir, { recursive: true });
      await createSessionSummary(
        sessionsDir,
        "2026-04-02-unsafe01.md",
        `## Knowledge

### Valid Topic Tag

This fragment must not be written when another tag is invalid.
Topics: auth

### Unsafe Topic Tag

This fragment must remain retryable.
Topics: \`memory-system\``,
      );

      let inferenceCalls = 0;
      await expect(
        compileKnowledge(memoryDir, "/projects/myapp", async () => {
          inferenceCalls++;
          return validAuthTopic;
        }),
      ).rejects.toThrow('Invalid topic tag "`memory-system`" in 2026-04-02-unsafe01.');

      expect(inferenceCalls).toBe(0);
      expect(await Bun.file(join(knowledgeDir, "auth.md")).exists()).toBe(false);
      expect(await Bun.file(join(knowledgeDir, "`memory-system`.md")).exists()).toBe(false);
      expect(await Bun.file(join(knowledgeDir, "_index.md")).exists()).toBe(false);
      expect(await Bun.file(join(knowledgeDir, "log.md")).exists()).toBe(false);
      expect(await readManifest(knowledgeDir)).toEqual({
        compiledSources: {},
        lastCompilation: "",
      });
    });

    test("rejects noncanonical stored topic filenames before inference or writes", async () => {
      const { memoryDir, knowledgeDir } = await createAuthCompilationFixture(
        "memory-noncanonical-topic-filename",
      );
      const invalidTopicPath = join(knowledgeDir, "`auth`.md");
      await mkdir(knowledgeDir, { recursive: true });
      await Bun.write(invalidTopicPath, validAuthTopic);

      let inferenceCalls = 0;
      await expect(
        compileKnowledge(memoryDir, "/projects/myapp", async () => {
          inferenceCalls++;
          return validAuthTopic;
        }),
      ).rejects.toThrow('Noncanonical topic filename: "`auth`.md".');

      expect(inferenceCalls).toBe(0);
      expect(await Bun.file(invalidTopicPath).text()).toBe(validAuthTopic);
      expect(await Bun.file(join(knowledgeDir, "auth.md")).exists()).toBe(false);
      expect(await Bun.file(join(knowledgeDir, "_index.md")).exists()).toBe(false);
      expect(await Bun.file(join(knowledgeDir, "log.md")).exists()).toBe(false);
      expect(await readManifest(knowledgeDir)).toEqual({
        compiledSources: {},
        lastCompilation: "",
      });
    });

    test("rejects a symlinked knowledge project before writing through it", async () => {
      const memoryDir = join(tmpDir, "memory-symlinked-project");
      const sessionsDir = join(memoryDir, "sessions");
      const knowledgeRoot = join(memoryDir, "knowledge");
      const knowledgeDir = join(knowledgeRoot, "-projects-myapp");
      const outsideDir = join(tmpDir, "outside-knowledge-project");
      await mkdir(sessionsDir, { recursive: true });
      await mkdir(knowledgeRoot, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await symlink(outsideDir, knowledgeDir, process.platform === "win32" ? "junction" : "dir");
      await createSessionSummary(sessionsDir, authSession, authKnowledge);

      let inferenceCalls = 0;
      await expect(
        compileKnowledge(memoryDir, "/projects/myapp", async () => {
          inferenceCalls++;
          return validAuthTopic;
        }),
      ).rejects.toThrow("Knowledge project directory must not be a symbolic link");

      expect(inferenceCalls).toBe(0);
      expect(await readdir(outsideDir)).toEqual([]);
    });

    test("rejects stored topic paths that are not regular files", async () => {
      const { memoryDir, knowledgeDir } = await createAuthCompilationFixture(
        "memory-non-file-topic-entry",
      );
      await mkdir(join(knowledgeDir, "auth.md"), { recursive: true });

      let inferenceCalls = 0;
      await expect(
        compileKnowledge(memoryDir, "/projects/myapp", async () => {
          inferenceCalls++;
          return validAuthTopic;
        }),
      ).rejects.toThrow("Topic path is not a regular file: auth.md.");

      expect(inferenceCalls).toBe(0);
      expect(await Bun.file(join(knowledgeDir, "_index.md")).exists()).toBe(false);
      expect(await Bun.file(join(knowledgeDir, "log.md")).exists()).toBe(false);
    });

    test("serializes concurrent compilation while creating a new project directory", async () => {
      const { memoryDir, knowledgeDir } = await createAuthCompilationFixture(
        "memory-concurrent-project-creation",
      );
      let inferenceCalls = 0;
      const infer = async (): Promise<string> => {
        inferenceCalls++;
        return validAuthTopic;
      };

      const results = await Promise.all([
        compileKnowledge(memoryDir, "/projects/myapp", infer),
        compileKnowledge(memoryDir, "/projects/myapp", infer),
      ]);

      expect(inferenceCalls).toBe(1);
      expect(results.reduce((total, result) => total + result.sessionsProcessed, 0)).toBe(1);
      expect(await Bun.file(join(knowledgeDir, "auth.md")).exists()).toBe(true);
    });

    test("rejects empty topic output without advancing the manifest", async () => {
      const memoryDir = join(tmpDir, "memory-empty-create");
      const sessionsDir = join(memoryDir, "sessions");
      const knowledgeDir = join(memoryDir, "knowledge", "-projects-myapp");
      await mkdir(sessionsDir, { recursive: true });
      await createSessionSummary(
        sessionsDir,
        "2026-04-02-new12345.md",
        `## Knowledge

### Auth Design

Use signed tokens.
Topics: auth`,
      );

      await expect(compileKnowledge(memoryDir, "/projects/myapp", async () => "")).rejects.toThrow(
        /empty compiled topic/i,
      );

      expect(await Bun.file(join(knowledgeDir, "auth.md")).exists()).toBe(false);
      expect(await readManifest(knowledgeDir)).toEqual({
        compiledSources: {},
        lastCompilation: "",
      });
    });

    test("validates every generated topic before writing any page", async () => {
      const memoryDir = join(tmpDir, "memory-invalid-batch");
      const sessionsDir = join(memoryDir, "sessions");
      const knowledgeDir = join(memoryDir, "knowledge", "-projects-myapp");
      await mkdir(sessionsDir, { recursive: true });
      await createSessionSummary(
        sessionsDir,
        "2026-04-02-new12345.md",
        `## Knowledge

### Auth Design

Use signed tokens.
Topics: auth

### Search Design

Use deterministic substring matching.
Topics: search`,
      );

      await expect(
        compileKnowledge(memoryDir, "/projects/myapp", async (prompt) => {
          if (prompt.includes("Auth Design")) {
            return `---
title: Auth
created: 2026-04-02
updated: 2026-04-02
confidence: low
sources:
  - 2026-04-02-new12345
summary: Signed token authentication
---

## Overview

Auth uses signed tokens.

## Key Decisions

- Use signed tokens (source: 2026-04-02-new12345)
`;
          }
          return "The search fragment does not belong here.";
        }),
      ).rejects.toThrow(/invalid compiled topic/i);

      expect(await Bun.file(join(knowledgeDir, "auth.md")).exists()).toBe(false);
      expect(await Bun.file(join(knowledgeDir, "search.md")).exists()).toBe(false);
      expect(await Bun.file(join(knowledgeDir, "_index.md")).exists()).toBe(false);
      expect(await Bun.file(join(knowledgeDir, "log.md")).exists()).toBe(false);
      expect(await readManifest(knowledgeDir)).toEqual({
        compiledSources: {},
        lastCompilation: "",
      });
    });

    test("rejects generated topics that omit their input source", async () => {
      const memoryDir = join(tmpDir, "memory-missing-provenance");
      const sessionsDir = join(memoryDir, "sessions");
      const knowledgeDir = join(memoryDir, "knowledge", "-projects-myapp");
      await mkdir(sessionsDir, { recursive: true });
      await createSessionSummary(
        sessionsDir,
        "2026-04-02-new12345.md",
        `## Knowledge

### Auth Design

Use signed tokens.
Topics: auth`,
      );

      await expect(
        compileKnowledge(memoryDir, "/projects/myapp", async () => {
          return `---
title: Auth
created: 2026-04-02
updated: 2026-04-02
confidence: low
sources:
  - invented-source
summary: Signed token authentication
---

## Overview

Auth uses signed tokens.

## Key Decisions

- Use signed tokens (source: invented-source)
`;
        }),
      ).rejects.toThrow(/provenance/i);

      expect(await Bun.file(join(knowledgeDir, "auth.md")).exists()).toBe(false);
      expect(await readManifest(knowledgeDir)).toEqual({
        compiledSources: {},
        lastCompilation: "",
      });
    });

    test("rejects generated decisions that cite an unlisted source", async () => {
      const memoryDir = join(tmpDir, "memory-invalid-decision-source");
      const sessionsDir = join(memoryDir, "sessions");
      const knowledgeDir = join(memoryDir, "knowledge", "-projects-myapp");
      await mkdir(sessionsDir, { recursive: true });
      await createSessionSummary(
        sessionsDir,
        "2026-04-02-new12345.md",
        `## Knowledge

### Auth Design

Use signed tokens.
Topics: auth`,
      );

      await expect(
        compileKnowledge(memoryDir, "/projects/myapp", async () => {
          return `---
title: Auth
created: 2026-04-02
updated: 2026-04-02
confidence: low
sources:
  - 2026-04-02-new12345
summary: Signed token authentication
---

## Overview

Auth uses signed tokens.

## Key Decisions

- Use signed tokens (source: invented-source)
`;
        }),
      ).rejects.toThrow(/decision provenance/i);

      expect(await Bun.file(join(knowledgeDir, "auth.md")).exists()).toBe(false);
    });

    test("rejects generated decisions without a source citation", async () => {
      const memoryDir = join(tmpDir, "memory-uncited-decision");
      const sessionsDir = join(memoryDir, "sessions");
      const knowledgeDir = join(memoryDir, "knowledge", "-projects-myapp");
      await mkdir(sessionsDir, { recursive: true });
      await createSessionSummary(
        sessionsDir,
        "2026-04-02-new12345.md",
        `## Knowledge

### Auth Design

Use signed tokens.
Topics: auth`,
      );

      await expect(
        compileKnowledge(memoryDir, "/projects/myapp", async () => {
          return `---
title: Auth
created: 2026-04-02
updated: 2026-04-02
confidence: low
sources:
  - 2026-04-02-new12345
summary: Signed token authentication
---

## Overview

Auth uses signed tokens.

## Key Decisions

- Use signed tokens
`;
        }),
      ).rejects.toThrow(/decision citation/i);

      expect(await Bun.file(join(knowledgeDir, "auth.md")).exists()).toBe(false);
    });

    test("end-to-end: compiles fragments into new topic page", async () => {
      const memoryDir = join(tmpDir, "memory-e2e");
      const sessionsDir = join(memoryDir, "sessions");
      await mkdir(sessionsDir, { recursive: true });

      // Create two session summaries with knowledge fragments about "auth"
      await createSessionSummary(
        sessionsDir,
        "2026-04-01-abc12345.md",
        `## Knowledge

### Auth Middleware Design

The auth layer uses JWT with rotating refresh tokens for stateless auth.
Topics: auth, architecture`,
      );

      await createSessionSummary(
        sessionsDir,
        "2026-04-03-def67890.md",
        `## Knowledge

### Token Rotation Policy

Refresh tokens rotate every 7 days for compliance requirements.
Topics: auth`,
      );

      // Mock inferFn: returns a valid topic page when called
      const inferFn = async (_prompt: string): Promise<string> => {
        return `---
title: Auth System
created: 2026-04-01
updated: 2026-04-03
confidence: medium
sources:
  - 2026-04-01-abc12345
  - 2026-04-03-def67890
summary: "JWT auth with rotating refresh tokens, stateless design"
---

## Overview

The auth layer uses JWT with rotating refresh tokens. Session state is stateless on the server side.

## Key Decisions

- Uses stateless JWT for horizontal scaling (source: 2026-04-01-abc12345)
- Refresh tokens rotate every 7 days for compliance (source: 2026-04-03-def67890)
`;
      };

      const result = await compileKnowledge(memoryDir, "/projects/myapp", inferFn);

      // Should have compiled successfully
      expect(result.sessionsProcessed).toBe(2);
      expect(result.topicsCreated.length).toBeGreaterThanOrEqual(1);

      // Topic page should exist
      const knowledgeDir = join(memoryDir, "knowledge");
      // Read the actual directory listing to find the project knowledge dir
      // The knowledge dir should have been created under a project slug
      const projectDirs = await readdir(knowledgeDir).catch(() => []);
      expect(projectDirs.length).toBeGreaterThan(0);
      const projectDir = projectDirs[0];
      if (!projectDir) throw new Error("expected compiled project knowledge directory");

      const projectKnowledgeDir = join(knowledgeDir, projectDir);
      // Check that a topic page was written
      const topicFiles = (await readdir(projectKnowledgeDir)).filter(
        (f) => f.endsWith(".md") && f !== "_index.md" && f !== "log.md",
      );
      expect(topicFiles.length).toBeGreaterThanOrEqual(1);

      // Check manifest was updated
      const manifest = await readManifest(projectKnowledgeDir);
      expect(Object.keys(manifest.compiledSources)).toHaveLength(2);

      // Project identity makes the knowledge base discoverable from nested CWDs.
      const projectMetadata = await Bun.file(join(projectKnowledgeDir, ".project.json")).json();
      expect(projectMetadata).toEqual({ cwd: "/projects/myapp" });

      // Check index was rebuilt
      const indexContent = await Bun.file(join(projectKnowledgeDir, "_index.md")).text();
      expect(indexContent).toContain("Auth System");

      // Check log was written
      const logContent = await Bun.file(join(projectKnowledgeDir, "log.md")).text();
      expect(logContent).toContain("2 sessions");
    });

    test("keeps a topic page's own closing fence", async () => {
      const memoryDir = join(tmpDir, "memory-own-fence");
      const sessionsDir = join(memoryDir, "sessions");
      await mkdir(sessionsDir, { recursive: true });
      await createSessionSummary(
        sessionsDir,
        "2026-04-01-abc12345.md",
        "## Knowledge\n\n### Test Command\n\nThe suite runs with bun test.\nTopics: testing",
      );
      const page = [
        "---",
        "title: Testing",
        "created: 2026-04-01",
        "updated: 2026-04-01",
        "confidence: low",
        "sources:",
        "  - 2026-04-01-abc12345",
        'summary: "How the suite runs"',
        "---",
        "",
        "## Overview",
        "",
        "The suite runs with bun test.",
        "",
        "## Key Decisions",
        "",
        "- Run the suite with bun (source: 2026-04-01-abc12345)",
        "",
        "## Command",
        "",
        "```sh",
        "bun test",
        "```",
      ].join("\n");

      await compileKnowledge(memoryDir, "/projects/myapp", async () => page);

      const [projectDir = ""] = await readdir(join(memoryDir, "knowledge"));
      const topic = await Bun.file(join(memoryDir, "knowledge", projectDir, "testing.md")).text();
      expect(topic.trimEnd()).toEndWith("```sh\nbun test\n```");
    });

    test("checks the page's own decisions, not ones quoted in a fenced example", async () => {
      const memoryDir = join(tmpDir, "memory-quoted-decisions");
      const sessionsDir = join(memoryDir, "sessions");
      await mkdir(sessionsDir, { recursive: true });
      await createSessionSummary(
        sessionsDir,
        "2026-04-01-abc12345.md",
        "## Knowledge\n\n### Page Layout\n\nTopic pages list cited decisions.\nTopics: layout",
      );
      const page = [
        "---",
        "title: Layout",
        "created: 2026-04-01",
        "updated: 2026-04-01",
        "confidence: low",
        "sources:",
        "  - 2026-04-01-abc12345",
        'summary: "How topic pages are laid out"',
        "---",
        "",
        "## Overview",
        "",
        "A page lists its decisions like this:",
        "",
        "```markdown",
        "## Key Decisions",
        "- An uncited example decision",
        "```",
        "",
        "## Key Decisions",
        "",
        "- Cite every decision (source: 2026-04-01-abc12345)",
      ].join("\n");

      await compileKnowledge(memoryDir, "/projects/myapp", async () => page);

      const [projectDir = ""] = await readdir(join(memoryDir, "knowledge"));
      expect(await Bun.file(join(memoryDir, "knowledge", projectDir, "layout.md")).exists()).toBe(
        true,
      );
    });

    test("checks only the decisions, not bullets quoted inside them", async () => {
      const memoryDir = join(tmpDir, "memory-fenced-bullets");
      const sessionsDir = join(memoryDir, "sessions");
      await mkdir(sessionsDir, { recursive: true });
      await createSessionSummary(
        sessionsDir,
        "2026-04-01-abc12345.md",
        "## Knowledge\n\n### Citations\n\nEvery decision cites its session.\nTopics: citations",
      );
      const page = [
        "---",
        "title: Citations",
        "created: 2026-04-01",
        "updated: 2026-04-01",
        "confidence: low",
        "sources:",
        "  - 2026-04-01-abc12345",
        'summary: "Decisions cite their sessions"',
        "---",
        "",
        "## Overview",
        "",
        "Every decision cites its session.",
        "",
        "## Key Decisions",
        "",
        "- Cite every decision (source: 2026-04-01-abc12345)",
        "",
        "```markdown",
        "- An uncited example",
        "```",
      ].join("\n");

      await compileKnowledge(memoryDir, "/projects/myapp", async () => page);

      const [projectDir = ""] = await readdir(join(memoryDir, "knowledge"));
      expect(
        await Bun.file(join(memoryDir, "knowledge", projectDir, "citations.md")).exists(),
      ).toBe(true);
    });

    test("skips compilation when no unprocessed sessions", async () => {
      const memoryDir = join(tmpDir, "memory-skip");
      const sessionsDir = join(memoryDir, "sessions");
      await mkdir(sessionsDir, { recursive: true });

      await createSessionSummary(
        sessionsDir,
        "2026-04-01-abc12345.md",
        `## Knowledge

### Auth Design

Auth uses JWT.
Topics: auth`,
      );

      // First compilation
      const inferFn = async (_prompt: string): Promise<string> => {
        return `---
title: Auth
created: 2026-04-01
updated: 2026-04-01
confidence: low
sources:
  - 2026-04-01-abc12345
summary: "JWT auth"
---

## Overview

Auth uses JWT.

## Key Decisions

- Uses JWT (source: 2026-04-01-abc12345)
`;
      };

      await compileKnowledge(memoryDir, "/projects/myapp", inferFn);

      // Second compilation with same sessions — should skip
      let inferCalled = false;
      const noopInfer = async (_prompt: string): Promise<string> => {
        inferCalled = true;
        return "";
      };

      const result = await compileKnowledge(memoryDir, "/projects/myapp", noopInfer);
      expect(result.sessionsProcessed).toBe(0);
      expect(inferCalled).toBe(false);
    });

    test("handles sessions with no Knowledge section gracefully", async () => {
      const memoryDir = join(tmpDir, "memory-no-knowledge");
      const sessionsDir = join(memoryDir, "sessions");
      await mkdir(sessionsDir, { recursive: true });

      await createSessionSummary(
        sessionsDir,
        "2026-04-01-abc12345.md",
        `## Learnings

### (fact) Some Fact

Just a learning, no knowledge.`,
      );

      const inferFn = async (_prompt: string): Promise<string> => "";

      const result = await compileKnowledge(memoryDir, "/projects/myapp", inferFn);
      // Session was processed but yielded no fragments
      expect(result.sessionsProcessed).toBe(1);
      expect(result.topicsCreated).toEqual([]);
      expect(result.topicsUpdated).toEqual([]);
    });
  });

  describe("listKnowledgeTopics", () => {
    test("lists no topics when no knowledge directory exists", async () => {
      const memoryDir = join(tmpDir, "memory-no-kb");
      await mkdir(memoryDir, { recursive: true });

      const listing = await listKnowledgeTopics(memoryDir, "/projects/myapp");
      expect(listing.topics).toEqual([]);
    });

    test("lists each topic as a link, update date and summary, newest first", async () => {
      const memoryDir = join(tmpDir, "memory-kb-index");
      const knowledgeDir = join(memoryDir, "knowledge", "-projects-myapp");
      await mkdir(knowledgeDir, { recursive: true });

      const authPage = `---
title: Auth System
created: 2026-04-01
updated: 2026-04-15
confidence: high
sources:
  - 2026-04-01-abc12345
summary: "JWT + rotating refresh tokens, stateless"
---

## Overview

The auth layer uses JWT with rotating refresh tokens.
`;

      const searchPage = `---
title: Search Architecture
created: 2026-04-08
updated: 2026-04-08
confidence: medium
sources:
  - 2026-04-08-ghi11111
summary: "FTS5, local-only, deterministic"
---

## Overview

FTS5-based search system.
`;

      await Bun.write(join(knowledgeDir, "auth-system.md"), authPage);
      await Bun.write(join(knowledgeDir, "search-architecture.md"), searchPage);
      await rebuildIndex(knowledgeDir);

      const listing = await listKnowledgeTopics(memoryDir, "/projects/myapp");

      expect(listing.indexPath).toBe(join(knowledgeDir, "_index.md"));
      expect(listing.topics).toEqual([
        `- [Auth System](${join(knowledgeDir, "auth-system.md")}) (updated 2026-04-15): JWT + rotating refresh tokens, stateless`,
        `- [Search Architecture](${join(knowledgeDir, "search-architecture.md")}) (updated 2026-04-08): FTS5, local-only, deterministic`,
      ]);
    });

    test("lists a topic whose title and summary span several lines, on one line", async () => {
      const memoryDir = join(tmpDir, "memory-kb-multiline");
      const knowledgeDir = join(memoryDir, "knowledge", "-projects-myapp");
      await mkdir(knowledgeDir, { recursive: true });
      await Bun.write(
        join(knowledgeDir, "auth-system.md"),
        `---
title: |
  Auth
  System
created: 2026-04-01
updated: 2026-04-15
confidence: high
sources:
  - 2026-04-01-abc12345
summary: |
  JWT with rotating refresh tokens.
  Stateless.
---

## Overview
`,
      );
      await rebuildIndex(knowledgeDir);

      const listing = await listKnowledgeTopics(memoryDir, "/projects/myapp");

      expect(listing.topics).toEqual([
        `- [Auth System](${join(knowledgeDir, "auth-system.md")}) (updated 2026-04-15): JWT with rotating refresh tokens. Stateless.`,
      ]);
    });

    test("resolves a project index from a nested working directory", async () => {
      const memoryDir = join(tmpDir, "memory-kb-nested");
      const knowledgeDir = join(memoryDir, "knowledge", "-projects-myapp");
      await mkdir(knowledgeDir, { recursive: true });
      await Bun.write(
        join(knowledgeDir, ".project.json"),
        JSON.stringify({ cwd: "/projects/myapp" }),
      );
      await Bun.write(
        join(knowledgeDir, "_index.md"),
        `| [Nested lookup](${join(knowledgeDir, "nested.md")}) | high | 2026-04-01 | Works. |\n`,
      );

      const listing = await listKnowledgeTopics(memoryDir, "/projects/myapp/src/features");

      expect(listing.topics).toEqual([
        `- [Nested lookup](${join(knowledgeDir, "nested.md")}) (updated 2026-04-01): Works.`,
      ]);
    });

    test("prefers an exact project over a related child project", async () => {
      const memoryDir = join(tmpDir, "memory-kb-overlap");
      const rootDir = join(memoryDir, "knowledge", "root-project");
      const childDir = join(memoryDir, "knowledge", "child-project");
      await mkdir(rootDir, { recursive: true });
      await mkdir(childDir, { recursive: true });
      await Bun.write(join(rootDir, ".project.json"), JSON.stringify({ cwd: "/projects/myapp" }));
      await Bun.write(
        join(childDir, ".project.json"),
        JSON.stringify({ cwd: "/projects/myapp/packages/api" }),
      );

      const resolved = await resolveKnowledgeProjectDir(memoryDir, "/projects/myapp");

      expect(resolved).toBe(rootDir);
    });
  });

  describe("bootstrapKnowledge", () => {
    /**
     * Helper: create a session summary file without a Knowledge section.
     */
    async function createSessionWithoutKnowledge(
      sessionsDir: string,
      filename: string,
      body = "Worked on authentication features.",
    ): Promise<void> {
      const parts = filename.replace(".md", "").split("-");
      const date = parts.slice(0, 3).join("-");
      const content = `---
date: "${date}"
cwd: /projects/myapp
tags: [auth]
provider: claude
session_id: ses-${parts[3] ?? "test"}
---

# Session: ${filename}

## Summary
${body}

## Decisions
- Chose JWT over session cookies for stateless auth.

## Problems Solved
- Fixed token expiration edge case.
`;
      await Bun.write(join(sessionsDir, filename), content);
    }

    /**
     * Helper: create a session summary file WITH a Knowledge section.
     */
    async function createSessionWithKnowledge(
      sessionsDir: string,
      filename: string,
    ): Promise<void> {
      const parts = filename.replace(".md", "").split("-");
      const date = parts.slice(0, 3).join("-");
      const content = `---
date: "${date}"
cwd: /projects/myapp
tags: [auth]
provider: claude
session_id: ses-${parts[3] ?? "test"}
---

# Session: ${filename}

## Summary
Worked on auth.

## Knowledge

### Existing Fragment

Already extracted knowledge.
Topics: auth
`;
      await Bun.write(join(sessionsDir, filename), content);
    }

    /**
     * Mock inferFn that returns bootstrap extraction format.
     * Maps session filenames to fragment output.
     */
    function makeBootstrapInferFn(
      responseMap: Record<string, string>,
    ): (prompt: string) => Promise<string> {
      return async (prompt: string): Promise<string> => {
        // Return the matching response based on which sessions are in the prompt
        for (const [filename, response] of Object.entries(responseMap)) {
          if (prompt.includes(filename)) return response;
        }
        // Default: return no-knowledge response
        return "SESSION: unknown.md\n(no knowledge)";
      };
    }

    test("bootstrap requires portable ASCII kebab-case knowledge topic tags", async () => {
      const memoryDir = join(tmpDir, "memory-bootstrap-topic-tag-contract");
      const sessionsDir = join(memoryDir, "sessions");
      await mkdir(sessionsDir, { recursive: true });
      await createSessionWithoutKnowledge(sessionsDir, "2026-04-01-abc12345.md");

      let prompt = "";
      await bootstrapKnowledge(memoryDir, "/projects/myapp", async (value) => {
        prompt = value;
        return "SESSION: 2026-04-01-abc12345.md\n(no knowledge)";
      });

      expect(prompt).toContain(
        "Topic tags must use lowercase ASCII letters and digits separated by single hyphens",
      );
    });

    test("Slice 1: bootstrap with 1 session extracts fragments and writes them back", async () => {
      const memoryDir = join(tmpDir, "memory-bootstrap-1");
      const sessionsDir = join(memoryDir, "sessions");
      await mkdir(sessionsDir, { recursive: true });

      await createSessionWithoutKnowledge(sessionsDir, "2026-04-01-abc12345.md");

      // Mock inference that returns fragments for this session
      const inferFn = async (prompt: string): Promise<string> => {
        if (prompt.includes("knowledge base editor")) {
          return `---
title: JWT Architecture
created: 2026-04-01
updated: 2026-04-01
confidence: low
sources:
  - 2026-04-01-abc12345
summary: JWT authentication architecture
---

## Overview

The system uses JWT with rotating refresh tokens.

## Key Decisions

- Use stateless JWT authentication (source: 2026-04-01-abc12345)
`;
        }
        return `SESSION: 2026-04-01-abc12345.md
### JWT Architecture Decision

The system uses JWT with rotating refresh tokens for stateless authentication. This avoids server-side session storage.
Topics: auth, architecture

SESSION: 2026-04-01-abc12345.md
(end)`;
      };

      const result = await bootstrapKnowledge(memoryDir, "/projects/myapp", inferFn);

      // Verify result stats
      expect(result.sessionsFound).toBe(1);
      expect(result.sessionsProcessed).toBe(1);
      expect(result.fragmentsExtracted).toBe(1);
      expect(result.batchesRun).toBe(1);

      // Verify the session file now has ## Knowledge appended
      const updatedContent = await Bun.file(join(sessionsDir, "2026-04-01-abc12345.md")).text();
      expect(updatedContent).toContain("## Knowledge");
      expect(updatedContent).toContain("### JWT Architecture Decision");
      expect(updatedContent).toContain("Topics: auth, architecture");
    });

    test("Slice 2: sessions with existing ## Knowledge are skipped", async () => {
      const memoryDir = join(tmpDir, "memory-bootstrap-2");
      const sessionsDir = join(memoryDir, "sessions");
      await mkdir(sessionsDir, { recursive: true });

      // One session WITHOUT knowledge - should be processed
      await createSessionWithoutKnowledge(sessionsDir, "2026-04-01-abc12345.md");

      // One session WITH knowledge - should be skipped
      await createSessionWithKnowledge(sessionsDir, "2026-04-02-def67890.md");

      let inferCallCount = 0;
      const inferFn = async (prompt: string): Promise<string> => {
        inferCallCount++;
        if (prompt.includes("knowledge base editor")) {
          return `---
title: Auth Design
created: 2026-04-01
updated: 2026-04-02
confidence: medium
sources:
  - 2026-04-01-abc12345
  - 2026-04-02-def67890
summary: Stateless JWT authentication
---

## Overview

JWT provides stateless authentication.

## Key Decisions

- Use JWT for stateless auth (source: 2026-04-01-abc12345)
`;
        }
        return `SESSION: 2026-04-01-abc12345.md
### Auth Design

JWT for stateless auth.
Topics: auth`;
      };

      const result = await bootstrapKnowledge(memoryDir, "/projects/myapp", inferFn);

      // Only 1 session found (without knowledge), 1 processed
      expect(result.sessionsFound).toBe(1);
      expect(result.sessionsProcessed).toBe(1);

      // The session WITH knowledge should not have been modified
      const withKnowledgeContent = await Bun.file(
        join(sessionsDir, "2026-04-02-def67890.md"),
      ).text();
      // Should still have exactly one ## Knowledge section (no duplication)
      const knowledgeMatches = withKnowledgeContent.match(/## Knowledge/g);
      expect(knowledgeMatches).toHaveLength(1);
      expect(withKnowledgeContent).toContain("### Existing Fragment");
    });

    test("Slice 3: batching splits sessions into correct number of batches", async () => {
      const memoryDir = join(tmpDir, "memory-bootstrap-3");
      const sessionsDir = join(memoryDir, "sessions");
      await mkdir(sessionsDir, { recursive: true });

      // Create 12 sessions without knowledge
      for (let i = 1; i <= 12; i++) {
        const hash = String(i).padStart(8, "0");
        await createSessionWithoutKnowledge(
          sessionsDir,
          `2026-04-${String(i).padStart(2, "0")}-${hash}.md`,
          `Worked on feature ${i}.`,
        );
      }

      const batchSizes: number[] = [];
      const inferFn = async (prompt: string): Promise<string> => {
        // Count SESSION N: markers in the prompt to know batch size
        const sessionMarkers = prompt.match(/SESSION \d+:/g) ?? [];
        batchSizes.push(sessionMarkers.length);

        // Return (no knowledge) for all - we're just testing batching
        return "SESSION: dummy.md\n(no knowledge)";
      };

      const result = await bootstrapKnowledge(memoryDir, "/projects/myapp", inferFn, {
        batchSize: 5,
      });

      expect(result.sessionsFound).toBe(12);
      expect(result.sessionsProcessed).toBe(12);
      expect(result.batchesRun).toBe(3);

      // Batch sizes should be 5, 5, 2
      expect(batchSizes).toEqual([5, 5, 2]);
    });

    test("Slice 4: dry-run mode counts sessions but does not process", async () => {
      const memoryDir = join(tmpDir, "memory-bootstrap-4");
      const sessionsDir = join(memoryDir, "sessions");
      await mkdir(sessionsDir, { recursive: true });

      await createSessionWithoutKnowledge(sessionsDir, "2026-04-01-abc12345.md");
      await createSessionWithoutKnowledge(sessionsDir, "2026-04-02-def67890.md");
      await createSessionWithoutKnowledge(sessionsDir, "2026-04-03-ghi11111.md");

      let inferCalled = false;
      const inferFn = async (_prompt: string): Promise<string> => {
        inferCalled = true;
        return "";
      };

      const result = await bootstrapKnowledge(memoryDir, "/projects/myapp", inferFn, {
        dryRun: true,
      });

      expect(result.sessionsFound).toBe(3);
      expect(result.sessionsProcessed).toBe(0);
      expect(result.fragmentsExtracted).toBe(0);
      expect(result.batchesRun).toBe(0);
      expect(inferCalled).toBe(false);

      // Session files should be untouched
      const content = await Bun.file(join(sessionsDir, "2026-04-01-abc12345.md")).text();
      expect(content).not.toContain("## Knowledge");
    });

    test("Slice 5: limit caps the number of sessions processed", async () => {
      const memoryDir = join(tmpDir, "memory-bootstrap-5");
      const sessionsDir = join(memoryDir, "sessions");
      await mkdir(sessionsDir, { recursive: true });

      // Create 10 sessions
      for (let i = 1; i <= 10; i++) {
        const hash = String(i).padStart(8, "0");
        await createSessionWithoutKnowledge(
          sessionsDir,
          `2026-04-${String(i).padStart(2, "0")}-${hash}.md`,
          `Worked on feature ${i}.`,
        );
      }

      const inferFn = async (_prompt: string): Promise<string> => {
        return "SESSION: dummy.md\n(no knowledge)";
      };

      const result = await bootstrapKnowledge(memoryDir, "/projects/myapp", inferFn, {
        limit: 3,
      });

      expect(result.sessionsFound).toBe(10);
      expect(result.sessionsProcessed).toBe(3);
      // 1 batch of 3 (since batchSize defaults to 5, 3 < 5)
      expect(result.batchesRun).toBe(1);
    });

    test("onProgress callback is called for each batch", async () => {
      const memoryDir = join(tmpDir, "memory-bootstrap-progress");
      const sessionsDir = join(memoryDir, "sessions");
      await mkdir(sessionsDir, { recursive: true });

      for (let i = 1; i <= 7; i++) {
        const hash = String(i).padStart(8, "0");
        await createSessionWithoutKnowledge(
          sessionsDir,
          `2026-04-${String(i).padStart(2, "0")}-${hash}.md`,
          `Worked on feature ${i}.`,
        );
      }

      const progressCalls: Array<{ batch: number; total: number; sessionCount: number }> = [];

      const inferFn = async (_prompt: string): Promise<string> => {
        return "SESSION: dummy.md\n(no knowledge)";
      };

      await bootstrapKnowledge(memoryDir, "/projects/myapp", inferFn, {
        batchSize: 3,
        onProgress: (batch, total, sessionCount) => {
          progressCalls.push({ batch, total, sessionCount });
        },
      });

      expect(progressCalls).toEqual([
        { batch: 1, total: 3, sessionCount: 3 },
        { batch: 2, total: 3, sessionCount: 3 },
        { batch: 3, total: 3, sessionCount: 1 },
      ]);
    });
  });
});
