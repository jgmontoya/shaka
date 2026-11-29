/**
 * Sections and lines of the Markdown that models write for memory: session
 * reports and knowledge topic pages.
 *
 * That Markdown quotes Markdown in fenced code blocks, its own format
 * included, so a heading or bullet inside a fence is content, not structure.
 * Every reader of these documents goes through this scan, so none of them can
 * disagree about where a section starts, which lines are quoted, or what a
 * section is called.
 */

/** A section: its heading's title and the text up to the next heading of its level. */
export interface MarkdownSection {
  /** The heading text after its `#` marks, trimmed. */
  readonly title: string;
  /** The title as a section name: `## 2. Key Decisions` is `key decisions`. */
  readonly name: string;
  /** The lines under the heading, as written. */
  readonly content: string;
}

/**
 * The sections under each `##` heading (or `###` with `level` 3), in order.
 * Text before the first heading belongs to none.
 */
export function markdownSections(markdown: string, level: HeadingLevel = 2): MarkdownSection[] {
  const sections: { title: string; lines: string[] }[] = [];
  for (const { line, title } of headedLines(markdown, level)) {
    if (title === undefined) sections.at(-1)?.lines.push(line);
    else sections.push({ title, lines: [] });
  }
  return sections.map(({ title, lines }) => ({
    title,
    name: sectionName(title),
    content: lines.join("\n"),
  }));
}

/** The Markdown without its `##` sections named `name`, headings included. */
export function removeMarkdownSections(markdown: string, name: string): string {
  const kept: string[] = [];
  let removing = false;
  for (const line of headedLines(markdown, 2)) {
    if (line.title !== undefined) removing = sectionName(line.title) === name;
    if (!removing) kept.push(line.line);
  }
  return kept.join("\n");
}

/** Each line, flagged when it belongs to a fenced code block, fence lines included. */
export function* markdownLines(markdown: string): Generator<{ line: string; fenced: boolean }> {
  let fence: string | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    const marker = FENCE.exec(line)?.[1];
    if (fence === undefined) {
      fence = marker;
      yield { line, fenced: marker !== undefined };
      continue;
    }
    yield { line, fenced: true };
    const closes =
      marker !== undefined &&
      marker[0] === fence[0] &&
      marker.length >= fence.length &&
      line.trim() === marker;
    if (closes) fence = undefined;
  }
}

/** The title of the level-`level` heading on `line`, or undefined when it is not one. */
export function headingTitle(line: string, level: HeadingLevel): string | undefined {
  const heading = HEADINGS[level].exec(line);
  return heading ? (heading[1] ?? "").trim() : undefined;
}

/** A heading title as a section name: without leading numbering, in lower case. */
export function sectionName(title: string): string {
  return title.replace(/^\d+\.\s*/, "").toLowerCase();
}

type HeadingLevel = 1 | 2 | 3;

const HEADINGS: Record<HeadingLevel, RegExp> = {
  1: /^#(?:[ \t]+(.*))?$/,
  2: /^##(?:[ \t]+(.*))?$/,
  3: /^###(?:[ \t]+(.*))?$/,
};

/** A fence marker at the start of a line; a backtick fence's info string has no backtick. */
const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;

/** Each line, with its title when it is a heading of `level` outside a code fence. */
function* headedLines(
  markdown: string,
  level: HeadingLevel,
): Generator<{ line: string; title?: string }> {
  for (const { line, fenced } of markdownLines(markdown)) {
    const title = fenced ? undefined : headingTitle(line, level);
    yield title === undefined ? { line } : { line, title };
  }
}
