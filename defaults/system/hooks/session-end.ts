#!/usr/bin/env bun
/**
 * SessionEnd hook — transcript summarization (fire-and-forget)
 *
 * Architecture:
 *   Dispatch (default): reads stdin → writes temp file → spawns detached worker → exits 0
 *   Worker (--worker <tmpfile>): reads temp file → inference → writes summary + learnings
 *
 * The dispatch process exits in milliseconds so the CLI is never blocked.
 * The worker runs detached and writes results to disk asynchronously.
 *
 * Provider detection: each provider names itself in `provider`, or the
 * Claude configurer passes `--provider`.
 * - Claude Code, Codex and Pi send { transcript_path, session_id, cwd }
 * - opencode sends { session_id, reason, cwd } (no transcript_path); the
 *   transcript comes from `opencode export`
 *
 * Fail-open: any error logs to stderr and exits 0.
 */

import { mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  type CaptureOrigin,
  type CaptureRecord,
  type CaptureResult,
  type CaptureSkipReason,
  type DownstreamStage,
  type NormalizedMessage,
  type ProviderName,
  type SessionMetadata,
  type SessionRewriteCounts,
  type SessionTranscript,
  appendMemoryEvent,
  buildSummarizationPrompt,
  compileKnowledge,
  excerptTranscript,
  hashSessionId,
  inference,
  isSubagent,
  loadConfig,
  mutateLearnings,
  parseClaudeCodeTranscript,
  parseGeneratedLearnings,
  parseGeneratedSummary,
  parseOpencodeTranscript,
  parsePiTranscript,
  prepareLearningStoreForMutation,
  readCodexTranscript,
  readExistingTopicTitles,
  resolveKnowledgeProjectDir,
  resolveShakaHome,
  rewriteSessionLearnings,
  runMaintenance,
  transcriptSkipReason,
  updateRollups,
  validateSessionRewriteInput,
  writeSummary,
} from "shaka";

/** Hook trigger events — Shaka canonical names */
export const TRIGGER = ["session.end"] as const;
export const HOOK_VERSION = "0.3.0";

/** Max transcript chars to send to inference (avoid token limits) */
const MAX_TRANSCRIPT_CHARS = 100_000;

/** CLI flag that switches to worker mode */
const WORKER_FLAG = "--worker";

interface SessionEndInput {
  session_id?: string;
  transcript_path?: string;
  reason?: string;
  cwd?: string;
  provider?: string;
}

/**
 * The hook input in `text`, or null when it is missing, not JSON or mistyped.
 * A null field counts as absent: Pi sends `transcript_path: null` for a
 * session it never saved.
 */
function parseSessionEndInput(text: string): SessionEndInput | null {
  try {
    const parsed: unknown = JSON.parse(text, (_key, value) => value ?? undefined);
    return isSessionEndInput(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Hook input as it crosses the JSON boundary: an object whose known fields are strings. */
function isSessionEndInput(value: unknown): value is SessionEndInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const fields = value as Record<keyof SessionEndInput, unknown>;
  return (["session_id", "transcript_path", "reason", "cwd", "provider"] as const).every(
    (field) => fields[field] === undefined || typeof fields[field] === "string",
  );
}

/** Type guard narrowing the on-wire `provider` string to ProviderName. */
function isProviderName(value: unknown): value is ProviderName {
  return value === "claude" || value === "opencode" || value === "codex" || value === "pi";
}

/**
 * Read stdin with timeout. Session-end hooks receive JSON on stdin.
 */
async function readStdin(timeout = 3000): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    const timer = setTimeout(() => resolve(data), timeout);
    process.stdin.on("data", (chunk) => {
      data += chunk.toString();
    });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolve(data);
    });
    process.stdin.on("error", () => {
      clearTimeout(timer);
      resolve("");
    });
  });
}

type TranscriptLoad =
  | { readonly status: "loaded"; readonly transcript: SessionTranscript }
  | { readonly status: "missing_transcript" | "unreadable_transcript" | "export_failed" };

/**
 * Read and parse transcript based on provider.
 * Each provider identifies itself via input.provider (set by configurer or debounce script).
 */
async function loadTranscript(input: SessionEndInput): Promise<TranscriptLoad> {
  switch (input.provider) {
    case "claude":
      return readTranscriptFile(input.transcript_path, (content) =>
        ownSession(parseClaudeCodeTranscript(content)),
      );
    case "codex":
      return readTranscriptFile(input.transcript_path, readCodexTranscript, true);
    case "pi":
      return readTranscriptFile(input.transcript_path, (content) =>
        ownSession(parsePiTranscript(content)),
      );
    case "opencode":
      return loadOpencodeTranscript(input.session_id);
    default:
      console.error(
        `Unknown provider "${input.provider}", falling back to opencode transcript parser`,
      );
      return loadOpencodeTranscript(input.session_id);
  }
}

/** Dispatch already exits for subagents, so these transcripts are the user's own sessions. */
function ownSession(messages: NormalizedMessage[]): SessionTranscript {
  return { messages, delegated: false };
}

async function readTranscriptFile(
  transcriptPath: string | undefined,
  read: (content: string) => SessionTranscript,
  findCompressedSibling = false,
): Promise<TranscriptLoad> {
  if (!transcriptPath) return { status: "missing_transcript" };

  let content: string;
  try {
    const file = await readTranscriptBytes(transcriptPath, findCompressedSibling);
    // Codex compresses older rollouts to .jsonl.zst.
    const plain = file.compressed ? Bun.zstdDecompressSync(file.bytes) : file.bytes;
    content = new TextDecoder().decode(plain);
  } catch {
    console.error(`Failed to read transcript: ${transcriptPath}`);
    return { status: "unreadable_transcript" };
  }
  return { status: "loaded", transcript: read(content) };
}

async function readTranscriptBytes(path: string, findCompressedSibling: boolean) {
  const compressed = path.endsWith(".zst");
  try {
    return { bytes: await Bun.file(path).bytes(), compressed };
  } catch (error) {
    if (
      !findCompressedSibling ||
      compressed ||
      (error as NodeJS.ErrnoException).code !== "ENOENT"
    ) {
      throw error;
    }
    return { bytes: await Bun.file(`${path}.zst`).bytes(), compressed: true };
  }
}

async function loadOpencodeTranscript(sessionId: string | undefined): Promise<TranscriptLoad> {
  if (!sessionId) return { status: "missing_transcript" };

  const result = await Bun.$`opencode export ${sessionId}`.quiet().nothrow();
  if (result.exitCode !== 0) {
    console.error(`opencode export failed (exit ${result.exitCode})`);
    return { status: "export_failed" };
  }

  const messages = parseOpencodeTranscript(result.stdout.toString());
  return { status: "loaded", transcript: ownSession(messages) };
}

/**
 * Save raw inference output to failed/ directory for debugging.
 * Returns the artifact path relative to the memory directory.
 */
async function saveFailedOutput(
  memoryDir: string,
  sessionId: string,
  rawOutput: string,
): Promise<string> {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const artifact = join("sessions", "failed", `${timestamp}-${sessionId.slice(0, 8)}.txt`);
  await mkdir(join(memoryDir, "sessions", "failed"), { recursive: true });
  await Bun.write(join(memoryDir, artifact), rawOutput);
  console.error(`Saved raw output to ${join(memoryDir, artifact)}`);
  return artifact;
}

function elapsedMs(start: number): number {
  return Math.round(performance.now() - start);
}

type Mark = (label: string, startMs: number, detail?: string) => void;

/**
 * Maintenance: consolidation, hierarchical generalization, and bounded auto-prune (fail-open).
 * Returns false when it failed.
 */
async function runMaintenanceStep(
  memoryDir: string,
  cwd: string,
  newLearningsCount: number,
  provider: ProviderName,
  mark: Mark,
): Promise<boolean> {
  const t = performance.now();
  try {
    const config = await loadConfig();
    if (config?.memory?.maintenance?.enabled !== false) {
      const maintenanceResult = await runMaintenance(memoryDir, cwd, newLearningsCount, {
        provider,
      });
      if (maintenanceResult.skipped) {
        mark("Maintenance skipped", t, maintenanceResult.reason ?? "");
      } else {
        const detail = [
          `condensed=${maintenanceResult.condensed ?? 0}`,
          `generalized=${maintenanceResult.generalized ?? 0}`,
          `pruned=${maintenanceResult.pruned ?? 0}`,
        ].join(", ");
        mark("Maintenance complete", t, detail);
      }
      return !maintenanceResult.failedSteps?.length;
    }
    mark("Maintenance disabled", t);
    return true;
  } catch (err) {
    console.error(`Maintenance failed: ${err instanceof Error ? err.message : String(err)}`);
    mark("Maintenance failed", t);
    return false;
  }
}

/** Knowledge compilation (own gating via manifest delta, fail-open). Returns false when it failed. */
async function runKnowledgeStep(
  memoryDir: string,
  cwd: string,
  provider: ProviderName,
  mark: Mark,
): Promise<boolean> {
  const t = performance.now();
  try {
    const config = await loadConfig();
    if (config?.memory?.knowledge_enabled !== false) {
      const inferFn = async (prompt: string): Promise<string> => {
        const res = await inference({ userPrompt: prompt, provider, timeout: 60000 });
        if (!res.success || !res.text) throw new Error(res.error ?? "inference failed");
        return res.text;
      };
      const result = await compileKnowledge(memoryDir, cwd, inferFn);
      if (result.sessionsProcessed === 0) {
        mark("Knowledge compilation skipped", t, "no unprocessed sessions");
      } else {
        mark(
          "Knowledge compilation complete",
          t,
          `${result.topicsCreated.length} created, ${result.topicsUpdated.length} updated`,
        );
      }
    } else {
      mark("Knowledge compilation disabled", t);
    }
    return true;
  } catch (err) {
    console.error(
      `Knowledge compilation failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    mark("Knowledge compilation failed", t);
    return false;
  }
}

/**
 * Spawn a session-end worker that can outlive the hook process.
 *
 * Bun cannot currently detach a child from its Windows job object
 * (oven-sh/bun#31603), so unref alone kills the worker when the dispatch
 * process exits. `cmd start` provides the required process breakaway.
 */
export async function spawnSessionEndWorker(tmpPath: string, logPath: string): Promise<void> {
  const stderr = Bun.file(logPath);

  if (process.platform === "win32") {
    const bootstrap = Bun.spawn(
      [
        "cmd.exe",
        "/d",
        "/c",
        "start",
        "",
        "/b",
        process.execPath,
        import.meta.path,
        WORKER_FLAG,
        tmpPath,
        "2>>",
        logPath,
      ],
      {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
      },
    );
    const exitCode = await bootstrap.exited;
    if (exitCode !== 0) {
      throw new Error(`Failed to launch detached session-end worker (exit ${exitCode})`);
    }
    return;
  }

  const proc = Bun.spawn([process.execPath, import.meta.path, WORKER_FLAG, tmpPath], {
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr,
  });
  proc.unref();
}

// ─── Dispatch (parent) ──────────────────────────────────────────────────────

/**
 * Dispatch mode: read stdin, write temp file, spawn background worker, exit 0.
 * This returns control to the CLI in milliseconds.
 */
async function dispatch() {
  if (isSubagent()) process.exit(0);

  const memoryDir = join(resolveShakaHome(), "memory");
  const input = parseSessionEndInput(await readStdin());
  if (!input) {
    console.error("Session-end hook input is not a valid hook input");
    await recordCapture(memoryDir, { outcome: "failed", stage: "input" });
    process.exit(0);
  }

  // Inject provider from --provider arg if not already set (Claude configurer passes this)
  const providerArgIdx = process.argv.indexOf("--provider");
  if (!input.provider && providerArgIdx !== -1) {
    input.provider = process.argv[providerArgIdx + 1];
  }

  const origin = captureOrigin(input);
  const tmpPath = join(
    memoryDir,
    `.session-end-input-${origin.sessionId.slice(0, 8)}-${process.pid}.json`,
  );
  try {
    // Write enriched payload to temp file so the worker can read it
    await mkdir(memoryDir, { recursive: true });
    await Bun.write(tmpPath, JSON.stringify(input));

    // Spawn detached worker — stderr goes to log file for diagnostics
    await spawnSessionEndWorker(tmpPath, join(memoryDir, ".session-end-worker.log"));
  } catch (err) {
    // The worker never started, so the handoff is dispatch's to clean up and report.
    console.error(
      `Failed to launch session-end worker: ${err instanceof Error ? err.message : String(err)}`,
    );
    await unlink(tmpPath).catch(() => {});
    await recordCapture(memoryDir, { ...origin, outcome: "failed", stage: "launch" });
  }
}

/** The session a hook input belongs to, with defaults for what it leaves out. */
function captureOrigin(input: SessionEndInput): CaptureOrigin {
  return {
    date: new Date().toISOString().slice(0, 10),
    cwd: input.cwd ?? process.cwd(),
    provider: isProviderName(input.provider) ? input.provider : "opencode",
    sessionId: input.session_id ?? "unknown",
  };
}

// ─── Worker ─────────────────────────────────────────────────────────────────

/**
 * Worker mode: read temp file, process transcript, write summary + learnings.
 * Runs as a detached background process — CLI is not waiting for this.
 */
async function worker(tmpPath: string) {
  const t0 = performance.now();
  const timings: string[] = [];

  function mark(label: string, startMs: number, detail = "") {
    const ms = elapsedMs(startMs);
    const line = `  [${ms}ms] ${label}${detail ? ` (${detail})` : ""}`;
    console.error(line);
    timings.push(line);
  }

  const memoryDir = join(resolveShakaHome(), "memory");
  const input = await readHandoff(tmpPath);
  if (!input) {
    await recordCapture(memoryDir, { outcome: "failed", stage: "input" });
    return;
  }

  const session: CaptureSession = { metadata: captureOrigin(input), memoryDir };
  const { provider, sessionId } = session.metadata;
  console.error(`Worker started: ${provider} session ${sessionId}`);

  const result = await captureSession(input, session, mark).catch((err: unknown): CaptureResult => {
    console.error(`Capture failed: ${err instanceof Error ? err.message : String(err)}`);
    return { outcome: "failed", stage: "internal" };
  });
  await recordCapture(memoryDir, { ...session.metadata, ...result });

  mark("Session-end worker total", t0, provider);

  // Write timing to file for diagnostics (fail-silent)
  const timingPath = join(memoryDir, ".timing-session-end.log");
  await Bun.write(timingPath, `${new Date().toISOString()}\n${timings.join("\n")}\n`).catch(
    () => {},
  );
}

interface CaptureSession {
  readonly metadata: CaptureOrigin;
  readonly memoryDir: string;
}

/** The hook input dispatch handed this worker, then delete it; null when unusable. */
async function readHandoff(tmpPath: string): Promise<SessionEndInput | null> {
  try {
    const input = parseSessionEndInput(await Bun.file(tmpPath).text());
    if (!input) console.error("Session-end handoff is not a valid hook input");
    return input;
  } catch {
    console.error(`Failed to read session-end handoff: ${tmpPath}`);
    return null;
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

/** Record how this capture attempt ended, so fail-open failures stay visible. */
async function recordCapture(memoryDir: string, record: CaptureRecord): Promise<void> {
  try {
    await appendMemoryEvent(memoryDir, {
      v: 1,
      at: new Date().toISOString(),
      operation: "capture",
      ...record,
    });
  } catch (err) {
    console.error(
      `Failed to record capture outcome: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function skipCapture(reason: CaptureSkipReason): CaptureResult {
  console.error(`Skipping summarization: ${reason}`);
  return { outcome: "skipped", reason };
}

/** Summarize the session and update memory; returns how the attempt ended. */
async function captureSession(
  input: SessionEndInput,
  session: CaptureSession,
  mark: Mark,
): Promise<CaptureResult> {
  const { metadata, memoryDir } = session;
  const { cwd, provider, sessionId } = metadata;

  let t = performance.now();
  const load = await loadTranscript(input);
  if (load.status !== "loaded") return skipCapture(load.status);
  const skipReason = transcriptSkipReason(load.transcript);
  if (skipReason) return skipCapture(skipReason);
  const { messages } = load.transcript;
  mark("Loaded transcript", t, `${messages.length} messages`);

  const excerpt = excerptTranscript(messages, MAX_TRANSCRIPT_CHARS);

  // Prepare learning storage before title-driven inference. Summary writing remains fail-open.
  t = performance.now();
  const learningPreparation = await prepareLearningExtraction(memoryDir);
  const existingTitles = learningPreparation.existingTitles;
  mark("Loaded existing learnings", t, `${existingTitles.length} titles`);

  // Load existing knowledge topic titles for tag convergence (fail-open)
  t = performance.now();
  const knowledgeDir = await resolveKnowledgeProjectDir(memoryDir, cwd);
  const existingTopicTitles = await readExistingTopicTitles(knowledgeDir);
  mark("Loaded topic titles", t, `${existingTopicTitles.length} topics`);

  // Build prompt (single call produces summary + learnings + knowledge)
  const prompt = buildSummarizationPrompt(excerpt, metadata, existingTitles, existingTopicTitles);

  // Call inference — pass the session's originating provider as a hint so
  // the dispatch target and the model string (resolved inside inference())
  // are always the same CLI, by construction.
  console.error(`  Calling inference (provider: ${provider})...`);
  t = performance.now();
  const result = await inference({
    userPrompt: prompt,
    provider,
    timeout: 60000,
  });
  mark("Inference complete", t, result.success ? "ok" : "failed");
  const { attempts } = result;

  if (!result.success || !result.text) {
    console.error(`Inference failed: ${result.error ?? "no response"}`);
    return { outcome: "failed", stage: "inference", attempts };
  }

  // Parse the summary output (## Learnings section is stripped from body).
  // The session's own metadata names the file, never the model's echo of it.
  const summary = parseGeneratedSummary(result.text, metadata);
  if (!summary) {
    console.error("Failed to parse inference output as summary");
    const artifact = await saveFailedOutput(memoryDir, sessionId, result.text);
    return { outcome: "failed", stage: "parse_output", artifact, attempts };
  }

  // Write summary to disk
  t = performance.now();
  await writeSummary(memoryDir, summary);
  mark("Summary written", t);

  const downstreamFailures: DownstreamStage[] = [];

  // Extract and write learnings (fail-open: summary already written)
  t = performance.now();
  const learnings = await extractAndWriteLearnings(
    result.text,
    metadata,
    memoryDir,
    learningPreparation.learningWriteAllowed,
  );
  if (learnings.failed) downstreamFailures.push("learnings");
  mark("Learnings extraction", t, `${learnings.maintenanceEligible} new`);

  // Update rolling summaries (fail-open: session summary already written)
  t = performance.now();
  const summaryText = `### ${summary.title}\n\n${summary.body}`;
  try {
    if (!(await updateRollups(memoryDir, summaryText, cwd, provider))) {
      downstreamFailures.push("rollups");
    }
  } catch (err) {
    console.error(`Rollups update failed: ${err instanceof Error ? err.message : String(err)}`);
    downstreamFailures.push("rollups");
  }
  mark("Rollups update", t);

  // Maintenance: consolidation, hierarchical generalization, and bounded auto-prune (fail-open)
  if (!(await runMaintenanceStep(memoryDir, cwd, learnings.maintenanceEligible, provider, mark))) {
    downstreamFailures.push("maintenance");
  }

  // Knowledge compilation (own gating via manifest delta, fail-open)
  if (!(await runKnowledgeStep(memoryDir, cwd, provider, mark))) {
    downstreamFailures.push("knowledge");
  }

  return downstreamFailures.length > 0
    ? { outcome: "published", attempts, downstreamFailures }
    : { outcome: "published", attempts };
}

/** Existing-title snapshot plus the write decision established before inference. */
export interface LearningExtractionPreparation {
  readonly existingTitles: readonly string[];
  readonly learningWriteAllowed: boolean;
}

export async function prepareLearningExtraction(
  memoryDir: string,
): Promise<LearningExtractionPreparation> {
  try {
    const readiness = await prepareLearningStoreForMutation(memoryDir, ["active"]);
    const active = readiness.active;
    if (!active) throw new Error("Active learning readiness was not established");
    return {
      existingTitles: active.document.entries.map((entry) => entry.title),
      learningWriteAllowed: true,
    };
  } catch (error) {
    console.error(
      `Learning storage readiness failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { existingTitles: [], learningWriteAllowed: false };
  }
}

/** Outcome of the session's learning rewrite. */
export interface LearningsWriteResult {
  /** Committed appends, rewrites and reinforcements, which gate maintenance. */
  readonly maintenanceEligible: number;
  /**
   * True when the reply's learnings could not be written: its Learnings
   * section is missing or malformed, storage was unusable, or the rewrite
   * threw. A section that says `None.` is not a failure.
   */
  readonly failed: boolean;
}

const LEARNINGS_FAILED: LearningsWriteResult = { maintenanceEligible: 0, failed: true };

/**
 * Parse and commit the session's complete learning rewrite without affecting summary success.
 */
export async function extractAndWriteLearnings(
  rawOutput: string,
  metadata: SessionMetadata,
  memoryDir: string,
  learningWriteAllowed: boolean,
): Promise<LearningsWriteResult> {
  if (!learningWriteAllowed) {
    console.error("Learnings write disabled because storage readiness failed");
    return LEARNINGS_FAILED;
  }

  try {
    const sessionHash = hashSessionId(metadata.sessionId);
    const extracted = parseGeneratedLearnings(rawOutput);
    if (extracted.status === "missing") {
      console.error("Learnings extraction missing; preserving prior session contributions");
      return LEARNINGS_FAILED;
    }
    if (extracted.status === "malformed") {
      console.error(`Learnings extraction malformed: ${extracted.issues.join(" ")}`);
      return LEARNINGS_FAILED;
    }

    const validation = validateSessionRewriteInput(extracted.entries, {
      date: metadata.date,
      sessionHash,
      currentCwd: metadata.cwd,
    });
    if (!validation.ok) {
      console.error(
        `Learnings extraction malformed: ${validation.issues.map((issue) => issue.message).join(" ")}`,
      );
      return LEARNINGS_FAILED;
    }

    let committedCounts: SessionRewriteCounts | undefined;
    await mutateLearnings(memoryDir, (entries) => {
      const rewrite = rewriteSessionLearnings(entries, validation.extracted, validation.context);
      committedCounts = rewrite.counts;
      return [...rewrite.entries];
    });
    if (!committedCounts) throw new Error("Learning rewrite completed without outcome counts");
    const maintenanceEligible =
      committedCounts.appended + committedCounts.rewritten + committedCounts.reinforced;
    console.error(
      [
        "Committed learning rewrite",
        `appended=${committedCounts.appended}`,
        `rewritten=${committedCounts.rewritten}`,
        `reinforced=${committedCounts.reinforced}`,
        `suppressed=${committedCounts.suppressed}`,
        `ambiguous=${committedCounts.ambiguousTitles}`,
        `primary-exposures-removed=${committedCounts.primaryExposuresRemoved}`,
        `orphans-removed=${committedCounts.orphansRemoved}`,
        `durable-retained=${committedCounts.durableEntriesRetained}`,
      ].join(" "),
    );
    return { maintenanceEligible, failed: false };
  } catch (err) {
    console.error(
      `Learnings extraction failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return LEARNINGS_FAILED;
  }
}

// The work is awaited at top level: on Windows, Bun exits mid-await when a
// floating promise awaits a rejecting Bun.file() read (oven-sh/bun#39787).
if (import.meta.main) {
  const workerIdx = process.argv.indexOf(WORKER_FLAG);

  if (workerIdx !== -1) {
    // Worker mode: process the session in background
    const tmpPath = process.argv[workerIdx + 1];
    if (!tmpPath) {
      console.error("Worker mode requires a temp file path");
      process.exit(0);
    }
    await worker(tmpPath).catch((err) => {
      console.error(
        `Session-end worker error: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(0);
    });
  } else {
    // Dispatch mode: read stdin, spawn worker, exit immediately
    await dispatch().catch((err) => {
      console.error(`Session-end hook error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(0);
    });
  }
}
