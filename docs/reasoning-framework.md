# Base Reasoning Framework

Shaka's default presentation follows seven phases inspired by [PAI's Algorithm](https://github.com/danielmiessler/TheAlgorithm). To keep verification and let the assistant choose the layout, run `shaka config set reasoning.presentation=direct` and start a new session.

## The 7 Phases

```text
OBSERVE → THINK → PLAN → BUILD → EXECUTE → VERIFY → LEARN
```

| Phase   | Purpose                                                            |
| ------- | ------------------------------------------------------------------ |
| OBSERVE | Identify the requested outcome and its boundaries                   |
| THINK   | Select capabilities, evaluate approaches                           |
| PLAN    | Finalize the approach                                              |
| BUILD   | Create artifacts                                                   |
| EXECUTE | Run the work                                                       |
| VERIFY  | Check every criterion with evidence                                |
| LEARN   | Capture what to improve next time                                  |

## Ideal State Criteria (ISC)

Before acting, the AI defines what success looks like as testable criteria:

- **Concise** (<15 words)
- **Binary yes/no** (testable in <2 seconds)
- **State-based** (describes the outcome)
- **Granular** (one concern per criterion)
- **Anti-criteria** (at least one outcome to avoid)

**Example:**

```text
Criterion: "All authentication tests pass after fix applied"
Anti-criterion: "No credentials exposed in git commit history"
```

## Verification

Both shipped cores use the same criteria and evidence sections. The agent
uses the project's existing checks and reports each material claim as
PASS or FAIL with the observed result, or
UNVERIFIED with the missing prerequisite. A failed assertion is FAIL. Checks
that can run independently still go ahead. For runtime claims, the agent
checks the result and side effects through the public interface.

The direct core explicitly separates a command's outcome from the behavior
it tested. For example, a unit suite can pass while an export command fails
before reaching storage.

> **PASS** — All 12 encoder tests passed. **FAIL** — The export command exited
> with code 1 because the storage adapter was missing. **UNVERIFIED** — No
> write was attempted, so persistence remains untested.

An exit code of zero can also hide a skipped test. The agent should complete
independent checks and follow any caller-specified output format. The prompts
guide the assistant. Shaka does not run the checks on its behalf or validate
its answers. If software consumes the reply, validate it before use. A tool
retry can add prose even when the caller requested JSON only.

## Response depth in structured mode

The default presentation has three depth levels.

| Depth     | When                                      | Format                     |
| --------- | ----------------------------------------- | -------------------------- |
| FULL      | Problem-solving, implementation, analysis | All 7 phases with ISC      |
| ITERATION | Continuing/adjusting existing work        | Condensed: Change + Verify |
| MINIMAL   | Pure social: greetings, acknowledgments   | Header + Summary           |

By default the format reminder classifies user prompts to choose a depth.
It skips subagents, Claude task notifications and agent-only T3 relays,
even when a relay asks the agent to do work. The agent still receives
the message. The hook recognizes `<task-notification>` and
`[T3 Code: the agent in T3 thread` at the start of the text, including
pasted text, after leading whitespace.

T3 can combine a relay and a human follow-up when restarting a turn.
If a new paragraph in the relay starts with `User message:` on its own
line, the hook classifies the combined prompt once. Quoting that exact
separator has the same effect.

T3 also sends notices when one or more delegated tasks finish. The hook
skips a standalone completion notice. Adding a question after the task IDs
makes it a user prompt again. A completion notice does not mark the session
as delegated for memory capture.

## Configuration

| Command | What the shipped hooks do |
| --- | --- |
| `shaka config set reasoning.presentation=structured` | Load the default core, point to the phase guide and classify eligible prompts. |
| `shaka config set reasoning.presentation=direct` | Load the direct core. Lead with the result and show criteria when useful. Omit the phase guide and skip classification. |
| `shaka config set reasoning.enabled=false` | Omit both the core and guide, including overrides. Skip classification. |
| `shaka config set reasoning.enabled=true` | Resume the selected presentation. |

Only the exact value `direct` selects direct replies. A missing or unknown
value means structured. Only boolean `false` in a valid config turns reasoning
off, and it takes precedence over presentation. An unreadable configuration
uses the structured default. Existing installations need no migration.

Skipping classification removes the model call, event, reminder and suggested
agents and skills for that prompt. The skills themselves remain available.
Memory and standing orders work in every mode. Custom hooks control their own
behavior.

Start a new session after changing either setting. Existing conversations can
still contain previous instructions. Run `shaka doctor --context` to check the
effective mode, core path and estimated context cost for the default hooks.

## Customization

Structured mode loads `system/reasoning-core.md`, a summary of the framework,
and points the agent to the full `base-reasoning-framework.md`. Providers
truncate large hook output, so the full framework stays on disk as reference.

To customize what the agent sees at session start, follow these steps.

1. Copy `system/reasoning-core.md` to `customizations/reasoning-core.md`
2. Edit your copy. Session start gives it and the framework pointer 2,700
   bytes of a 9,000-byte budget shared with memory. A longer core is replaced
   by a pointer to your file, and one close to that limit leaves out the
   framework pointer. Keep it near the shipped size (about 2.3 KB). An empty
   file loads no core.

Direct mode selects the first file that exists, even if empty.

1. `customizations/reasoning-core-direct.md`
2. `customizations/reasoning-core.md`
3. `system/reasoning-core-direct.md`

A custom core replaces the entire shipped prompt and can still require phase
headings. To keep different rules for direct replies, copy the shipped direct
file into `customizations/` and edit that copy. It has the same 2,700-byte
limit. Only structured mode adds a pointer to the phase guide, including
when you have customized `base-reasoning-framework.md`.

Upgrades replace the shipped versions and leave your custom files intact.
