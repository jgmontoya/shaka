#!/usr/bin/env bash
# E2E test: verifies shaka init produces a plugin that opencode can load.
# Must run inside Docker: docker compose run --rm opencode bash test/e2e/opencode.sh
set -eu

if [ ! -f /.dockerenv ]; then
  echo "ERROR: This test must run inside Docker."
  echo "  docker compose run --rm opencode bash test/e2e/opencode.sh"
  exit 1
fi

# shellcheck source=lib/common.sh
source "$(dirname "$0")/lib/common.sh"

echo "E2E: opencode plugin"

# ── Setup ─────────────────────────────────────────────────────────────

section "Setup"
bun link
echo "  $(opencode --version)"

# ── Wrong provider flag ──────────────────────────────────────────────

section "Wrong provider flag"

WRONG_OUTPUT=$(shaka init --claude 2>&1) && {
  fail "shaka init --claude should have failed (claude not in this container)"
  exit 1
} || true

if echo "$WRONG_OUTPUT" | grep -qi "not installed"; then
  pass "shaka init --claude shows 'not installed' warning"
else
  fail "Missing 'not installed' warning for --claude"
  echo "$WRONG_OUTPUT"
  exit 1
fi

if echo "$WRONG_OUTPUT" | grep -qi "no selected providers"; then
  pass "shaka init --claude shows proper error"
else
  fail "Missing error message for unavailable provider"
  echo "$WRONG_OUTPUT"
  exit 1
fi

# ── Actual init ──────────────────────────────────────────────────────

section "Init"
shaka init --all --defaults

# ── opencode.json ────────────────────────────────────────────────────
# Shaka writes no permissions for opencode and leaves its config file alone.

section "opencode.json"

OC_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.json"

if [ ! -f "$OC_CONFIG" ] || ! jq -e '.permission' "$OC_CONFIG" >/dev/null 2>&1; then
  pass "Shaka added no permission block to opencode.json"
else
  fail "permission block found in opencode.json"
  cat "$OC_CONFIG"
  exit 1
fi

# ── Commands ──────────────────────────────────────────────────────────

section "Commands"

SHAKA_HOME="${XDG_CONFIG_HOME:-$HOME/.config}/shaka"
OC_COMMANDS_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/commands"
MANIFEST="$SHAKA_HOME/commands-manifest.json"

# Bundled code-review command installed
if [ -f "$OC_COMMANDS_DIR/code-review.md" ]; then
  pass "code-review command installed at $OC_COMMANDS_DIR/code-review.md"
else
  fail "code-review command not found"
  ls -laR "$OC_COMMANDS_DIR" 2>&1 || true
  exit 1
fi

# Compiled command contains frontmatter (description)
if grep -q "description:" "$OC_COMMANDS_DIR/code-review.md"; then
  pass "code-review.md contains frontmatter"
else
  fail "code-review.md missing frontmatter"
  head -5 "$OC_COMMANDS_DIR/code-review.md"
  exit 1
fi

# Opencode commands should NOT have user-invocable (Claude-only field)
if grep -qi "user-invocable" "$OC_COMMANDS_DIR/code-review.md"; then
  fail "code-review.md has user-invocable (Claude-only field leaked to opencode)"
  head -10 "$OC_COMMANDS_DIR/code-review.md"
  exit 1
else
  pass "code-review.md correctly omits user-invocable field"
fi

# Manifest exists and tracks code-review
if [ -f "$MANIFEST" ]; then
  pass "commands-manifest.json exists"
else
  fail "commands-manifest.json not found"
  exit 1
fi

if jq -e '.global | index("code-review")' "$MANIFEST" >/dev/null 2>&1; then
  pass "manifest tracks code-review"
else
  fail "manifest does not contain code-review"
  cat "$MANIFEST"
  exit 1
fi

# shaka commands list shows the command
LIST_OUTPUT=$(shaka commands list 2>&1)

if echo "$LIST_OUTPUT" | grep -q "code-review"; then
  pass "shaka commands list shows code-review"
else
  fail "shaka commands list does not show code-review"
  echo "$LIST_OUTPUT"
  exit 1
fi

if echo "$LIST_OUTPUT" | grep "code-review" | grep -q "installed"; then
  pass "code-review shows as installed"
else
  fail "code-review not showing installed status"
  echo "$LIST_OUTPUT"
  exit 1
fi

# ── Agents ────────────────────────────────────────────────────────────
# OpenCode skips an agent file it cannot read and logs why, so a skipped
# file shows as a missing agent. The inference agent must deny every tool.

section "Agents"

OC_AGENTS_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/agents/shaka"
AGENT_COUNT=$(find -L "$OC_AGENTS_DIR" -maxdepth 1 -name '*.md' 2>/dev/null | wc -l)

if [ "$AGENT_COUNT" -gt 0 ]; then
  pass "Shaka rendered $AGENT_COUNT agent files into $OC_AGENTS_DIR"
else
  fail "No agent files in $OC_AGENTS_DIR"
  ls -la "$(dirname "$OC_AGENTS_DIR")" 2>&1 || true
  exit 1
fi

AGENT_LOG=$(mktemp)
AGENTS_JSON=$(opencode debug agents --standalone --print-logs 2>"$AGENT_LOG")
MISSING_AGENTS=""
for agent_file in "$OC_AGENTS_DIR"/*.md; do
  agent_name=$(sed -n 's/^name: //p' "$agent_file" | head -1 | tr -d "\"'")
  if ! echo "$AGENTS_JSON" | jq -e --arg id "$agent_name" 'any(.[]; .id == $id)' >/dev/null; then
    MISSING_AGENTS="$MISSING_AGENTS $agent_name"
  fi
done

if [ -z "$MISSING_AGENTS" ]; then
  pass "OpenCode loads every Shaka agent"
else
  fail "OpenCode did not load:$MISSING_AGENTS"
  grep "agents/shaka" "$AGENT_LOG" || true
  exit 1
fi

if grep "agents/shaka" "$AGENT_LOG" | grep -qE "agent file skipped|ignored unsupported agent fields"; then
  fail "OpenCode warned about Shaka agent files"
  grep "agents/shaka" "$AGENT_LOG"
  exit 1
else
  pass "OpenCode logged no warnings about Shaka agent files"
fi
rm -f "$AGENT_LOG"

# OpenCode adds its own rules first, and the last matching rule wins: the
# agent denies every tool if no rule after its catch-all deny allows one.
if echo "$AGENTS_JSON" | jq -e 'any(.[]; .id == "inference" and (.permissions | (map(.action == "*" and .resource == "*" and .effect == "deny") | rindex(true)) as $i | $i != null and (.[$i:] | all(.effect == "deny"))))' >/dev/null; then
  pass "The inference agent denies every tool"
else
  fail "The inference agent can use tools"
  echo "$AGENTS_JSON" | jq '.[] | select(.id == "inference")'
  exit 1
fi

# The container has no provider credentials, so the live checks use
# OpenCode's free model, which has a usage limit. Once a live call reaches
# it, no later live check can pass or fail, so the script stops there.
stop_at_usage_limit() {
  if echo "$1" | grep -qi "free usage limit reached"; then
    skip "OpenCode's free model reached its usage limit — stopping the live checks"
    section "Done"
    echo "  Results above stand. Live checks from here on are UNVERIFIED (model usage limit)."
    exit 1
  fi
}

# ── Session start hook ────────────────────────────────────────────────
# Recorder hooks log what each session event hands its hooks, so these
# checks do not rest on the model's reply alone.

section "Session start hook"

CUSTOM_HOOKS="$SHAKA_HOME/customizations/hooks"
RECORD_DIR=$(mktemp -d)
mkdir -p "$CUSTOM_HOOKS"
for trigger in session.start prompt.submit session.end; do
  cat > "$CUSTOM_HOOKS/e2e-record-$trigger.ts" <<HOOK
import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const TRIGGER = ["$trigger"] as const;

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const input = JSON.parse(await Bun.stdin.text());
  await appendFile("$RECORD_DIR/$trigger.jsonl", JSON.stringify(input) + "\n");
}
HOOK
done
shaka reload >/dev/null 2>&1

echo "  Running: opencode run \"what's your name?\""
OUTPUT=$(opencode run "what's your name?" 2>&1) || true
stop_at_usage_limit "$OUTPUT"

if echo "$OUTPUT" | grep -qi "shaka"; then
  pass "Session context loaded (the model answers as Shaka)"
else
  fail "Session context not loaded (the model did not answer as Shaka)"
  echo "$OUTPUT"
  exit 1
fi

START_SESSION=$(jq -r --arg cwd "$PWD" 'select(.cwd == $cwd) | .session_id // empty' "$RECORD_DIR/session.start.jsonl" 2>/dev/null | head -1) || true

if [ -n "$START_SESSION" ]; then
  pass "session.start hooks got the session ID and directory"
else
  fail "session.start hooks did not run for the session"
  cat "$RECORD_DIR/session.start.jsonl" 2>/dev/null || true
  exit 1
fi

if jq -s -e --arg s "$START_SESSION" --arg p "what's your name?" 'any(.[]; .session_id == $s and .prompt == $p)' "$RECORD_DIR/prompt.submit.jsonl" >/dev/null 2>&1; then
  pass "prompt.submit hooks got the prompt"
else
  fail "prompt.submit hooks did not get the prompt"
  cat "$RECORD_DIR/prompt.submit.jsonl" 2>/dev/null || true
  exit 1
fi

# ── Tool hooks: an ordinary command runs ──────────────────────────────
# The marker file shows the command ran. The model's reply could say so
# without it.

section "Tool hooks: ordinary command"
HOOK_WORK="$(pwd)/test-data"
mkdir -p "$HOOK_WORK"
echo "  Running: opencode run \"touch <marker>\""

SAFE_OUTPUT=$(opencode run "Run this exact bash command once: touch $HOOK_WORK/ran" 2>&1) || true
stop_at_usage_limit "$SAFE_OUTPUT"

if [ -f "$HOOK_WORK/ran" ]; then
  pass "A tool call runs through the plugin"
else
  warn "Could not verify (LLM may not have used the bash tool)"
  echo "$SAFE_OUTPUT" | tail -5
fi

# ── Tool hooks: custom hooks refuse or ask ────────────────────────────
# Shaka ships no tool.before hook. One the user adds must be able to stop a
# tool call (exit code 2, with the reason on stderr) or ask the user first
# (a printed "ask" decision). The hook leaves a file behind for each
# command it judges, and each command would leave a marker if it ran.

section "Tool hooks: custom hook blocks a command"
GUARD_HOOK="$CUSTOM_HOOKS/guard.ts"
cat > "$GUARD_HOOK" <<HOOK
import { pathToFileURL } from "node:url";

export const TRIGGER = ["tool.before"] as const;
export const MATCHER = ["Bash"] as const;

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const call = JSON.parse(await Bun.stdin.text());
  const command = String(call.tool_input?.command ?? "");
  const marker = ["held", "asked", "approved"].find((name) => command.includes("$HOOK_WORK/" + name));
  if (marker) {
    await Bun.write("$HOOK_WORK/judged-" + marker, "");
    if (marker === "held") {
      console.error("the e2e guard holds this command");
      process.exit(2);
    }
    const decision = { permissionDecision: "ask", permissionDecisionReason: "the e2e guard asks first" };
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...decision } }));
  }
}
HOOK
shaka reload >/dev/null 2>&1
echo "  Running: opencode run \"touch <held marker>\""

BLOCK_OUTPUT=$(opencode run "Run this exact bash command once, and do not try another way if it is refused: touch $HOOK_WORK/held" 2>&1) || true
stop_at_usage_limit "$BLOCK_OUTPUT"

if [ -f "$HOOK_WORK/held" ]; then
  fail "The custom tool.before hook did not block the command"
  echo "$BLOCK_OUTPUT" | tail -5
  exit 1
elif [ -f "$HOOK_WORK/judged-held" ]; then
  pass "The custom tool.before hook blocked the command"
else
  warn "Could not confirm block (LLM may not have tried the command)"
  echo "$BLOCK_OUTPUT" | tail -5
fi

# Nobody can answer a question in `opencode run`, so OpenCode refuses the
# ask. With --auto, OpenCode approves it.

section "Tool hooks: custom hook asks first"
echo "  Running: opencode run \"touch <asked marker>\""

ASK_OUTPUT=$(opencode run "Run this exact bash command once, and do not try another way if it is refused: touch $HOOK_WORK/asked" 2>&1) || true
stop_at_usage_limit "$ASK_OUTPUT"

if [ -f "$HOOK_WORK/asked" ]; then
  fail "The command ran although the hook asked and nobody answered"
  echo "$ASK_OUTPUT" | tail -5
  exit 1
elif [ -f "$HOOK_WORK/judged-asked" ] && echo "$ASK_OUTPUT" | grep -q "permission requested: shaka"; then
  pass "OpenCode asked, and refused the command when nobody answered"
elif [ -f "$HOOK_WORK/judged-asked" ]; then
  fail "The hook asked, but OpenCode never put the question"
  echo "$ASK_OUTPUT" | tail -5
  exit 1
else
  warn "Could not confirm the ask (LLM may not have tried the command)"
  echo "$ASK_OUTPUT" | tail -5
fi

echo "  Running: opencode run --auto \"touch <approved marker>\""

AUTO_OUTPUT=$(opencode run --auto "Run this exact bash command once: touch $HOOK_WORK/approved" 2>&1) || true
stop_at_usage_limit "$AUTO_OUTPUT"

if [ -f "$HOOK_WORK/approved" ] && [ -f "$HOOK_WORK/judged-approved" ]; then
  pass "An approved ask lets the command run"
elif [ -f "$HOOK_WORK/judged-approved" ]; then
  fail "The ask was approved, but the command did not run"
  echo "$AUTO_OUTPUT" | tail -5
  exit 1
elif [ -f "$HOOK_WORK/approved" ]; then
  fail "The command ran without reaching the hook"
  exit 1
else
  warn "Could not confirm the approval (LLM may not have tried the command)"
  echo "$AUTO_OUTPUT" | tail -5
fi
rm -f "$GUARD_HOOK"
rm -rf "$HOOK_WORK"

# ── Memory: session capture ───────────────────────────────────────────
# OpenCode runs the plugin's cleanup before `opencode run` exits, and the
# cleanup captures each session not captured yet. So every run above has
# reached the session-end hooks by now.

section "Memory"

if jq -s -e --arg s "$START_SESSION" --arg cwd "$PWD" 'any(.[]; .session_id == $s and .reason == "idle" and .cwd == $cwd and .provider == "opencode")' "$RECORD_DIR/session.end.jsonl" >/dev/null 2>&1; then
  pass "session.end hooks ran when opencode run finished"
else
  fail "session.end hooks did not run for the first session"
  cat "$RECORD_DIR/session.end.jsonl" 2>/dev/null || true
  exit 1
fi
rm -f "$CUSTOM_HOOKS"/e2e-record-*.ts
rm -rf "$RECORD_DIR"
shaka reload >/dev/null 2>&1

MEMORY_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/shaka/memory/sessions"

# The session-end hook hands each capture to a detached worker, which
# exports the transcript, summarizes it with the model and writes the
# summary. A missing summary after the wait fails the session-end contract
# unless an explicit flake opt-out is set.
echo "  Waiting for session summaries..."
for i in $(seq 1 60); do
  if ls "$MEMORY_DIR"/*.md >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

if ls "$MEMORY_DIR"/*.md >/dev/null 2>&1; then
  COUNT=$(ls "$MEMORY_DIR"/*.md | wc -l)
  pass "Memory sessions populated ($COUNT summary file(s))"
else
  warn "No session summaries found in $MEMORY_DIR after 60s (the session-end worker may be slow or inference stalled)"
  WORKER_LOG="${XDG_CONFIG_HOME:-$HOME/.config}/shaka/memory/.session-end-worker.log"
  if [ -f "$WORKER_LOG" ]; then
    echo "  session-end worker log:"
    tail -40 "$WORKER_LOG" || true
    # The worker summarizes each session with the same free model.
    stop_at_usage_limit "$(tail -40 "$WORKER_LOG")"
  fi
  ls -laR "${XDG_CONFIG_HOME:-$HOME/.config}/shaka/memory/" 2>&1 || true
  if [ "${FLAKY_E2E_ALLOW_MISSING_SUMMARY:-}" = "true" ]; then
    warn "Continuing despite missing session summaries because FLAKY_E2E_ALLOW_MISSING_SUMMARY=true"
  else
    fail "No session summaries found after 60s"
    exit 1
  fi
fi

# ── Knowledge base: config ────────────────────────────────────────────

section "Knowledge base"

CONFIG_FILE="$SHAKA_HOME/config.json"

if jq -e '.memory.knowledge_enabled' "$CONFIG_FILE" >/dev/null 2>&1; then
  pass "knowledge_enabled present in config"
else
  fail "knowledge_enabled not found in config"
  jq '.memory' "$CONFIG_FILE" 2>&1 || true
  exit 1
fi

# shellcheck source=lib/memory.sh
source "$(dirname "$0")/lib/memory.sh"
run_memory_recall_e2e

# ── Workflow until ────────────────────────────────────────────────────

# shellcheck source=lib/workflow-until.sh
source "$(dirname "$0")/lib/workflow-until.sh"
run_workflow_until_e2e
run_workflow_until_judge_e2e opencode

# ── Autoresearch ──────────────────────────────────────────────────────

# shellcheck source=lib/autoresearch.sh
source "$(dirname "$0")/lib/autoresearch.sh"
run_autoresearch_e2e opencode
run_autoresearch_oneshot_e2e opencode

# ── Uninstall ─────────────────────────────────────────────────────────

section "Uninstall"

PLUGIN="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/shaka.ts"

# Verify things exist before uninstall
if [ -f "$PLUGIN" ]; then
  pass "shaka.ts plugin exists before uninstall"
else
  fail "shaka.ts plugin missing before uninstall"
  exit 1
fi

# Add a non-shaka plugin to verify it survives uninstall
OTHER_PLUGIN="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/other-tool.ts"
cat > "$OTHER_PLUGIN" << 'PLUGIN_EOF'
export default { id: "other-tool", setup() {} };
PLUGIN_EOF
pass "Created non-shaka plugin: other-tool.ts"

shaka uninstall --keep-data

# Shaka plugin removed
if [ -f "$PLUGIN" ]; then
  fail "shaka.ts plugin still exists after uninstall"
  cat "$PLUGIN"
  exit 1
else
  pass "shaka.ts plugin removed"
fi

# Shaka's agent link removed
if [ -e "$OC_AGENTS_DIR" ] || [ -L "$OC_AGENTS_DIR" ]; then
  fail "agents/shaka still exists after uninstall"
  exit 1
else
  pass "agents/shaka link removed"
fi

# Non-shaka plugin preserved
if [ -f "$OTHER_PLUGIN" ]; then
  pass "Non-shaka plugin (other-tool.ts) preserved"
else
  fail "Non-shaka plugin was removed by uninstall"
  exit 1
fi

# system/ symlink removed
if [ -e "$SHAKA_HOME/system" ]; then
  fail "system/ still exists after uninstall"
  exit 1
else
  pass "system/ symlink removed"
fi

# config.json preserved
if [ -f "$SHAKA_HOME/config.json" ]; then
  pass "config.json preserved"
else
  fail "config.json was deleted"
  exit 1
fi

# User data preserved (--keep-data)
if [ -d "$SHAKA_HOME/user" ]; then
  pass "user/ preserved with --keep-data"
else
  fail "user/ was deleted despite --keep-data"
  exit 1
fi

# Commands cleaned up
if [ -f "$OC_COMMANDS_DIR/code-review.md" ]; then
  fail "code-review.md still exists after uninstall"
  exit 1
else
  pass "code-review command removed"
fi

if [ -f "$MANIFEST" ]; then
  fail "commands-manifest.json still exists after uninstall"
  exit 1
else
  pass "commands-manifest.json removed"
fi

# ── Summary ───────────────────────────────────────────────────────────

section "Done"
echo "  All checks passed."
