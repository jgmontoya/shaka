/**
 * Session summarization: prompt building and output parsing.
 *
 * buildSummarizationPrompt — creates the extraction prompt for inference.
 * parseGeneratedSummary — parses a freshly generated response, with session metadata from the caller.
 * parseGeneratedLearnings — reads the learnings from that same response.
 * parseSummaryOutput — parses a stored summary, whose frontmatter carries its metadata.
 *
 * None of them performs I/O. The inference call lives in the hook (Commit 6).
 */

import { parse as parseYaml } from "yaml";
import {
  type ExtractedLearningsResult,
  buildExtractionPromptSection,
  parseExtractedLearnings,
} from "./learnings";
import {
  headingTitle,
  markdownLines,
  markdownSections,
  removeMarkdownSections,
  sectionName,
} from "./markdown-sections";
import type { TranscriptExcerpt } from "./transcript";

export interface SessionMetadata {
  readonly date: string;
  readonly cwd: string;
  readonly provider: string;
  readonly sessionId: string;
}

export interface SessionSummary {
  readonly metadata: SessionMetadata;
  readonly tags: string[];
  readonly title: string;
  readonly body: string;
}

export interface KnowledgeFragment {
  readonly title: string;
  readonly body: string;
  readonly topics: string[];
  readonly sourceSession: string;
}

/**
 * Build a prompt that asks the LLM to extract structured information
 * from a coding session transcript, including reusable learnings.
 */
export function buildSummarizationPrompt(
  excerpt: TranscriptExcerpt,
  metadata: SessionMetadata,
  existingLearningTitles: readonly string[] = [],
  existingTopicTitles: readonly string[] = [],
): string {
  const transcript = renderTranscript(excerpt);
  const learningsSection = buildExtractionPromptSection(existingLearningTitles);
  const knowledgeSection = buildKnowledgeExtractionSection(existingTopicTitles);

  return `You are analyzing a coding session transcript. Extract structured information.

<transcript>
${transcript}
</transcript>

Extract:
1. A 2-3 sentence summary of what was accomplished
2. Key technical decisions made and their rationale
3. Files created, modified, or deleted
4. Problems encountered and how they were resolved
5. Unresolved questions or next steps
6. 3-5 keyword tags for searchability
${learningsSection}
${knowledgeSection}

Format as markdown with YAML frontmatter:

---
date: ${metadata.date}
cwd: ${metadata.cwd}
tags: [tag1, tag2, tag3]
provider: ${metadata.provider}
session_id: ${metadata.sessionId}
---

# {descriptive title}

## Summary
...

## Decisions
- ...

## Files Modified
- ...

## Problems Solved
- ...

## Open Questions
- ...

## Next Steps
- ...

## Learnings

### (category) Title

Body (1-3 sentences).

Or exactly \`None.\` when there are no learnings.

## Knowledge

### Topic Title

Body (1-5 sentences describing how something works, why a decision was made, or what was discovered).
Topics: tag1, tag2`;
}

/** Render the excerpt as role-labeled turns; a gap is a note no one said. */
function renderTranscript({ entries }: TranscriptExcerpt): string {
  return entries
    .map((entry) =>
      "omitted" in entry
        ? `[${entry.omitted} messages omitted]`
        : `${entry.role}: ${entry.content}`,
    )
    .join("\n\n");
}

/**
 * Parse the LLM's summary output into a structured SessionSummary.
 *
 * Handles multiple LLM output variations:
 * - Standard: ---\nYAML\n---\nbody
 * - Code-fenced: ```yaml\nYAML\n```\nbody (single or double-wrapped)
 * - Single delimiter: ```yaml\nYAML\n---\nbody (missing opening ---)
 * - Embedded: SHAKA wrapper with ---\nYAML\n---\nbody inside
 *
 * Returns null if the output is unparseable or missing required fields.
 */
export function parseSummaryOutput(raw: string): SessionSummary | null {
  const stripped = unwrapFencedOutput(raw);
  if (!stripped) return null;

  const found = findFrontmatter(stripped);
  if (!found) return null;

  // Validate required metadata fields
  const metadata = extractMetadata(found.frontmatter);
  if (!metadata) return null;

  // Extract tags
  const tags = extractTags(found.frontmatter);

  // Extract title from first # heading
  const title = extractTitle(found.body);
  if (!title) return null;

  // Body is everything after the title line
  const body = extractBody(found.body, title);

  return { metadata, tags, title, body };
}

/**
 * Parse a summary the session-end summarizer just generated.
 *
 * The caller owns the session metadata, so unlike parseSummaryOutput this does
 * not require the model to echo it as frontmatter; frontmatter that opens the
 * reply still supplies tags. The report starts at its title or its Summary
 * heading, so a preamble is left out, and its Summary must say something. An
 * untitled report must also say something beyond its summary and tags. A
 * refusal or a learnings-only stub is rejected.
 */
export function parseGeneratedSummary(
  raw: string,
  metadata: SessionMetadata,
): SessionSummary | null {
  const generated = generatedReport(raw);
  if (!generated) return null;

  const { report, tags } = generated;
  const [opening = "", ...rest] = report.split("\n");
  const title = headingTitle(opening, 1);
  const sections = reportSections(report);
  const summary = sections.get("summary");
  if (!summary) return null;
  if (!title && ![...sections.keys()].some((name) => !SUMMARY_ONLY_SECTIONS.has(name))) {
    return null;
  }

  const body = stripExtractedSections((title ? rest.join("\n") : report).trim());
  return { metadata, tags, title: title ?? titleFromSummary(summary), body };
}

/**
 * Parse the learnings in a reply the session-end summarizer just generated,
 * reading the same report as parseGeneratedSummary.
 */
export function parseGeneratedLearnings(raw: string): ExtractedLearningsResult {
  const generated = generatedReport(raw);
  return generated ? parseExtractedLearnings(generated.report) : { status: "missing" };
}

/**
 * The report in a generated reply, from its first title or Summary heading
 * outside a code fence, and the tags of the frontmatter that opens the reply.
 */
function generatedReport(raw: string): { report: string; tags: string[] } | null {
  const content = unwrapFencedOutput(raw.replace(/\r\n/g, "\n"));
  const found = findOpeningFrontmatter(content);
  const lines = [...markdownLines(found?.body ?? content)];
  const start = lines.findIndex(({ line, fenced }) => !fenced && opensReport(line));
  if (start === -1) return null;

  const report = lines
    .slice(start)
    .map(({ line }) => line)
    .join("\n")
    .trim();
  return { report, tags: found ? extractTags(found.frontmatter) : [] };
}

/** A title, or the Summary heading. */
function opensReport(line: string): boolean {
  if (headingTitle(line, 1)) return true;
  const heading = headingTitle(line, 2);
  return heading !== undefined && sectionName(heading) === "summary";
}

/** Sections that, on their own, don't make an untitled output a report. */
const SUMMARY_ONLY_SECTIONS = new Set(["summary", "tags", "keywords"]);
const PLACEHOLDER_WORDS = new Set(["", "none", "na", "tbd", "unknown"]);
const MAX_TITLE_LENGTH = 80;

/**
 * Text of each `##` section, keyed by its name. Sections holding only a
 * placeholder are left out.
 */
function reportSections(report: string): Map<string, string> {
  const populated = new Map<string, string>();
  for (const { name, content } of markdownSections(report)) {
    const text = content.trim();
    if (name && !isPlaceholder(text)) populated.set(name, text);
  }
  return populated;
}

/** Empty, or only a stand-in such as "None.", "N/A" or "[...]". */
function isPlaceholder(text: string): boolean {
  return PLACEHOLDER_WORDS.has(text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""));
}

/** The summary's first sentence, for reports the model left untitled. */
function titleFromSummary(summary: string): string {
  const paragraph = (summary.split(/\n\s*\n/)[0] ?? "").replace(/\s+/g, " ").trim();
  const sentence = paragraph.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? paragraph;
  if (sentence.length <= MAX_TITLE_LENGTH) return sentence;
  return `${sentence.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`;
}

/**
 * Unwrap output the model fenced as a whole. Up to two opening fences are
 * removed (models may double-wrap: ```markdown then ```yaml), and the closing
 * fence only when the output was wrapped, so a report that ends with its own
 * code block keeps it.
 */
export function unwrapFencedOutput(text: string): string {
  let unwrapped = text.trim();
  let wrapped = false;
  for (let i = 0; i < 2; i++) {
    const opened = unwrapped.replace(/^```\w*\n/, "");
    if (opened === unwrapped) break;
    unwrapped = opened;
    wrapped = true;
  }
  return wrapped ? unwrapped.replace(/\n```$/, "") : unwrapped;
}

interface FrontmatterFound {
  frontmatter: Record<string, unknown>;
  body: string;
}

/**
 * Find and parse YAML frontmatter from LLM output.
 * Tries strategies in order: at-start delimiters, then embedded search.
 */
function findFrontmatter(content: string): FrontmatterFound | null {
  // Embedded: search all ---...--- pairs for valid YAML frontmatter.
  // Needed when the LLM wraps output in SHAKA algorithm format with the
  // frontmatter buried inside BUILD/EXECUTE/VERIFY sections.
  return findOpeningFrontmatter(content) ?? findEmbeddedFrontmatter(content);
}

/** Frontmatter at the very start of the content, in any of its delimiter variants. */
function findOpeningFrontmatter(content: string): FrontmatterFound | null {
  // At-start strategies: try fast regex matches first
  const atStart =
    // Standard: ---\nYAML\n---\nbody, or fenced as ```yaml\n---\nYAML\n---\n```
    // with its opening fence already stripped as if it wrapped the output
    content.match(/^---\n([\s\S]*?)\n---\n?(?:```\n)?([\s\S]*)$/) ??
    // Code-fence-as-delimiter: raw YAML ending with ``` (after outer fence strip)
    content.match(/^([a-z_]\w*:[\s\S]*?)\n```\n*([\s\S]*)$/) ??
    // Single --- delimiter: raw YAML ending with --- (opening --- replaced by ```yaml)
    content.match(/^([a-z_]\w*:[\s\S]*?)\n---\n*([\s\S]*)$/);

  if (atStart?.[1]) {
    const parsed = tryParseYaml(atStart[1]);
    if (parsed) return { frontmatter: parsed, body: atStart[2] ?? "" };
  }
  return null;
}

/**
 * Search for valid YAML frontmatter between any ---...--- pair in the content.
 * Validates each candidate by checking for required keys (date, session_id).
 */
function findEmbeddedFrontmatter(content: string): FrontmatterFound | null {
  const delimiter = "\n---\n";
  const positions: number[] = [];
  let idx = content.indexOf(delimiter);
  while (idx !== -1) {
    positions.push(idx);
    idx = content.indexOf(delimiter, idx + delimiter.length);
  }

  for (let i = 0; i < positions.length - 1; i++) {
    const start = positions[i] ?? 0;
    const end = positions[i + 1] ?? 0;
    const yamlStr = content.slice(start + delimiter.length, end);
    if (!yamlStr.includes("date:") || !yamlStr.includes("session_id:")) continue;

    const parsed = tryParseYaml(yamlStr);
    if (!parsed || !("date" in parsed) || !("session_id" in parsed)) continue;

    const body = content.slice(end + delimiter.length);
    return { frontmatter: parsed, body };
  }

  return null;
}

function tryParseYaml(str: string): Record<string, unknown> | null {
  try {
    const parsed = parseYaml(str);
    if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
  } catch {
    // Not valid YAML
  }
  return null;
}

function extractMetadata(frontmatter: Record<string, unknown>): SessionMetadata | null {
  const date = String(frontmatter.date ?? "");
  const cwd = String(frontmatter.cwd ?? "");
  const provider = String(frontmatter.provider ?? "");
  const sessionId = String(frontmatter.session_id ?? "");

  if (!date || !cwd || !provider || !sessionId) return null;

  // Accept any non-empty provider string. The session-end hook overrides
  // metadata with the real provider from hook input anyway, so the LLM's
  // echo doesn't need to match a known provider name exactly.
  return { date, cwd, provider, sessionId };
}

function extractTags(frontmatter: Record<string, unknown>): string[] {
  const raw = frontmatter.tags;
  if (!Array.isArray(raw)) return [];
  return raw.filter((t): t is string => typeof t === "string");
}

function extractTitle(markdown: string): string | null {
  const match = markdown.match(/^#\s+(.+)$/m);
  return match?.[1]?.trim() ?? null;
}

function extractBody(markdown: string, title: string): string {
  // Find the title line and take everything after it
  const titleLine = `# ${title}`;
  const titleIndex = markdown.indexOf(titleLine);
  if (titleIndex === -1) return stripExtractedSections(markdown.trim());

  const afterTitle = markdown.slice(titleIndex + titleLine.length);
  return stripExtractedSections(afterTitle.trim());
}

/**
 * Remove the Learnings section, which is stored in learnings.md instead.
 * Knowledge stays: the compilation pipeline reads it from session files.
 */
function stripExtractedSections(body: string): string {
  return removeMarkdownSections(body, "learnings").trim();
}

// --- Knowledge extraction prompt ---

/**
 * Build the knowledge extraction section for the summarization prompt.
 * Includes existing topic titles for tag convergence.
 */
function buildKnowledgeExtractionSection(existingTopicTitles: readonly string[]): string {
  const topicsBlock =
    existingTopicTitles.length > 0
      ? `Existing knowledge topics: ${existingTopicTitles.join(", ")}. Reuse these as Topics tags when the content is related.`
      : "No existing knowledge topics yet. Use descriptive, lowercase tags.";

  return `
8. Domain knowledge: substantive understanding worth compiling into a persistent
   knowledge base. Focus on the Decisions and Problems Solved sections — these
   carry the densest knowledge. Return 0-3 fragments. Most sessions have 0-1.

A knowledge fragment must pass ALL three tests:
- SUBSTANTIVE: Does it describe how something works, why a decision was made, or what was discovered?
- DURABLE: Will this still be true in a month? (Filter out in-progress debugging, temporary workarounds)
- NON-OBVIOUS: Would someone new to the project not know this from reading the code alone?

Do NOT extract as knowledge:
- Facts derivable from reading the code (function signatures, file structure)
- Ephemeral state (current bugs, in-progress work)
- Restatements of learnings (behavioral nudges belong in the Learnings section)
- Git-derivable history (what changed in which commit)
- General language/framework facts any experienced developer would know (e.g., how TypeScript readonly works, how async/await behaves) — only extract PROJECT-SPECIFIC knowledge
- Implementation details too narrow to help with future work (one function's error handling strategy)

Simple behavioral nudges ("always do X", "never do Y") belong in Learnings, not Knowledge.
Knowledge requires substance — how something works, why a decision was made, what was discovered.
If a fact genuinely contains both a behavioral nudge AND domain understanding, it can appear in both.

${topicsBlock}
Topic tags must use lowercase ASCII letters and digits separated by single hyphens
(for example, auth-system). Do not wrap tags in quotes or code formatting.

Format knowledge as:

## Knowledge

### Topic Title

Body (1-5 sentences).
Topics: tag1, tag2`;
}

// --- Knowledge extraction parsing ---

/**
 * Parse knowledge fragments from the inference output's ## Knowledge section.
 * Attaches session metadata to each extracted fragment.
 *
 * Each fragment has a ### title, a body (1-5 sentences), and an optional
 * Topics: line with comma-separated tags. Tags are normalized to lowercase.
 */
export function parseExtractedKnowledge(
  raw: string,
  metadata: { date: string; cwd: string; sessionHash: string },
): KnowledgeFragment[] {
  const section = markdownSections(raw).find(({ name }) => name === "knowledge");
  if (!section) return [];

  const fragments: KnowledgeFragment[] = [];

  for (const { title, content } of markdownSections(section.content, 3)) {
    if (!title) continue;

    // Separate body lines from the Topics: line; a quoted one stays in the body.
    const bodyLines: string[] = [];
    let topics: string[] = [];

    for (const { line, fenced } of markdownLines(content)) {
      const topicsMatch = fenced ? null : line.match(/^Topics:\s*(.+)$/i);
      if (topicsMatch?.[1]) {
        topics = topicsMatch[1]
          .split(",")
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean);
      } else {
        bodyLines.push(line);
      }
    }

    const body = bodyLines.join("\n").trim();
    if (!body) continue;

    fragments.push({ title, body, topics, sourceSession: metadata.sessionHash });
  }

  return fragments;
}
