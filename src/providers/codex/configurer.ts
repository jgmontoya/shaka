/**
 * Codex provider configuration.
 *
 * Codex CLI uses subprocess hooks (JSON stdin/stdout) like Claude Code.
 * Installs hooks in hooks.json in Codex's home, generates a wrapper script for
 * context injection and subagent detection, symlinks agents and skills.
 *
 * Hooks are discovered from ${shakaHome}/system/hooks/*.ts and ${shakaHome}/customizations/hooks/*.ts
 * Each hook declares its trigger event via: TRIGGER: EventName
 */

import { realpathSync } from "node:fs";
import { mkdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isPermissionsManaged, loadConfig } from "../../domain/config";
import { err, ok, type Result } from "../../domain/result";
import { replaceFileAtomically } from "../../platform/atomic-file";
import {
  installAssetSymlink,
  installPerSkillSymlinks,
  uninstallAssetSymlink,
  uninstallPerSkillSymlinks,
  verifyPerSkillSymlinks,
} from "../asset-installer";
import { discoverAllHooks } from "../hook-discovery";
import type {
  CommandInstallConfig,
  InstallationStatus,
  InstallConfig,
  ProviderConfigurer,
  ProviderHealthItem,
} from "../types";
import { checkAgentTomls, generateAgentTomls, removeAgentTomls } from "./agents";
import {
  type CodexHookList,
  type CodexHookLister,
  listCodexHooks,
  registerCodexMcpServer,
  requestCodexAppServer,
} from "./app-server";
import {
  type CodexCommandRunner,
  defaultRunCommand,
  enableHooksFeature,
  unregisterCodexMcpServer,
} from "./cli";
import { checkCodexCommands, installCodexCommands, uninstallCodexCommands } from "./commands";
import { checkCodexRules, installCodexRules, uninstallCodexRules } from "./rules";
import {
  CODEX_CAPTURE_RUNTIME,
  renderCodexDebounce,
  renderCodexDebounceWorker,
  renderCodexHooksJson,
  renderCodexWrapper,
} from "./runtime-templates";

async function bundleCaptureRuntime(): Promise<string> {
  const entrypoint = fileURLToPath(new URL("../../memory/codex-capture.ts", import.meta.url));
  const bundle = await Bun.build({ entrypoints: [entrypoint], target: "bun", throw: true });
  const artifact = bundle.outputs[0];
  if (!artifact) throw new Error("Could not build the Codex capture runtime");
  return artifact.text();
}

interface CodexHookHandler {
  command?: unknown;
}

interface CodexHookEntry {
  hooks: CodexHookHandler[];
  matcher?: unknown;
}

interface CodexHooksConfig {
  hooks: Record<string, CodexHookEntry[]>;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isShakaHookCommand(command: unknown): boolean {
  return (
    typeof command === "string" &&
    (command.includes("shaka-hook-wrapper") || command.includes("shaka-session-debounce"))
  );
}

function parseHookEntries(event: string, value: unknown): CodexHookEntry[] {
  if (!Array.isArray(value)) {
    throw new Error(`Codex hooks.json event ${JSON.stringify(event)} must contain an array`);
  }

  return value.map((entry) => {
    if (
      !isRecord(entry) ||
      !Array.isArray(entry.hooks) ||
      !entry.hooks.every((hook) => isRecord(hook))
    ) {
      throw new Error(`Codex hooks.json event ${JSON.stringify(event)} contains an invalid entry`);
    }
    return { ...entry, hooks: entry.hooks } as CodexHookEntry;
  });
}

async function loadHooksConfig(hooksPath: string): Promise<CodexHooksConfig> {
  const file = Bun.file(hooksPath);
  if (!(await file.exists())) return { hooks: {} };

  let parsed: unknown;
  try {
    parsed = await file.json();
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot update invalid Codex hooks.json: ${cause}`);
  }

  if (!isRecord(parsed)) {
    throw new Error("Cannot update invalid Codex hooks.json: expected an object");
  }
  if (parsed.hooks !== undefined && !isRecord(parsed.hooks)) {
    throw new Error("Cannot update invalid Codex hooks.json: hooks must be an object");
  }

  const hooks = Object.entries((parsed.hooks as Record<string, unknown> | undefined) ?? {}).map(
    ([event, value]) => [event, parseHookEntries(event, value)] as const,
  );
  return { ...parsed, hooks: Object.fromEntries(hooks) };
}

function isShakaHandler(handler: CodexHookHandler): boolean {
  return isShakaHookCommand(handler.command);
}

/**
 * Replace Shaka's hooks in hooks.json with `generated`, moving as little as possible.
 *
 * Codex records each hook's approval under its position (`<event>:<entry>:<handler>`) and skips a
 * moved hook until the user approves it again. So Shaka's entries (matched by matcher, as Shaka
 * writes one entry per matcher) and their handlers (matched by command) keep their slots, new ones
 * fill the slots of removed ones before being appended, and other tools' handlers stay as they
 * are. Only a removal with nothing to fill its slot shifts what follows;
 * `countMovedForeignHandlers` reports what that moved.
 */
function replaceShakaHooks(
  config: CodexHooksConfig,
  generated: Record<string, CodexHookEntry[]>,
): CodexHooksConfig {
  const hooks: Record<string, CodexHookEntry[]> = {};
  for (const event of new Set([...Object.keys(config.hooks), ...Object.keys(generated)])) {
    const entries = layOver(config.hooks[event] ?? [], generated[event] ?? [], {
      isShaka: (entry) => entry.hooks.some(isShakaHandler),
      key: (entry) => entry.matcher,
      merge: (entry, replacement) => {
        const handlers = layOver(entry.hooks, replacement?.hooks ?? [], {
          isShaka: isShakaHandler,
          key: (handler) => handler.command,
          merge: (_handler, replacementHandler) => replacementHandler,
        });
        return handlers.length > 0 ? { ...entry, hooks: handlers } : undefined;
      },
    });
    if (entries.length > 0) hooks[event] = entries;
  }
  return { ...config, hooks };
}

/**
 * Lay `generated` over `existing` without moving what stays. Each Shaka item is merged with the
 * generated item of the same key; one that `merge` leaves empty becomes a slot for a generated
 * item without a match. Leftover generated items are appended, and other items are kept as is.
 */
function layOver<T>(
  existing: T[],
  generated: T[],
  rules: {
    isShaka(item: T): boolean;
    key(item: T): unknown;
    merge(item: T, replacement: T | undefined): T | undefined;
  },
): T[] {
  const unplaced = [...generated];
  const slots = existing.map((item) => {
    if (!rules.isShaka(item)) return item;
    const index = unplaced.findIndex((candidate) => rules.key(candidate) === rules.key(item));
    return rules.merge(item, index === -1 ? undefined : unplaced.splice(index, 1)[0]);
  });
  const filled = slots.map((slot) => slot ?? unplaced.shift()).filter((item) => item !== undefined);
  return [...filled, ...unplaced];
}

/** Count other tools' handlers whose position changed: Codex skips them until approved again. */
function countMovedForeignHandlers(
  before: Record<string, CodexHookEntry[]>,
  after: Record<string, CodexHookEntry[]>,
): number {
  const positions = (hooks: Record<string, CodexHookEntry[]>) =>
    new Map(
      Object.entries(hooks).flatMap(([event, entries]) =>
        entries.flatMap((entry, entryIndex) =>
          entry.hooks.map(
            (handler, index) => [handler, `${event}:${entryIndex}:${index}`] as const,
          ),
        ),
      ),
    );
  const previous = positions(before);
  return [...positions(after)].filter(
    ([handler, position]) => !isShakaHandler(handler) && previous.get(handler) !== position,
  ).length;
}

function warnAboutRejectedRules(installed: Result<void, Error>): void {
  if (installed.ok) return;
  console.error(
    `  ⚠ Codex permissions: Shaka's rules file was left out because this Codex would not load it: ${installed.error.message}`,
  );
}

function warnAboutMovedForeignHandlers(moved: number, hooksPath: string): void {
  if (moved === 0) return;
  console.error(
    `  ⚠ Codex hook approval: rewriting ${hooksPath} moved other tools' hooks (${moved}); Codex skips them until you run \`codex\` in a terminal and approve them`,
  );
}

/**
 * Find Codex's home the way Codex does: `CODEX_HOME` with its links resolved, or `~/.codex`.
 * Codex reports hook files by that path, and Shaka writes it into hook commands, so it must not
 * change once Shaka creates a `CODEX_HOME` that does not exist yet.
 */
export function findCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME ? resolveLinks(env.CODEX_HOME) : join(homedir(), ".codex");
}

/** Resolve the links in `path`, including those above a part that does not exist yet. */
function resolveLinks(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? resolve(path) : join(resolveLinks(parent), basename(path));
  }
}

export class CodexProviderConfigurer implements ProviderConfigurer {
  readonly name = "codex" as const;
  readonly label = "Codex";
  readonly skillsDir: string;
  readonly commands = {
    install: (config: CommandInstallConfig) => this.installCommands(config),
  };
  private readonly codexHome: string;
  private readonly runCommand: CodexCommandRunner;
  private readonly listHooks: CodexHookLister;
  private readonly requestAppServer: typeof requestCodexAppServer;

  constructor(options?: {
    codexHome?: string;
    skillsDir?: string;
    runCommand?: CodexCommandRunner;
    listHooks?: CodexHookLister;
    requestAppServer?: typeof requestCodexAppServer;
  }) {
    this.codexHome = options?.codexHome ?? findCodexHome();
    // Codex uses ~/.agents/skills/ for user-level skills
    this.skillsDir = options?.skillsDir ?? join(homedir(), ".agents", "skills");
    this.runCommand = options?.runCommand ?? defaultRunCommand;
    this.listHooks = options?.listHooks ?? listCodexHooks;
    this.requestAppServer = options?.requestAppServer ?? requestCodexAppServer;
  }

  isInstalled(): boolean {
    return Bun.which("codex") !== null;
  }

  async install(config: InstallConfig): Promise<Result<void, Error>> {
    try {
      // 1. Enable hooks feature flag
      await enableHooksFeature(this.runCommand);

      // 2. Discover hooks and separate session.end for debounce
      await mkdir(this.codexHome, { recursive: true });
      const discoveredHooks = await discoverAllHooks(config.shakaHome);
      const sessionEndHooks = discoveredHooks.filter((h) => h.event === "session.end");

      const hooksPath = join(this.codexHome, "hooks.json");
      const wrapperPath = join(this.codexHome, "shaka-hook-wrapper.ts");
      const debouncePath =
        sessionEndHooks.length > 0 ? join(this.codexHome, "shaka-session-debounce.ts") : null;
      const existingHooks = await loadHooksConfig(hooksPath);
      const hooksJson = replaceShakaHooks(
        existingHooks,
        renderCodexHooksJson(discoveredHooks, wrapperPath, debouncePath).hooks,
      );

      if (debouncePath) {
        await replaceFileAtomically(
          join(this.codexHome, CODEX_CAPTURE_RUNTIME),
          await bundleCaptureRuntime(),
        );
      }

      // 3. Generate hook wrapper script (includes marker deletion for UserPromptSubmit)
      await replaceFileAtomically(
        wrapperPath,
        renderCodexWrapper(config.shakaHome, sessionEndHooks.length > 0),
      );

      // 4. Generate debounce scripts if session.end hooks exist
      if (debouncePath) {
        const workerPath = join(this.codexHome, "shaka-debounce-worker.ts");
        await replaceFileAtomically(
          debouncePath,
          renderCodexDebounce(config.shakaHome, workerPath),
        );
        await replaceFileAtomically(workerPath, renderCodexDebounceWorker(sessionEndHooks));
      }

      // 5. Write hooks.json
      await replaceFileAtomically(hooksPath, JSON.stringify(hooksJson, null, 2));
      warnAboutMovedForeignHandlers(
        countMovedForeignHandlers(existingHooks.hooks, hooksJson.hooks),
        hooksPath,
      );

      // 6. Install agent symlinks (kept for backward compat)
      await installAssetSymlink(
        join(config.shakaHome, "system", "agents"),
        join(this.codexHome, "agents"),
      );

      // 7. Generate agent TOML files (Codex agents use TOML, not Markdown)
      await generateAgentTomls(config.shakaHome, this.codexHome);

      // 8. Install skill symlinks (per-skill so providers discover each as a direct child)
      await installPerSkillSymlinks(join(config.shakaHome, "system", "skills"), this.skillsDir);

      // Installed third-party skills: per-skill symlinks
      await installPerSkillSymlinks(join(config.shakaHome, "skills"), this.skillsDir);

      // 9. Install the rules Codex asks about, unless the user manages permissions
      if (isPermissionsManaged(await loadConfig(config.shakaHome))) {
        warnAboutRejectedRules(await installCodexRules(this.codexHome, this.runCommand));
      }

      return ok(undefined);
    } catch (e) {
      return err(e instanceof Error ? e : new Error(String(e)));
    }
  }

  /** Install commands as Codex skills to the provider's skillsDir. */
  async installCommands(config: CommandInstallConfig): Promise<void> {
    await installCodexCommands(config, this.skillsDir);
  }

  private async uninstallCommands(config: InstallConfig): Promise<void> {
    await uninstallCodexCommands(config, this.skillsDir);
  }

  async uninstall(config: InstallConfig): Promise<Result<void, Error>> {
    try {
      // Remove hooks.json
      const hooksPath = join(this.codexHome, "hooks.json");
      await this.removeShakaHooks(hooksPath);

      // Remove wrapper script
      const wrapperPath = join(this.codexHome, "shaka-hook-wrapper.ts");
      if (await Bun.file(wrapperPath).exists()) {
        await unlink(wrapperPath);
      }

      // Remove debounce scripts
      const debouncePath = join(this.codexHome, "shaka-session-debounce.ts");
      if (await Bun.file(debouncePath).exists()) {
        await unlink(debouncePath);
      }
      const debounceWorkerPath = join(this.codexHome, "shaka-debounce-worker.ts");
      if (await Bun.file(debounceWorkerPath).exists()) {
        await unlink(debounceWorkerPath);
      }
      const captureRuntimePath = join(this.codexHome, CODEX_CAPTURE_RUNTIME);
      if (await Bun.file(captureRuntimePath).exists()) {
        await unlink(captureRuntimePath);
      }

      await uninstallCodexRules(this.codexHome);

      // Remove agent symlinks
      await uninstallAssetSymlink(
        join(config.shakaHome, "system", "agents"),
        join(this.codexHome, "agents"),
      );

      // Remove the agent TOML files Shaka generated
      await removeAgentTomls(this.codexHome);

      // Remove compiled command skills (installed to skillsDir by installCommands)
      await this.uninstallCommands(config);

      // Remove system skill symlinks
      await uninstallPerSkillSymlinks(join(config.shakaHome, "system", "skills"), this.skillsDir);

      // Remove installed third-party skill symlinks
      await uninstallPerSkillSymlinks(join(config.shakaHome, "skills"), this.skillsDir);

      return ok(undefined);
    } catch (e) {
      return err(e instanceof Error ? e : new Error(String(e)));
    }
  }

  async checkInstallation(config: InstallConfig): Promise<InstallationStatus> {
    const hooks = await this.checkHooks();
    // Agent check: verify TOML files exist for non-hidden agents
    const agents = await checkAgentTomls(config.shakaHome, this.codexHome);
    const skills = await verifyPerSkillSymlinks(
      join(config.shakaHome, "system", "skills"),
      this.skillsDir,
      "system skills",
    );
    const installedSkills = await verifyPerSkillSymlinks(
      join(config.shakaHome, "skills"),
      this.skillsDir,
      "installed skills",
    );
    const commands = await checkCodexCommands(config, this.skillsDir);
    const permissions = isPermissionsManaged(await loadConfig(config.shakaHome))
      ? await checkCodexRules(this.codexHome)
      : undefined;

    return { hooks, agents, skills, installedSkills, commands, permissions };
  }

  /**
   * Ask Codex whether it will run Shaka's hooks. Codex skips a hook the user has not approved
   * since it last changed, and only its terminal UI asks for that approval.
   */
  async checkHealth(): Promise<ProviderHealthItem[]> {
    const label = "Hook approval";
    const hooksPath = join(this.codexHome, "hooks.json");
    let list: CodexHookList;
    try {
      list = await this.listHooks();
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      return [{ label, ok: false, issue: `could not ask Codex: ${cause}` }];
    }

    const issues = [];
    // Only the file Shaka writes counts; Shaka commands in another file say nothing about it.
    const fileHooks = list.hooks.filter((hook) => hook.sourcePath === hooksPath);
    const hooks = fileHooks.filter((hook) => isShakaHookCommand(hook.command));
    // Codex reports a hooks.json it could not read or parse only as a warning naming the file.
    const fileWarnings = list.warnings.filter((warning) => warning.includes(hooksPath));
    if (list.errors.length > 0) {
      for (const error of list.errors) {
        issues.push(`Codex could not load its configuration for ${error.path}: ${error.message}`);
      }
    } else if (fileHooks.length === 0 && fileWarnings.length > 0) {
      issues.push(`Codex does not load Shaka's hooks: ${fileWarnings.join("; ")}`);
    } else if (hooks.length === 0) {
      issues.push(`Codex does not load Shaka's hooks from ${hooksPath}; run \`shaka reload\``);
    }

    const disabled = hooks.filter((hook) => !hook.enabled).length;
    const unapproved = hooks.filter(
      (hook) => hook.enabled && hook.trustStatus !== "trusted" && hook.trustStatus !== "managed",
    ).length;
    if (unapproved > 0) {
      issues.push(
        `${unapproved} of ${hooks.length} Shaka hooks are skipped until you approve them; run \`codex\` in a terminal and approve them when it asks you to review hooks`,
      );
    }
    if (disabled > 0) {
      issues.push(
        `${disabled} of ${hooks.length} Shaka hooks are turned off; turn them on in Codex's /hooks`,
      );
    }
    return [
      issues.length > 0 ? { label, ok: false, issue: issues.join("; ") } : { label, ok: true },
    ];
  }

  /**
   * Remove Shaka-managed hooks from hooks.json, preserving user-added hooks.
   * Shaka hooks are identified by their generated wrapper or debounce command.
   * If only Shaka hooks existed, the file is deleted entirely.
   */
  private async removeShakaHooks(hooksPath: string): Promise<void> {
    const file = Bun.file(hooksPath);
    if (!(await file.exists())) return;

    const existing = await loadHooksConfig(hooksPath);
    const config = replaceShakaHooks(existing, {});
    const hasOtherConfig = Object.keys(config).some((key) => key !== "hooks");

    if (Object.keys(config.hooks).length === 0 && !hasOtherConfig) {
      await unlink(hooksPath);
    } else {
      await replaceFileAtomically(hooksPath, JSON.stringify(config, null, 2));
      warnAboutMovedForeignHandlers(
        countMovedForeignHandlers(existing.hooks, config.hooks),
        hooksPath,
      );
    }
  }

  private async checkHooks(): Promise<{ ok: boolean; issue?: string }> {
    // Check hooks.json exists and is valid
    const hooksPath = join(this.codexHome, "hooks.json");
    const hooksFile = Bun.file(hooksPath);

    if (!(await hooksFile.exists())) {
      return { ok: false, issue: "hooks.json not found" };
    }

    let hasShakaStop = false;
    try {
      const hooksJson = (await hooksFile.json()) as Record<string, unknown>;
      if (!isRecord(hooksJson.hooks)) {
        return { ok: false, issue: "hooks.json missing hooks key" };
      }
      if (hooksJson.hooks.Stop !== undefined) {
        hasShakaStop = parseHookEntries("Stop", hooksJson.hooks.Stop).some((entry) =>
          entry.hooks.some((hook) => isShakaHookCommand(hook.command)),
        );
      }
    } catch {
      return { ok: false, issue: "Failed to parse hooks.json" };
    }

    // Check wrapper script exists
    const wrapperPath = join(this.codexHome, "shaka-hook-wrapper.ts");
    if (!(await Bun.file(wrapperPath).exists())) {
      return { ok: false, issue: "shaka-hook-wrapper.ts not found" };
    }
    if (hasShakaStop) {
      for (const name of [
        "shaka-session-debounce.ts",
        "shaka-debounce-worker.ts",
        CODEX_CAPTURE_RUNTIME,
      ]) {
        if (!(await Bun.file(join(this.codexHome, name)).exists())) {
          return { ok: false, issue: `${name} not found` };
        }
      }
    }

    return { ok: true };
  }

  async registerMcpServer({ shakaHome }: InstallConfig): Promise<Result<void, Error>> {
    try {
      const status = await registerCodexMcpServer(this.codexHome, shakaHome, this.requestAppServer);
      if (status === "okOverridden") {
        console.error(
          "  ⚠ Codex saved Shaka's MCP server in the user config, but a higher-priority setting overrides it.",
        );
      }
      return ok(undefined);
    } catch (e) {
      return err(e instanceof Error ? e : new Error(String(e)));
    }
  }

  /**
   * Unregister the Shaka MCP server from Codex.
   */
  async unregisterMcpServer(): Promise<Result<void, Error>> {
    return unregisterCodexMcpServer(this.runCommand);
  }
}
