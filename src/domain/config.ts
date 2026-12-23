/**
 * Shaka configuration types and utilities.
 *
 * The source of truth for default config is defaults/config.json.
 * This file defines the TypeScript interface and validation.
 */

import { readlink } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { err, ok, type Result } from "./result";

export type ReasoningPresentation = "structured" | "direct";
export type ReasoningMode = "off" | ReasoningPresentation;

export interface ShakaConfig {
  readonly version: string;
  readonly reasoning: {
    readonly enabled: boolean;
    readonly presentation?: ReasoningPresentation;
  };
  readonly permissions: {
    readonly managed: boolean;
  };
  readonly providers: {
    readonly claude: {
      readonly enabled: boolean;
      readonly summarization_model?: string;
    };
    readonly opencode: {
      readonly enabled: boolean;
      readonly summarization_model?: string;
    };
    readonly codex?: {
      readonly enabled: boolean;
      readonly summarization_model?: string;
    };
    readonly pi?: {
      readonly enabled: boolean;
      readonly summarization_model?: string;
    };
  };
  readonly assistant: {
    readonly name: string;
  };
  readonly principal: {
    readonly name: string;
  };
  readonly memory?: {
    readonly recency_window_days?: number;
    readonly search_max_results?: number;
    readonly knowledge_enabled?: boolean;
    readonly maintenance?: {
      readonly enabled?: boolean;
    };
  };
  readonly commands?: {
    readonly disabled?: string[];
  };
}

export function validateConfig(config: unknown): Result<ShakaConfig, Error> {
  if (!config || typeof config !== "object") {
    return err(new Error("Config must be an object"));
  }

  const c = config as Record<string, unknown>;

  if (typeof c.version !== "string") {
    return err(new Error("Config must have version string"));
  }

  if (!c.reasoning || typeof c.reasoning !== "object") {
    return err(new Error("Config must have reasoning section"));
  }

  if (!c.permissions || typeof c.permissions !== "object") {
    return err(new Error("Config must have permissions section"));
  }

  if (!c.providers || typeof c.providers !== "object") {
    return err(new Error("Config must have providers section"));
  }

  if (!c.assistant || typeof c.assistant !== "object") {
    return err(new Error("Config must have assistant section"));
  }

  if (!c.principal || typeof c.principal !== "object") {
    return err(new Error("Config must have principal section"));
  }

  return ok(config as ShakaConfig);
}

export interface EnvVars {
  SHAKA_HOME?: string;
  XDG_CONFIG_HOME?: string;
  HOME?: string;
  USERPROFILE?: string;
}

/** A SHAKA_HOME that cannot name Shaka's folder. */
export class ShakaHomeError extends Error {
  override name = "ShakaHomeError";
}

/**
 * The folder Shaka keeps its files in. Hooks and commands read SHAKA_HOME again in whatever
 * directory they run in, so a relative one would name a different folder in each: it is refused.
 */
export function resolveShakaHome(env?: EnvVars): string {
  const e = env ?? process.env;

  // 1. Explicit SHAKA_HOME
  if (e.SHAKA_HOME) {
    if (!isAbsolute(e.SHAKA_HOME)) {
      throw new ShakaHomeError(`SHAKA_HOME must be an absolute path (got "${e.SHAKA_HOME}")`);
    }
    return e.SHAKA_HOME;
  }

  // 2. XDG_CONFIG_HOME/shaka; the XDG spec says to ignore a relative one
  if (e.XDG_CONFIG_HOME && isAbsolute(e.XDG_CONFIG_HOME)) {
    return join(e.XDG_CONFIG_HOME, "shaka");
  }

  // 3. HOME or USERPROFILE + .config/shaka
  const home = e.HOME || e.USERPROFILE;
  if (home) {
    return join(home, ".config", "shaka");
  }

  // 4. os.homedir() fallback (never throws)
  return join(homedir(), ".config", "shaka");
}

/**
 * Load and validate config from SHAKA_HOME/config.json.
 * Returns the config if valid, or null if file doesn't exist or is invalid.
 */
export async function loadConfig(shakaHome?: string): Promise<ShakaConfig | null> {
  const home = shakaHome ?? resolveShakaHome();
  const configPath = join(home, "config.json");
  const file = Bun.file(configPath);

  if (!(await file.exists())) {
    return null;
  }

  try {
    const raw = await file.json();
    const result = validateConfig(raw);
    return result.ok ? result.value : null;
  } catch {
    return null;
  }
}

/**
 * Check if running as a subagent (spawned by main agent).
 * Works with Claude Code, opencode, and Codex.
 */
export function isSubagent(env: NodeJS.ProcessEnv = process.env): boolean {
  // Claude Code: task agents set CLAUDE_AGENT_TYPE or run in .claude/Agents/
  if (env.CLAUDE_AGENT_TYPE !== undefined) return true;
  if (env.CLAUDE_PROJECT_DIR?.replace(/\\/g, "/").includes("/.claude/Agents/")) return true;

  // opencode: Shaka-owned recursion guard for inference-triggered child runs
  // (see src/providers/opencode/inference.ts). This is the only opencode
  // subagent sentinel Shaka currently relies on here.
  if (env.SHAKA_OPENCODE_SUBAGENT === "true") return true;

  // Codex: Shaka-set sentinel (see src/providers/codex/configurer.ts wrapper).
  if (env.SHAKA_CODEX_SUBAGENT === "true") return true;

  // Pi: Shaka-set sentinel (see defaults/pi/extension.ts early-return guard).
  if (env.SHAKA_PI_SUBAGENT === "true") return true;

  return false;
}

/**
 * Get assistant name from config, with fallback.
 */
export async function getAssistantName(shakaHome?: string): Promise<string> {
  const config = await loadConfig(shakaHome);
  return config?.assistant?.name ?? "Shaka";
}

/**
 * Get principal (user) name from config, with fallback.
 */
export async function getPrincipalName(shakaHome?: string): Promise<string> {
  const config = await loadConfig(shakaHome);
  return config?.principal?.name ?? "User";
}

/** Only an explicit opt-in changes the default presentation. */
export function reasoningMode(config: ShakaConfig | null): ReasoningMode {
  if (config?.reasoning.enabled === false) return "off";
  return config?.reasoning.presentation === "direct" ? "direct" : "structured";
}

/**
 * Check if Shaka is managing provider permissions.
 * Defaults to true when config is null (pre-init state).
 */
export function isPermissionsManaged(config: ShakaConfig | null): boolean {
  return config?.permissions.managed !== false;
}

/**
 * Get the model to use for session summarization for a given provider.
 *
 * Per-provider config (providers.claude.summarization_model, etc.):
 *   claude: defaults to "haiku" (cheap/fast)
 *   opencode: defaults to "auto" (use whatever model is configured)
 *
 * - "auto": use whatever model the provider already has configured
 * - "haiku": use Claude Haiku (Claude CLI alias)
 * - "openrouter/anthropic/claude-haiku-4.5": explicit provider/model for opencode
 *
 * Returns undefined when "auto" so inference skips the --model flag entirely.
 */
export async function getSummarizationModel(
  provider: string,
  shakaHome?: string,
): Promise<string | undefined> {
  const defaults: Record<string, string> = {
    claude: "haiku",
    opencode: "auto",
    codex: "auto",
    pi: "auto",
  };
  const config = await loadConfig(shakaHome);
  const providerConfig = config?.providers?.[provider as keyof typeof config.providers];
  const model = providerConfig?.summarization_model ?? defaults[provider] ?? "auto";
  return model === "auto" ? undefined : model;
}

/**
 * Load a file from SHAKA_HOME with customization override support.
 *
 * For system/ paths: checks customizations/ first, then falls back to system/.
 * For other paths: loads directly.
 *
 * @returns File contents if found, null otherwise
 */
export async function loadShakaFile(
  relativePath: string,
  shakaHome?: string,
): Promise<string | null> {
  const file = await loadShakaFileWithSource(relativePath, shakaHome);
  return file?.content ?? null;
}

/** Load the contents and selected path relative to SHAKA_HOME. */
export async function loadShakaFileWithSource(
  relativePath: string,
  shakaHome?: string,
): Promise<{ content: string; relativePath: string } | null> {
  const paths = relativePath.startsWith("system/")
    ? [`customizations/${relativePath.slice("system/".length)}`, relativePath]
    : [relativePath];
  return loadFirstShakaFile(shakaHome ?? resolveShakaHome(), paths);
}

/** Select by existence so an empty customization still replaces the shipped file. */
export async function loadFirstShakaFile(
  home: string,
  paths: readonly string[],
): Promise<{ content: string; relativePath: string } | null> {
  for (const relativePath of paths) {
    const file = Bun.file(join(home, relativePath));
    if (await file.exists()) return { content: await file.text(), relativePath };
  }
  return null;
}

/**
 * Ensure config.json has all expected fields.
 * Backfills missing fields with defaults. Called from reload, doctor --fix, update.
 * Returns true if the config was modified.
 */
export async function ensureConfigComplete(shakaHome: string): Promise<boolean> {
  const configPath = join(shakaHome, "config.json");
  const file = Bun.file(configPath);

  if (!(await file.exists())) return false;

  const config = (await file.json()) as Record<string, unknown>;
  let changed = false;

  if (config.permissions === undefined) {
    config.permissions = { managed: true };
    changed = true;
  }

  const memoryDefaults = {
    recency_window_days: 90,
    search_max_results: 10,
    knowledge_enabled: true,
    maintenance: { enabled: true },
  };
  const before = JSON.stringify(config.memory);
  // The session-start byte budget replaced these; leaving them would suggest they still work.
  const { learnings_budget, sessions_budget, ...existingMemory } = (config.memory ?? {}) as Record<
    string,
    unknown
  >;
  config.memory = {
    ...memoryDefaults,
    ...existingMemory,
    maintenance: { ...memoryDefaults.maintenance, ...(existingMemory.maintenance as object) },
  };
  if (JSON.stringify(config.memory) !== before) changed = true;

  // Backfill codex provider if missing (added in Phase 0b)
  const providers = (config.providers ?? {}) as Record<string, unknown>;
  if (providers.codex === undefined) {
    providers.codex = { enabled: false, summarization_model: "auto" };
    config.providers = providers;
    changed = true;
  }

  // Backfill pi provider if missing (added in Pi v1)
  if (providers.pi === undefined) {
    providers.pi = { enabled: false, summarization_model: "auto" };
    config.providers = providers;
    changed = true;
  }

  if (changed) {
    await Bun.write(configPath, `${JSON.stringify(config, null, 2)}\n`);
  }

  return changed;
}

/**
 * Resolve the defaults/user/ directory from the system/ symlink.
 *
 * SHAKA_HOME/system is a symlink to <repo>/defaults/system.
 * The user templates live at <repo>/defaults/user/ — one level up
 * from the symlink target.
 */
export async function resolveDefaultsUserDir(shakaHome: string): Promise<string | null> {
  try {
    const systemTarget = await readlink(join(shakaHome, "system"));
    return join(resolve(shakaHome, systemTarget), "..", "user");
  } catch {
    return null;
  }
}

/**
 * Check whether a user file is identical to its default template.
 *
 * Returns true if the file at `defaultsUserDir/filename` exists and
 * its trimmed content matches the given content verbatim.
 */
export async function isUnmodifiedTemplate(
  content: string,
  filename: string,
  defaultsUserDir: string,
): Promise<boolean> {
  const templateFile = Bun.file(join(defaultsUserDir, filename));
  if (!(await templateFile.exists())) return false;

  const defaultContent = await templateFile.text();
  return content.trim() === defaultContent.trim();
}
