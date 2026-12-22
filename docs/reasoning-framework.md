# Base Reasoning Framework

Shaka uses a structured reasoning framework inspired by [PAI's Algorithm](https://github.com/danielmiessler/TheAlgorithm). The default startup hook includes it in main-session context. The separate prompt-submit hook reminds the agent which response depth to use.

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

In FULL and ITERATION, the agent looks for the project's existing checks and
reports each material claim as PASS or FAIL with the observed result, or
UNVERIFIED with the missing prerequisite. A failed assertion is FAIL. Checks
that can run independently still go ahead. For runtime claims, the agent
checks the result and side effects through the public interface.

## Response Depth

Not every interaction needs the full 7-phase treatment. The framework supports three depth levels:

| Depth     | When                                      | Format                     |
| --------- | ----------------------------------------- | -------------------------- |
| FULL      | Problem-solving, implementation, analysis | All 7 phases with ISC      |
| ITERATION | Continuing/adjusting existing work        | Condensed: Change + Verify |
| MINIMAL   | Pure social: greetings, acknowledgments   | Header + Summary           |

By default the format reminder classifies user prompts to choose a depth.
It skips subagents and messages that start with `<task-notification>` or
`[T3 Code: the agent in T3 thread`, ignoring leading whitespace. A pasted
message starting with either marker also skips the reminder. The agent
still receives the message and can act on it.

T3 also sends notices when one or more delegated tasks finish. The hook
skips a standalone completion notice. Adding a question after the task IDs
makes it a user prompt again. A completion notice does not mark the session
as delegated for memory capture.

## Configuration

The framework is on by default. Run `shaka config set reasoning.enabled=false`
to turn it off. The default session-start hook omits the core and the reference
to the full framework, including customized copies. The default prompt-submit
hook skips classification, so it makes no model call, writes no classification
event and sends no format reminder. Memory, standing orders and other hooks
keep working.

Only a boolean `false` in a valid configuration disables the framework. If
Shaka cannot load the configuration, it uses the default behavior.

Run `shaka config set reasoning.enabled=true` to restore both. Start a new
session after either change. A running conversation can still contain
instructions from earlier turns. If you replaced either hook, your copy
controls its behavior.

## Customization

Session start loads `system/reasoning-core.md`, a summary of the framework,
and points the agent to the full `base-reasoning-framework.md`. Providers
truncate large hook output, so the full framework stays on disk as reference.

To customize what the agent sees at session start:

1. Copy `system/reasoning-core.md` to `customizations/reasoning-core.md`
2. Edit your copy. Session start gives it and the framework pointer 2,700
   bytes of a 9,000-byte budget shared with memory. A longer core is replaced
   by a pointer to your file, and one close to that limit leaves out the
   framework pointer. Keep it near the shipped size (about 2.3 KB). An empty
   file loads no core.

A customized `base-reasoning-framework.md` is no longer loaded at session
start. The startup pointer still leads to your copy, so move the guidance the
agent needs up front into `customizations/reasoning-core.md`.

Upgrades replace the shipped versions and leave your custom files intact.

Run `shaka doctor --context` to see how many bytes each startup section uses
and what was left out.
