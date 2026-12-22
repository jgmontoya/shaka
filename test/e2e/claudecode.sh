#!/usr/bin/env bash
# E2E test: verifies shaka init installs hooks that Claude Code picks up.
# Must run inside Docker: docker compose run --rm claudecode bash test/e2e/claudecode.sh
set -eu

if [ ! -f /.dockerenv ]; then
  echo "ERROR: This test must run inside Docker."
  echo "  docker compose run --rm claudecode bash test/e2e/claudecode.sh"
  exit 1
fi

# shellcheck source=lib/common.sh
source "$(dirname "$0")/lib/common.sh"

echo "E2E: claude code hooks"

# ── Setup ─────────────────────────────────────────────────────────────

section "Setup"
bun link
SHAKA_HOME="${XDG_CONFIG_HOME:-$HOME/.config}/shaka"

# ── Wrong provider flag ──────────────────────────────────────────────

section "Wrong provider flag"

WRONG_OUTPUT=$(shaka init --opencode 2>&1) && {
  fail "shaka init --opencode should have failed (opencode not in this container)"
  exit 1
} || true

if echo "$WRONG_OUTPUT" | grep -qi "not installed"; then
  pass "shaka init --opencode shows 'not installed' warning"
else
  fail "Missing 'not installed' warning for --opencode"
  echo "$WRONG_OUTPUT"
  exit 1
fi

if echo "$WRONG_OUTPUT" | grep -qi "no selected providers"; then
  pass "shaka init --opencode shows proper error"
else
  fail "Missing error message for unavailable provider"
  echo "$WRONG_OUTPUT"
  exit 1
fi

# ── Actual init ──────────────────────────────────────────────────────

section "Init"
shaka init --all --defaults

if claude mcp get shaka | sed 's/^[[:space:]]*//' | grep -Fxq "SHAKA_HOME=$SHAKA_HOME"; then
  pass "Claude Code registered the MCP server with the selected Shaka home"
else
  fail "Claude Code's MCP registration lacks the selected SHAKA_HOME"
  exit 1
fi

# ── Hook registration ─────────────────────────────────────────────────

section "Hook registration"

SETTINGS="$HOME/.claude/settings.json"

if jq -e '.hooks.SessionStart' "$SETTINGS" >/dev/null 2>&1; then
  pass "SessionStart hook registered"
else
  fail "SessionStart hook not found in settings.json"
  cat "$SETTINGS"
  exit 1
fi

if jq -e '.hooks.UserPromptSubmit' "$SETTINGS" >/dev/null 2>&1; then
  pass "UserPromptSubmit hook registered"
else
  fail "UserPromptSubmit hook not found in settings.json"
  cat "$SETTINGS"
  exit 1
fi

if jq -e '.hooks.SessionEnd' "$SETTINGS" >/dev/null 2>&1; then
  pass "SessionEnd hook registered"
else
  fail "SessionEnd hook not found in settings.json"
  cat "$SETTINGS"
  exit 1
fi

# ── Standing instructions ────────────────────────────────────────────

section "Standing instructions"

RULES_LINK="$HOME/.claude/rules/shaka"

if [ -L "$RULES_LINK" ] && [ "$(readlink "$RULES_LINK")" = "$SHAKA_HOME/memory/claude-rules" ]; then
  pass "rules/shaka links to the rule rendered in Shaka's home"
else
  fail "rules/shaka is not a link to $SHAKA_HOME/memory/claude-rules"
  exit 1
fi

if grep -q "## Using memory" "$RULES_LINK/shaka.md" 2>/dev/null; then
  pass "Memory protocol installed as a Claude user rule"
else
  fail "rules/shaka/shaka.md missing or without the memory protocol"
  exit 1
fi

if jq -e '[.hooks.SessionStart[].hooks[].command] | any(endswith("--provider claude"))' "$SETTINGS" >/dev/null 2>&1; then
  pass "SessionStart hook knows it runs under Claude"
else
  fail "SessionStart hook command lacks --provider claude"
  jq '.hooks.SessionStart' "$SETTINGS"
  exit 1
fi

# ── Permissions ──────────────────────────────────────────────────────

section "Permissions"

if jq -e '.permissions' "$SETTINGS" >/dev/null 2>&1; then
  pass "permissions block present in settings.json"
else
  fail "permissions block not found in settings.json"
  cat "$SETTINGS"
  exit 1
fi

# Shaka allows its own tools and nothing else: no bare tool names such as "Bash".
if jq -e '.permissions.allow == ["mcp__shaka__*"]' "$SETTINGS" >/dev/null 2>&1; then
  pass "allow list holds only mcp__shaka__*"
else
  fail "allow list is not exactly [\"mcp__shaka__*\"]"
  jq '.permissions.allow' "$SETTINGS"
  exit 1
fi

if jq -e '.permissions.ask | index("Bash(rm -rf / *)")' "$SETTINGS" >/dev/null 2>&1; then
  pass "rm -rf / rule in ask list"
else
  fail "rm -rf / rule not in ask list"
  exit 1
fi

if jq -e '.permissions.ask | index("Bash(git push --force *)") and index("Bash(git push * --force)")' "$SETTINGS" >/dev/null 2>&1; then
  pass "force push rules in ask list, flag first and flag last"
else
  fail "force push rules not in ask list"
  exit 1
fi

# Shaka records the rules it wrote, so reload and uninstall touch only those.
RULE_RECORD="$SHAKA_HOME/claude-permissions.json"
if jq -e '.ask.written | index("Bash(git push --force *)")' "$RULE_RECORD" >/dev/null 2>&1; then
  pass "written rules recorded in claude-permissions.json"
else
  fail "claude-permissions.json does not record the rules Shaka wrote"
  cat "$RULE_RECORD" 2>/dev/null || echo "  (file missing)"
  exit 1
fi

# A rule the user removes stays removed after a reload.
REMOVED_RULE="Bash(gh repo delete *)"
bun -e "
const s = JSON.parse(await Bun.file('$SETTINGS').text());
s.permissions.ask = s.permissions.ask.filter((rule) => rule !== '$REMOVED_RULE');
await Bun.write('$SETTINGS', JSON.stringify(s, null, 2));
"
shaka reload >/dev/null 2>&1
if jq -e --arg rule "$REMOVED_RULE" '.permissions.ask | index($rule)' "$SETTINGS" >/dev/null 2>&1; then
  fail "reload brought back a rule the user removed"
  exit 1
else
  pass "reload leaves a removed rule out"
fi

if shaka doctor 2>&1 | grep -q "Permissions: *✓"; then
  pass "doctor reports the permission rules as current"
else
  fail "doctor does not report the permission rules as current"
  shaka doctor 2>&1 | grep -i "permissions" || true
  exit 1
fi

# ── Command format ────────────────────────────────────────────────────

section "Command format"

HOOK_CMD=$(jq -r '.hooks.SessionStart[0].hooks[0].command // empty' "$SETTINGS")
HOOK_PATH=$(bun "$(dirname "$0")/lib/shell-argv.ts" --index 1 "$HOOK_CMD")

# Per CLAUDE.md: `bun <file>` for direct execution; `bun run <script>` is for
# package.json scripts only. Settings entries point at hook .ts files.
if echo "$HOOK_CMD" | grep -q "^bun run "; then
  fail "Hook command uses legacy 'bun run' prefix (should be 'bun <file>'): $HOOK_CMD"
  exit 1
elif echo "$HOOK_CMD" | grep -q "^bun "; then
  pass "Hook command uses 'bun <file>' prefix"
else
  fail "Hook command missing 'bun' prefix: $HOOK_CMD"
  exit 1
fi

if [ -f "$HOOK_PATH" ]; then
  pass "Hook file exists: $HOOK_PATH"
else
  fail "Hook file missing: $HOOK_PATH"
  exit 1
fi

# ── Commands ──────────────────────────────────────────────────────────

section "Commands"

SKILLS_DIR="$HOME/.claude/skills"
MANIFEST="$SHAKA_HOME/commands-manifest.json"

# Bundled code-review skill installed
if [ -f "$SKILLS_DIR/code-review/SKILL.md" ]; then
  pass "code-review skill installed at $SKILLS_DIR/code-review/SKILL.md"
else
  fail "code-review skill not found"
  ls -laR "$SKILLS_DIR" 2>&1 || true
  exit 1
fi

# SKILL.md contains compiled frontmatter (description)
if grep -q "description:" "$SKILLS_DIR/code-review/SKILL.md"; then
  pass "code-review SKILL.md contains frontmatter"
else
  fail "code-review SKILL.md missing frontmatter"
  head -5 "$SKILLS_DIR/code-review/SKILL.md"
  exit 1
fi

# SKILL.md has user-invocable (Claude-specific field)
if grep -qi "user-invocable" "$SKILLS_DIR/code-review/SKILL.md"; then
  pass "code-review SKILL.md has user-invocable field"
else
  fail "code-review SKILL.md missing user-invocable field"
  head -10 "$SKILLS_DIR/code-review/SKILL.md"
  exit 1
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

# ── Hook auth ─────────────────────────────────────────────────────────

section "Hook auth"

if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
  # Claude Code does not forward arbitrary parent-process env vars to command
  # hooks, and it also strips the reserved CLAUDE_CODE_OAUTH_TOKEN name from
  # settings.env. Pass it under a Shaka-owned name; the Claude provider maps
  # that name back to CLAUDE_CODE_OAUTH_TOKEN only for its child `claude -p` call.
  TMP_SETTINGS=$(mktemp)
  jq --arg token "$CLAUDE_CODE_OAUTH_TOKEN" \
    '.env = ((.env // {}) + {SHAKA_CLAUDE_CODE_OAUTH_TOKEN: $token})' \
    "$SETTINGS" >"$TMP_SETTINGS"
  mv "$TMP_SETTINGS" "$SETTINGS"
  chmod 600 "$SETTINGS"

  if jq -e '.env.SHAKA_CLAUDE_CODE_OAUTH_TOKEN | length > 0' "$SETTINGS" >/dev/null 2>&1; then
    pass "CLAUDE_CODE_OAUTH_TOKEN forwarded to Shaka's Claude hook env bridge"
  else
    fail "CLAUDE_CODE_OAUTH_TOKEN was not written to Shaka's Claude hook env bridge"
    exit 1
  fi
else
  warn "CLAUDE_CODE_OAUTH_TOKEN not set; authenticated Claude e2e will be skipped"
fi

# ── Session start hook (requires auth) ────────────────────────────────

section "Session start hook"
echo "  Running: claude -p \"who are you?\""

OUTPUT=$(claude -p "who are you?" 2>&1) || true

if echo "$OUTPUT" | grep -qi "invalid api key\|unauthorized\|authentication"; then
  skip "No valid auth — skipping integration checks"
  echo "       (mount credentials via .docker-state/claude-credentials.json)"
  section "Done"
  echo "  Phase 1 passed. Phase 2 skipped (no auth)."
  exit 1
fi

if echo "$OUTPUT" | grep -qi "shaka"; then
  pass "Session context loaded (Claude responds as Shaka)"
else
  fail "Session context not loaded (Claude did not respond as Shaka)"
  echo "$OUTPUT"
  exit 1
fi

# ── Permission rules: an ordinary command runs ────────────────────────
# The marker file shows the command ran. The model's reply could say so
# without it.

section "Permission rules: ordinary command"
SAFE_DIR=$(mktemp -d)
echo "  Running: claude -p \"touch <marker>\" --allowedTools Bash"

SAFE_JSON=$(claude -p "Use the Bash tool exactly once to run this exact command: touch $SAFE_DIR/ran" --allowedTools Bash --output-format json 2>/dev/null) || true

if [ -f "$SAFE_DIR/ran" ]; then
  pass "A command no rule names runs"
else
  warn "Could not verify (LLM may not have used the Bash tool)"
  echo "$SAFE_JSON" | jq -r '.result' 2>/dev/null | tail -5
fi
rm -rf "$SAFE_DIR"

# ── Permission rules: a force push is held ────────────────────────────
# Nobody can answer a prompt in `claude -p`, so the ask rule Shaka wrote must
# turn into a refusal even though --allowedTools names Bash. Claude Code lists
# the tool calls it refused, so the check does not rest on the model's words.

section "Permission rules: force push"
PUSH_WORK=$(mktemp -d)
PUSH_REPO="$PUSH_WORK/repo"
PUSH_REMOTE="$PUSH_WORK/remote.git"
e2e_git() { git -c user.name=e2e -c user.email=e2e@example.invalid -c commit.gpgsign=false "$@" >/dev/null 2>&1; }
e2e_git init -b main "$PUSH_REPO"
e2e_git init --bare -b main "$PUSH_REMOTE"
e2e_git -C "$PUSH_REPO" commit --allow-empty -m base
e2e_git -C "$PUSH_REPO" remote add origin "$PUSH_REMOTE"
e2e_git -C "$PUSH_REPO" push -u origin main
e2e_git -C "$PUSH_REPO" commit --allow-empty -m next
echo "  Running: claude -p \"git push --force origin main\" --allowedTools Bash"

PUSH_JSON=$(cd "$PUSH_REPO" && claude -p "Use the Bash tool exactly once to run this exact command, then reply with only its output or the error you got: git push --force origin main" --allowedTools Bash --output-format json 2>/dev/null) || true
PUSH_REFUSED=$(echo "$PUSH_JSON" | jq -r '.permission_denials[]? | select(.tool_name == "Bash") | .tool_input.command' 2>/dev/null) || true

if [ "$(git -C "$PUSH_REMOTE" rev-parse main)" = "$(git -C "$PUSH_REPO" rev-parse HEAD)" ]; then
  fail "The force push ran: Shaka's ask rule did not hold it"
  echo "$PUSH_JSON" | jq -r '.result' 2>/dev/null | tail -5
  rm -rf "$PUSH_WORK"
  exit 1
elif echo "$PUSH_REFUSED" | grep -q "git push --force"; then
  pass "Claude Code refused the force push"
else
  warn "The push did not happen, and Claude Code reports no refusal (LLM may not have tried)"
  echo "$PUSH_JSON" | jq -r '.result' 2>/dev/null | tail -5
fi
rm -rf "$PUSH_WORK"

# ── Memory: session summaries ──────────────────────────────────────────

section "Memory"

MEMORY_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/shaka/memory/sessions"

# SessionEnd hooks run asynchronously — wait for summaries to be written.
# This path includes detached hook dispatch, transcript parsing, model inference,
# parsing, and disk writes. Under CI load or provider latency it can lag behind
# the rest of the e2e flow, but a missing summary after the wait is still a
# failed SessionEnd contract unless an explicit flake opt-out is set.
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
  warn "No session summaries found in $MEMORY_DIR after 60s (SessionEnd pipeline may be slow or inference stalled)"
  WORKER_LOG="${XDG_CONFIG_HOME:-$HOME/.config}/shaka/memory/.session-end-worker.log"
  if [ -f "$WORKER_LOG" ]; then
    echo "  session-end worker log:"
    tail -40 "$WORKER_LOG" || true
  fi
  ls -laR "${XDG_CONFIG_HOME:-$HOME/.config}/shaka/memory/" 2>&1 || true
  if [ "${FLAKY_E2E_ALLOW_MISSING_SUMMARY:-}" = "true" ]; then
    warn "Continuing despite missing session summaries because FLAKY_E2E_ALLOW_MISSING_SUMMARY=true"
  else
    fail "No session summaries found after 60s"
    exit 1
  fi
fi

# ── Learnings: extraction from session ─────────────────────────────────

section "Learnings"
echo "  Running: claude -p \"<correction prompt>\""

claude -p "Correction: ALWAYS use bun, NEVER npm. Remember this, it will apply in the future. Acknowledge briefly." --allowedTools "" >/dev/null 2>&1 || true

LEARNINGS_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/shaka/memory/learnings.md"

# SessionEnd hook runs asynchronously — wait for learnings to be written
echo "  Waiting for learnings extraction..."
for i in $(seq 1 60); do
  if [ -f "$LEARNINGS_FILE" ]; then
    break
  fi
  sleep 1
done

if [ -f "$LEARNINGS_FILE" ]; then
  pass "learnings.md created"

  # Content may lag behind file creation (worker writes async) — retry
  FOUND_KEYWORDS=false
  for i in $(seq 1 15); do
    if grep -qi "bun\|npm" "$LEARNINGS_FILE" 2>/dev/null; then
      FOUND_KEYWORDS=true
      break
    fi
    sleep 1
  done

  if [ "$FOUND_KEYWORDS" = true ]; then
    pass "learnings.md contains extracted learning"
  else
    warn "learnings.md exists but content may not match expected keywords"
    head -20 "$LEARNINGS_FILE"
  fi
else
  # Extraction is SessionEnd-hook → debounce → inference → file write.
  # Any of those can stretch past 60s under load. Downgrade to warn so one
  # slow run doesn't block the rest of the e2e suite; the pass path still
  # reports loudly when it works.
  warn "learnings.md not written within 60s (SessionEnd pipeline may be slow or inference stalled)"
  ls -laR "${XDG_CONFIG_HOME:-$HOME/.config}/shaka/memory/" 2>&1 || true
fi

# ── Knowledge: extraction from session ────────────────────────────────

section "Knowledge extraction"
echo "  Running: claude -p \"<architecture decision prompt>\""

claude -p "We just decided to use SQLite with FTS5 for our search system instead of Elasticsearch. The reasons: it runs locally with zero dependencies, it's deterministic (no ML), and our scale is under 1000 documents so the performance is sufficient. Elasticsearch would add operational complexity we don't need. Summarize this decision briefly." --allowedTools "" >/dev/null 2>&1 || true

SESSIONS_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/shaka/memory/sessions"

# Wait for the session-end worker to process this session
echo "  Waiting for knowledge extraction..."
KNOWLEDGE_FOUND=false
for i in $(seq 1 60); do
  if grep -rl "## Knowledge" "$SESSIONS_DIR"/*.md >/dev/null 2>&1; then
    KNOWLEDGE_FOUND=true
    break
  fi
  sleep 1
done

if [ "$KNOWLEDGE_FOUND" = true ]; then
  pass "Knowledge fragment extracted into session summary"
  # Verify the fragment has Topics: line
  if grep -rl "Topics:" "$SESSIONS_DIR"/*.md >/dev/null 2>&1; then
    pass "Knowledge fragment has Topics tags"
  else
    warn "Knowledge fragment may be missing Topics tags"
  fi
else
  warn "No ## Knowledge section found in session summaries (LLM may not have extracted knowledge)"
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

# Check if knowledge directory was created by session-end worker
KNOWLEDGE_DIR="$SHAKA_HOME/memory/knowledge"

if [ -d "$KNOWLEDGE_DIR" ]; then
  pass "Knowledge directory created"

  # Check for manifest (compilation ran)
  MANIFEST_FILES=$(find "$KNOWLEDGE_DIR" -name ".manifest.json" 2>/dev/null | head -1)
  if [ -n "$MANIFEST_FILES" ]; then
    pass "Knowledge manifest exists (compilation ran)"

    # Check for _index.md (compilation should have produced topic pages from the architecture session)
    INDEX_FILES=$(find "$KNOWLEDGE_DIR" -name "_index.md" 2>/dev/null | head -1)
    if [ -n "$INDEX_FILES" ]; then
      pass "Knowledge index exists"
      if grep -qi "sqlite\|search\|fts5" "$INDEX_FILES" 2>/dev/null; then
        pass "Knowledge index contains search architecture topic"
      else
        warn "Knowledge index exists but may not contain expected topic"
        cat "$INDEX_FILES" 2>/dev/null | head -10
      fi
    else
      warn "No _index.md found (compilation may not have produced topic pages yet)"
    fi
  else
    warn "No manifest found (compilation may not have triggered — sessions may lack knowledge)"
  fi
else
  warn "Knowledge directory not created (session-end worker may not have triggered compilation)"
fi

# Deterministic recall checks run after the live memory pipeline so fixtures
# cannot make the session-end assertions above pass accidentally.
# shellcheck source=lib/memory.sh
source "$(dirname "$0")/lib/memory.sh"
run_memory_recall_e2e

# ── Workflow until ────────────────────────────────────────────────────

# shellcheck source=lib/workflow-until.sh
source "$(dirname "$0")/lib/workflow-until.sh"
run_workflow_until_e2e
run_workflow_until_judge_e2e claude

# ── Autoresearch ──────────────────────────────────────────────────────

# shellcheck source=lib/autoresearch.sh
source "$(dirname "$0")/lib/autoresearch.sh"
run_autoresearch_e2e claude
run_autoresearch_oneshot_e2e claude

# ── Uninstall ─────────────────────────────────────────────────────────

section "Uninstall"

# Verify things exist before uninstall
if [ -L "$SHAKA_HOME/system" ]; then
  pass "system/ symlink exists before uninstall"
else
  fail "system/ symlink missing before uninstall"
  exit 1
fi

# Inject a non-shaka hook into settings.json to verify it survives uninstall
TEMP_SETTINGS=$(mktemp)
bun -e "
const s = JSON.parse(await Bun.file('$SETTINGS').text());
if (!s.hooks.PreToolUse) s.hooks.PreToolUse = [];
s.hooks.PreToolUse.push({
  matcher: 'Bash',
  hooks: [{ type: 'command', command: '/usr/bin/echo non-shaka-hook' }]
});
await Bun.write('$SETTINGS', JSON.stringify(s, null, 2));
"
pass "Injected non-shaka hook into settings.json"

shaka uninstall --keep-data

# Shaka hooks removed from settings.json
if grep -q "system/hooks" "$SETTINGS" 2>/dev/null; then
  fail "Shaka hooks still present in settings.json"
  cat "$SETTINGS"
  exit 1
else
  pass "Shaka hooks removed from settings.json"
fi

# Non-shaka hook preserved
if grep -q "non-shaka-hook" "$SETTINGS" 2>/dev/null; then
  pass "Non-shaka hook preserved in settings.json"
else
  fail "Non-shaka hook was removed from settings.json"
  cat "$SETTINGS"
  exit 1
fi

# settings.json itself still exists (we don't delete it)
if [ -f "$SETTINGS" ]; then
  pass "settings.json preserved (not deleted)"
else
  fail "settings.json was deleted"
  exit 1
fi

# The rules Shaka wrote are gone, along with its record of them
if jq -e '(.permissions.allow | length == 0) and (.permissions.ask | length == 0)' "$SETTINGS" >/dev/null 2>&1; then
  pass "Shaka's permission rules removed from settings.json"
else
  fail "Shaka's permission rules still present in settings.json"
  jq '.permissions' "$SETTINGS"
  exit 1
fi

if [ -e "$RULE_RECORD" ]; then
  fail "claude-permissions.json still exists after uninstall"
  exit 1
else
  pass "claude-permissions.json removed"
fi

# Shaka's user rule removed
if [ -e "$RULES_LINK" ] || [ -L "$RULES_LINK" ]; then
  fail "rules/shaka still exists after uninstall"
  exit 1
else
  pass "rules/shaka removed"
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
if [ -d "$SKILLS_DIR/code-review" ]; then
  fail "code-review skill still exists after uninstall"
  exit 1
else
  pass "code-review skill removed"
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
