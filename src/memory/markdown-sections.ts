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

/** A `##` section: its title and the text up to the next `##` heading. */
export interface MarkdownSection {
  /** The heading text after `##`, trimmed. */
  readonly title: string;
  /** The title as a section name: `## 2. Key Decisions` is `key decisions`. */
  readonly name: string;
  /** The lines under the heading, as written. */
  readonly content: string;
}

/** The `##` sections in order. Text before the first heading belongs to none. */
export function markdownSections(markdown: string): MarkdownSection[] {
  const sections: { title: string; lines: string[] }[] = [];
  for (const { line, title } of headedLines(markdown)) {
    if (title === undefined) sections.at(-1)?.lines.push(line);
    else sections.push({ title, lines: [] });
  }
  return sections.map(({ title, lines }) => ({
    title,
    name: sectionName(title),
    content: lines.join("\n"),
  }));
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

/** A heading title as a section name: without leading numbering, in lower case. */
function sectionName(title: string): string {
  return title.replace(/^\d+\.\s*/, "").toLowerCase();
}

const H2_HEADING = /^##(?:[ \t]+(.*))?$/;

/** A fence marker at the start of a line; a backtick fence's info string has no backtick. */
const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;

/** Each line, with its title when it is a `##` heading outside a code fence. */
function* headedLines(markdown: string): Generator<{ line: string; title?: string }> {
  for (const { line, fenced } of markdownLines(markdown)) {
    const heading = fenced ? null : H2_HEADING.exec(line);
    yield heading ? { line, title: (heading[1] ?? "").trim() } : { line };
  }
}
