/**
 * Consolidation: duplicate detection, contradiction resolution, condensation,
 * and metadata merging.
 *
 * Used by `shaka memory consolidate` and the maintenance pipeline.
 * Operates via LLM prompts that identify duplicates/contradictions/clusters,
 * then applies mechanical merge and resolution rules.
 */

import { inference } from "../inference";
import type { ProviderName } from "../providers/types";
import {
  effectiveSourceCwds,
  independentPositiveRoots,
  narrowScopeForExclusions,
  validateLearningScope,
} from "./learning-scope";
import {
  type Exposure,
  type LearningEntry,
  type PromotionEvidence,
  mergeLearningCwds,
  mergePromotionEvidence,
} from "./learnings";
import { arePathsRelated } from "./utils";

// --- Types ---

export interface DuplicateGroup {
  readonly keep: number; // 0-based index
  readonly drop: number[];
}

export interface ContradictionPair {
  readonly a: number; // 0-based index
  readonly b: number;
}

export interface DuplicateApplicationResult {
  readonly entries: LearningEntry[];
  readonly mergedCount: number;
  readonly scopeNarrowedCount: number;
  readonly unresolvedCount: number;
  readonly overlappingNoopCount: number;
}

export interface ContradictionApplicationResult {
  readonly entries: LearningEntry[];
  readonly resolvedCount: number;
  readonly unresolvedCount: number;
  readonly overlappingNoopCount: number;
}

// --- Shared helpers ---

function isValidIndex(idx: number, length: number): boolean {
  return idx >= 0 && idx < length;
}

// --- Duplicate Detection (Pass 1) ---

/** Build prompt for duplicate detection. Entries numbered [1]...[N]. */
export function buildDuplicatePrompt(entries: LearningEntry[]): string {
  const numbered = entries
    .map((e, i) => `[${i + 1}] (${e.category}) ${e.title}\n${e.body}`)
    .join("\n\n");

  return `Identify entries that describe the SAME knowledge. For each duplicate group,
indicate which entry to KEEP (the more specific, actionable one) and which to DROP.

## Entries

${numbered}

## Instructions

For each group of duplicate entries, output one line:
KEEP [N] DROP [N, N, ...] — reason

If there are no duplicates, output exactly:
NO DUPLICATES

Do not output entries that have no duplicates.
Do not invent new entries.
Do not modify any entry's content.`;
}

/**
 * Parse KEEP/DROP groups from duplicate detection output.
 * Returns 0-based indices.
 */
export function parseDuplicateOutput(raw: string): DuplicateGroup[] {
  if (raw.trim() === "NO DUPLICATES") return [];

  const groups: DuplicateGroup[] = [];
  const lineRe = /KEEP\s*\[(\d+)\]\s*DROP\s*\[([0-9,\s]+)\]/;

  for (const line of raw.split("\n")) {
    const match = line.match(lineRe);
    if (!match) continue;

    const keep = Number.parseInt(match[1] ?? "", 10) - 1;
    const dropStr = match[2];
    if (!dropStr || Number.isNaN(keep)) continue;

    const drop = dropStr
      .split(",")
      .map((s) => Number.parseInt(s.trim(), 10) - 1)
      .filter((n) => !Number.isNaN(n));

    if (drop.length > 0) {
      groups.push({ keep, drop });
    }
  }

  return groups;
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function mergePrimaryExposures(entries: readonly LearningEntry[]): Exposure[] {
  const byKey = new Map<string, Exposure>();
  for (const exposure of entries.flatMap((entry) => entry.exposures)) {
    byKey.set(`${exposure.date}@${exposure.sessionHash}`, { ...exposure });
  }
  return [...byKey.values()].sort(
    (left, right) =>
      compareCodeUnits(left.date, right.date) ||
      compareCodeUnits(left.sessionHash, right.sessionHash),
  );
}

interface MergedDuplicate {
  readonly entry: LearningEntry;
  readonly scopeNarrowed: boolean;
}

function mergeDuplicateEvidence(sources: readonly LearningEntry[]): PromotionEvidence | undefined {
  const suppliedEvidence = mergePromotionEvidence(
    ...sources.map((entry) => entry.promotionEvidence),
  );
  if (!suppliedEvidence) return undefined;

  const scopedEvidenceFreeRoots = sources.flatMap((entry) =>
    entry.promotionEvidence === undefined && entry.cwds[0] !== "*" ? entry.cwds : [],
  );
  return {
    ...suppliedEvidence,
    sourceCwds: [...new Set([...suppliedEvidence.sourceCwds, ...scopedEvidenceFreeRoots])].sort(
      compareCodeUnits,
    ),
  };
}

function chooseMergedDuplicateCwds(
  sources: readonly LearningEntry[],
  nonglobal: boolean,
  promotionEvidence: PromotionEvidence | undefined,
): string[] {
  const exclusions = promotionEvidence?.excludedCwds ?? [];
  const hasWildcard = sources.some((entry) => entry.cwds[0] === "*");
  const wildcardVetoed = hasWildcard && (nonglobal || exclusions.length > 0);
  if (hasWildcard && !wildcardVetoed) return ["*"];

  const mergedScopedCwds = mergeLearningCwds(
    ...sources.filter((entry) => entry.cwds[0] !== "*").map((entry) => entry.cwds),
  );
  const activeScopeMatchesExclusion = mergedScopedCwds.some((cwd) =>
    exclusions.some((exclusion) => arePathsRelated(cwd, exclusion)),
  );
  if (!wildcardVetoed && !activeScopeMatchesExclusion) {
    return independentPositiveRoots(mergedScopedCwds);
  }

  const knownPositiveRoots = promotionEvidence
    ? effectiveSourceCwds(promotionEvidence)
    : independentPositiveRoots(mergedScopedCwds);
  return independentPositiveRoots(knownPositiveRoots);
}

function mergeDuplicateEntries(
  keep: LearningEntry,
  drops: readonly LearningEntry[],
): MergedDuplicate | undefined {
  const sources = [keep, ...drops];
  if (sources.some((entry) => !validateLearningScope(entry).ok)) return undefined;

  const nonglobal = sources.some((entry) => entry.nonglobal);
  const hasUnknownGlobal = sources.some(
    (entry) => entry.cwds[0] === "*" && entry.promotionEvidence === undefined,
  );
  const promotionEvidence = mergeDuplicateEvidence(sources);
  const cwds = chooseMergedDuplicateCwds(sources, nonglobal, promotionEvidence);

  if (cwds.length === 0) return undefined;
  const entry: LearningEntry = {
    ...keep,
    cwds,
    exposures: mergePrimaryExposures(sources),
    nonglobal,
    ...(promotionEvidence ? { promotionEvidence } : {}),
  };
  if (!validateLearningScope(entry).ok) return undefined;

  return {
    entry,
    scopeNarrowed: hasUnknownGlobal && cwds[0] !== "*",
  };
}

function duplicateGroupIndices(group: DuplicateGroup, length: number): number[] | undefined {
  const indices = [group.keep, ...group.drop];
  if (
    group.drop.length === 0 ||
    indices.some((index) => !Number.isInteger(index) || !isValidIndex(index, length)) ||
    new Set(indices).size !== indices.length
  ) {
    return undefined;
  }
  return indices;
}

/**
 * Apply duplicate merges. KEEP entry absorbs metadata from DROP entries.
 * Safe against out-of-range indices and overlapping groups.
 */
export function applyDuplicateMerges(
  entries: LearningEntry[],
  groups: DuplicateGroup[],
): DuplicateApplicationResult {
  const replacements = new Map<number, LearningEntry>();
  const dropped = new Set<number>();
  const claimed = new Set<number>();
  let mergedCount = 0;
  let scopeNarrowedCount = 0;
  let unresolvedCount = 0;
  let overlappingNoopCount = 0;

  for (const group of groups) {
    const indices = duplicateGroupIndices(group, entries.length);
    if (!indices) {
      unresolvedCount++;
      continue;
    }
    if (indices.some((index) => claimed.has(index))) {
      overlappingNoopCount++;
      continue;
    }

    const keepEntry = entries[group.keep];
    if (!keepEntry) {
      unresolvedCount++;
      continue;
    }
    const drops = group.drop.flatMap((index) => {
      const entry = entries[index];
      return entry ? [entry] : [];
    });
    const merged = mergeDuplicateEntries(keepEntry, drops);
    if (!merged) {
      unresolvedCount++;
      continue;
    }
    replacements.set(group.keep, merged.entry);
    for (const index of indices) claimed.add(index);
    for (const dropIdx of group.drop) dropped.add(dropIdx);
    mergedCount += group.drop.length;
    if (merged.scopeNarrowed) scopeNarrowedCount++;
  }

  return {
    entries: entries.flatMap((entry, index) => {
      if (dropped.has(index)) return [];
      return [replacements.get(index) ?? entry];
    }),
    mergedCount,
    scopeNarrowedCount,
    unresolvedCount,
    overlappingNoopCount,
  };
}

// --- Contradiction Detection (Pass 2) ---

/** Build prompt for contradiction detection. Entries numbered [1]...[M]. */
export function buildContradictionPrompt(entries: LearningEntry[]): string {
  const numbered = entries
    .map((e, i) => `[${i + 1}] (${e.category}) ${e.title}\n${e.body}`)
    .join("\n\n");

  return `Identify entries that give OPPOSITE advice for the SAME situation.
Only flag genuine contradictions — entries that cannot both be true simultaneously.
Do NOT flag entries that are merely different topics.

## Entries

${numbered}

## Instructions

For each contradiction pair, output one line:
[N] CONTRADICTS [N] — reason

If there are no contradictions, output exactly:
NO CONTRADICTIONS

Do not modify any entry's content.
Do not resolve contradictions — just identify them.`;
}

/**
 * Parse contradiction pairs from detection output.
 * Returns 0-based indices.
 */
export function parseContradictionOutput(raw: string): ContradictionPair[] {
  if (raw.trim() === "NO CONTRADICTIONS") return [];

  const pairs: ContradictionPair[] = [];
  const lineRe = /\[(\d+)\]\s*CONTRADICTS\s*\[(\d+)\]/;

  for (const line of raw.split("\n")) {
    const match = line.match(lineRe);
    if (!match) continue;

    const a = Number.parseInt(match[1] ?? "", 10) - 1;
    const b = Number.parseInt(match[2] ?? "", 10) - 1;
    if (Number.isNaN(a) || Number.isNaN(b)) continue;

    pairs.push({ a, b });
  }

  return pairs;
}

function lastExposureDate(entry: LearningEntry): string {
  return entry.exposures[entry.exposures.length - 1]?.date ?? "";
}

function isNewerEntry(a: LearningEntry, b: LearningEntry): boolean {
  const dateA = lastExposureDate(a);
  const dateB = lastExposureDate(b);
  if (dateA !== dateB) return dateA > dateB;
  // Tiebreak: more exposures wins, then B wins
  return a.exposures.length > b.exposures.length;
}

function contradictionPairIndices(
  pair: ContradictionPair,
  length: number,
): readonly [number, number] | undefined {
  if (
    !Number.isInteger(pair.a) ||
    !Number.isInteger(pair.b) ||
    pair.a === pair.b ||
    !isValidIndex(pair.a, length) ||
    !isValidIndex(pair.b, length)
  ) {
    return undefined;
  }
  return [pair.a, pair.b];
}

function hasClaimedIndex(indices: readonly number[], claimed: ReadonlySet<number>): boolean {
  return indices.some((index) => claimed.has(index));
}

function relatedSubtractionRoots(older: LearningEntry, newer: LearningEntry): string[] {
  if (newer.cwds[0] === "*") return ["*"];
  if (older.cwds[0] === "*") return [...new Set(newer.cwds)].sort(compareCodeUnits);
  return [
    ...new Set(newer.cwds.filter((cwd) => older.cwds.some((root) => arePathsRelated(root, cwd)))),
  ].sort(compareCodeUnits);
}

type ContradictionProposalOutcome =
  | { readonly kind: "noop" }
  | { readonly kind: "unresolved" }
  | { readonly kind: "overlap" }
  | { readonly kind: "remove"; readonly olderIndex: number }
  | { readonly kind: "replace"; readonly olderIndex: number; readonly entry: LearningEntry };

function evaluateContradictionProposal(
  entryA: LearningEntry,
  indexA: number,
  entryB: LearningEntry,
  indexB: number,
): ContradictionProposalOutcome {
  if (!validateLearningScope(entryA).ok || !validateLearningScope(entryB).ok) {
    return { kind: "unresolved" };
  }

  const [older, olderIndex, newer] = isNewerEntry(entryA, entryB)
    ? [entryB, indexB, entryA]
    : [entryA, indexA, entryB];
  const subtractionRoots = relatedSubtractionRoots(older, newer);
  if (subtractionRoots.length === 0) return { kind: "noop" };
  if (subtractionRoots[0] === "*") return { kind: "remove", olderIndex };

  const narrowed = narrowScopeForExclusions(older, subtractionRoots, {
    supportingExposures: older.exposures,
  });
  if (!narrowed.ok) {
    return narrowed.issue.code === "no-effective-sources"
      ? { kind: "remove", olderIndex }
      : { kind: "unresolved" };
  }
  return {
    kind: "replace",
    olderIndex,
    entry: {
      ...older,
      cwds: [...narrowed.state.cwds],
      promotionEvidence: narrowed.state.promotionEvidence,
      nonglobal: narrowed.state.nonglobal,
    },
  };
}

function evaluateIndexedContradiction(
  entries: readonly LearningEntry[],
  pair: ContradictionPair,
  claimed: ReadonlySet<number>,
): ContradictionProposalOutcome {
  const indices = contradictionPairIndices(pair, entries.length);
  if (!indices) return { kind: "unresolved" };
  if (hasClaimedIndex(indices, claimed)) return { kind: "overlap" };

  const entryA = entries[pair.a];
  const entryB = entries[pair.b];
  return entryA && entryB
    ? evaluateContradictionProposal(entryA, pair.a, entryB, pair.b)
    : { kind: "unresolved" };
}

/**
 * Resolve contradictions by CWD overlap. Newer entry wins in overlapping CWDs.
 * Safe against false positives (no overlap = no-op) and hallucinated indices.
 */
export function resolveContradictions(
  entries: LearningEntry[],
  pairs: ContradictionPair[],
): ContradictionApplicationResult {
  const replacements = new Map<number, LearningEntry>();
  const removed = new Set<number>();
  const claimed = new Set<number>();
  let resolvedCount = 0;
  let unresolvedCount = 0;
  let overlappingNoopCount = 0;

  for (const pair of pairs) {
    const outcome = evaluateIndexedContradiction(entries, pair, claimed);
    if (outcome.kind === "overlap") {
      overlappingNoopCount++;
      continue;
    }
    if (outcome.kind === "noop") continue;
    if (outcome.kind === "unresolved") {
      unresolvedCount++;
      continue;
    }
    if (outcome.kind === "remove") removed.add(outcome.olderIndex);
    if (outcome.kind === "replace") replacements.set(outcome.olderIndex, outcome.entry);

    claimed.add(pair.a);
    claimed.add(pair.b);
    resolvedCount++;
  }

  return {
    entries: entries.flatMap((entry, index) =>
      removed.has(index) ? [] : [replacements.get(index) ?? entry],
    ),
    resolvedCount,
    unresolvedCount,
    overlappingNoopCount,
  };
}

// --- Condensation: Types ---

export interface CondensationCandidate {
  readonly cwd: string;
  readonly entries: LearningEntry[];
  readonly indices: number[]; // positions in the original entries array
}

export interface CondensationCluster {
  readonly indices: number[]; // 0-based into candidate.entries array
  readonly label: string; // topic label from LLM
  readonly title: string; // synthesized title
  readonly body: string; // synthesized body
}

export interface CandidateWithClusters {
  readonly candidate: CondensationCandidate;
  readonly clusters: CondensationCluster[];
}

export interface CondensationResult {
  readonly entries: LearningEntry[]; // updated list
  readonly archived: LearningEntry[]; // entries to write to archive
  readonly compoundsCreated: number; // for logging
}

// --- Condensation: Constants ---

const CONDENSATION_EXPOSURE_MIN = 2;
const CONDENSATION_CLUSTER_MIN = 2;

// --- Condensation: Cluster Detection (Pass 3) ---

/** Group entries by CWD. Multi-CWD entries appear in multiple groups. Global entries excluded. */
export function groupByCwd(entries: LearningEntry[]): Map<string, LearningEntry[]> {
  const groups = new Map<string, LearningEntry[]>();

  for (const entry of entries) {
    if (entry.cwds.includes("*") || entry.promotionEvidence || entry.nonglobal) continue;
    for (const cwd of entry.cwds) {
      const group = groups.get(cwd);
      if (group) {
        group.push(entry);
      } else {
        groups.set(cwd, [entry]);
      }
    }
  }

  return groups;
}

/**
 * Find CWD groups with enough high-exposure entries to warrant condensation.
 * Entries need CONDENSATION_EXPOSURE_MIN exposures; groups need CONDENSATION_CLUSTER_MIN entries.
 */
export function findCondensationCandidates(entries: LearningEntry[]): CondensationCandidate[] {
  const groups = groupByCwd(entries);
  const candidates: CondensationCandidate[] = [];

  for (const [cwd, groupEntries] of groups) {
    const highExposure: { entry: LearningEntry; originalIndex: number }[] = [];

    for (const groupEntry of groupEntries) {
      if (groupEntry.exposures.length >= CONDENSATION_EXPOSURE_MIN) {
        const originalIndex = entries.indexOf(groupEntry);
        highExposure.push({ entry: groupEntry, originalIndex });
      }
    }

    if (highExposure.length >= CONDENSATION_CLUSTER_MIN) {
      candidates.push({
        cwd,
        entries: highExposure.map((h) => h.entry),
        indices: highExposure.map((h) => h.originalIndex),
      });
    }
  }

  return candidates;
}

// --- Condensation: Prompt Building ---

/** Build prompt for condensation clustering. Entries numbered [1]...[N]. */
export function buildCondensationPrompt(entries: LearningEntry[]): string {
  const numbered = entries
    .map((e, i) => `[${i + 1}] (${e.category}) ${e.title}\n${e.body}`)
    .join("\n\n");

  return `These entries are all frequently used in the same project. Identify groups of 2+
entries that address the SAME topic and could be merged into one richer learning.

## Entries

${numbered}

## Instructions

For each cluster, output:
CLUSTER [N, N] — topic label
TITLE: <merged title, concise>
BODY: <merged body, 1-5 sentences. Preserve BOTH the directive AND the reason/story
behind it. "Use X" is weaker than "Use X because Y happened when we didn't.">

If no entries form a meaningful cluster, output:
NO CLUSTERS`;
}

// --- Condensation: Output Parsing ---

const CLUSTER_LINE_RE = /^CLUSTER\s*\[\s*([1-9]\d*(?:\s*,\s*[1-9]\d*)*)\s*\]\s*[-–—]\s*(\S.*)$/;
const TITLE_LINE_RE = /^TITLE:\s*(\S.*)$/;
// Consume one field separator so the first body line retains its Markdown indentation.
const BODY_LINE_RE = /^BODY:[ \t]?(.*)$/s;
const AMBIGUOUS_BODY_LINE_RE = /^(?:CLUSTER\s*(?:\[|\(|\{)|TITLE:|BODY:)/;
// CommonMark allows backticks in a tilde fence's info string only.
const FENCE_START_RE = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/s;
const FENCE_END_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

interface OpenCluster {
  fields: Omit<CondensationCluster, "body">;
  bodyLines: string[];
  hasBodyText: boolean;
}

function finishCluster(cluster: OpenCluster | undefined, clusters: CondensationCluster[]): void {
  if (cluster?.hasBodyText) {
    const start = nextContentLine(cluster.bodyLines, 0);
    const body = cluster.bodyLines.slice(start).join("\n").trimEnd();
    clusters.push({ ...cluster.fields, body });
  }
}

function nextContentLine(lines: string[], start: number): number {
  let index = start;
  while (index < lines.length && !lines[index]?.trim()) index++;
  return index;
}

function openingFence(line: string): string | undefined {
  const match = line.match(FENCE_START_RE);
  return match?.[1] ?? match?.[2];
}

function closesFence(line: string, fence: string): boolean {
  return line.match(FENCE_END_RE)?.[1]?.startsWith(fence) ?? false;
}

function condensationReplyLines(raw: string): string[] {
  const lines = raw.split(/\r?\n/);
  const start = nextContentLine(lines, 0);
  const wrapper = openingFence(lines[start] ?? "");
  if (!wrapper) return lines;
  const end = lines.findIndex((line, index) => index > start && closesFence(line, wrapper));
  return end >= 0 && nextContentLine(lines, end + 1) === lines.length
    ? lines.slice(start + 1, end)
    : [];
}

function readClusterPrefix(lines: string[], index: number) {
  const header = lines[index]?.trimStart().match(CLUSTER_LINE_RE);
  if (!header?.[1] || !header[2]) return;
  const titleAt = nextContentLine(lines, index + 1);
  const title = lines[titleAt]?.match(TITLE_LINE_RE)?.[1]?.trim();
  const bodyAt = nextContentLine(lines, titleAt + 1);
  const body = lines[bodyAt]?.match(BODY_LINE_RE)?.[1];
  if (!title || body === undefined) return;
  const indices = header[1].split(",").map((value) => Number(value) - 1);
  return { fields: { indices, label: header[2].trim(), title }, body, bodyAt };
}

function isAmbiguousBodyLine(current: OpenCluster, line: string): boolean {
  const trimmed = line.trimStart();
  return AMBIGUOUS_BODY_LINE_RE.test(trimmed) && (trimmed === line || !current.hasBodyText);
}

function appendBodyLine(cluster: OpenCluster | undefined, line: string, isFence: boolean): void {
  if (!cluster) return;
  cluster.bodyLines.push(line);
  if (!isFence && line.trim()) cluster.hasBodyText = true;
}

/** Read a proposal only when its header, TITLE and BODY appear together in order. */
export function parseCondensationOutput(raw: string): CondensationCluster[] {
  const lines = condensationReplyLines(raw);
  const clusters: CondensationCluster[] = [];
  let current: OpenCluster | undefined;
  let fence: string | undefined;

  for (let index = 0; index < lines.length; index++) {
    let line = lines[index] ?? "";
    if (fence) {
      const closing = closesFence(line, fence);
      appendBodyLine(current, line, closing);
      if (closing) fence = undefined;
      continue;
    }

    const prefix = readClusterPrefix(lines, index);
    if (prefix) {
      finishCluster(current, clusters);
      current = { fields: prefix.fields, bodyLines: [], hasBodyText: false };
      index = prefix.bodyAt;
      line = prefix.body;
    } else if (current && isAmbiguousBodyLine(current, line)) {
      current = undefined;
    }

    if (line.trim() === "NO CLUSTERS") return [];
    fence = openingFence(line);
    appendBodyLine(current, line, fence !== undefined);
  }

  if (!fence) finishCluster(current, clusters);
  return clusters;
}

// --- Condensation: Apply ---

const CATEGORY_PRIORITY: Record<string, number> = {
  pattern: 0,
  correction: 1,
  preference: 2,
  fact: 3,
};

function pickCategory(entries: LearningEntry[]): LearningEntry["category"] {
  let best: LearningEntry["category"] = "fact";
  let bestPriority = CATEGORY_PRIORITY.fact ?? 3;

  for (const entry of entries) {
    const priority = CATEGORY_PRIORITY[entry.category] ?? 3;
    if (priority < bestPriority) {
      best = entry.category;
      bestPriority = priority;
    }
  }

  return best;
}

function mergeExposures(entries: LearningEntry[]): Exposure[] {
  const seen = new Set<string>();
  const merged: Exposure[] = [];

  for (const entry of entries) {
    for (const exp of entry.exposures) {
      const key = `${exp.date}@${exp.sessionHash}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(exp);
      }
    }
  }

  return merged.sort((a, b) => a.date.localeCompare(b.date));
}

// --- Condensation: Apply helpers ---

interface ApplyState {
  readonly insertions: Map<number, LearningEntry[]>;
  readonly remainingCwds: Map<number, string[]>;
  compoundsCreated: number;
}

function resolveClusterSources(
  cluster: CondensationCluster,
  candidate: CondensationCandidate,
  entries: LearningEntry[],
  remainingCwds: Map<number, string[]>,
): Map<number, LearningEntry> | null {
  const sources = new Map<number, LearningEntry>();

  for (const localIdx of cluster.indices) {
    if (!isValidIndex(localIdx, candidate.entries.length)) return null;
    const originalIdx = candidate.indices[localIdx];
    if (originalIdx === undefined) return null;
    const entry = entries[originalIdx];
    if (!entry || entry.promotionEvidence || entry.nonglobal) return null;
    const cwds = remainingCwds.get(originalIdx) ?? entry.cwds;
    if (!cwds.includes(candidate.cwd)) return null;
    sources.set(originalIdx, entry);
  }

  return sources.size >= CONDENSATION_CLUSTER_MIN ? sources : null;
}

function processCluster(
  cluster: CondensationCluster,
  candidate: CondensationCandidate,
  entries: LearningEntry[],
  state: ApplyState,
): void {
  if (!cluster.title.trim() || !cluster.body.trim()) return;
  const sources = resolveClusterSources(cluster, candidate, entries, state.remainingCwds);
  if (!sources) return;
  const sourceEntries = [...sources.values()];

  const compound: LearningEntry = {
    category: pickCategory(sourceEntries),
    cwds: [candidate.cwd],
    exposures: mergeExposures(sourceEntries),
    nonglobal: false,
    title: cluster.title,
    body: cluster.body,
  };

  const insertAt = Math.min(...sources.keys());
  const existing = state.insertions.get(insertAt);
  if (existing) {
    existing.push(compound);
  } else {
    state.insertions.set(insertAt, [compound]);
  }
  state.compoundsCreated++;

  for (const [index, entry] of sources) {
    const cwds = state.remainingCwds.get(index) ?? entry.cwds;
    const remaining = cwds.filter((cwd) => cwd !== candidate.cwd);
    state.remainingCwds.set(index, remaining);
  }
}

function buildResultArray(entries: LearningEntry[], state: ApplyState): LearningEntry[] {
  const result: LearningEntry[] = [];

  for (const [index, entry] of entries.entries()) {
    const compounds = state.insertions.get(index);
    if (compounds) result.push(...compounds);

    const cwds = state.remainingCwds.get(index);
    if (cwds === undefined) result.push(entry);
    else if (cwds.length > 0) result.push({ ...entry, cwds });
  }

  return result;
}

/**
 * Apply condensation clusters to produce a new entries array.
 * No I/O — all state changes are internal. Handles multi-CWD narrowing,
 * overlapping clusters, and insertion-point ordering.
 */
export function applyCondensation(
  entries: LearningEntry[],
  candidatesWithClusters: CandidateWithClusters[],
): CondensationResult {
  const state: ApplyState = {
    insertions: new Map(),
    remainingCwds: new Map(),
    compoundsCreated: 0,
  };

  for (const { candidate, clusters } of candidatesWithClusters) {
    for (const cluster of clusters) {
      processCluster(cluster, candidate, entries, state);
    }
  }

  return {
    entries: buildResultArray(entries, state),
    archived: entries.filter((_, index) => state.remainingCwds.has(index)),
    compoundsCreated: state.compoundsCreated,
  };
}

// --- Orchestration ---

const CONSOLIDATION_THRESHOLD = 20;

/** A pass's result, and whether any of its inference calls failed. */
type PassResult<T> = T & { readonly inferenceFailed: boolean };

/** Pass 1: Identify and merge duplicate entries via LLM. */
export async function deduplicateEntries(
  entries: LearningEntry[],
  provider?: ProviderName,
): Promise<PassResult<DuplicateApplicationResult>> {
  const prompt = buildDuplicatePrompt(entries);
  const result = await inference({ userPrompt: prompt, provider, timeout: 30000 });

  if (!result.success || !result.text) {
    return { ...applyDuplicateMerges(entries, []), inferenceFailed: true };
  }

  const groups = parseDuplicateOutput(result.text);
  return { ...applyDuplicateMerges(entries, groups), inferenceFailed: false };
}

/** Pass 2: Identify and resolve contradicting entries via LLM. */
export async function resolveEntryContradictions(
  entries: LearningEntry[],
  provider?: ProviderName,
): Promise<PassResult<ContradictionApplicationResult>> {
  const prompt = buildContradictionPrompt(entries);
  const result = await inference({ userPrompt: prompt, provider, timeout: 30000 });

  if (!result.success || !result.text) {
    return { ...resolveContradictions(entries, []), inferenceFailed: true };
  }

  const pairs = parseContradictionOutput(result.text);
  return { ...resolveContradictions(entries, pairs), inferenceFailed: false };
}

/**
 * Pass 3: Condensation. Groups high-exposure entries by CWD, asks the LLM
 * to cluster related entries, then merges each cluster into a compound entry.
 */
export async function condenseEntries(
  entries: LearningEntry[],
  provider?: ProviderName,
): Promise<PassResult<CondensationResult>> {
  const candidates = findCondensationCandidates(entries);
  if (candidates.length === 0) {
    return { entries, archived: [], compoundsCreated: 0, inferenceFailed: false };
  }

  const candidatesWithClusters: CandidateWithClusters[] = [];
  let inferenceFailed = false;

  for (const candidate of candidates) {
    const prompt = buildCondensationPrompt(candidate.entries);
    const result = await inference({ userPrompt: prompt, provider, timeout: 30000 });

    if (!result.success || !result.text) {
      console.error(`Condensation inference failed for ${candidate.cwd}. Skipping.`);
      inferenceFailed = true;
      continue;
    }

    const clusters = parseCondensationOutput(result.text);
    if (clusters.length === 0) {
      console.error(`No clusters found for ${candidate.cwd}.`);
      continue;
    }

    candidatesWithClusters.push({ candidate, clusters });
  }

  if (candidatesWithClusters.length === 0) {
    return { entries, archived: [], compoundsCreated: 0, inferenceFailed };
  }

  return { ...applyCondensation(entries, candidatesWithClusters), inferenceFailed };
}

/** Result of running all consolidation passes. */
export interface ConsolidationResult {
  readonly entries: LearningEntry[];
  readonly archived: LearningEntry[];
  readonly compoundsCreated: number;
  readonly deduplicatedCount: number;
  readonly duplicateScopeNarrowedCount: number;
  readonly unresolvedDuplicateCount: number;
  readonly duplicateOverlapNoopCount: number;
  readonly contradictionsResolved: number;
  readonly unresolvedContradictionCount: number;
  readonly contradictionOverlapNoopCount: number;
  /** True when a pass's inference failed; the passes that succeeded still applied. */
  readonly inferenceFailed: boolean;
}

/**
 * Run all consolidation passes: dedup, contradictions, condensation.
 * Passes 1-2 are gated by CONSOLIDATION_THRESHOLD (20 entries).
 * Pass 3 always runs (cheap pure-code gate).
 *
 * Callers must publish `result.entries` and `result.archived` together through
 * the recoverable condensation commit so source entries cannot be lost or
 * archived twice across an interrupted two-file move.
 */
export async function runFullConsolidation(
  entries: LearningEntry[],
  provider?: ProviderName,
): Promise<ConsolidationResult> {
  let current = entries;
  let deduplicatedCount = 0;
  let duplicateScopeNarrowedCount = 0;
  let unresolvedDuplicateCount = 0;
  let duplicateOverlapNoopCount = 0;
  let contradictionsResolved = 0;
  let unresolvedContradictionCount = 0;
  let contradictionOverlapNoopCount = 0;
  let inferenceFailed = false;

  if (current.length >= CONSOLIDATION_THRESHOLD) {
    const duplicateResult = await deduplicateEntries(current, provider);
    current = duplicateResult.entries;
    deduplicatedCount = duplicateResult.mergedCount;
    duplicateScopeNarrowedCount = duplicateResult.scopeNarrowedCount;
    unresolvedDuplicateCount = duplicateResult.unresolvedCount;
    duplicateOverlapNoopCount = duplicateResult.overlappingNoopCount;
    inferenceFailed ||= duplicateResult.inferenceFailed;

    const contradictionResult = await resolveEntryContradictions(current, provider);
    current = contradictionResult.entries;
    contradictionsResolved = contradictionResult.resolvedCount;
    unresolvedContradictionCount = contradictionResult.unresolvedCount;
    contradictionOverlapNoopCount = contradictionResult.overlappingNoopCount;
    inferenceFailed ||= contradictionResult.inferenceFailed;
  }

  const condensation = await condenseEntries(current, provider);

  return {
    entries: condensation.entries,
    archived: condensation.archived,
    compoundsCreated: condensation.compoundsCreated,
    deduplicatedCount,
    duplicateScopeNarrowedCount,
    unresolvedDuplicateCount,
    duplicateOverlapNoopCount,
    contradictionsResolved,
    unresolvedContradictionCount,
    contradictionOverlapNoopCount,
    inferenceFailed: inferenceFailed || condensation.inferenceFailed,
  };
}
