/**
 * Renders Shaka's OpenCode 2 plugin from its template,
 * `defaults/opencode/plugin.ts`, by filling in the install's Shaka home,
 * hooks and tools.
 */

import { resolveFromModule } from "../../platform/paths";
import type { DiscoveredHook, HookEvent } from "../hook-discovery";
import { replaceExactlyOnce } from "../template-placeholders";
import type { ToolManifest } from "../tool-manifest";

const PLUGIN_TEMPLATE_PATH = resolveFromModule(
  import.meta.url,
  "../../../defaults/opencode/plugin.ts",
);

const SHAKA_HOME_ASSIGNMENT = 'const SHAKA_HOME = "__SHAKA_INSTALLED_HOME__";';
const INSTALLED_ASSIGNMENT = 'const INSTALLED_JSON = "__SHAKA_INSTALLED_HOOKS_AND_TOOLS__";';

/** A tool hook as the plugin runs it: `matchers: null` runs it for every tool. */
interface ToolHook {
  readonly path: string;
  readonly matchers: readonly string[] | null;
}

/** What the plugin reads from its `INSTALLED_JSON`. */
interface InstalledHooksAndTools {
  readonly hooks: {
    readonly sessionStart: readonly string[];
    readonly promptSubmit: readonly string[];
    readonly toolBefore: readonly ToolHook[];
    readonly toolAfter: readonly ToolHook[];
    readonly sessionEnd: readonly string[];
  };
  readonly tools: readonly ToolManifest[];
}

function installedHooksAndTools(
  hooks: readonly DiscoveredHook[],
  tools: readonly ToolManifest[],
): InstalledHooksAndTools {
  const paths = (event: HookEvent) => hooks.filter((h) => h.event === event).map((h) => h.path);
  const toolHooks = (event: HookEvent) =>
    hooks
      .filter((h) => h.event === event)
      .map((h) => ({ path: h.path, matchers: h.matchers ?? null }));
  return {
    hooks: {
      sessionStart: paths("session.start"),
      promptSubmit: paths("prompt.submit"),
      toolBefore: toolHooks("tool.before"),
      toolAfter: toolHooks("tool.after"),
      sessionEnd: paths("session.end"),
    },
    tools,
  };
}

export async function renderOpencodePlugin(
  shakaHome: string,
  hooks: readonly DiscoveredHook[],
  tools: readonly ToolManifest[],
): Promise<string> {
  const template = await Bun.file(PLUGIN_TEMPLATE_PATH).text();
  const withHome = replaceExactlyOnce(
    template,
    SHAKA_HOME_ASSIGNMENT,
    `const SHAKA_HOME = ${JSON.stringify(shakaHome)};`,
    "OpenCode plugin template has no SHAKA_HOME placeholder",
    "OpenCode plugin template has more than one SHAKA_HOME placeholder",
  );
  const installed = JSON.stringify(installedHooksAndTools(hooks, tools));
  return replaceExactlyOnce(
    withHome,
    INSTALLED_ASSIGNMENT,
    `const INSTALLED_JSON = ${JSON.stringify(installed)};`,
    "OpenCode plugin template has no hooks and tools placeholder",
    "OpenCode plugin template has more than one hooks and tools placeholder",
  );
}
