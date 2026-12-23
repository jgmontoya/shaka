# Changelog

All notable changes to Shaka are documented in this file.

Format follows [Keep a Changelog](https://keepachangelog.com/). Versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.19.0] - 2026-12-23

Check that `bun --version` is 1.2 or later before upgrading. From 0.18.2 or 0.18.3, run `shaka update`. From 0.18.1 or earlier, follow the [upgrade steps for your version](INSTALL.md#upgrading-from-0181-or-earlier).

If the 0.17 updater stopped at `Hook file failed to load` and `shaka --version` now prints `0.19.0`, run `shaka reload`. Run it after a manual `git pull` as well. If `shaka update` or `shaka reload` reports `No providers enabled`, run `shaka init` and select your providers to finish setup.

### Added

- Run `shaka config set reasoning.presentation=direct` and start a new session for replies without required phase headings. Shaka still asks the assistant to define success criteria and verify the work. Direct mode skips the extra model call that classifies each prompt, so it omits format reminders and agent and skill suggestions. Structured presentation remains the default.
- `shaka doctor --context` shows the active mode and which reasoning core Shaka selected. A shared `customizations/reasoning-core.md` can still require headings. Use `customizations/reasoning-core-direct.md` for separate direct instructions.

### Changed

- The default format reminder skips Claude task notifications. Relayed requests and completion text still receive normal classification in structured mode.
- Memory capture no longer guesses whether a message came from another agent by matching T3 Code text. Codex uses session metadata to identify spawned subagents. A relay recorded as an ordinary user turn can now enter a summary.

### Fixed

- The default hooks now honor `reasoning.enabled=false`. If you already set it, your next session will omit the reasoning core and format reminders. Memory and standing orders stay active. Run `shaka config set reasoning.enabled=true` to restore your selected presentation.

## [0.18.3] - 2026-12-22

From 0.18.2, run `shaka update`. From 0.18.1 or earlier, follow the upgrade steps under 0.18.2 below. They take you straight to 0.18.3. If you update with `git pull`, run `shaka reload` afterward.

### Fixed

- `shaka reload` now creates missing folders, links Shaka's files and library, registers the MCP server and adds missing user files. Earlier versions marked setup as complete after reinstalling only the providers. If you missed `user/standing-orders.md` when you upgraded to 0.17, the next reload adds it.
- `shaka init` and `shaka update` preserve your Codex settings for Shaka's MCP server, including saved tool approvals. They used to replace the whole entry. On Claude Code they no longer print `Failed to register MCP server` when the server is already registered.
- New Claude Code and Codex MCP registrations use the Shaka home selected during setup. Previously, the server could load tools from another home if the provider omitted `SHAKA_HOME`. Existing registrations keep their settings.
- `shaka update` uses the names in `config.json` for new user files. It previously used the default names, `Chief` and `Shaka`.
- `shaka init`, `shaka update` and `shaka reload` exit with an error if Shaka cannot install a provider's commands or register its MCP server. Previously they printed the failure and recorded setup as current. Now `shaka doctor` and new sessions ask for a reload even if the failed setup was for the same version. Setup also stops if it cannot save your provider selection.
- `shaka init` stops and explains the problem if it cannot load `config.json`. It used to report success, only for `shaka reload` to ask you to run `shaka init` again.

## [0.18.2] - 2026-12-21

From 0.18.1, run `shaka update`. From an earlier version, follow the 0.18.1 steps below; they bring you to this release. Before either, upgrade Bun if `bun --version` shows less than 1.2. The update to 0.18.2 runs the code of the version you have, which does not check.

### Changed

- Shaka needs Bun 1.2 or later, the first version that reads its `bun.lock`. On an older Bun, `shaka update` stops before it changes anything and says which version it needs.

### Fixed

- `shaka update` leaves `bun.lock` as released. It ran a plain `bun install`, which can rewrite the file, and the next update then stops at the change. It now passes `--frozen-lockfile`, as the install steps do.
- When `shaka update` cannot go on, it shows what git or Bun printed and says what to do next. It told you to stash or commit your changes, and a commit of your own blocks every later update. It now names the file in its way and gives the commands that discard it, set it aside, or move a commit to another branch. A failed fetch no longer reads as `No release tags found`, and a failed install says how to finish the update.

## [0.18.1] - 2026-12-18

To update from any version between 0.12 and 0.18, first run `git checkout HEAD bun.lock` at the root of your Shaka clone, then `shaka update`. Installing those versions changed `bun.lock`, and until you discard that change the update stops with `Fast-forward to tag failed` and changes nothing. Do not commit the file, which would block every later update. Installing 0.18.1 leaves it unchanged, so updates from 0.18.1 on do not need this step. From 0.17 or earlier, also follow the 0.18.0 upgrade steps below: opencode 2 first, and `shaka reload` after the update.

### Fixed

- `shaka init` and `shaka reload` remove the skill links they made for skills that are gone. The links to the skills renamed in 0.11 (`BeCreative`, `RedTeam` and four others) stayed in `~/.claude/skills`, `~/.config/opencode/skills` and `~/.agents/skills`, pointing nowhere. Pi already removed its own.
- A relative `SHAKA_HOME`, such as `SHAKA_HOME=custom`, stops the commands and hooks that use it with `SHAKA_HOME must be an absolute path`. Hooks read it again in each project's folder, so it named a different folder in every project, and `shaka init` made links that led nowhere. A relative `XDG_CONFIG_HOME` is ignored, as the XDG spec requires.
- `shaka doctor --fix` no longer turns off a provider that has a missing or stale part, such as the link a renamed skill leaves in Pi's skills folder. Turned off, the provider was skipped by `shaka reload`, so the part was never repaired. `--fix` now turns a provider off only when its CLI is gone, and on when Shaka is fully set up in it; doctor still reports the part, and `shaka reload` repairs it.

## [0.18.0] - 2026-12-15

Shaka's security layer moves out of its own hook and into the permission systems Claude Code and Codex already have, and Shaka moves to opencode 2. To upgrade, first move opencode to version 2 with `opencode upgrade --major` if you use it, then run `shaka update`, then `shaka reload`. The update from 0.17 still sets Shaka up with 0.17's code, so the permission rules and the opencode 2 plugin arrive with the reload; until then, `shaka doctor` and new sessions ask for it. Updates from 0.18 on set the providers up with the new version.

### Added

- Permission rules for Claude Code and Codex. A reload adds a short list of `ask` rules to `~/.claude/settings.json` and writes `~/.codex/rules/shaka.rules`. The provider then asks before `rm -rf /` or `rm -rf ~`, a disk erase, `git push --force` (`--force-with-lease` runs), `gh repo delete` and `gh repo edit --visibility public`. Claude Code also asks before reading private keys and cloud credentials and before editing `~/.ssh/*` or its own `settings.json`. Where nobody can answer (`claude -p`, `codex exec` with a person as reviewer, Codex with approvals off) the command is refused. The README's Security section lists the rules and what gets past them.
- Shaka records which Claude Code rules it wrote, in `claude-permissions.json` in its home. A reload touches only those rules. One you remove from `settings.json` stays removed after a one-line notice, a rule Shaka stops shipping is taken out, and `shaka uninstall` removes the rest. Versions up to 0.17 kept no record, so the first reload counts the `ask` rules they wrote as Shaka's, including one you wrote yourself with the same text: the reload updates them to the current list, and `shaka uninstall` removes them. The Codex rules file is checked by the installed Codex (`codex execpolicy check`) before it is placed, because Codex drops every rules file, yours included, when one fails to load.
- `shaka doctor` shows a `Permissions` line for Claude Code and Codex: whether the rules are in place and current.
- `shaka doctor` shows a `Summary model` line under opencode when `providers.opencode.summarization_model` names a model. It fails, and `shaka reload` warns, when `opencode models` does not list that model, as after a move to opencode 2 that left a provider's login behind. opencode refuses such a model at once, and Shaka's session summaries used to go to another provider, or fail, without a word.
- On opencode, a `tool.before` hook that answers `ask` raises opencode's permission prompt for the action `shaka`, naming the command or file, with the hook's reason as the message. Where nobody can answer, as in `opencode run` without `--auto`, opencode refuses the call.
- Shaka records the version that set up the providers in `.shaka-version` in its home, once `shaka init` or `shaka reload` installs every provider, and `shaka uninstall` removes it. When the record differs from the installed files, as after an update by Shaka 0.17 or earlier or a `git pull` without a reload, `shaka doctor` fails a setup line and the session-start context asks the agent to have you run `shaka reload`.

### Changed

- **Breaking for custom hooks.** A `tool.before` hook now means the same thing on every provider. Exit code 2, or `hookSpecificOutput.permissionDecision: "deny"`, blocks the tool on Claude Code, Codex, opencode and Pi. `"permissionDecision": "ask"` asks you on Claude Code and opencode, and blocks on Codex and Pi, which cannot ask from a hook. The older `{"decision": "ask", "message": "..."}` output is no longer read: Claude Code never accepted it, opencode printed a warning and ran the tool, and Pi ignored it.
- Shaka no longer writes bare tool allows into Claude Code's settings (`Bash`, `Read`, `Write`, `Edit`, `MultiEdit`, `Glob`, `Grep`, `WebFetch`, `WebSearch`, `NotebookRead`, `NotebookEdit`, `TodoWrite`, `ExitPlanMode`, `Task`, `Skill`). Its only allow rule is `mcp__shaka__*`, for its own tools. Allows an earlier version wrote stay in `permissions.allow`, because nothing tells them apart from allows you added. With `Bash` in that list, Claude Code runs every shell command without asking; remove the entries if you did not mean to grant that.
- **Breaking.** Shaka supports opencode 2 and later only. `shaka init` and `shaka reload` stop with an upgrade hint on opencode 1, and `shaka doctor` shows a `Version` line under opencode. opencode's default installer still installs opencode 1: upgrade with `opencode upgrade --major`, then run `shaka reload`. The generated plugin uses opencode 2's plugin interface and does not load in opencode 1.
- The opencode plugin is rewritten for opencode 2. Each hook runs as `bun <hook>` in the session's directory. Tool hooks see Claude Code's names and input keys for opencode's shell, read, write and edit tools (`Bash`, `Read`, `Write`, `Edit`, `file_path`); other tools keep opencode's names, as before. A hook that crashes before it prints a decision, or runs past 30 seconds, lets the tool run. Session-start context loads once per session, because one opencode 2 plugin serves every session in a directory. Prompt-submit context now reaches every model call until the next prompt reaches the model, not only the first. Subagent sessions get neither, and are not captured.
- opencode sessions are captured 15 seconds after a run ends, unless another run starts first, and when opencode stops the plugin. Sessions from `opencode run`, Shaka's workflow steps among them, are now captured too, as `claude -p` runs are; before, the process exited before the capture fired.
- Shaka renders its agents in opencode 2's format into `memory/opencode-agents/` in its home and links `~/.config/opencode/agents/shaka` there, in place of the link to `system/agents/`. opencode 2 skipped those shared files: it no longer reads their `permission` maps. A reload renders the agents again and fails, keeping the previous render, on an agent file it cannot read; `shaka doctor` reports a render that is out of date.
- opencode commands with `subtask: true` compile to opencode 2's `subagent` key.
- Shaka's tools reach opencode through `ctx.tool.transform` with their JSON Schema. The opencode built-in names a Shaka tool may not take follow opencode 2.5.1 (`shell`, `subagent`, `patch` and the rest).
- Shaka's own opencode calls (inference, workflow steps, session export and delete, autoresearch's one-shot setup) pass `--standalone`, so they never start or use opencode's background service. Autoresearch's interactive setup opens `opencode mini`, which takes an agent; opencode 2's default interface does not.
- Shaka no longer reads or writes `opencode.json`. The `permission: {edit: "allow", bash: "allow"}` block an earlier version wrote stays. It matches opencode's defaults, so deleting it changes nothing.
- Workflow steps carry their permissions on the command line: `claude -p --allowedTools ...` for Claude Code and `codex exec --sandbox workspace-write` for Codex. They no longer depend on allow rules in your settings, and your `ask` and `deny` rules apply to them.
- `InstallConfig` no longer has `permissionMode`, and the `PermissionMode` type is gone. A provider reads `permissions.managed` from `config.json` itself.
- `shaka init` fills in an existing `config.json` with the fields the running version adds, as `shaka reload` does.

### Removed

- **Breaking.** The regex security hook and everything behind it: `system/hooks/security-validator.ts`, `system/security/patterns.yaml`, the event log under `memory/security/`, and the security line of `shaka doctor --context`. A `patterns.yaml` in `customizations/security/` is no longer read. Log files already written stay on disk. In ten months the hook's 161 blocks and 210 alerts held no real catch, its confirmations were mostly false positives, and it added about 160 ms to every Bash, Read, Edit and Write call. What it guarded maps as follows. Its blocks of `rm -rf /` and `rm -rf ~`, and its force-push and repository confirmations, are `ask` rules on Claude Code and Codex. Its blocks of `mkfs` and `dd if=/dev/zero` became `ask` rules on Claude Code only, where the `dd` rule covers writing to a disk device. Credential reads are `ask` rules on Claude Code. The fork-bomb block, the confirmations for `git reset --hard`, `git clean`, SQL and infrastructure teardown, the alerts, and the read-only, confirm-write and no-delete path lists are gone. opencode and Pi get no rules. To keep any of these, write a `tool.before` hook in `customizations/hooks/`.
- **Breaking.** The package exports `validateBashCommand`, `validatePath`, `matchesPattern`, `matchesPathPattern`, `expandPath` and `emptyPatternsConfig`, with the types `Pattern`, `PatternsConfig`, `ValidationAction` and `ValidationResult`.

### Fixed

- Codex workflow steps run again on codex-cli 0.174.0, which removed the `--full-auto` flag Shaka passed.
- Codex inference passes `--sandbox read-only`. Codex ignored the `-c sandbox="read-only"` override Shaka passed before.
- A reload no longer drops `defaultMode`, `additionalDirectories` and other keys from `permissions` in Claude Code's settings. It used to rewrite the block with only `allow`, `ask` and `deny`.
- `shaka commands enable` and `disable` respect `permissions.managed: false`. They used to rewrite Claude Code's permissions regardless.
- Claude Code's `settings.json` is replaced in one step and keeps its permission bits, so a reader never sees half a file. A `permissions` block Shaka cannot read stops the reload with an error instead of being overwritten.
- On Pi, a `tool.before` hook that answers `deny` in JSON now blocks the tool. Only exit code 2 did before.
- On Codex, a `tool.before` hook that exits 2 with nothing on stderr, or answers `deny` without a reason, now blocks the tool. Codex ran the tool before.
- opencode inference reports the error opencode 2 writes to its event stream, such as the free model's usage limit, instead of an empty `OpenCode CLI error:`.
- An opencode inference call that fails before it starts, as one does with a model opencode has no provider for, no longer leaves an archived `inference` session behind. opencode 2 names that session only in its error event, which Shaka did not read the session from.
- `shaka init` keeps the name lines of `user/user.md` and `user/assistant.md` apart from the lines after them. It wrote `- **Name:** Shaka- **Role:** …`. Shaka does not rewrite those files once they exist, so fix an affected line by hand.
- The prompt reminder lists each capability and thinking tool on its own line. It ran them together, and ended the last thinking tool on the same line as `</system-reminder>`. The classification prompt's lists lose their trailing spaces.
- The hint `shaka init`, `shaka doctor` and `shaka update` print for an `auto` opencode summary model asks you to pick a model from `opencode models`. It suggested an OpenRouter model, which the new `Summary model` line fails when opencode has no OpenRouter login.
- `shaka update` sets the providers up with the new version's code. It ran init inside its own process, which had loaded the old version's code before the update, so a release's new setup reached the providers only with the next `shaka reload`. It now runs init from the new files in a new process. The fix takes effect from the update after the one that installs it: updating to this release still runs the old setup, so run `shaka reload` afterwards.

## [0.17.0] - 2026-12-07

### Added

- Standing orders: rules you write in `user/standing-orders.md` reach every session, and the agent follows them over a conflicting memory note. On Claude Code, Shaka renders them with the memory protocol into `memory/claude-rules/shaka.md` in its own home and links `~/.claude/rules/shaka/` to that directory, the way it links agents. Claude loads the rule into main sessions and subagents and re-reads it at compaction. Where the rule is current, session-start leaves the instructions out of its budget. opencode, Codex and Pi receive them in the session-start payload; standing orders longer than about 750 bytes arrive there as a pointer to the file. `shaka doctor` reports a rule that is out of date, a missing link, a directory of yours in the link's place (which Shaka keeps), or a source it can't read; `shaka reload` renders it again and `shaka uninstall` removes both.

- Memory records how each session capture and prompt classification ended, one JSON line per event in `memory/events/<YYYY-MM>.jsonl`. A capture is published, skipped with a reason, or failed at a named stage, and carries each inference provider's attempt and failure reason. Events never hold prompts, model output, stderr or credentials. The ledger keeps the current and two previous UTC months, and on POSIX its files are readable only by their owner.

- `shaka doctor` asks Codex, through `codex app-server`, whether it will run Shaka's hooks from `~/.codex/hooks.json`. It reports hooks Codex skips until you approve them, hooks turned off in Codex, a `hooks.json` Codex does not load or cannot parse, a Codex configuration that does not load, and a check that could not reach Codex. `shaka init`, `shaka reload`, and `shaka commands enable` and `disable` print the same warnings after they install, and Pi's missing credentials too; `shaka doctor --fix` checks a provider it enables.

### Changed

- The session-start payload now fits in 9,000 bytes. Claude Code previously showed the model only its first 2,000 characters, and Codex only its beginning and end, so most of Shaka's context never reached the model. The payload carries `reasoning-core.md` (a 2.3 KB summary of the framework), a memory protocol telling the agent when to consult memory, the most relevant learnings, knowledge topics with one-line summaries, and recent work as one line per rollup or session with its path. Entries are never cut mid-way: a section that can't fit everything ends with a pointer to the rest, a reasoning core or memory protocol too long to include is replaced by a pointer to its file, and room is kept for every section's pointer. `shaka doctor --context` reports each section's bytes and omissions from the same code the hook runs.
- Session start loads `reasoning-core.md` instead of the full `base-reasoning-framework.md`, which stays on disk and is linked from the payload. A customized framework is no longer loaded at startup; put startup guidance in `customizations/reasoning-core.md`.
- Recent work and rollups come from this exact directory. Sessions and rollups of parent and nested directories are no longer listed.
- Learnings scoped nearer to the current directory are delivered first, then broader ancestors, then global ones; an oversized learning is skipped instead of always admitted.
- Codex runs the session-start hook on every session source, so context returns after `/clear` and compaction.
- Inference treats an empty reply as a failed attempt and tries the next provider. `InferenceResult` lists every attempt in `attempts`, so a failed primary provider stays visible after a fallback succeeds.
- Session summaries are accepted without the frontmatter the hook supplies anyway, after a preamble, and with numbered headings. Headings inside code fences are content, so a quoted example can no longer remove stored text, supply knowledge or learnings, or retract a session's earlier learnings.
- A reply without a usable Learnings section, and a rollup or maintenance step whose inference fails, are recorded as failed steps instead of a clean success.
- Long transcripts keep the session's opening request along with its most recent messages.
- Custom hooks build summarization prompts from `excerptTranscript(messages, maxChars)`: `buildSummarizationPrompt` now takes its result instead of a message array. `updateRollups` returns whether every step succeeded, and `runMaintenance` reports `failedSteps`.

### Fixed

- Codex sessions are captured again. The reader follows current rollouts, compressed `.jsonl.zst` ones included, and skips sessions another agent spawned or relayed; sessions you fork yourself are kept.
- Claude messages sent with attachments count as user turns. Sessions without a human turn are skipped instead of summarized from their tool activity.
- When `SHAKA_CLAUDE_CODE_OAUTH_TOKEN` is set, Shaka's Claude inference uses it even if the parent environment holds a stale `CLAUDE_CODE_OAUTH_TOKEN`.
- Topic-page citation checks ignore headings and bullets inside code fences.
- On Windows, the session-end hook no longer exits silently partway through its work.
- Session-end workers keep their earlier logs. Each worker wrote its log from the start of the file, over the previous run's output; workers now append to it, and on POSIX the log is readable only by its owner. A capture whose worker cannot start is recorded as failed at launch.
- Pending Codex captures are recovered. Session start looked for them with a pattern that skipped their dot-named files, so an interrupted capture was never retried. Each session start now retries at most one capture older than an hour, in the session's project directory, or from Shaka's home when that directory is gone, as after removing a worktree. A capture is filed under the UTC date its session stopped, so an older one stays out of today's rollup.
- Overlapping Codex hooks no longer lose or repeat a capture. Stop, prompt cancellation, the idle worker and session-start recovery take a per-session lock that ends with its process, so an older worker cannot dispatch or delete a newer pending capture, and two session starts cannot recover the same one.
- Pi sessions are captured. The extension read a session id and transcript path that Pi's session manager doesn't have, so every Pi session reached Shaka's hooks as `unknown` and session-end found no transcript. It now asks the session manager for both.
- Pi sessions keep Shaka's session context, standing orders included, after the first turn. Pi rebuilds the system prompt on every turn, so the extension now adds the context to each turn instead of only the first. A session start that fails without output is tried again on the next turn.
- `shaka reload` keeps Shaka's entries and handlers where they are in `~/.codex/hooks.json`, and leaves other tools' hooks in place. Codex records each hook's approval under its position and skips a moved hook until you approve it again, and only Codex's terminal UI asks. Reload moved Shaka's entries behind hooks that other tools had added, so Codex sessions started from other clients, such as an editor, lost Shaka's context without warning. Removing a Shaka hook still shifts the entries after it, since a JSON array has no empty slots; reload and uninstall now warn when that moves another tool's hooks.
- With `CODEX_HOME` set, Shaka installs its Codex hooks, wrapper scripts and agents in that directory, the one Codex reads, instead of in `~/.codex`. Settings Shaka changes through the `codex` command, such as its MCP server, already went to `CODEX_HOME`, so an install was split across two directories and Codex did not find Shaka's hooks. Shaka resolves links in `CODEX_HOME` as Codex does, so `shaka doctor` and Codex name the same `hooks.json`. Files an earlier install left in `~/.codex` stay there.

### Removed

- `truncateTranscript` is no longer exported from the package root. Use `excerptTranscript`.
- `memory.learnings_budget` and `memory.sessions_budget`: the session-start byte budget replaces them, and `shaka reload` removes them from `config.json`. Weekly and monthly rollups are no longer injected at startup.
- `selectLearnings`, `loadRollups`, `loadKnowledgeIndex`, `selectRecentSummaries` and `renderSessionSection` are no longer exported. Use `assembleSessionContext`.

## [0.16.0] - 2026-11-29

### Changed

- The default reasoning framework asks for observed verification results on substantial tasks and follow-up changes, and for the missing prerequisites when a claim cannot be checked.
- The `council` skill can run perspectives locally when a host cannot delegate some or all roles. It identifies which perspectives ran as independent agents. The `validate-plan` skill reports review coverage separately from its judgment of the plan.
- The `review-and-fix` stop judge now requires a completed review and checks required fixes and subsequent changes against the current tree.
- `shaka run` reports when a workflow reaches its iteration limit with the top-level stopping condition still unconfirmed.
- Direct callers of `parseQualityAssessmentOutput` in `shaka/src/memory/learnings` must now pass the number of candidates and read `{ verdicts, complete }` from the result.

### Fixed

- Memory condensation checks every source before archiving any learning in a proposal. It skips incomplete or overlapping proposals and preserves Markdown in accepted replacements. The prune review identifies partial assessments and reserves the all-clear for an explicit successful assessment.
- Workflow steps preserve literal placeholders in user input and earlier step output. The `plan-feature` reviser receives the original request when updating the plan and implementation strategy.
- `/code-review` resolves the requested revisions before opening its worktree, so its report and verification refer to the intended comparison.
- `shaka doctor --context` identifies the framework file selected at startup, including customization overrides, and distinguishes an empty file from a missing one.
- Codex inference accepts prompts beginning with a dash. On Windows, `shaka tool` reads piped input reliably, and session-end memory workers continue after the hook exits.

### Security

- Security audit events use unique filenames and atomic writes. On POSIX, new records and the directories used for those writes are accessible only to their owner.

### Removed

- Removed the undocumented `parseOpencodeJsonStream` re-export from
  `shaka/src/inference`. Direct consumers can import it from `shaka/src/providers/opencode/inference`. Package-root exports are unchanged.

## [0.15.0] - 2026-07-25

### Changed

- **Red-team reviews now scale to the task:** the shipped skill uses available subagents for distinct first passes only when they can change the result and the active host supports delegation. Otherwise, including on Pi's default installation, it runs focused passes sequentially in the current agent. Fixed 24-claim and 32-agent quotas are gone. The workflow gives concrete evidence more weight than vote counts, preserves the eight-point steelman and counter-argument format, and reports its execution mode, judgment, stop reason, and unresolved concerns.
- **Learning applicability now follows the directory hierarchy** - evidence from three sibling branches widens a learning to their nearest common parent, reaching global scope only when the filesystem root qualifies. Repeated evidence inside one branch does not widen scope. Interactive consolidation can approve a broader scope, and `shaka memory review --cwd <path>` can exclude or restore a project, preview the result, and control future widening. Shaka preserves the source CWD evidence behind wider scopes and protects reviewed entries from automatic pruning and lossy condensation.
- **Legacy global learnings migrate automatically** - the first learning mutation backfills known source CWDs from active, archived, and historical evidence. Existing global learnings stay global, including entries where no source CWD can be recovered.
- **Public learning APIs changed** - custom integrations must handle the tagged `parseExtractedLearnings(raw)` result and use `rewriteSessionLearnings` for session updates. Removal results now report `status`, maintenance reports `generalized`, and the old two-step session helpers and `beforeWrite` replacement callback have been removed.

### Fixed

- **Pi lifecycle hooks run again** - the Pi extension now dispatches session, prompt, tool, and shutdown events through `shaka hook`, so system and customized hooks execute and tool-blocking decisions reach Pi.
- **Learning storage now fails and recovers safely** - malformed learning records, migration state, and unsafe file paths block mutations while valid read-only memory remains available. `shaka memory check` reports the affected files and any pending recovery. Interrupted condensation resumes exactly once, preventing duplicate archive entries.

## [0.14.0] - 2026-07-17

### Added

- **Compiled knowledge search** - `shaka memory search` and the `memory-search` tool now return matching topic pages with the `knowledge` result type and show the exact source path for every result. Use `--type knowledge` to limit CLI results.
- **Explicit cross-project memory search** - pass `--all` to the CLI or `all_projects: true` to the tool when a query should span every project.
- **Knowledge integrity inspection** - `shaka memory check` reports malformed pages, missing sources, index drift, and invalid topic files without changing memory. `shaka memory impact <source>` shows the topic pages and decisions that cite a session source.

### Changed

- **Memory recall is project-scoped by default** - session-start context and memory search exclude unrelated project history while keeping global learnings available. Parent and nested working directories share one project scope.
- **Configured search limits apply everywhere** - CLI and tool searches now honor `memory.search_max_results` after combining session, learning, and knowledge results.
- **Autoresearch protects benchmark integrity** - the autoresearch skill now directs agents to reject benchmark-specific shortcuts, weakened validation, skipped work, and stale results so accepted changes remain useful on comparable inputs.

### Fixed

- **Codex hook setup preserves existing configuration** - `shaka init`, `shaka reload`, and `shaka uninstall` retain unrelated hooks and top-level settings, write generated files atomically, and stop with a clear error instead of overwriting an invalid `hooks.json`.
- **Codex security checks cover patch edits** - file additions, updates, moves, and deletions made through `apply_patch` now pass through the same path validation as other file tools.
- **Native tools stay in sync across providers** - opencode and Pi now generate native registrations from the same resolved tool definitions as MCP, so new or overridden tools and updated parameters become available after `shaka init` or `shaka reload`.
- **Concurrent memory updates no longer overwrite each other** - session extraction, automatic maintenance, consolidation, and review coordinate their writes. Automatic maintenance releases the learning-write lock during provider inference, so session extraction can continue. Stale locks recover automatically, and pending changes stop safely if memory changes before publication.
- **Invalid compiled knowledge is rejected before writing** - Shaka validates generated topic pages and their source references, gives invalid model output one correction attempt, and leaves compiled knowledge unchanged when correction fails.
- **Unsafe compiled topic filenames are rejected** - Shaka rejects topic tags that would create unsafe or ambiguous filenames, reports invalid stored topic files through `shaka memory check`, and prevents them from entering search results or rebuilt indexes.

## [0.13.0] - 2026-07-08

### Added

- **Dynamic `until` loops for workflows** - pair `loop: N` with an `until` condition on a workflow, a group, or a looped leaf step to stop iterating as soon as the work is good enough. The loop cap becomes a budget instead of a fixed count.
  - `until: { run: ... }` runs a shell check — exit code 0 stops the loop. `until: { prompt: ... }` asks an LLM judge — you write only the question; Shaka appends a strict SATISFIED/CONTINUE verdict protocol and parses the reply's last line, so noisy output can never stop a loop by accident.
  - `run.json` records `satisfiedAt` (the iteration that stopped early, or `null` when the cap was reached), the CLI shows each condition check live and prints `(satisfied after N/M iterations)`, and evaluation output is stored in `iter-N/until.out` beside step artifacts.
  - The shipped `review-and-fix` workflow now loops (cap 3) until the review comes back clean.
- **`shaka update --dry-run`** - preview exactly what an update would do — the version change and which providers get reinitialized — without touching anything.
- **`steal-adapt-reject` skill** - codifies "what should we borrow from X?" into a report-only steal/adapt/reject decision table with verified premises and named rejections, so borrowed ideas are grounded and rejected ones stay rejected.
- **Reasoning framework safeguards** - the assistant's PLAN phase now audits explicit asks and external prerequisites, EXECUTE gained a class-sweep step (fix the bug family, not just the instance), and VERIFY gained a re-read check backed by motion evidence.

### Fixed

- **`shaka update` no longer drops providers** - post-update reinitialization now replays every enabled provider; Codex and Pi were previously omitted, leaving them unwired after an update.
- **Hook install failures are loud** - a hook file that fails to load now aborts init/update/reload with a clear error and a non-zero exit instead of silently installing an empty hook set and stripping provider wiring.
- **Invalid Claude Code permission rule** - Shaka now installs `mcp__shaka__*` instead of the invalid `mcp__*` allow rule and migrates existing settings, clearing the warning Claude Code's `/doctor` reported.
- **Workflow agent steps run in the step directory** - `prompt` and `command` steps previously ran the provider CLI in the invoking directory; in `state: git-branch` workflows they escaped the isolated worktree entirely.

## [0.12.0] - 2026-05-25

### Added

- **Pi provider support** - `shaka init --pi` sets up Shaka for [Pi](https://pi.dev) alongside Claude Code, opencode, and Codex.
  - Pi gets Shaka hooks, skills, agents, session memory, autoresearch, native tools, and `shaka doctor` support.
  - `shaka doctor` checks Pi credentials through `ANTHROPIC_API_KEY`, `ANTHROPIC_OAUTH_TOKEN`, or `~/.pi/agent/auth.json`.
- **Native tools for every provider** - `inference` and `memory-search` are now available to Pi and opencode as native tools, so all supported providers can call the same Shaka tools during a session.

### Changed

- **Uninstall now detaches by default** - `shaka uninstall` removes provider hooks, generated plugins/extensions/wrappers, command artifacts, and framework links while preserving `config.json`, `user/`, `customizations/`, `memory/`, installed skills, and skill metadata. `--delete-data` remains the explicit data-wipe path.
  - `shaka uninstall --claude`, `--opencode`, `--codex`, and `--pi` remove only the named provider integration and leave the rest of the Shaka install untouched.
  - The uninstall prompt now lists `config.json` with the user-owned data that Shaka keeps by default.
- **Provider selection is more flexible** - `shaka init` supports `--pi`, `--all`, and comma-separated choices in the interactive provider prompt.
- **Doctor reports command setup drift** - `shaka doctor` now reports missing or stale command files and tells users to run `shaka reload`.

### Fixed

- **Codex generated-agent cleanup preserves user files** - stale Shaka-generated Codex agent TOMLs are removed during reload/uninstall without touching handwritten TOML files.

## [0.11.0] — 2026-04-28

### Added

- **Autoresearch** — `shaka autoresearch start "<objective>"` runs a hypothesize → benchmark → keep-or-discard loop in an isolated git worktree next to your repo. By default, Shaka hands your terminal to your installed provider CLI's interactive TUI (Claude Code, opencode, or Codex) with a setup agent seeded by the new `autoresearch-setup` skill; the agent authors `autoresearch.md` + `autoresearch.sh` + optional `autoresearch.checks.sh` while you watch, Shaka validates the result on disk, and the loop starts when you `/exit` (or Ctrl-D). Pick a backend with `--provider <name>` (claude / opencode / codex) or let Shaka use the first it detects
  - `--oneshot` — run the setup agent non-interactively (no TUI handoff). Useful for unattended queues, CI, or unambiguous objectives; bypasses the TTY requirement
  - `--dry-run` — generate + validate the setup but stop before committing or entering the loop. Prints the worktree path and the generated `autoresearch.sh` for review; pick up later with `shaka autoresearch resume <slug>`
  - `--wizard` — opt out of the agent-driven default and use the original six-question hand-fill wizard + TODO-template flow. Handy if no provider is installed or you'd rather author the setup manually
- **Autoresearch cleanup** — `shaka optimize cleanup` / `shaka autoresearch cleanup` removes experiment worktrees safely after a run. The command is interactive by default, supports worktree-only cleanup with `--worktree --keep-branch`, can remove both worktree and branch with `--worktree --branch`, and refuses dirty worktrees or unmerged branch deletion unless `--force` is explicit
- **Resume and inspect** — `shaka autoresearch resume` continues the current experiment from any directory inside its worktree (pass a slug to disambiguate across multiple actives). `shaka autoresearch status` lists active, locked, and prunable experiments with their latest metric
- **Live progress widget** — TTY sessions show a one-line in-place status (iteration, kept/discarded, current best). Ctrl+C pauses between iterations and exits with code 130 so shell wrappers can distinguish interruption from clean completion
- **Stop conditions** — `--max-iterations` and `--stop-after` (consecutive discards) bound the loop; otherwise it runs until you interrupt. Both caps are cumulative across `start` + `resume`
- **`experiment` skill** — Default skill packaging the hypothesis → method → findings structure so the assistant uses a consistent shape for spikes, A/B tests, and uncertainty-reducing work. Installed alongside the other system skills on `shaka init`

### Changed

- **`SHAKA_CODEX_BYPASS_SANDBOX=1`** — opt-in env var the codex shim in `runAgentStep` now honors. When set, swaps codex's `--full-auto` (`--sandbox workspace-write`) for `--dangerously-bypass-approvals-and-sandbox`. Intended solely for environments that are ALREADY externally sandboxed (Docker CI, VMs) where codex's internal Landlock layer silently blocks file writes when nested. Leave unset on a real user machine

### Fixed

- **Hook-triggered classifier calls no longer clutter provider session pickers.** Every `inference()` call from a Shaka hook (prompt classifier, format-reminder, etc.) was persisting a session in whichever CLI dispatched. Claude left entries under `~/.claude/projects/<cwd>/`; opencode left rows in its sqlite DB. Codex already suppressed persistence via `--ephemeral`. Claude now passes `--no-session-persistence`. Opencode sessions are auto-deleted after each classifier call via a fire-and-forget `opencode --pure session delete <sid>` subprocess that runs off the user's critical path, so no user-visible latency is added
- **Opencode inference is hardened against plugin recursion.** The `opencode run` call now passes `--pure` to skip loading external plugins in the child subprocess. This prevents Shaka's own opencode plugin from being loaded inside a Shaka-spawned subprocess, reinforcing the existing `SHAKA_OPENCODE_SUBAGENT` env-guard. Side benefit: saves ~300ms of plugin-init per classifier call. Requires opencode ≥ 2026-03-27 (upstream PR [#19347](https://github.com/anomalyco/opencode/pull/19347))

### Removed

- **Legacy `CODEX_SUBAGENT` env-var compat shim.** v0.10.1 renamed the sentinel to `SHAKA_CODEX_SUBAGENT` and kept the old name readable for one release cycle so users who upgrade the package without running `shaka reload` kept working. That window has closed. Users on wrappers older than v0.10.1 should run `shaka reload` once after upgrading to v0.11.0 to regenerate the Codex wrapper

## [0.10.1] — 2026-04-16

### Fixed

- **Session-end worker cost (opencode CPU/memory report).** Seven of ten `inference()` call sites silently ignored `summarization_model` — maintenance, consolidation, auto-prune, format-reminder, compile, and review all used the provider CLI's default model. Users who set `summarization_model: haiku` still saw expensive-model burn on the maintenance path. Model resolution now lives inside `inference()` via `resolveInferenceAttempts()`, so all call sites honor the config
- **Multi-CLI model routing.** Session-end previously resolved the model for its host provider and passed that string to whichever CLI `inference()` dispatched to first — a format mismatch when the dispatch target was a different provider. Callers now pass a `provider` hint; `inference()` dispatches to the originating provider first and resolves its model internally
- **Format-reminder classification in opencode.** The opencode plugin wrapper now caches the user's prompt via a `chat.message` hook and passes it as `{ prompt }` to format-reminder inside the transform handler. Previously, format-reminder received only `{ sessionID, model }` and exited early on the missing prompt field, so classification never ran in opencode sessions

### Changed

- **Inference recursion guard.** `callOpenCodeCLI` injects `SHAKA_OPENCODE_SUBAGENT=true` into the child env so `isSubagent()` short-circuits hooks in spawned children. This is load-bearing now that format-reminder receives valid prompts in opencode sessions
- **Env var rename.** `OPENCODE_SUBAGENT` → `SHAKA_OPENCODE_SUBAGENT`, `CODEX_SUBAGENT` → `SHAKA_CODEX_SUBAGENT`. Both are Shaka-owned sentinels; the prefix prevents collision with user shell env. Legacy `CODEX_SUBAGENT` compat shim kept for one release cycle (remove in v0.11.0)
- **`runMaintenance` signature.** Trailing positional params replaced with `opts?: { now?, provider? }`
- **Injectable provider detection.** `inference()`, `hasInferenceProvider()`, and `runAgentStep()` accept an optional `detected` parameter for testability, replacing `Bun.which` monkey-patching in tests

### Removed

- Dead `OPENCODE_AGENT_ID` check from `isSubagent()` — upstream opencode source audit confirmed it was never set
- Dead `await` on synchronous `detectInstalledProviders()` call in `init.ts`

## [0.10.0] — 2026-04-13

### Added

- **Codex as third provider** — OpenAI Codex CLI is now a first-class Shaka provider alongside Claude Code and opencode. `shaka init --codex` sets up everything: context injection, security validation, session memory, skills, commands, agents, MCP tools, and workflows. Codex users get the same Shaka experience as Claude Code and opencode users.
- **New agents** — CodeReviewer, DevOpsEngineer, and TechnicalWriter
- **Expanded anti-slop detection** — Writing rules and slop scanner now catch many more AI writing tells: magic adverbs, opening cliches, transition zombies, fake depth phrases, rhetorical Q&A, negative parallelism, dramatic countdowns, false vulnerability, and more. Em dashes banned entirely. Based on patterns from tropes.fyi. ([@dannym-arx](https://github.com/dannym-arx))

### Changed

- **Provider internals are data-driven** — Adding a new provider no longer requires editing detection, init, uninstall, skill linking, or reload code. Register a configurer and the rest follows.
- **Uninstall preserves non-Shaka hooks** — Codex uninstall removes only Shaka-managed entries from `hooks.json`, preserving user-added hooks

## [0.9.0] — 2026-04-08

### Added

- **Knowledge base** — Extracts domain knowledge from sessions (architecture decisions, root causes, design rationale), compiles into topic pages, and injects a topic index at session start. The LLM reads individual pages on demand.
- **Bootstrap command** — `shaka memory compile --bootstrap` retroactively extracts knowledge from historical sessions in batches. Supports `--dry-run`, `--limit`, and `--batch-size` flags.
- **Knowledge compilation** — Deterministic tag-based grouping with LLM-powered topic page creation and merging. Manifest tracks compiled sessions for incremental processing.
- **Context measurement** — `shaka doctor --context` now reports knowledge base injection and uses 1M token context window reference.

### Changed

- **Section-aware stripping** — `## Learnings` and `## Knowledge` sections are stripped independently from session summary bodies, fixing a bug where content after `## Learnings` was silently dropped.
- **Shared utilities** — `isPathRelated` and `hashContent` extracted to `src/memory/utils.ts` for reuse across rollups and knowledge modules.
- **E2e timeout** — Learnings extraction wait increased from 30s to 60s to accommodate the compilation step in the session-end worker.

## [0.8.0] — 2026-04-02

### Added

- **Learning condensation** — `shaka memory consolidate` now synthesizes related learnings into compound entries, freeing context budget. Originals are archived and remain searchable
- **Automatic maintenance** — Learnings are consolidated, promoted, and pruned automatically after sessions. Disable with `memory.maintenance.enabled: false` in config
- **Archive search** — `shaka memory search` includes archived learnings

### Changed

- **Reasoning framework** — Context sizing guidance and stub detection before claiming completion
- **Steering rules** — "Handle Discovered Issues" rule: auto-fix blockers, flag non-blockers, ask on scope changes

## [0.7.2] — 2026-03-14

### Fixed

- **System skill discovery** — System skills (`tdd`, `council`, `red-team`, etc.) were not discoverable by Claude Code or opencode because they were nested under a single `shaka/` directory symlink. Providers do single-level skill discovery, so skills two levels deep were invisible. Changed to per-skill symlinks so each system skill appears as a direct child of the provider's skills directory. Legacy `shaka/` symlinks are cleaned up automatically on reload

## [0.7.1] — 2026-03-13

### Added

- **`tdd` skill** — Default-on test-driven development skill with red-green-refactor discipline, horizontal slicing anti-pattern, mock boundary guidelines, and per-cycle gate. Adapted from [Matt Pocock's TDD skill](https://github.com/mattpocock/skills/tree/main/tdd) with modifications for AI agent context

### Changed

- **Engineer agent** — Improved `tdd` section with vertical slice workflow, tracer bullet approach, and horizontal slicing anti-pattern warning
- **Skills cleanup** — Removed dead Customization boilerplate from `be-creative`, `council`, `first-principles`, and `red-team` skills (section referenced a `customizations/skills/` path with no backing infrastructure)

## [0.7.0] — 2026-03-12

### Added

- **Skill management** — Install, update, and remove third-party skills from GitHub or the Clawhub registry
  - `shaka skill install user/repo` — install from GitHub (shorthand, full URL, or with `#ref`)
  - `shaka skill install sonoscli` — install from Clawhub (bare name, or `name@version`)
  - `shaka skill update [name]` — update one skill or all installed skills
  - `shaka skill remove <name>` — remove an installed skill
  - `shaka skill list` — list system and installed skills with their source
  - `--github` and `--clawhub` flags to override auto-detection
- **Security scanning on install** — Skills are scanned before installation for executable files, URLs, HTML comments, and invisible characters. Findings are presented for review before proceeding. Use `--yolo` to skip
- **GitHub skill discovery** — Repos without a root `SKILL.md` are searched via fallback paths: marketplace metadata (`.claude-plugin/marketplace.json`), `.claude/skills/`, and `skills/` directories
- **Clawhub registry** — HTTP-based skill source with version resolution and ZIP extraction
- **Skill manifest** — Installed skills tracked in `skills.json` with source, provider, and version metadata
- **Doctor integration** — `shaka doctor` now checks installed skill health

## [0.6.1] — 2026-03-11

### Added

- **Workflow looping** — Add `loop: N` to workflow frontmatter to repeat all steps N times. Useful for iterative refinement patterns like review-fix cycles. Override from the CLI with `--loop N`
- **Group steps** — Compose steps within a workflow using inline groups with `steps: [...]` and optional `loop: N` for group-level iteration
- **Workflow references** — Reference other workflows as steps with `workflow: "other-name"`. References are resolved transitively with cycle detection, and the referenced workflow's steps are inlined as a group
- **Loop template variables** — `{loop.iteration}` and `{loop.total}` for iteration-aware commands, commit messages, and artifact paths
- **Shipped workflow: `plan-feature`** — Multi-step planning pipeline that produces `plan.md` and `implementation-strategy.md` with iterative critique and revision cycles

## [0.6.0] — 2026-03-07

### Added

- **`writing-rules` skill** — Anti-slop writing constraints that the Algorithm autonomously selects for prose-writing tasks (blog posts, docs, emails). Detects banned words, AI patterns, hedging, rhythm issues, and structural anti-patterns. Customizable via override in `customizations/skills/writing-rules/`.
- **`shaka scan` command** — CLI tool to scan prose files for AI writing patterns
  - Scores content on a 100-point scale (pass threshold: 80+)
  - Single file, directory (`--dir`), and stdin (`--stdin`) input modes
  - Markdown-aware: ignores YAML frontmatter, fenced code blocks, and inline code
  - Per-paragraph breakdown with `-p` flag
  - JSON output for CI integration (`--json`)
  - Directory mode validates paths and errors on empty results

## [0.5.0] — 2026-03-01

### Added

- **Workflows** — Multi-step agentic pipelines via `shaka run <workflow> [input...]`
  - Three step types: `command` (slash commands), `prompt` (inline AI instructions), `run` (shell scripts)
  - Template variables for output handoff between steps: `{input}`, `{previous.output}`, `{previous.exitCode}`, `{steps.<name>.output}`, `{steps.<name>.exitCode}`
  - Optional git state management with `state: "git-branch"` — auto-creates branch and commits after each step that produces changes
  - Run artifacts and metadata stored in `~/.config/shaka/runs/<workflow>-<runId>/`
  - Workflows defined as `.yaml` files — pure configuration, no frontmatter ceremony
  - Workflow discovery from `system/workflows/` and `customizations/workflows/` with override semantics
  - CWD scoping for project-specific workflows
  - Step and workflow name validation (lowercase alphanumeric with hyphens, max 64 chars)
  - Provider-agnostic agent execution for AI steps (tools enabled, hooks active)
- **Shipped workflow: `review-and-fix`** — Run a code review then critically assess and fix valid issues
- **Shared path utilities** — Extracted `expandTilde()` and `normalizeCwd()` to `src/domain/paths.ts` for reuse by both command and workflow discovery

## [0.4.2] — 2026-02-23

### Added

- **`shaka doctor --context`** — Measure context injection overhead across all hooks
  - Per-component breakdown: reasoning framework, user files, learnings, rolling summaries, session summaries, separators
  - Budget utilization bars for learnings and sessions with actual config values
  - Format reminder measurement for FULL/ITERATION/MINIMAL depth modes
  - Session start composition breakdown with character counts and token estimates
  - Unmodified user template detection (skips default templates from injection totals)
  - Shared `renderSessionSection` and `resolveDefaultsUserDir` between hook and measurement for accurate results

## [0.4.1] — 2026-02-23

### Added

- **Rolling summaries (rollups)** — Daily, weekly, and monthly session summary rollups provide compressed institutional knowledge per project
  - Daily rollups accumulate session summaries, weekly folds completed days, monthly folds completed weeks
  - Per-project storage under `memory/rollups/` with YAML frontmatter + markdown body
  - AI-powered summarization for folding lower-period rollups into higher periods
  - Directory-based locking with stale-lock recovery for concurrency safety
  - Atomic writes via temp+rename pattern
  - Fail-open integration: rollup failures never block session-end processing
  - Rolling summaries loaded into session-start context between learnings and recent sessions

## [0.4.0] — 2026-02-21

### Added

- **Slash commands system** — Markdown-based commands with YAML frontmatter, compiled to provider-native formats (Claude Code skills, opencode commands)
  - `shaka commands list` — Show all discovered commands and their installation status
  - `shaka commands new <name>` — Scaffold a new command in `customizations/commands/`
  - `shaka commands disable <name>` — Disable a command (persisted in config, excluded from discovery)
  - `shaka commands enable <name>` — Re-enable a disabled command
- **Command frontmatter** — `description` (required), `argument-hint`, `subtask`, `model`, `user-invocable` (Claude only), `cwd`, `providers`
- **Scoped command installation** — Commands can target specific project directories via `cwd` field; `cwd: ["*"]` is global (same as omitting)
- **Per-provider field overrides** — `providers` block in frontmatter allows different `model`, `description`, `subtask` per provider
- **Body substitutions** — `$ARGUMENTS` (all args), `$1`/`$2`/... (positional), `` !`cmd` `` (shell output). Auto-appends `$ARGUMENTS` when no references found
- **Customization overrides for commands** — `customizations/commands/` overrides `system/commands/` by filename match, consistent with hooks and skills
- **Shipped command: `code-review`** — Review local changes, a branch, or a PR. Runs as background subagent with provider-specific model overrides

### Fixed

### Changed

## [0.3.3] — 2026-02-19

### Added

- **`shaka memory stats` command** — Shows learnings count, total exposures, category breakdown, CWD distribution, and oldest/newest entries
- **Search metadata filters** — `shaka memory search` now supports `--type` (session/learning) and `--after`/`--before` date filters
- **Config-driven memory budgets** — `memory.learnings_budget`, `memory.sessions_budget`, `memory.recency_window_days`, and `memory.search_max_results` are now configurable in `config.json`
- **Stale temp file cleanup** — Session-start hook removes orphaned `.session-end-input-*.json` files older than 1 hour

### Fixed

- **Config upgrade backfills partial memory blocks** — `ensureConfigComplete()` now backfills individual missing memory subfields instead of only creating the block when entirely absent
- **Configured recency window now honored** — Session-start hook passes `config.memory.recency_window_days` through to `selectLearnings` instead of always using the hardcoded default
- **Zero/negative recency window guard** — `recencyScore` returns 0 when `windowDays <= 0` to prevent NaN from poisoning sort ordering

### Changed

- **Scoring timestamp hoisted** — `selectLearnings` captures `new Date()` once before mapping instead of per-entry

## [0.3.2] — 2026-02-17

### Added

- **`shaka memory review` command** — Interactive TUI for browsing, filtering, and deleting learnings with pagination. `--prune` flag enables AI-assisted quality assessment that flags low-value entries for review. `--filter` pre-filters by text match.
- **Learnings quality criteria constants** — Shared `QUALITY_GATES`, `LOW_QUALITY_PATTERNS`, and `HIGH_QUALITY_PATTERNS` ensure extraction and pruning prompts stay in sync.

### Changed

- **Reasoning framework upgraded** — Adopted improvements from PAI v3: stricter constraint-to-criteria traceability, explicit/inferred tagging, mandatory anti-criteria, drift prevention checkpoints, and empirical-over-inferred verification. Algorithm agent and docs updated to match.
- **Learnings extraction prompt tightened** — Reduced max learnings per session from 3 to 2, added three-gate quality test (NON-OBVIOUS, RECURRING, BEHAVIOR-CHANGING), expanded anti-patterns list to reduce low-value extractions.
- **`learnings.ts` split into focused modules** — Extracted `memory/consolidation.ts` (duplicate/contradiction detection) and `commands/memory/` directory (consolidate, review subcommands). Largest file reduced from 776 to ~520 lines.

## [0.3.1] — 2026-02-16

### Added

- **Default permission management** — Shaka applies sensible default permissions during `shaka init` for both providers
  - Claude Code: allow list for standard dev tools, ask list guarding destructive operations (force push, rm -rf, secret file reads)
  - OpenCode: edit and bash set to `allow` when no existing permissions found
  - Merge strategy: union-dedupe for Claude Code (preserves user customizations), apply-if-missing for OpenCode
- **`permissions.managed` config field** — Toggle to disable Shaka's permission management (`shaka config set permissions.managed=false`)
- **`ensureConfigComplete()` utility** — Backfills missing config fields with defaults, called from reload, doctor --fix, and update
- **Permission mode support** — `InstallConfig.permissionMode` controls behavior: `apply`, `merge`, or `skip`

### Changed

- **`shaka doctor` expanded** — Now checks and reports permission installation status for each provider
- **`shaka reload` applies permissions** — Reloading now re-applies permission defaults alongside hooks, agents, and skills
- **`shaka init` applies permissions** — Permission defaults applied during initial setup when `permissions.managed` is true

## [0.3.0] — 2026-02-12

### Added

- **Automatic continuous learning** — The assistant learns from sessions and improves over time
  - Learnings extracted from transcripts at session end (single inference call, no extra cost)
  - Learnings loaded into context at session start within a 6000-char budget
  - Non-matching CWD entries excluded before scoring; only global and CWD-matching entries are candidates
  - Scoring by recency (90-day decay) and reinforcement (exposure count) within the relevant set
  - Title-match reinforcement: repeated learnings gain weight automatically
- **`shaka memory consolidate` command** — Merge duplicates and resolve contradictions
  - Two-pass LLM classification: duplicate detection then contradiction detection
  - Deterministic CWD overlap resolution (newer entry wins)
  - Interactive CWD-to-global promotion with nonglobal opt-out
  - Backup written before every consolidation
- **Learnings search** — `shaka memory search` and MCP tool now return learnings alongside sessions
- **Search result type discriminator** — `SearchResult.type` field (`"session"` | `"learning"`)
- **Windows support** — Shaka now runs on Windows alongside macOS and Linux
  - Cross-platform path utilities (`src/platform/paths.ts`) with `readSymlinkTarget()` and `removeLink()` helpers
  - Junctions instead of directory symlinks for zero-privilege Windows support (no Developer Mode or admin required)
  - `Bun.which()` for cross-platform executable lookup in provider detection
  - `USERPROFILE` fallback for home directory resolution on Windows
  - `.gitattributes` for consistent line endings across platforms
- **Windows CI** — GitHub Actions matrix now includes Windows

### Changed

- **`session-end` hook is fire-and-forget** — Dispatch reads stdin and spawns a detached background worker, returning control to the CLI in milliseconds instead of blocking during inference
- **Summarization prompt extended** — Now extracts learnings alongside session summaries in a single inference call
- **Session summaries exclude learnings** — `## Learnings` section stripped from session summary body (stored separately in `learnings.md`)
- **`hashSessionId` extracted** — Shared utility in `src/memory/utils.ts` (was private in storage.ts)
- **All path construction uses `path.join()`** — Replaced hardcoded `/` separators across `src/` modules, `defaults/` hooks, providers, configurers, and tests
- **`pathToFileURL()` for dynamic imports** — Bare Windows paths (`C:\...`) fail with `import()`, now converted to `file://` URLs
- **Security pattern matching is cross-platform** — Path patterns normalize separators before matching
- **Uninstall shows platform-appropriate cleanup command** — Displays the correct shell command for the user's OS
- **Tests use `os.tmpdir()` and `path.join()`** — All test temp directories are now cross-platform

## [0.2.2] — 2026-02-11

### Added

- **`shaka config get/set` commands** — Get and set configuration values from the CLI using dot-notation paths (e.g., `shaka config get providers.opencode.enabled`, `shaka config set providers.opencode.summarization_model=openrouter/anthropic/claude-haiku-4.5`)
- **Destructive overwrite protection** — `config set` prevents accidentally replacing objects with primitives (e.g., setting `providers.claude=foo` when it contains multiple keys)
- **opencode summarization model hint** — After `shaka init`, `shaka doctor`, or `shaka update`, displays a hint suggesting users configure a specific summarization model
- **Agents installation** — Agents from `system/agents/` are now symlinked to provider config directories (`~/.claude/agents/shaka/`, `~/.config/opencode/agents/shaka/`)
- **Skills installation** — Skills from `system/skills/` are now symlinked to provider config directories
- **Dual provider permissions in agents** — All agent definitions now include both Claude Code and OpenCode permission blocks
- **Inference agent** — Tool-restricted agent (`inference.md`) for safe LLM inference calls

### Changed

- **`shaka reload-hooks` renamed to `shaka reload`** — Command now reinstalls all provider components (hooks, agents, skills), not just hooks
- **Provider interface broadened** — `installHooks`/`uninstallHooks`/`verifyHooks` renamed to `install`/`uninstall`/`checkInstallation` to reflect expanded scope
- **`shaka doctor` checks all components** — Now verifies hooks, agents, and skills installation status separately
- **Docker auth simplified** — Uses `CLAUDE_CODE_OAUTH_TOKEN` env var instead of volume-mounted credentials file

### Fixed

- **`shaka update` works from any directory** — Repo root now resolved via `import.meta.url` instead of `git rev-parse` from cwd, so update no longer requires running from inside the shaka repo
- **Stale error message in uninstall** — Changed "hooks" to "configuration" in error output

## [0.2.1] — 2026-02-10

### Added

- **`shaka reload-hooks` command** — Re-discovers hooks and regenerates provider configurations without running full init
- **Customization hook support** — Hooks in `customizations/hooks/` are now discovered alongside system hooks
- **Hook override by filename** — A customization hook with the same filename as a system hook replaces it (e.g., `customizations/hooks/session-start.ts` overrides `system/hooks/session-start.ts`)
- **Template-skip logic** — Session-start hook skips unmodified plain-markdown user files (goals.md, missions.md, etc.) to save context tokens. Eta-sourced files (user.md, assistant.md) are always included since they contain configured identity info.

### Fixed

- **Stale hook cleanup** — Claude configurer now removes old Shaka hook entries before re-registering, so deleted hooks don't persist in `settings.json`

## [0.2.0] — 2026-02-09

### Added

- **Session memory system** — Full transcript-to-summary pipeline
  - Transcript parsers for both Claude Code (JSONL) and opencode (JSON) formats
  - Summarization via AI inference with structured prompt builder and output parser
  - Summary storage as markdown files with JSON index for fast lookup
  - Recent session summaries loaded into context at session start
- **`session-end` hook** — Parses transcripts and generates session summaries on conversation end
- **`memory-search` MCP tool** — Search session summaries by keyword, exposed via MCP server
- **`shaka memory search` CLI command** — Search summaries from the command line
- **opencode session.end support** — Wired session end handling into the generated opencode plugin

### Changed

- Hook event system expanded with `session.end` and `tool.after` events
- Domain types extended with `SessionEndEvent` and `ToolAfterEvent`

## [0.1.3] — 2026-02-08

### Fixed

- Hardened update/init/doctor flows — fixed detached HEAD handling, version comparison, provider persistence, and config-aware re-init
- CI now runs `just check` (typecheck + lint + tests)

## [0.1.2] — 2026-02-08

### Fixed

- Init now persists provider selection to config and respects it during update and doctor

## [0.1.1] — 2026-02-08

### Changed

- Updated base reasoning framework from upstream v0.3.x assessment

## [0.1.0] — 2026-02-08

Initial release. Core infrastructure for a provider-agnostic AI assistant framework.

### Added

- **Hook system** — SessionStart, PreToolUse, PostToolUse, UserPromptSubmit events with TypeScript hooks
- **Provider support** — Claude Code (subprocess hooks + MCP tools) and opencode (in-process plugin) as first-class providers
- **Init / upgrade / uninstall CLI** — `shaka init`, `shaka update`, `shaka uninstall` with tag-based releases
- **Config system** — JSON config with validation, override support, provider detection
- **MCP server** — `shaka mcp serve` exposes tools to Claude Code via stdio
- **Security validation** — Bash command and file path validation via PreToolUse hook with YAML patterns
- **Base reasoning framework** — 7-phase algorithm loaded at session start
- **Customization overrides** — `customizations/` directory overrides `system/` counterparts
- **Skills** — 5 markdown-based skills: `be-creative`, `council`, `red-team`, `science`, `first-principles`
- **Agents** — 12 markdown agent definitions
- **Doctor command** — `shaka doctor` for installation health checks
- **Inference tool** — Provider-agnostic AI inference via CLI wrappers
- **Provider selection prompt** — Interactive provider selection during init with `--claude`/`--opencode`/`--all` flags
- **Identity configuration** — Principal and assistant name prompts during init
- **E2E tests** — Docker-based end-to-end tests for both providers
- **Unit tests** — 200+ tests covering core logic

[Unreleased]: https://github.com/jgmontoya/shaka/compare/v0.19.0...HEAD
[0.19.0]: https://github.com/jgmontoya/shaka/compare/v0.18.3...v0.19.0
[0.18.3]: https://github.com/jgmontoya/shaka/compare/v0.18.2...v0.18.3
[0.18.2]: https://github.com/jgmontoya/shaka/compare/v0.18.1...v0.18.2
[0.18.1]: https://github.com/jgmontoya/shaka/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/jgmontoya/shaka/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/jgmontoya/shaka/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/jgmontoya/shaka/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/jgmontoya/shaka/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/jgmontoya/shaka/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/jgmontoya/shaka/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/jgmontoya/shaka/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/jgmontoya/shaka/compare/v0.10.1...v0.11.0
[0.10.1]: https://github.com/jgmontoya/shaka/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/jgmontoya/shaka/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/jgmontoya/shaka/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/jgmontoya/shaka/compare/v0.7.2...v0.8.0
[0.7.2]: https://github.com/jgmontoya/shaka/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/jgmontoya/shaka/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/jgmontoya/shaka/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/jgmontoya/shaka/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/jgmontoya/shaka/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/jgmontoya/shaka/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/jgmontoya/shaka/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/jgmontoya/shaka/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/jgmontoya/shaka/compare/v0.3.3...v0.4.0
[0.3.3]: https://github.com/jgmontoya/shaka/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/jgmontoya/shaka/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/jgmontoya/shaka/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/jgmontoya/shaka/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/jgmontoya/shaka/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/jgmontoya/shaka/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/jgmontoya/shaka/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/jgmontoya/shaka/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/jgmontoya/shaka/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/jgmontoya/shaka/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/jgmontoya/shaka/releases/tag/v0.1.0
