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
  SESSION_CONTEXT_BUDGET_BYTES,
  type SessionContext,
  assembleSessionContext,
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
  sessionStart: SessionContext;
  formatReminder: FormatReminderComponents;
  security: Component;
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

async function fileCharCount(path: string): Promise<number> {
  try {
    const f = Bun.file(path);
    return (await f.exists()) ? (await f.text()).length : 0;
  } catch {
    return 0;
  }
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

async function measureSecurityValidator(shakaHome: string): Promise<Component> {
  const chars = await fileCharCount(join(shakaHome, "system", "security", "patterns.yaml"));
  return {
    name: "Security Patterns",
    chars: 0,
    detail: `patterns.yaml (${fmt(chars)} chars) loaded internally, NOT injected into context`,
    hook: "PreToolUse (internal)",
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
  const [sessionStart, formatReminder, security] = await Promise.all([
    assembleSessionContext({ shakaHome, cwd, now }),
    measureFormatReminder(shakaHome),
    measureSecurityValidator(shakaHome),
  ]);
  return { shakaHome, cwd, sessionStart, formatReminder, security };
}

// ─── Presentation ────────────────────────────────────────────────────────────

function printSessionStart(sessionStart: SessionContext): void {
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("  🚀 SESSION START HOOK (session.start → SessionStart)");
  console.log("  Fires at session start, resume and compaction. One budgeted payload.");
  console.log(
    "  Shown with the standing instructions, which providers that load them natively omit.",
  );
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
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

  // ─── USER PROMPT SUBMIT BREAKDOWN ────────────────────────────────────────

  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("  📝 USER PROMPT SUBMIT HOOK (prompt.submit → UserPromptSubmit)");
  console.log("  Fires on EVERY user message. Classifies depth, injects reminder.");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log();

  for (const c of [
    m.formatReminder.full,
    m.formatReminder.iteration,
    m.formatReminder.minimal,
    m.formatReminder.classificationPrompt,
  ]) {
    const tokens = estimateTokens(c.chars);
    const isInternal = c.hook.includes("internal");
    const prefix = isInternal ? "  ⚙ " : "  ✦ ";
    console.log(`${prefix}${c.name}`);
    console.log(`     ${fmt(c.chars)} chars  │  ~${fmt(tokens)} tokens`);
    console.log(`     ${c.detail}`);
    console.log();
  }

  console.log("  Note: Only ONE reminder variant is injected per message (based on");
  console.log("  AI classification). FULL is the most common.");
  console.log();

  // ─── PRE-TOOL-USE ────────────────────────────────────────────────────────

  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("  🔒 SECURITY VALIDATOR HOOK (tool.before → PreToolUse)");
  console.log("  Fires before Bash/Edit/Write/Read. No context injected.");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log();
  console.log(`  ⚙ ${m.security.name}`);
  console.log(`     ${m.security.detail}`);
  console.log("     Returns JSON decisions only — no tokens added to conversation.");
  console.log();

  // ─── TOTAL COST PER SESSION ──────────────────────────────────────────────

  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("  📊 TOTAL CONTEXT COST PER SESSION");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log();

  const fullReminderChars = m.formatReminder.full.chars;
  const typicalMessages = 20;

  console.log("  Scenario: Typical session (~20 messages, mostly FULL depth)");
  console.log();
  console.log("  ┌────────────────────────────┬──────────────┬──────────────────┐");
  console.log("  │ Component                  │ Bytes/Chars  │ ~Tokens          │");
  console.log("  ├────────────────────────────┼──────────────┼──────────────────┤");
  console.log(
    `  │ Session Start (once)       │ ${fmt(m.sessionStart.bytes).padStart(12)} │ ${fmt(estimateTokens(m.sessionStart.bytes)).padStart(16)} │`,
  );
  console.log(
    `  │ Format Reminder (×${typicalMessages})      │ ${fmt(fullReminderChars * typicalMessages).padStart(12)} │ ${fmt(estimateTokens(fullReminderChars * typicalMessages)).padStart(16)} │`,
  );
  console.log("  ├────────────────────────────┼──────────────┼──────────────────┤");

  const totalSession = m.sessionStart.bytes + fullReminderChars * typicalMessages;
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
