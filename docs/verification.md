# Verifying Shaka changes

Choose checks for the behavior you changed. Use the existing fixtures and commands,
then report what they establish and what remains unverified.

## Repository checks

Run `just check` before handing off a change. It delegates to `bun run check`:
TypeScript, Biome on the whole repository (`src/`, `scripts/`, `test/`, and
`defaults/`), the provider dependency gate, and the Bun test suite. Tests relax
two Biome rules: non-null assertions are allowed, and so is `delete`, which test
teardown uses to restore unset environment variables and properties. Other
architecture tripwires remain advisory; their warnings do not fail this gate.

`just test-hermetic` runs the same Bun unit and integration suite used
by the repository check. Generated-provider tests are included in that suite;
their separate recipe is useful for focused work. Avoid repeating overlapping
suites unless a change, failure, or unresolved concern calls for it.

## Choose the relevant proof

| Changed surface | Focused command | What it proves and where it stops |
| --- | --- | --- |
| Session-start context and `doctor --context` | `bun test test/unit/hooks/session-start.test.ts test/unit/memory/session-context.test.ts test/unit/commands/context-measurement.test.ts` | Runs the deployed hook against isolated fixtures and checks the emitted context: the 9,000-byte ceiling on all of stdout, complete-entry packing in which whatever doesn't fit leaves a pointer and every section keeps room for its own, learnings ranking, knowledge rows, exact-directory recent work, and user files. Diagnostic tests check `doctor --context`'s per-section report; it calls the same assembler as the hook. Real provider truncation is not exercised. |
| Standing instructions: Claude's rule file | `bun test test/unit/domain/instructions.test.ts test/unit/providers/claude/configurer.test.ts test/unit/hooks/session-start.test.ts` | Checks the rendered memory protocol and standing orders, the rule kept in `memory/claude-rules/` behind the `~/.claude/rules/shaka/` link (install, staleness, a wrong link, a directory in the link's place, an unreadable source, uninstall), and that the hook omits the instructions only for a provider whose copy is current. That Claude loads the rule through the link into sessions and subagents, including after compaction, rests on experiments 94, 96 and 97 (Claude Code 2.1.336, macOS), not on this suite. Claude Code following a Windows junction there is untested. |
| Session capture and Codex recovery | `bun test test/unit/hooks/session-start.test.ts test/unit/hooks/session-end.test.ts test/unit/providers/codex/configurer.test.ts` | Exercises the deployed hooks and generated Codex scripts with temporary markers, transcripts, and log files. Covers worker launch and log errors, compressed rollouts, original capture dates, removed worktrees, hook overrides, concurrent marker ownership, and Stop responses with a missing runtime. Native Windows CI is needed to verify Windows worker launch. |
| Codex hook approval and positions | `bun test test/unit/providers/codex/configurer.test.ts test/unit/providers/codex/app-server.test.ts test/unit/providers/health.test.ts test/unit/commands/doctor.test.ts` | Checks that a reinstall keeps Shaka's entries and handlers in their `hooks.json` slots around other tools' hooks, that install and uninstall warn when a removal moves another tool's hook, and that `checkHealth` reports Shaka hooks Codex skips, turns off or does not load. The app-server client runs against a fake server that enforces the handshake, deadline and early-exit paths. That a real `codex app-server` answers the same way rests on experiment 101 (codex-cli 0.174.0, macOS), not on this suite; that Codex reports a `hooks.json` it cannot parse as a warning naming the file, and a configuration it cannot load as an error naming the directory, rests on Codex 0.174.0's source and its own `hooks/list` tests. The calls that print the warnings from `init`, `reload`, `commands` and `doctor --fix` are not exercised; only the helpers they call are. |
| Codex capture coordination and dated rollups | `bun test test/unit/memory/codex-capture.test.ts test/unit/memory/rollups.test.ts` | Exercises lock ownership across processes, progress for unrelated sessions, cancellation during contention, and rollup eligibility across UTC midnight. Codex lock files are stable and contain no session data. Native Windows CI verifies SQLite locking on Windows. |
| Provider dependency boundaries | `bun test test/unit/architecture-check.test.ts`; `bun run architecture:check` | Checks module declarations, type imports, and literal `import()` targets against shared-code and cross-provider boundaries. Generic provider helpers, registry wiring, and same-provider internals remain valid. It does not prove runtime dispatch or classify computed import targets. |
| Provider installation, generated commands, and tool bridges | `just test-generated-artifacts` | Checks generated artifacts, schemas, and adapter contracts. Add affected provider and `test/unit/commands/reload.test.ts` cases when changing reload behavior. Generated loads do not establish acceptance by a live provider. |
| Memory search through the domain API, CLI, and MCP | `bun test test/integration/memory/retrieval-corpus.test.ts` | Checks retrieval, scope, evidence paths, and read-only access against the same fixtures. Fixture cost ceilings are regression checks, not a production context-budget policy. |
| Security decisions and event logs | `bun test test/unit/security test/unit/hooks/security-validator.test.ts`; `just test-generated-artifacts` when the hook's output changes | Checks validation rules, the rules shipped in `patterns.yaml` against real commands, and the deployed security hook: its exact confirmation output, the rule named in each message, and the logged event. The generated-artifact lane runs the shipped hook through the generated Codex wrapper (a confirmation becomes a denial that names the rule) and feeds the generated opencode plugin a stand-in hook printing the same output (a confirmation becomes a warning, a block an error carrying the hook's message). The opencode plugin starts hooks with the test process's startup environment, so the shipped hook is not run there: it would log to the developer's own Shaka home. That Claude Code accepts the confirmation output and holds the tool for approval in `manual`, `auto` and `bypassPermissions` modes rests on experiment 102 (Claude Code 2.1.339, macOS, headless), not on this suite; an interactive prompt, subagents and other modes are untested. It does not establish that every live provider dispatches the hook. |
| `shaka run` and autoresearch control flow | `bun test test/unit/services/workflow-runner.test.ts test/unit/services/autoresearch.test.ts` | Checks workflow and optimization decisions with controlled subprocess and provider boundaries. It does not prove authenticated execution by an installed provider. |

The README and CLI help remain the full command inventory. Update the affected
row here when a behavior contract or verification command changes.

## When to use provider E2E tests

For changes to provider dispatch or installation behavior, also run the affected
Docker recipe: `just e2e-claude`, `just e2e-opencode`, `just e2e-codex`, or
`just e2e-pi`. These build the provider environment and run its E2E script. They
require Docker and any credentials needed by the live sections. Inspect the
Docker Compose configuration and E2E scripts for credential mounts and
environment forwarding before running them, and keep secrets out of evidence.

`just e2e-pi` checks installation, offline extension loading, and deterministic
behavior. It does not assert authenticated live sessions or live Pi dispatch;
report those claims as UNVERIFIED unless a separate live check establishes them.

Read the output for skips and authentication warnings. A successful script exit
does not prove a live section that skipped. Report each applicable claim as
PASS, FAIL, or UNVERIFIED, and name the missing prerequisite for unverified claims.
Documentation changes and synthetic session-context fixtures do not require a
live model call.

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
