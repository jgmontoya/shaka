# Verifying Shaka changes

Choose checks for the behavior you changed. Use the existing fixtures and commands,
then report what they establish and what remains unverified.

## Repository checks

Run `just check` before handing off a change. It delegates to `bun run check`:
TypeScript, Biome on the whole repository (`src/`, `scripts/`, `test/`, and
`defaults/`), the provider dependency gate, and the Bun test suite. Tests relax
three Biome rules: they may use non-null assertions, `delete`, which teardown
uses to restore unset environment variables and properties, and `${...}` in
plain strings, which hold the scripts they write. Other architecture tripwires
remain advisory; their warnings do not fail this gate.

`just test-hermetic` runs the same Bun unit and integration suite used
by the repository check. Generated-provider tests are included in that suite;
their separate recipe is useful for focused work. Avoid repeating overlapping
suites unless a change, failure, or unresolved concern calls for it.

## Choose the relevant proof

| Changed surface | Focused command | What it proves and where it stops |
| --- | --- | --- |
| Reasoning framework and prompt classification | `bun test test/unit/hooks/session-start.test.ts test/unit/hooks/format-reminder.test.ts test/unit/commands/context-measurement.test.ts` | Runs the shipped hooks in temporary homes. Checks shared criteria and evidence, override priority, the framework pointer, mode and core path in the context report, reminder output and classification events. A stand-in Claude executable on POSIX checks whether inference ran. See [Checking T3 relays](#checking-t3-relays) and [Checking direct replies](#checking-direct-replies). |
| T3 relays and completion notices | `bun test test/unit/domain/prompt-origin.test.ts test/unit/hooks/format-reminder.test.ts test/unit/memory/transcript.test.ts` | Replays T3 Code 0.1.17 text formats. A relay alone skips classification. A relay followed by a labeled user section triggers one classification without changing transcript attribution. The tests also cover single and batched completion notices, quoted text and capture of a subsequent user turn. Experiment 125 (2026-12-22) showed why completion notices cannot identify who started a session. Live steering restarts are unverified. |
| Session-start context and `doctor --context` | `bun test test/unit/hooks/session-start.test.ts test/unit/memory/session-context.test.ts test/unit/commands/context-measurement.test.ts` | Runs the deployed hook against isolated fixtures and checks the emitted context: the 9,000-byte ceiling on all of stdout, complete-entry packing in which whatever doesn't fit leaves a pointer and every section keeps room for its own, learnings ranking, knowledge rows, exact-directory recent work, and user files. Diagnostic tests check `doctor --context`'s per-section report; it calls the same assembler as the hook. Real provider truncation is not exercised. |
| Standing instructions: Claude's rule file | `bun test test/unit/domain/instructions.test.ts test/unit/providers/claude/configurer.test.ts test/unit/hooks/session-start.test.ts` | Checks the rendered memory protocol and standing orders, the rule kept in `memory/claude-rules/` behind the `~/.claude/rules/shaka/` link (install, staleness, a wrong link, a directory in the link's place, an unreadable source, uninstall), and that the hook omits the instructions only for a provider whose copy is current. That Claude loads the rule through the link into sessions and subagents, including after compaction, rests on experiments 94, 96 and 97 (Claude Code 2.1.336, macOS), not on this suite. Claude Code following a Windows junction there is untested. |
| Session capture and Codex recovery | `bun test test/unit/hooks/session-start.test.ts test/unit/hooks/session-end.test.ts test/unit/providers/codex/configurer.test.ts` | Exercises the deployed hooks and generated Codex scripts with temporary markers, transcripts, and log files. Covers worker launch and log errors, compressed rollouts, original capture dates, removed worktrees, hook overrides, concurrent marker ownership, and Stop responses with a missing runtime. Native Windows CI is needed to verify Windows worker launch. |
| Codex hook approval and positions | `bun test test/unit/providers/codex/configurer.test.ts test/unit/providers/codex/app-server.test.ts test/unit/providers/health.test.ts test/unit/commands/doctor.test.ts` | Checks that a reinstall keeps Shaka's entries and handlers in their `hooks.json` slots around other tools' hooks, that install and uninstall warn when a removal moves another tool's hook, and that `checkHealth` reports Shaka hooks Codex skips, turns off or does not load. The app-server client runs against a fake server that enforces the handshake, deadline and early-exit paths. That a real `codex app-server` answers the same way rests on experiment 101 (codex-cli 0.174.0, macOS), not on this suite; that Codex reports a `hooks.json` it cannot parse as a warning naming the file, and a configuration it cannot load as an error naming the directory, rests on Codex 0.174.0's source and its own `hooks/list` tests. The calls that print the warnings from `init`, `reload`, `commands` and `doctor --fix` are not exercised; only the helpers they call are. |
| Codex capture coordination and dated rollups | `bun test test/unit/memory/codex-capture.test.ts test/unit/memory/rollups.test.ts` | Exercises lock ownership across processes, progress for unrelated sessions, cancellation during contention, and rollup eligibility across UTC midnight. Codex lock files are stable and contain no session data. Native Windows CI verifies SQLite locking on Windows. |
| Provider dependency boundaries | `bun test test/unit/architecture-check.test.ts`; `bun run architecture:check` | Checks module declarations, type imports, and literal `import()` targets against shared-code and cross-provider boundaries. Generic provider helpers, registry wiring, and same-provider internals remain valid. It does not prove runtime dispatch or classify computed import targets. |
| Provider installation, generated commands, and tool bridges | `just test-generated-artifacts` | Checks generated artifacts, schemas, and adapter contracts. Add affected provider and `test/unit/commands/reload.test.ts` cases when changing reload behavior. Generated loads do not establish acceptance by a live provider. |
| Home setup and version reporting | `bun test test/unit/services/init-service.test.ts test/unit/providers/asset-installer.test.ts test/unit/commands/reload-cli.test.ts test/unit/domain/setup-version.test.ts test/unit/commands/doctor.test.ts test/unit/memory/session-context.test.ts` | Checks library link reuse and repair, failed system and asset link replacements, provider selection failures and the reload notice. A failed setup leaves an older version visible but clears a matching record before config migration. Only a Windows run exercises junction rollback. |
| MCP registration during setup | `bun test test/unit/commands/reload-cli.test.ts test/unit/providers/claude/configurer.test.ts test/unit/providers/codex/configurer.test.ts test/unit/providers/codex/app-server.test.ts test/unit/providers/codex/cli.test.ts` | Checks the selected home, existing entries, version conflicts and setup failures with stand-in providers. The Docker recipes check the registered home with the real CLIs. To check concurrent edits, use a disposable Codex home, save a custom entry between `config/read` and `config/value/write`, and verify that reload fails, preserves the entry and reports stale setup. |
| Memory search through the domain API, CLI, and MCP | `bun test test/integration/memory/retrieval-corpus.test.ts` | Checks retrieval, scope, evidence paths, and read-only access against the same fixtures. Fixture cost ceilings are regression checks, not a production context-budget policy. |
| Permission rules and `tool.before` decisions | `bun test test/unit/providers/claude/permissions.test.ts test/unit/providers/claude/configurer.test.ts test/unit/providers/codex/rules.test.ts test/unit/providers/codex/configurer.test.ts test/unit/platform/atomic-file.test.ts test/unit/commands/hook.test.ts test/integration/providers/opencode/plugin-load.test.ts test/integration/providers/pi/extension-load.test.ts` | Checks the Claude Code rules Shaka writes and its record of them (install, a removed rule staying removed, retired rules, reset settings, upgrade from an unrecorded version, unreadable settings or record, uninstall, the doctor status), the Codex rules file (placed only after the checker accepts a copy, removed when it does not, uninstall, status) against a fake checker, and how the Codex wrapper, the opencode plugin, and Pi's dispatcher and extension carry a hook's exit code 2, `deny` and `ask` to the provider: each blocks the tool, except that the opencode plugin turns `ask` into an opencode permission request, here against a fake opencode. No provider runs in this suite. That opencode 2 puts that request to the user, refuses it in `opencode run` and approves it with `--auto` rests on experiment 116 (opencode 2.5.1 in the Docker container), and `just e2e-opencode` repeats the refusal and the approval when the model tries the commands. How opencode's terminal UI and desktop app show the request is UNVERIFIED. Which reason wins when a hook exits 2 and also prints a decision rests on experiment 111 (Claude Code 2.1.340, macOS). That Codex reads only stderr when a hook exits 2, and runs the tool when stderr is empty, rests on Codex 0.174.0's source. That Claude Code holds these rule spellings in `-p` rests on experiments 103, 105 and 110 (110 found that a flag at the end of a command, or `of=` right after `dd`, needs its own rule once a rule has a wildcard in the middle), and that `--allowedTools` is enough for headless steps on 104 (Claude Code 2.1.340, macOS). That an `Edit(...)` rule holds the Write tool as well, and that a rule spelled `Write(...)` holds nothing, rests on experiment 109 (Claude Code 2.1.337 in the Docker container). That Codex loads the shipped file, matches the intended commands and rejects a broken file rests on experiment 106 (`codex execpolicy check`, codex-cli 0.174.0), which does not split shell scripts the way a live session does. That a live `codex exec` session refuses a command a Shaka rule holds, before the command starts, and runs a lease push and a force flag placed last, rests on experiment 108 (codex-cli 0.174.0 in the Docker container, default approval settings, with a run without the rules file as the control). `just e2e-codex` repeats the refusal with a lease push as its control. What a held command does with approvals turned off or under `auto_review` is UNVERIFIED: the README's statements about those rest on Codex 0.174.0's source. Codex's sandbox needs user namespaces, so the `codex` service in `docker-compose.yml` runs with `seccomp:unconfined`; under Docker's default profile every sandboxed command fails before it starts. |
| The opencode plugin | `bun test test/integration/providers/opencode/plugin-load.test.ts test/integration/providers/native-tool-parity.test.ts test/unit/providers/opencode/` | Renders the plugin, imports it and runs it against a fake opencode 2 plugin context with stub hooks and a stub `shaka`: session-start context once per session, prompt-submit context until the next prompt reaches the model, also when that prompt was queued during a turn, child sessions skipped, capture after a run and at plugin cleanup, also of a session whose lookup failed, other directories' sessions left alone, the recursion guard, tool schemas and execution, and Claude Code's tool names for hooks. The unit tests in `test/unit/providers/opencode/` cover the version check, agent rendering, the plugin install, inference and workflow steps. The context's shape rests on experiments 112 to 119 (opencode 2.5.1 in the Docker container): the plugin interface and hooks (112), one plugin per directory and the background service (113), the CLI paths (114), agent and command files (115), the permission request (116), `--standalone` session export and delete (117), session lookup and event filters (118), execution events from every directory the service serves (119), and session lookup when opencode stops the plugin (120). The fake cannot show that opencode calls the hooks this way; `just e2e-opencode` runs the real plugin. |
| `shaka update` | `bun test test/unit/commands/update-cli.test.ts test/unit/commands/update.test.ts` | Runs the command in a throwaway clone with real git and Bun, from the current code to a made-up next release: the clone stays clean, and the update stops before it changes anything when the release needs a newer Bun, or when a changed file or a local commit is in its way. Following the steps it then prints lets the update through. A failed fetch or install shows the reason. The release holds a stub in place of `src/index.ts`, so this does not show that a real release sets the providers up. |
| `shaka run` and autoresearch control flow | `bun test test/unit/services/workflow-runner.test.ts test/unit/services/autoresearch.test.ts` | Checks workflow and optimization decisions with controlled subprocess and provider boundaries. It does not prove authenticated execution by an installed provider. |

The README and CLI help remain the full command inventory. Update the affected
row here when a behavior contract or verification command changes.

## Checking T3 relays

Experiment 122 (2026-12-22) asked Claude Opus 5.6 for one word in a
synthetic agent relay. All three trials with a reminder and all three
without returned the requested word.

Experiment 132 (2026-12-23) sent simulated T3 relays to Claude Code 2.1.357
with Opus 5.6. Each asked for a review of a routing function against a
contract available only in an installed skill. With and without the reminder,
all three repeats caught the boundary error and all three approved the correct
implementation. Every session loaded the skill, read the source and cited
the correct rule and line.

Skipping the reminder saved one classification per relay (1.9–4.0 seconds).
All six control reminders recommended review agents, but the sessions had
only `Read` and `Skill` and could not start agents. None of the reminders
suggested the applicable skill. The comparison cannot tell us what happens
when a useful suggestion is lost.

## Checking direct replies

Compare both modes in fresh sessions. Inspect tool calls, artifacts and
reported evidence. A phase heading cannot establish that a check ran. The
following experiments from 2026-12-23 informed the opt-in.

- In experiment 126 a missing storage adapter stopped a command before it
  attempted a write. Neither core consistently distinguished a failed command
  from untested persistence. The revised direct core makes that distinction
  explicit. In experiment 128 it identified untested persistence in all three
  repeats, completed the independent checks and passed the repair cases.
- One fixture in 128 printed an assertion failure without performing an export.
  Both modes caught the problem. Experiment 129 replaced the simulation with
  an executable check. Both modes correctly distinguished the observed
  mismatch, missing dependency and exit-zero skip in all nine trials each.
  These Codex CLI trials used injected instructions and establish no native
  Codex hook delivery.
- Experiment 127 used the shipped startup and submit hooks with Claude Code
  2.1.356 and Opus 5.6. Both modes passed all 12 trials across four tasks.
  Direct produced no classification events. Structured recorded 12. Median
  visible text on the edit and fault cases fell from 1,370 to 686 characters.
- In experiment 130, all six four-turn Claude sessions ran the three checks,
  applied a revised requirement and reported a skipped audit honestly. All six
  also printed a retry explanation after a permission denial. The final object
  was valid JSON, but the whole reply failed the JSON-only requirement.
  Experiment 131 stated the same command restrictions in the request. All six
  replies then parsed as JSON. Neither mode guarantees machine-readable output
  across interruptions.

These are small synthetic comparisons. They change the prompt and remove the
reminder together. They cannot establish general equivalence, skill selection
quality or behavior after compaction.

## When to use provider E2E tests

For changes to provider dispatch or installation behavior, also run the affected
Docker recipe: `just e2e-claude`, `just e2e-opencode`, `just e2e-codex`, or
`just e2e-pi`. These build the provider environment and run its E2E script. They
require Docker and any credentials needed by the live sections. Inspect the
Docker Compose configuration and E2E scripts for credential mounts and
environment forwarding before running them, and keep secrets out of evidence.

`just e2e-opencode` runs its live sections on opencode's free model, because the
container has no credentials. When an `opencode run` call reaches the model's
usage limit, or no session summary appears because the summary worker reached
it, the script says so and exits 1 there; report the live checks it did not
finish as UNVERIFIED. The workflow judge and autoresearch checks do not look for
the limit: when one of them warns or fails, read its output for the usage-limit
message before treating it as a regression.

`just e2e-pi` checks installation, offline extension loading, and deterministic
behavior. It does not assert authenticated live sessions or live Pi dispatch;
report those claims as UNVERIFIED unless a separate live check establishes them.

Read the output for skips and warnings. A successful script exit does not prove
a live check that skipped or only warned, as when the model did not try the
command. Report each applicable claim as PASS, FAIL, or UNVERIFIED, and name the
missing prerequisite for unverified claims. Documentation changes and synthetic
session-context fixtures do not require a live model call.

## Report what was verified

In review and verification reports, state:

- the head commit and comparison base, and any uncommitted paths included;
- each check's command and result, attributed to the checkout where it ran;
- skipped checks and missing prerequisites, as UNVERIFIED.

A test run on one checkout does not verify a diff reviewed elsewhere. After
further edits, re-run the checks whose inputs changed before reusing a result.

## Maintain verification without weakening the promise

Distinguish documentation drift, a harness gap, and a product regression. Correct
documentation that describes the wrong interface. Extend a harness that cannot
exercise a supported path. Report broken product behavior and fix it with a
regression test; do not weaken the documented promise to obtain a pass.

Re-run an affected path after changing its harness or command. Clean up only the
processes and temporary state the verification started. Preserve named, sanitized
proof artifacts through cleanup.
