/**
 * Context measurement for `shaka doctor --context`.
 *
 * The session-start figures come from the same assembler the SessionStart hook
 * runs, so the report is the payload, not an estimate of it.
 *
 * Architecture: collectMeasurements() returns structured data (testable),
 * printMeasurement() handles all presentation (thin layer).
 */

import { join } from "node:path";
import { resolveShakaHome } from "../domain/config";
import {
  type AssembledSessionContext,
  assembleSessionContext,
  SESSION_CONTEXT_BUDGET_BYTES,
} from "../memory/session-context";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface Component {
  name: string;
  chars: number;
  detail: string;
  hook: string;
}

export interface FormatReminderComponents {
  full: Component;
  iteration: Component;
  minimal: Component;
  classificationPrompt: Component;
}

export interface ContextMeasurement {
  shakaHome: string;
  cwd: string;
  sessionStart: AssembledSessionContext;
  formatReminder: FormatReminderComponents | null;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const CHARS_PER_TOKEN = 3.5;

function estimateTokens(chars: number): number {
  return Math.round(chars / CHARS_PER_TOKEN);
}

function pct(part: number, total: number): string {
  return total > 0 ? `${((part / total) * 100).toFixed(1)}%` : "0%";
}

function fmt(n: number): string {
  return n.toLocaleString();
}

function bar(fraction: number, width = 30): string {
  const f = Number.isFinite(fraction) ? fraction : 0;
  const filled = Math.max(0, Math.min(width, Math.round(f * width)));
  return "█".repeat(filled) + "░".repeat(width - filled);
}

async function fileText(path: string): Promise<string> {
  try {
    const f = Bun.file(path);
    return (await f.exists()) ? await f.text() : "";
  } catch {
    return "";
  }
}

// ─── Measurement functions ───────────────────────────────────────────────────

async function measureFormatReminder(shakaHome: string): Promise<FormatReminderComponents> {
  const templatesDir = join(shakaHome, "system", "templates");

  const fullRaw = await fileText(join(templatesDir, "reminder-full.eta"));
  const iterRaw = await fileText(join(templatesDir, "reminder-iteration.eta"));
  const minRaw = await fileText(join(templatesDir, "reminder-minimal.eta"));
  const classRaw = await fileText(join(templatesDir, "classification-prompt.eta"));

  const stripEta = (s: string) => s.replace(/<%[\s\S]*?%>/g, "").trim();

  const typicalCapLine = "• Engineer → Engineer (subagent_type=Engineer)\n";
  const typicalToolLine = "• council — Multi-agent debate for complex decisions\n";
  const fullRendered =
    stripEta(fullRaw).length + typicalCapLine.length * 2 + typicalToolLine.length * 2;

  return {
    full: {
      name: "Format Reminder (FULL)",
      chars: fullRendered,
      detail: "Depth enforcement + capability/thinking hints",
      hook: "UserPromptSubmit",
    },
    iteration: {
      name: "Format Reminder (ITERATION)",
      chars: stripEta(iterRaw).length + typicalCapLine.length,
      detail: "Condensed iteration format reminder",
      hook: "UserPromptSubmit",
    },
    minimal: {
      name: "Format Reminder (MINIMAL)",
      chars: stripEta(minRaw).length,
      detail: "Minimal header-only format reminder",
      hook: "UserPromptSubmit",
    },
    classificationPrompt: {
      name: "Classification Prompt (AI inference)",
      chars: classRaw.length,
      detail: "Sent to inference model (NOT injected into conversation — internal cost only)",
      hook: "UserPromptSubmit (internal)",
    },
  };
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Collect context measurements for `cwd`.
 * Returns structured data — no side effects, no console output.
 */
export async function collectMeasurements(
  shakaHome: string,
  cwd = process.cwd(),
  now = new Date(),
): Promise<ContextMeasurement> {
  const sessionStart = await assembleSessionContext({ shakaHome, cwd, now });
  const formatReminder =
    sessionStart.reasoning.mode === "structured" ? await measureFormatReminder(shakaHome) : null;
  return { shakaHome, cwd, sessionStart, formatReminder };
}

// ─── Presentation ────────────────────────────────────────────────────────────

function printSessionStart(sessionStart: AssembledSessionContext): void {
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("  🚀 SESSION START HOOK (session.start → SessionStart)");
  console.log("  Fires at session start, resume and compaction. One budgeted payload.");
  console.log(
    "  Shown with the standing instructions, which providers that load them natively omit.",
  );
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log();

  const { mode, corePath } = sessionStart.reasoning;
  console.log(`  Reasoning: ${mode}`);
  if (mode !== "off") console.log(`  Reasoning core: ${corePath ?? "unavailable"}`);
  console.log();

  for (const section of sessionStart.sections) {
    const omitted = section.omitted > 0 ? `, ${section.omitted} omitted (pointer shown)` : "";
    console.log(`  ✦ ${section.id}`);
    console.log(
      `     ${fmt(section.bytes)} bytes  │  ${bar(section.bytes / SESSION_CONTEXT_BUDGET_BYTES)}  │  ${section.included} included${omitted}`,
    );
  }
  console.log();

  const budget = `${fmt(sessionStart.bytes)} / ${fmt(SESSION_CONTEXT_BUDGET_BYTES)} bytes`;
  console.log(
    `  SESSION START TOTAL: ${budget}  │  ~${fmt(estimateTokens(sessionStart.bytes))} tokens`,
  );
  console.log(
    `  ${bar(sessionStart.bytes / SESSION_CONTEXT_BUDGET_BYTES, 40)} ${pct(sessionStart.bytes, SESSION_CONTEXT_BUDGET_BYTES)}`,
  );
  console.log();
}

function printFormatReminder(reminder: FormatReminderComponents | null): void {
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("  📝 USER PROMPT SUBMIT HOOK (prompt.submit → UserPromptSubmit)");
  console.log(
    reminder
      ? "  Skips subagents, task notifications, agent-only T3 relays and task completions."
      : "  Format reminders are disabled in the default hook.",
  );
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log();
  if (!reminder) return;

  for (const c of [
    reminder.full,
    reminder.iteration,
    reminder.minimal,
    reminder.classificationPrompt,
  ]) {
    const tokens = estimateTokens(c.chars);
    const isInternal = c.hook.includes("internal");
    const prefix = isInternal ? "  ⚙ " : "  ✦ ";
    console.log(`${prefix}${c.name}`);
    console.log(`     ${fmt(c.chars)} chars  │  ~${fmt(tokens)} tokens`);
    console.log(`     ${c.detail}`);
    console.log();
  }

  console.log("  Each classified prompt gets one reminder. The estimate below assumes FULL.");
  console.log();
}

function printMeasurement(m: ContextMeasurement): void {
  console.log("╔══════════════════════════════════════════════════════════════════╗");
  console.log("║          SHAKA CONTEXT INJECTION MEASUREMENT                     ║");
  console.log("╚══════════════════════════════════════════════════════════════════╝");
  console.log();
  console.log(`📍 SHAKA_HOME: ${m.shakaHome}`);
  console.log(`📍 CWD: ${m.cwd}`);
  console.log(`📅 Measured at: ${new Date().toLocaleString()}`);
  console.log();

  printSessionStart(m.sessionStart);
  printFormatReminder(m.formatReminder);

  // ─── TOTAL COST PER SESSION ──────────────────────────────────────────────

  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("  📊 TOTAL CONTEXT COST PER SESSION");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log();

  const typicalMessages = 20;
  const reminderChars = (m.formatReminder?.full.chars ?? 0) * typicalMessages;

  if (m.formatReminder) {
    console.log(`  Scenario: ${typicalMessages} classified prompts at FULL depth`);
    console.log();
  }
  console.log("  ┌────────────────────────────┬──────────────┬──────────────────┐");
  console.log("  │ Component                  │ Bytes/Chars  │ ~Tokens          │");
  console.log("  ├────────────────────────────┼──────────────┼──────────────────┤");
  console.log(
    `  │ Session Start (once)       │ ${fmt(m.sessionStart.bytes).padStart(12)} │ ${fmt(estimateTokens(m.sessionStart.bytes)).padStart(16)} │`,
  );
  if (m.formatReminder) {
    console.log(
      `  │ Format Reminder (×${typicalMessages})      │ ${fmt(reminderChars).padStart(12)} │ ${fmt(estimateTokens(reminderChars)).padStart(16)} │`,
    );
  }
  console.log("  ├────────────────────────────┼──────────────┼──────────────────┤");

  const totalSession = m.sessionStart.bytes + reminderChars;
  console.log(
    `  │ TOTAL                      │ ${fmt(totalSession).padStart(12)} │ ${fmt(estimateTokens(totalSession)).padStart(16)} │`,
  );
  console.log("  └────────────────────────────┴──────────────┴──────────────────┘");
  console.log();
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
}

// ─── Entry point ─────────────────────────────────────────────────────────────

/**
 * Run context measurement and print results.
 * Called by `shaka doctor --context`; exits non-zero if the payload exceeds the budget.
 */
export async function measureContext(): Promise<void> {
  const measurement = await collectMeasurements(resolveShakaHome());
  printMeasurement(measurement);
  if (measurement.sessionStart.bytes > SESSION_CONTEXT_BUDGET_BYTES) {
    console.error(
      `Session-start payload is ${fmt(measurement.sessionStart.bytes)} bytes, over the ${fmt(SESSION_CONTEXT_BUDGET_BYTES)}-byte budget.`,
    );
    process.exitCode = 1;
  }
}
