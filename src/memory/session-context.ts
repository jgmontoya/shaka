/**
 * Session-start context assembly under a hard byte budget.
 *
 * Providers replace oversized hook output with a preview: Claude Code keeps the first
 * 2,000 characters of output over 10,000 characters, and Codex by default keeps the
 * head and tail of output over 10,000 bytes. The full output goes to a file the model
 * isn't asked to read, so the payload is packed to fit instead.
 */

import { join } from "node:path";
import {
  getAssistantName,
  getPrincipalName,
  isUnmodifiedTemplate,
  loadConfig,
  loadFirstShakaFile,
  loadShakaFileWithSource,
  type ReasoningMode,
  type ReasoningPresentation,
  reasoningMode,
  resolveDefaultsUserDir,
  type ShakaConfig,
} from "../domain/config";
import {
  loadStandingInstructions,
  STANDING_ORDERS_FILE,
  type StandingInstruction,
} from "../domain/instructions";
import { describeStaleSetup, findStaleSetup } from "../domain/setup-version";
import { listKnowledgeTopics } from "./knowledge";
import { loadLearnings, rankLearnings, renderEntryForContext } from "./learnings";
import { dailyRollupPath, loadRollup } from "./rollups";
import { listSummaries } from "./storage";
import { isSamePath } from "./utils";

/** Hard ceiling for SessionStart stdout, under Claude's 10,000 characters and Codex's default 10,000 bytes. */
export const SESSION_CONTEXT_BUDGET_BYTES = 9_000;

/** Delivered whole or not at all. One with its own pointer leaves that pointer in its place. */
export type ContextEntry = string | { readonly text: string; readonly pointer: string };

/** A titled group of complete entries, in priority order. */
export interface ContextSection {
  readonly id: string;
  /** Omitted when the entries carry their own headings. */
  readonly heading?: string;
  readonly entries: readonly ContextEntry[];
  /** Upper bound for the rendered section, heading included. */
  readonly maxBytes: number;
  /** Where the omitted entries live. Delivered only when some entries are omitted. */
  readonly pointer?: string;
  /** Entries the source held back before packing, which the pointer also covers. */
  readonly withheld?: number;
}

/** Text that wraps every payload. Always delivered. */
export interface ContextFrame {
  readonly open: string;
  readonly close: string;
}

export interface SectionReport {
  readonly id: string;
  readonly bytes: number;
  readonly included: number;
  readonly omitted: number;
}

export interface SessionContext {
  readonly text: string;
  readonly bytes: number;
  readonly sections: readonly SectionReport[];
}

export interface AssembledSessionContext extends SessionContext {
  readonly reasoning: {
    readonly mode: ReasoningMode;
    readonly corePath?: string;
  };
}

const SECTION_SEPARATOR = "\n\n---\n\n";
const ENTRY_SEPARATOR = "\n\n";

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function renderSection(heading: string | undefined, entries: readonly string[]): string {
  return (heading ? [heading, ...entries] : entries).join(ENTRY_SEPARATOR);
}

interface PackedSection {
  readonly text: string;
  readonly included: number;
}

const NOTHING_PACKED: PackedSection = { text: "", included: 0 };

function entryText(entry: ContextEntry): string {
  return typeof entry === "string" ? entry : entry.text;
}

function entryPointer(entry: ContextEntry): string | undefined {
  return typeof entry === "string" ? undefined : entry.pointer;
}

/** The pointers a section owes when `entries` don't fit: their own, then the section's. */
function owedPointers(section: ContextSection, entries: readonly ContextEntry[]): string[] {
  const own = entries.flatMap((entry) => entryPointer(entry) ?? []);
  return section.pointer ? [...own, section.pointer] : own;
}

/**
 * Bytes a section needs to deliver its pointers alone, separator included: 0 when it
 * has nothing to point to, or when its pointers exceed its own limit and can't be delivered.
 */
function pointerFloor(section: ContextSection): number {
  const pointers = owedPointers(section, section.entries);
  if (section.entries.length === 0 || pointers.length === 0) return 0;
  const bytes = utf8Bytes(renderSection(section.heading, pointers));
  return bytes <= section.maxBytes ? utf8Bytes(SECTION_SEPARATOR) + bytes : 0;
}

/**
 * Deliver the whole section when it fits and nothing was withheld. Otherwise keep
 * the entries that fit beside every pointer still owed, replacing any entry too
 * large for what remains with its own pointer, or skipping it when it has none.
 */
function packSection(section: ContextSection, budgetBytes: number): PackedSection {
  const { heading, entries } = section;
  if (entries.length === 0) return NOTHING_PACKED;

  const complete = renderSection(heading, entries.map(entryText));
  if (!section.withheld && utf8Bytes(complete) <= budgetBytes) {
    return { text: complete, included: entries.length };
  }

  const pointer = section.pointer ? [section.pointer] : [];
  const kept: string[] = [];
  let included = 0;
  for (const [index, entry] of entries.entries()) {
    const owed = owedPointers(section, entries.slice(index + 1));
    const fits = (text: string) =>
      utf8Bytes(renderSection(heading, [...kept, text, ...owed])) <= budgetBytes;
    const whole = entryText(entry);
    const ownPointer = entryPointer(entry);
    if (fits(whole)) {
      kept.push(whole);
      included += 1;
    } else if (ownPointer && fits(ownPointer)) {
      kept.push(ownPointer);
    }
  }
  if (kept.length === 0 && pointer.length === 0) return NOTHING_PACKED;

  const text = renderSection(heading, [...kept, ...pointer]);
  return utf8Bytes(text) <= budgetBytes ? { text, included } : NOTHING_PACKED;
}

/**
 * Pack sections into what the frame leaves of `budgetBytes` UTF-8 bytes.
 * Array order is priority: earlier sections are packed first, and bytes a section
 * leaves unused remain available to later ones. Each section holds back the room
 * later sections need for their pointers, so what doesn't fit can still be found.
 */
export function packSessionContext(
  frame: ContextFrame,
  sections: readonly ContextSection[],
  budgetBytes: number,
): SessionContext {
  let remaining = budgetBytes - utf8Bytes(frame.open) - utf8Bytes(frame.close);
  const floors = sections.map(pointerFloor);
  const rendered: string[] = [];
  const reports: SectionReport[] = [];

  for (const [index, section] of sections.entries()) {
    const separatorBytes = rendered.length > 0 ? utf8Bytes(SECTION_SEPARATOR) : 0;
    const heldBack = floors.slice(index + 1).reduce((total, floor) => total + floor, 0);
    const available = Math.min(section.maxBytes, remaining - separatorBytes - heldBack);
    const { text, included } = packSection(section, available);
    if (text) {
      rendered.push(text);
      remaining -= separatorBytes + utf8Bytes(text);
    }
    reports.push({
      id: section.id,
      bytes: utf8Bytes(text),
      included,
      omitted: section.entries.length + (section.withheld ?? 0) - included,
    });
  }

  const text = `${frame.open}${rendered.join(SECTION_SEPARATOR)}${frame.close}`;
  return { text, bytes: utf8Bytes(text), sections: reports };
}

// ─── Assembly ────────────────────────────────────────────────────────────────

export interface SessionContextRequest {
  readonly shakaHome: string;
  readonly cwd: string;
  readonly now: Date;
  /** The calling provider loads the standing instructions from its own always-loaded file. */
  readonly nativeInstructions?: boolean;
}

interface SectionSource extends SessionContextRequest {
  readonly memoryDir: string;
  readonly config: ShakaConfig | null;
}

/** A source that can't be read costs only what depends on it: a user file, or one half of a section. */
async function readOrNothing<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch {
    return undefined;
  }
}

/** A section whose sources can't be read is delivered empty; the rest of the payload still goes out. */
async function orEmpty(id: string, load: Promise<ContextSection>): Promise<ContextSection> {
  try {
    return await load;
  } catch {
    return { id, entries: [], maxBytes: 0 };
  }
}

async function loadFrame({ shakaHome, now }: SessionContextRequest): Promise<ContextFrame> {
  const [principalName, assistantName] = await Promise.all([
    getPrincipalName(shakaHome),
    getAssistantName(shakaHome),
  ]);
  const loadedAt = now.toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" });
  return {
    open: `<system-reminder>
SHAKA CONTEXT (Auto-loaded at Session Start)

📅 Context loaded at: ${loadedAt}

## IDENTITY

- User: **${principalName}**
- Assistant: **${assistantName}**${SECTION_SEPARATOR}`,
    close: "\n</system-reminder>",
  };
}

/** Asks for a reload when other code than these files set up the providers. Packed first, so it always fits. */
async function setupSection({ shakaHome }: SectionSource): Promise<ContextSection> {
  const stale = await findStaleSetup(shakaHome);
  const notice = stale
    ? `${describeStaleSetup(stale)} Ask the user to run \`shaka reload\`, which sets up the providers with this version.`
    : undefined;
  return { id: "setup", heading: "## Setup", entries: notice ? [notice] : [], maxBytes: 400 };
}

function loadReasoningCore(shakaHome: string, presentation: ReasoningPresentation) {
  if (presentation === "structured") {
    return loadShakaFileWithSource("system/reasoning-core.md", shakaHome);
  }
  return loadFirstShakaFile(shakaHome, [
    "customizations/reasoning-core-direct.md",
    "customizations/reasoning-core.md",
    "system/reasoning-core-direct.md",
  ]);
}

async function reasoningSection(
  shakaHome: string,
  mode: ReasoningMode,
): Promise<ContextSection & { corePath?: string }> {
  const section = { id: "reasoning", maxBytes: 2_700 };
  if (mode === "off") return { ...section, entries: [] };

  const [core, framework] = await Promise.all([
    readOrNothing(() => loadReasoningCore(shakaHome, mode)),
    mode === "structured"
      ? readOrNothing(() =>
          loadShakaFileWithSource("system/base-reasoning-framework.md", shakaHome),
        )
      : null,
  ]);
  const entries: ContextEntry[] = [];
  if (core?.content.trim()) {
    entries.push({
      text: core.content.trim(),
      pointer: `The reasoning core is too long to include here. Read it before acting: ${join(shakaHome, core.relativePath)}`,
    });
  }
  if (framework) {
    entries.push(
      `Full reasoning framework, for detail on any phase: ${join(shakaHome, framework.relativePath)}`,
    );
  }
  return { ...section, entries, corePath: core?.relativePath };
}

/** Where an instruction too long to include lives. The standing orders keep their precedence. */
function instructionPointer({ kind, path }: StandingInstruction): string {
  return kind === "standingOrders"
    ? `The user's standing orders override conflicting memory and are too long to include here. Read them before acting: ${path}`
    : `Shaka's memory protocol is too long to include here. Read it before acting: ${path}`;
}

async function instructionsSection({
  shakaHome,
  nativeInstructions,
}: SectionSource): Promise<ContextSection> {
  const instructions = nativeInstructions ? [] : await loadStandingInstructions(shakaHome);
  return {
    id: "instructions",
    entries: instructions.map((instruction) => ({
      text: instruction.text,
      pointer: instructionPointer(instruction),
    })),
    maxBytes: 1_400,
  };
}

async function learningsSection({
  memoryDir,
  cwd,
  config,
}: SectionSource): Promise<ContextSection> {
  const learnings = await loadLearnings(memoryDir);
  const ranked = rankLearnings(learnings, cwd, config?.memory?.recency_window_days);
  return {
    id: "learnings",
    heading: "## Learnings",
    entries: ranked.map(renderEntryForContext),
    maxBytes: 2_400,
    pointer: `More learnings: \`memory-search\` with type "learning", or ${join(memoryDir, "learnings.md")}`,
  };
}

async function knowledgeSection({
  memoryDir,
  cwd,
  config,
}: SectionSource): Promise<ContextSection> {
  const section = { id: "knowledge", maxBytes: 1_200 };
  if (config?.memory?.knowledge_enabled === false) return { ...section, entries: [] };

  const listing = await listKnowledgeTopics(memoryDir, cwd);
  return {
    ...section,
    heading:
      "## Project Knowledge\n\nTopics compiled from past sessions. Open a page when it bears on the task.",
    entries: listing.topics,
    pointer: `All topics: ${listing.indexPath}`,
  };
}

/** Newest sessions listed in the recent section; the byte budget may admit fewer. */
const RECENT_SESSION_LIMIT = 5;

/**
 * Recent work as one line per item. Rollups and summaries run to several KB each,
 * so they stay on disk and the model opens the ones that matter.
 */
async function recentSection({ memoryDir, cwd }: SectionSource): Promise<ContextSection> {
  const rollupPath = dailyRollupPath(memoryDir, cwd);
  const [rollup, summaries] = await Promise.all([
    readOrNothing(() => loadRollup(rollupPath)),
    readOrNothing(() => listSummaries(memoryDir)),
  ]);

  const entries: string[] = [];
  // Rollup directories are named by a lossy slug, so the rollup's own cwd decides.
  if (rollup?.body && isSamePath(rollup.cwd, cwd)) {
    entries.push(`- Daily rollup (${rollup.date}): ${rollupPath}`);
  }
  const sessions = (summaries ?? []).filter((summary) => isSamePath(summary.cwd, cwd));
  for (const summary of sessions.slice(0, RECENT_SESSION_LIMIT)) {
    entries.push(`- ${summary.date} · ${summary.title}: ${summary.filePath}`);
  }
  return {
    id: "recent",
    heading: "## Recent Work\n\nNewest first. Open a file when resuming related work.",
    entries,
    maxBytes: 1_400,
    pointer: 'Older sessions: `memory-search` with type "session".',
    withheld: sessions.slice(RECENT_SESSION_LIMIT).length,
  };
}

/**
 * User profile files the user has edited; unmodified templates would only add noise.
 * Standing orders travel with the instructions instead.
 */
async function userFilesSection({ shakaHome }: SectionSource): Promise<ContextSection> {
  const userDir = join(shakaHome, "user");
  const defaultsUserDir = await resolveDefaultsUserDir(shakaHome);
  const names = await readOrNothing(() =>
    Array.fromAsync(new Bun.Glob("*.md").scan({ cwd: userDir })),
  );

  const entries: string[] = [];
  for (const name of (names ?? []).sort()) {
    if (name === STANDING_ORDERS_FILE) continue;
    const content = (await readOrNothing(() => Bun.file(join(userDir, name)).text()))?.trim();
    if (!content) continue;
    // A template that can't be read can't show the file is unmodified, so the file stays.
    const unmodified =
      defaultsUserDir &&
      (await readOrNothing(() => isUnmodifiedTemplate(content, name, defaultsUserDir)));
    if (unmodified) continue;
    entries.push(content);
  }
  return {
    id: "userFiles",
    entries,
    // The last section: it gets whatever the earlier ones leave.
    maxBytes: SESSION_CONTEXT_BUDGET_BYTES,
    pointer: `More about the user: ${userDir}`,
  };
}

/** Assemble the session-start payload for `cwd`. Reads memory; writes nothing. */
export async function assembleSessionContext(
  request: SessionContextRequest,
): Promise<AssembledSessionContext> {
  const source: SectionSource = {
    ...request,
    memoryDir: join(request.shakaHome, "memory"),
    config: await loadConfig(request.shakaHome),
  };
  const mode = reasoningMode(source.config);
  const [frame, setup, reasoning, ...sections] = await Promise.all([
    loadFrame(request),
    orEmpty("setup", setupSection(source)),
    reasoningSection(request.shakaHome, mode),
    orEmpty("instructions", instructionsSection(source)),
    orEmpty("learnings", learningsSection(source)),
    orEmpty("knowledge", knowledgeSection(source)),
    orEmpty("recent", recentSection(source)),
    orEmpty("userFiles", userFilesSection(source)),
  ]);
  return {
    ...packSessionContext(frame, [setup, reasoning, ...sections], SESSION_CONTEXT_BUDGET_BYTES),
    reasoning: { mode, corePath: reasoning.corePath },
  };
}
