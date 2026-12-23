# Installing Shaka

Get Shaka running in under 5 minutes.

## Prerequisites

- [Bun](https://bun.sh/) 1.2 or later
- [Git](https://git-scm.com/)
- At least one AI coding assistant:
  - [Claude Code](https://claude.ai/download) (`claude` CLI)
  - [opencode](https://opencode.ai/) 2 or later (`opencode` CLI). opencode's default installer still installs opencode 1, which Shaka refuses: upgrade with `opencode upgrade --major`, or install from `https://opencode.ai/v2/install`
  - [Codex](https://developers.openai.com/codex/cli/) (`codex` CLI)
  - [Pi](https://pi.dev) (`pi` CLI — `bun add -g @earendil-works/pi-coding-agent`)

Shaka configures installed provider CLIs. It does not install them.

## Quick Start

```bash
# Clone the repository
git clone https://github.com/jgmontoya/shaka.git
cd shaka

# Install dependencies
bun install --frozen-lockfile

# Register shaka globally (makes `shaka` available in PATH)
bun link

# Initialize Shaka
shaka init

# Verify installation
shaka doctor
```

> **Note:** The repo must stay on disk — `bun link` creates a symlink, so
> deleting the repo breaks the `shaka` command and hook imports.

## What `shaka init` Does

1. **Creates user-owned directories** at `~/.config/shaka/`:

   - `user/` — Your personal context files (never overwritten on upgrade)
   - `customizations/` — Your overrides for system files (survives upgrades)
   - `memory/` — Session data (created as needed)

2. **Symlinks `system/`** — Points `~/.config/shaka/system/` to `<repo>/defaults/system/`. This means `git pull` or `shaka update` instantly updates the framework without copying files.

   When switching checkouts, Shaka prepares the new link alongside the old one. On macOS and Linux a single rename replaces the old link. On Windows, Shaka moves the old junction aside and restores it if the second rename fails. If the process stops between those two renames, run `shaka reload` again to recreate the link.

3. **Links the shaka library** — Hooks import shared utilities from `"shaka"`. If `node_modules/shaka` in the Shaka home already points to this checkout, setup leaves it and Bun's global registration alone. Otherwise it runs `bun link` in the checkout and `bun link shaka` in the Shaka home.

4. **Copies user templates** — Adds missing files from `defaults/user/` to `~/.config/shaka/user/`. Shaka uses a hard link to put each complete file in place without overwriting an existing file. If you keep `user/` on a separate volume, it must allow hard links within that directory for setup to add new templates.

5. **Copies default config** — Creates `~/.config/shaka/config.json` if it doesn't exist.

6. **Detects providers** (Claude Code, opencode, Codex, Pi) and installs hooks, tools, commands, skills, and agents for each one present.

7. **Records the setup version** — Writes `.shaka-version` in the Shaka home once every provider installs. Setup clears a matching record before it starts and keeps an older version for diagnostics. If setup fails or stops halfway, fix the reported problem and run `shaka reload`. It repeats these steps for the providers in `config.json`.

## Verifying Installation

```bash
shaka doctor
```

Expected output (simplified — actual output is more detailed; per-provider
includes `Enabled`, `Hooks`, `Agents`, `Skills`, `Installed`, and `Commands`):

```text
Shaka Doctor

Checking system health...

Shaka home: /Users/you/.config/shaka
  ✓ config.json exists

Provider status:

  claude:
    CLI installed: ✓ yes
    Hooks configured: ✓ yes

  opencode:
    CLI installed: ✓ yes
    Hooks configured: ✓ yes

  codex:
    CLI installed: ✓ yes
    Hooks configured: ✓ yes

  pi:
    CLI installed: ✓ yes
    Hooks configured: ✓ yes

────────────────────────────────────────
✅ All systems operational.
```

Doctor reports each detected provider on its own block. Pi gets an extra `Credentials: ✗ no (...)` line **only when** none of `ANTHROPIC_API_KEY`, `ANTHROPIC_OAUTH_TOKEN`, or `~/.pi/agent/auth.json` is reachable — Pi has no first-run OAuth flow so Shaka surfaces this as an actionable warning. The line is omitted from healthy output. opencode gets a `Summary model` line when `providers.opencode.summarization_model` names a model; it fails when `opencode models` does not list that model.

## Configuration

`shaka init` creates `~/.config/shaka/config.json` from
[defaults/config.json](defaults/config.json) and saves your provider choices.
Use `shaka config set` to change one setting at a time and keep the rest.

| To | Run |
| --- | --- |
| Get direct replies with verification | `shaka config set reasoning.presentation=direct` |
| Return to the default seven-phase format | `shaka config set reasoning.presentation=structured` |
| Turn off the reasoning core and format reminders in either mode | `shaka config set reasoning.enabled=false` |
| Resume the selected presentation | `shaka config set reasoning.enabled=true` |

Changing the presentation while reasoning is off leaves it off.
Run `shaka doctor --context` to check the mode, then start a new session.

If you copied an older example without the required `permissions` section,
restore that section from the defaults so Shaka can load your settings.
Set `permissions.managed` to `false` if you manage provider rules yourself.

### User Context Files

Files in `~/.config/shaka/user/` are loaded at session start:

| File            | Purpose                               |
| --------------- | ------------------------------------- |
| `user.md`       | Who you are (name, timezone, handles) |
| `assistant.md`  | How your assistant behaves            |
| `missions.md`   | High-level purpose (TELOS-lite)       |
| `goals.md`      | Specific objectives                   |
| `projects.md`   | Active projects and paths             |
| `tech-stack.md` | Your preferred technologies           |

## Customization

Override any system file by copying it to `customizations/`:

```bash
# Customize the reasoning core loaded at session start
cp ~/.config/shaka/system/reasoning-core.md \
   ~/.config/shaka/customizations/reasoning-core.md

# Edit your version
$EDITOR ~/.config/shaka/customizations/reasoning-core.md
```

The copy above replaces the shipped core in both presentations. Direct mode
skips prompt classification, but the shared file can still require phase
headings.

For separate direct instructions, copy `system/reasoning-core-direct.md` to
`customizations/reasoning-core-direct.md` and edit that copy. Direct mode
prefers this file over the shared one. Run `shaka doctor --context` to see
which file Shaka selected.

## Upgrading

Run `shaka --version` and check that `bun --version` is 1.2 or later.
For Shaka 0.18.1 or earlier, follow the [steps for older installations](#upgrading-from-0181-or-earlier).

From Shaka 0.18.2 or later, use the built-in update command.

```bash
shaka update
```

The current updater takes these steps.

1. Fetch the latest release tags from the remote
2. Compare your current version against the latest `vX.Y.Z` tag
3. Warn and ask for confirmation on major version upgrades
4. Stop, before anything changes, if the release needs a newer Bun
5. Check out the new tag, run `bun install --frozen-lockfile`, and re-initialize

Setup adds missing user templates and preserves existing user files, customizations and memory.
The `system/` symlink points to the updated framework.

To skip the major-version confirmation prompt:

```bash
shaka update --force
```

### Upgrading from 0.18.1 or earlier

Shaka 0.18.1 and earlier ran `bun install` without `--frozen-lockfile`.
An edit to `bun.lock` can block an update that changes the same file.
In your Shaka clone, check `git status --short` and `git diff -- bun.lock`.
Save any work of your own. If the only change is the installer's unstaged
lockfile edit, discard it with `git restore --source=HEAD -- bun.lock`.

**From 0.18.0 or 0.18.1**, run `shaka update` once the checkout is clean.

**From 0.17.0 or earlier**, the updater loads new hooks in the old process
and can stop with `Hook file failed to load`. If you use opencode 1, upgrade
it first with `opencode upgrade --major`.

If the updater already stopped at that hook error and `shaka --version`
prints `0.19.0`, skip straight to `shaka reload`. Otherwise, run these
commands in your Shaka clone, stopping if any command fails.

```bash
git fetch --tags origin
git merge --ff-only v0.19.0
bun install --frozen-lockfile
shaka reload
```

If `shaka update` or `shaka reload` reports `No providers enabled`, run
`shaka init` and select your providers to finish setup.

Check the result with `shaka doctor` and start a new session. Use
`shaka update` for future releases.

## Troubleshooting

### "Hooks not configured"

Run init to install hooks:

```bash
shaka init
```

### "config.json not found"

Run init to create the directory structure:

```bash
shaka init
```

### "`shaka` command not found"

Re-register the CLI:

```bash
cd /path/to/shaka
bun link
```

### "system/ exists as a real directory"

Init expects `system/` to be a symlink. Move any custom files to `customizations/`, remove the directory, and re-run init:

```bash
mv ~/.config/shaka/system/my-custom-file.md ~/.config/shaka/customizations/
rm -rf ~/.config/shaka/system
shaka init
```

### Provider not detected

Ensure the CLI is in your PATH:

```bash
which claude     # Claude Code
which opencode   # opencode
which codex      # Codex
which pi         # Pi
```

### Hooks not firing

Check the provider-specific configuration:

```bash
# Claude Code — hooks live in settings.json
cat ~/.claude/settings.json | grep -A 10 hooks

# opencode — plugin file
ls -la ~/.config/opencode/plugins/shaka.ts

# Codex: hooks live in hooks.json
jq '.hooks' ~/.codex/hooks.json

# Pi — generated extension
ls -la ~/.pi/agent/extensions/shaka.ts
```

### Hook import errors

Hooks import shared code via `import { ... } from "shaka"`. If you see import resolution errors:

```bash
# Re-link the library
cd /path/to/shaka
bun link
cd ~/.config/shaka
bun link shaka
```

Or simply re-run `shaka init`, which handles this automatically.

## Uninstalling

```bash
# The right way: let Shaka clean up its own artifacts per provider
shaka uninstall                # interactive prompt: keep or delete user/customizations/memory
shaka uninstall --keep-data    # remove hooks/tools/skills/agents/commands; keep user config + memory
shaka uninstall --delete-data  # also wipe user/, customizations/, memory/

# Manual fallback (only if `shaka uninstall` isn't available):
#   Claude Code  → remove `shaka` entries from ~/.claude/settings.json
#   opencode     → rm ~/.config/opencode/plugins/shaka.ts ~/.config/opencode/agents/shaka
#   Codex: remove `[mcp_servers.shaka]` from ~/.codex/config.toml and Shaka entries from ~/.codex/hooks.json
#   Pi           → rm ~/.pi/agent/extensions/shaka.ts, ~/.pi/agent/prompts/shaka-*.md, and any ~/.pi/agent/skills/shaka-* entries

# Remove Shaka configuration (system/ is a symlink — removing it doesn't delete the repo)
rm ~/.config/shaka/system

# Remove everything (warning: deletes your customizations and memory)
rm -rf ~/.config/shaka
```

## Next Steps

- Edit `~/.config/shaka/user/user.md` to tell Shaka about yourself
- Run `claude`, `opencode`, `codex`, or `pi` and see the context injection in action
- Explore `~/.config/shaka/system/` to understand available hooks and tools
- Run `shaka update` periodically to get the latest framework updates
