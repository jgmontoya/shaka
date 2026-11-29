import { describe, expect, test } from "bun:test";
import { markdownSections, removeMarkdownSections } from "../../../src/memory/markdown-sections";

const report = [
  "# Title",
  "## Summary",
  "Text.",
  "~~~markdown",
  "## Quoted",
  "~~~",
  "### Detail",
  "## Learnings",
  "None.",
  "## Knowledge",
  "Fact.",
].join("\n");

describe("markdownSections", () => {
  test("splits at level-two headings outside code fences", () => {
    expect(markdownSections(report)).toEqual([
      {
        title: "Summary",
        name: "summary",
        content: "Text.\n~~~markdown\n## Quoted\n~~~\n### Detail",
      },
      { title: "Learnings", name: "learnings", content: "None." },
      { title: "Knowledge", name: "knowledge", content: "Fact." },
    ]);
  });

  test("closes a fence only with a matching marker at least as long", () => {
    const sections = markdownSections("## A\n````\n```\n## Inside\n````\n## B");

    expect(sections.map(({ title }) => title)).toEqual(["A", "B"]);
  });

  test("does not open a fence at a line of inline code", () => {
    const sections = markdownSections("## A\n```bun test```\n## B");

    expect(sections.map(({ title }) => title)).toEqual(["A", "B"]);
  });

  test("reads Windows line endings", () => {
    expect(markdownSections("## A\r\nText.\r\n## B\r\nMore.")).toEqual([
      { title: "A", name: "a", content: "Text." },
      { title: "B", name: "b", content: "More." },
    ]);
  });

  test("names a section by its title without numbering, in lower case", () => {
    expect(markdownSections("## 2. Key Decisions\n- One.")).toEqual([
      { title: "2. Key Decisions", name: "key decisions", content: "- One." },
    ]);
  });
});

describe("removeMarkdownSections", () => {
  test("removes the named sections and keeps every other line as written", () => {
    expect(removeMarkdownSections(report, "learnings")).toBe(
      [
        "# Title",
        "## Summary",
        "Text.",
        "~~~markdown",
        "## Quoted",
        "~~~",
        "### Detail",
        "## Knowledge",
        "Fact.",
      ].join("\n"),
    );
  });

  test("matches a numbered heading by its name", () => {
    expect(
      removeMarkdownSections("## 1. Summary\nDone.\n## 7. Learnings\nNone.", "learnings"),
    ).toBe("## 1. Summary\nDone.");
  });
});
