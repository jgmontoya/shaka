# Provider Support

Shaka integrates with four AI coding assistants, treating each as a first-class citizen:

| Provider    | Hooks                                                    | Tools                                            | Commands                                  | Skills + Agents                                             |
| ----------- | -------------------------------------------------------- | ------------------------------------------------ | ----------------------------------------- | ----------------------------------------------------------- |
| Claude Code | Subprocess via `~/.claude/settings.json`                 | MCP server (`shaka mcp serve`)                   | `~/.claude/commands/`                     | `~/.claude/skills/`, `~/.claude/agents/`                    |
| opencode    | In-process plugin (`~/.config/opencode/plugins/`)        | Native `tool` field on the plugin                | `~/.config/opencode/commands/`            | `~/.config/opencode/skills/`, `~/.config/opencode/agents/`  |
| Codex       | Wrapper script via `~/.codex/hooks.json`                 | MCP server (`shaka mcp serve`)                   | `~/.agents/skills/<command>/SKILL.md`     | `~/.agents/skills/`, `~/.codex/agents/*.toml`               |
| Pi          | Generated extension at `~/.pi/agent/extensions/shaka.ts` | Native `pi.registerTool()` in the same extension | `~/.pi/agent/prompts/` (prompt templates) | `~/.pi/agent/skills/` with `shaka-` / `shaka-agent-` prefix |

For Codex, `~/.codex` stands for Codex's home: `$CODEX_HOME` when it is set, with its links resolved the way Codex resolves them.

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
- **opencode** — in-process plugin callbacks; canonical Shaka hook logic still runs through Shaka hook runners.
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
| `session.start` | `SessionStart`     | Plugin load                          | Wrapper on `SessionStart` | First `before_agent_start`, reused every turn |
| `prompt.submit` | `UserPromptSubmit` | `experimental.chat.system.transform` | Wrapper invocation   | `before_agent_start`                       |
| `tool.before`   | `PreToolUse`       | `tool.execute.before`                | Wrapper invocation   | `tool_call`                                |
| `tool.after`    | `PostToolUse`      | `tool.execute.after`                 | Wrapper invocation   | `tool_result`                              |
| `session.end`   | `SessionEnd`       | `session.idle` (debounced)           | Wrapper teardown     | `agent_end` (debounced) + `session_shutdown` |

### How Hooks Are Installed

- **Claude Code:** `shaka init` writes `~/.claude/settings.json` entries pointing at `bun <hook-path>` for each event.
- **opencode:** `shaka init` generates `~/.config/opencode/plugins/shaka.ts` with native plugin callbacks that dispatch canonical hook logic via Shaka hook runners.
- **Codex:** `shaka init` registers a wrapper script in `~/.codex/hooks.json`; the wrapper sets `SHAKA_CODEX_SUBAGENT=true` for spawned subagents. Codex runs a hook only after you approve it, and only its terminal UI asks: after `shaka init`, or a reload that changes a hook, run `codex` in a terminal and approve the hooks. Codex stores each approval under the hook's position, so `shaka reload` leaves Shaka's entries and handlers where they are. Removing a Shaka hook still shifts the entries after it, and reload and uninstall warn when that moves another tool's hooks. `shaka doctor` reports the Shaka hooks Codex skips.
- **Pi:** `shaka init` generates `~/.pi/agent/extensions/shaka.ts` from `defaults/pi/extension.ts`, injecting the install-time `SHAKA_HOME` and resolved tool manifests. Each handler shells to `shaka hook <event>` and short-circuits when `SHAKA_PI_SUBAGENT=true`.

### What a `tool.before` Hook Can Decide

Shaka ships no `tool.before` hook. One you add under `customizations/hooks/` answers the way a Claude Code `PreToolUse` hook does, and each adapter carries that answer to its provider:

| Hook answer                                        | Claude Code                    | Codex                                             | opencode                              | Pi                                            |
| -------------------------------------------------- | ------------------------------ | ------------------------------------------------- | ------------------------------------- | --------------------------------------------- |
| Exit code 2                                        | Blocks; stderr is the reason   | Blocks; the wrapper turns it into a denial        | Blocks; the plugin throws with stderr | Blocks; the dispatcher exits 2 with stderr    |
| `hookSpecificOutput.permissionDecision: "deny"`    | Blocks                         | Blocks                                            | Blocks; the plugin throws the reason  | Blocks; the dispatcher turns it into exit 2   |
| `hookSpecificOutput.permissionDecision: "ask"`     | Asks the user                  | Blocks, and tells the model the user can run it   | Blocks                                | Blocks                                        |
| Anything else, exit code 0                         | Runs                           | Runs                                              | Runs                                  | Runs                                          |

A hook that exits 2 and also prints a decision gets Claude Code's reason (experiment 111): a printed `deny` gives its own reason in place of stderr, and a printed `ask` leaves stderr as the reason. The opencode plugin, Pi's dispatcher and the Codex wrapper follow the same order. The Codex wrapper hands Codex every refusal as a `deny`, because on exit 2 Codex reads only stderr and runs the tool when stderr is empty (Codex 0.174.0's source).

Only Claude Code lets a hook ask. A Codex hook that answers `ask` fails open in Codex itself, an opencode 1.x plugin has no way to raise a permission prompt, and Pi's dispatcher runs in a subprocess without a UI, so the three adapters turn an ask into a block.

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
| opencode    | Generated plugin's `tool` field exposes them as native opencode custom tools         |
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

Claude Code registration (run once per machine):

```bash
claude mcp add shaka -s user -- shaka mcp serve
```

Codex registration is handled automatically by `shaka init --codex`; the entry lives in `~/.codex/config.toml` under `[mcp_servers.shaka]`.

### Native bridges (opencode + Pi)

opencode and Pi keep their native registration APIs. During install or reload, Shaka validates the resolved canonical tool manifests and renders each provider's required schema shape. The generated plugin or extension then delegates execution to `shaka tool <name>`. Provider-specific shape requirements caught empirically:

- **Pi** expects tool results in `{ content: [{ type: "text", text }], details: undefined }` form. A plain string crashes Pi's renderer (`Cannot read properties of undefined (reading 'filter')`). Verified Exp 52.
- **opencode** expects tool args as `z.ZodRawShape` (flat record of zod schemas via `import { tool } from "@opencode-ai/plugin"; const z = tool.schema;`). JSON Schema crashes opencode's runtime with `n._zod.def` undefined. Verified Exp 53.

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
