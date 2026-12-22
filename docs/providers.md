# Provider Support

Shaka integrates with four AI coding assistants, treating each as a first-class citizen:

| Provider    | Hooks                                                    | Tools                                            | Commands                                  | Skills + Agents                                             |
| ----------- | -------------------------------------------------------- | ------------------------------------------------ | ----------------------------------------- | ----------------------------------------------------------- |
| Claude Code | Subprocess via `~/.claude/settings.json`                 | MCP server (`shaka mcp serve`)                   | `~/.claude/commands/`                     | `~/.claude/skills/`, `~/.claude/agents/`                    |
| opencode    | In-process plugin (`~/.config/opencode/plugins/`)        | `ctx.tool.transform` in the plugin               | `~/.config/opencode/commands/`            | `~/.config/opencode/skills/`, `~/.config/opencode/agents/shaka/` |
| Codex       | Wrapper script via `~/.codex/hooks.json`                 | MCP server (`shaka mcp serve`)                   | `~/.agents/skills/<command>/SKILL.md`     | `~/.agents/skills/`, `~/.codex/agents/*.toml`               |
| Pi          | Generated extension at `~/.pi/agent/extensions/shaka.ts` | Native `pi.registerTool()` in the same extension | `~/.pi/agent/prompts/` (prompt templates) | `~/.pi/agent/skills/` with `shaka-` / `shaka-agent-` prefix |

For Codex, `~/.codex` stands for Codex's home: `$CODEX_HOME` when it is set, with its links resolved the way Codex resolves them.

Shaka supports opencode 2 and later. `shaka init` refuses opencode 1, and `shaka doctor` shows a `Version` line under opencode that fails on opencode 1.

When `providers.opencode.summarization_model` names a model, `shaka doctor` also shows a `Summary model` line that fails, and `shaka reload` warns, if `opencode models` does not list it. opencode refuses such a model at once, so Shaka's session summaries go to another provider or fail. The check ignores a variant such as `#low` at the end of the model, because `opencode models` lists models, not their variants. The line also fails for a value opencode refuses as a model reference, such as one ending in `#`.

`shaka init` detects every installed provider and configures all four if present. Pass `--<provider>` to scope to one. Pass `--all` to install every detected provider explicitly.

## Provider Capability Architecture

Provider behavior is owned by provider modules under `src/providers/<name>/`.
The registry (`src/providers/registry.ts`) is the only central place that
orders providers and maps names to modules. Shared orchestration may choose,
filter, and iterate providers, but it should not build provider-specific argv,
set provider-specific env guards, parse provider-specific output, or check
provider-specific credentials.

Each provider module owns these capabilities:

- `agent.ts` — provider CLI invocation for sub-agent work.
- `inference.ts` — provider CLI invocation, output parsing, isolation flags, and model mapping.
- `setup.ts` — interactive and oneshot autoresearch setup invocation.
- `commands.ts` — native command format compilation and install behavior.
- `configurer.ts` — hooks, agents, skills, install/uninstall, and install status.
- provider runtime templates/renderers where generated plugin or wrapper text is the artifact.

Adding a provider should mean adding a provider module, registering it once,
adding default config/docs, and adding fake-binary plus generated-artifact
tests. It should not require editing inference, agent execution, setup-session,
doctor, or command orchestration switches.

## Hook Abstraction

The four providers expose hooks differently:

- **Claude Code** — subprocess hooks; `~/.claude/settings.json` lists `bun <hook-path>` per event.
- **opencode** — in-process plugin; its handlers run Shaka's hook files with `bun`, the way Claude Code does.
- **Codex** — wrapper script registered in `~/.codex/hooks.json`; spawns Shaka as a subprocess on each event.
- **Pi** — generated TypeScript extension at `~/.pi/agent/extensions/shaka.ts` loaded via jiti; hook handlers shell to `shaka hook <event>` per fire.

Shaka hides this: hook logic lives once in `defaults/system/hooks/`, and each provider's configurer translates events automatically.

```pseudocode
                 ┌─────────────────────────────────────────────┐
                 │              Shaka Hooks                    │
                 │     defaults/system/hooks/*.ts              │
                 │  (canonical events, one implementation)     │
                 └────────────┬────────────────────────────────┘
                              │
       ┌──────────────────┬───┴───┬──────────────────┐
       ▼                  ▼       ▼                  ▼
┌─────────────┐    ┌────────────┐ ┌───────────┐ ┌──────────┐
│ Claude Code │    │  opencode  │ │   Codex   │ │    Pi    │
│ subprocess  │    │ plugin     │ │  wrapper  │ │extension │
│ via         │    │ callbacks  │ │ script    │ │via jiti  │
│settings.json│    │            │ │           │ │          │
└─────────────┘    └────────────┘ └───────────┘ └──────────┘
```

### Event Mapping

Shaka uses canonical event names internally. Each provider maps them to its native shape:

| Shaka Event     | Claude Code        | opencode                             | Codex                | Pi                                         |
| --------------- | ------------------ | ------------------------------------ | -------------------- | ------------------------------------------ |
| `session.start` | `SessionStart`     | First `session.context` of a session, reused every model call | `SessionStart`       | First `before_agent_start`, reused every turn |
| `prompt.submit` | `UserPromptSubmit` | `session.prompt`; its output joins every `session.context` until the next prompt reaches the model | `UserPromptSubmit`   | `before_agent_start`                       |
| `tool.before`   | `PreToolUse`       | `tool.execute.before`                | `PreToolUse`         | `tool_call`                                |
| `tool.after`    | `PostToolUse`      | `tool.execute.after`                 | `PostToolUse`        | `tool_result`                              |
| `session.end`   | `SessionEnd`       | 15 s after a run ends, and when opencode stops the plugin | 30 s after `Stop`, unless the next prompt comes first | `agent_end` (debounced) + `session_shutdown` |

### How Hooks Are Installed

- **Claude Code:** `shaka init` writes `~/.claude/settings.json` entries pointing at `bun <hook-path>` for each event.
- **opencode:** `shaka init` generates `~/.config/opencode/plugins/shaka.ts` from `defaults/opencode/plugin.ts`, injecting the install-time `SHAKA_HOME`, the hook paths and the resolved tool manifests, and checks that the result bundles. Each handler runs the hook file with `bun` in the session's directory. Tool hooks see Claude Code's names and input keys for opencode's shell, read, write and edit tools (`Bash`, `Read`, `Write`, `Edit`); other tools keep opencode's names. A hook that crashes before it prints a decision, or runs past 30 seconds, counts as no answer, so the tool runs. Child sessions (subagents) get no session or prompt context and are not captured; their tool calls still reach the tool hooks. The plugin does nothing when `SHAKA_OPENCODE_SUBAGENT=true`.

  opencode keeps one plugin instance per project directory, and its background service keeps it up to an hour after the directory's last activity (experiment 113). The plugin captures a session 15 seconds after a run ends, unless another run starts first, and captures every session not yet captured when opencode stops it. opencode's event stream reports the runs of every directory the service serves (experiment 119), so each plugin captures only the top-level sessions of its own directory. A private server stops it right after its run. `opencode run` starts one when no background service runs, and Shaka's workflow steps always do (`--standalone`), so those runs are captured too, as `claude -p` runs are.
- **Codex:** `shaka init` registers a wrapper script in `~/.codex/hooks.json`; the wrapper sets `SHAKA_CODEX_SUBAGENT=true` for spawned subagents. Codex runs a hook only after you approve it, and only its terminal UI asks: after `shaka init`, or a reload that changes a hook, run `codex` in a terminal and approve the hooks. Codex stores each approval under the hook's position, so `shaka reload` leaves Shaka's entries and handlers where they are. Removing a Shaka hook still shifts the entries after it, and reload and uninstall warn when that moves another tool's hooks. `shaka doctor` reports the Shaka hooks Codex skips.
- **Pi:** `shaka init` generates `~/.pi/agent/extensions/shaka.ts` from `defaults/pi/extension.ts`, injecting the install-time `SHAKA_HOME` and resolved tool manifests. Each handler shells to `shaka hook <event>` and short-circuits when `SHAKA_PI_SUBAGENT=true`.

### What a `tool.before` Hook Can Decide

Shaka ships no `tool.before` hook. One you add under `customizations/hooks/` answers the way a Claude Code `PreToolUse` hook does, and each adapter carries that answer to its provider:

| Hook answer                                        | Claude Code                    | Codex                                             | opencode                              | Pi                                            |
| -------------------------------------------------- | ------------------------------ | ------------------------------------------------- | ------------------------------------- | --------------------------------------------- |
| Exit code 2                                        | Blocks; stderr is the reason   | Blocks; the wrapper turns it into a denial        | Blocks; the plugin throws with stderr | Blocks; the dispatcher exits 2 with stderr    |
| `hookSpecificOutput.permissionDecision: "deny"`    | Blocks                         | Blocks                                            | Blocks; the plugin throws the reason  | Blocks; the dispatcher turns it into exit 2   |
| `hookSpecificOutput.permissionDecision: "ask"`     | Asks the user                  | Blocks, and tells the model the user can run it   | Asks the user                         | Blocks                                        |
| Anything else, exit code 0                         | Runs                           | Runs                                              | Runs                                  | Runs                                          |

A hook that exits 2 and also prints a decision gets Claude Code's reason (experiment 111): a printed `deny` gives its own reason in place of stderr, and a printed `ask` leaves stderr as the reason. The opencode plugin, Pi's dispatcher and the Codex wrapper follow the same order. The Codex wrapper hands Codex every refusal as a `deny`, because on exit 2 Codex reads only stderr and runs the tool when stderr is empty (Codex 0.174.0's source).

Claude Code and opencode let a hook ask. The opencode plugin raises an opencode permission request for the action `shaka`, naming the command or file, with the hook's reason as the message. It asks once every matching hook has run: a deny from any of them blocks the tool without asking, and when several ask, one request carries all their reasons. Where nobody can answer, as in `opencode run` without `--auto`, opencode refuses it; `--auto` approves it (experiment 116). A Codex hook that answers `ask` fails open in Codex itself, and Pi's dispatcher runs in a subprocess without a UI, so those two adapters turn an ask into a block.

## Permission Rules

Shaka writes a short list of `ask` rules into the permission systems of the two providers that have one. The README's [Security](../README.md#security) section lists what the rules hold. This is where they live and who owns them:

| Provider    | What Shaka writes                                                                                   | Record of ownership                                                       | Uninstall                         |
| ----------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------- |
| Claude Code | `permissions.ask` rules and `permissions.allow: mcp__shaka__*` in `~/.claude/settings.json`         | `claude-permissions.json` in Shaka's home: rules written, rules declined  | Removes the rules it wrote        |
| Codex       | `~/.codex/rules/shaka.rules`, a regular file of `prefix_rule`s that all decide `prompt`             | The file itself; Shaka rewrites it whole                                  | Deletes the file                  |
| opencode    | Nothing. Shaka does not read or write `opencode.json`                                               |                                                                           |                                   |
| Pi          | Nothing                                                                                             |                                                                           |                                   |

**Claude Code.** A reload changes only rules the record lists. It adds rules Shaka wants and the settings lack, removes rules Shaka wrote and no longer ships, and treats a written rule that is gone from the settings as declined: it prints one notice and never adds that rule again. A rule you add back yourself is yours from then on. When none of the recorded rules are in the settings, Shaka takes the settings file for a reset one and installs every rule again. The record describes one machine's settings file, so a Shaka home shared between machines is not supported: each machine would take the other's record for its own. Versions up to 0.17 kept no record, so the first reload after upgrading adopts the `ask` rules and the MCP wildcard those versions wrote and replaces them. It leaves their bare tool allows (`Bash`, `Read`, `Edit` and the rest) in place, because nothing tells them apart from allows you wrote. The settings file is replaced in one step and keeps its permission bits.

**Codex.** Codex loads every regular `*.rules` file in `~/.codex/rules/` and applies the strictest matching decision, so your "always allow" entries in `default.rules` cannot override a Shaka rule. It skips a linked rules file, and it drops every rules file when one of them fails to parse. Shaka therefore writes a regular file, and only after `codex execpolicy check` on the installed Codex has loaded a copy from a temporary directory. When that check fails, Shaka removes its rules file, warns, and finishes the rest of the install. A `prefix_rule` matches the words a command starts with, which is why a force flag placed after the remote gets past the Codex rules.

**Shaka's own subprocesses** carry their permissions on the command line and need nothing from your settings: workflow steps run as `claude -p --allowedTools <list>` and `codex exec --sandbox workspace-write`, and Codex inference runs with `--sandbox read-only`.

`permissions.managed: false` in `config.json` stops Shaka from writing or updating rules. A reload then leaves the rules already in place as they are, and `shaka doctor` prints no `Permissions` line. To remove them, delete them yourself, or run `shaka uninstall`, which still removes the rules Shaka wrote. Shaka's own subprocesses keep their command-line permissions either way.

## Tool Integration

Tools live once in `defaults/system/tools/` (canonical) with `customizations/tools/` overrides. `shaka init` and `shaka reload` generate native registrations from that resolved set, while MCP discovers the same definitions at runtime. Tools supplied only through `shaka mcp serve --tools-dir` stay MCP-only. Shipped tools: `inference` (provider-agnostic AI calls) and `memory-search` (project-scoped session, learning, and compiled-knowledge lookup).

How each provider exposes them to its model:

| Provider    | Mechanism                                                                            |
| ----------- | ------------------------------------------------------------------------------------ |
| Claude Code | Shaka's MCP server (`shaka mcp serve`) registered via `claude mcp add shaka -s user` |
| Codex       | Same MCP server, registered automatically in `~/.codex/config.toml`                  |
| opencode    | Generated plugin registers them with `ctx.tool.transform` as native opencode tools   |
| Pi          | Generated extension calls `pi.registerTool()` for each tool at load time             |

Every non-MCP path (opencode plugin, Pi extension) shells to a single subcommand:

```bash
shaka tool <name>     # reads JSON args on stdin, prints result on stdout
```

This keeps tool definitions in one place regardless of which provider is running. ~20 ms subprocess overhead per call is acceptable for the simplicity of one source of truth.

### MCP Server (Claude Code + Codex)

The MCP server (`shaka mcp serve`) implements:

- `initialize` — handshake
- `tools/list` — enumerate the resolved tool set (`system/tools/` plus `customizations/tools/` overrides)
- `tools/call` — execute and return results

For each enabled provider, `shaka init`, `shaka update` and `shaka reload` add a missing user-level `shaka` server. A new entry sets `SHAKA_HOME` to the absolute path used at setup so the server finds the same tools even if its parent omits that variable. Existing entries keep their settings and tool approvals. If you move your Shaka home or have an older registration, check the server's environment in the provider and update `SHAKA_HOME` there if needed.

Shaka accepts Claude Code's duplicate-server message for the user scope. Other registration errors stop setup.

For Codex, Shaka reads the base user layer through `codex app-server` and supplies that layer's version when writing `mcp_servers.shaka`. If Codex saves the entry but a higher-priority setting overrides it, setup warns and continues. If Codex reports a conflicting edit, setup stops. Run `shaka reload` again after the edit finishes.

When adding a missing server, avoid editing Codex's `config.toml` until setup finishes. Codex 0.179.0 [checks the version](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/app-server/src/config_manager_service.rs#L336-L355) before a [separate file update](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/core/src/config/edit.rs#L818-L860). A simultaneous edit after that check can be lost. Reverting the Shaka checkout leaves provider settings in place.

### Native bridges (opencode + Pi)

opencode and Pi keep their native registration APIs. During install or reload, Shaka validates the resolved canonical tool manifests and renders each provider's required schema shape. The generated plugin or extension then delegates execution to `shaka tool <name>`. Provider-specific shape requirements caught empirically:

- **Pi** expects tool results in `{ content: [{ type: "text", text }], details: undefined }` form. A plain string crashes Pi's renderer (`Cannot read properties of undefined (reading 'filter')`). Verified Exp 52.
- **opencode 2** takes the tool's JSON Schema as `input` and an `execute` that returns `{ content }`. Verified Exp 112. (opencode 1 wanted a zod shape and crashed on JSON Schema, Exp 53.) A tool may not take the name of an opencode built-in such as `shell` or `read`; the install refuses it.

Both generated artifacts honor `SHAKA_BIN` so Shaka-spawned subprocesses can pin the bridge to a specific binary (Shaka's own, or a stub during integration tests).

## Recursion Guards

Shaka invokes provider CLIs internally for inference (`callPiCLI`, `callOpencodeCLI`, etc.) and for spawned sub-agents (`runAgentStep`). Without a guard, the spawned process would re-trigger Shaka's own hooks and tools, recursing.

Each provider has a Shaka-owned environment sentinel that hook handlers check at fire time:

| Provider    | Env var                                                                    | Set by                                  |
| ----------- | -------------------------------------------------------------------------- | --------------------------------------- |
| Claude Code | `CLAUDE_AGENT_TYPE` (and `CLAUDE_PROJECT_DIR` matching `/.claude/Agents/`) | Claude Code itself for sub-agents       |
| opencode    | `SHAKA_OPENCODE_SUBAGENT`                                                  | `src/providers/opencode/inference.ts`   |
| Codex       | `SHAKA_CODEX_SUBAGENT`                                                     | Codex wrapper script + Codex provider inference |
| Pi          | `SHAKA_PI_SUBAGENT`                                                        | `src/providers/pi/inference.ts`         |

`isSubagent()` in `src/domain/config.ts` checks all four; hooks early-return when any is set.
