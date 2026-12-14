/**
 * OpenCode 2 provider configuration.
 *
 * Installs Shaka's plugin as `<opencode config>/plugins/shaka.ts`, the global
 * plugin folder, so it works in every directory. The plugin is rendered from
 * `defaults/opencode/plugin.ts` with the hooks discovered in
 * ${shakaHome}/system/hooks and ${shakaHome}/customizations/hooks, and runs
 * each hook as a subprocess with Claude Code's hook input.
 */

import { mkdir, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { getSummarizationModel } from "../../domain/config";
import { type Result, err, ok } from "../../domain/result";
import {
  installPerSkillSymlinks,
  uninstallAssetSymlink,
  uninstallPerSkillSymlinks,
  verifyPerSkillSymlinks,
} from "../asset-installer";
import { discoverAllHooks } from "../hook-discovery";
import { buildToolManifests } from "../tool-manifest";
import type {
  CommandInstallConfig,
  InstallConfig,
  InstallationStatus,
  ProviderConfigurer,
  ProviderHealthItem,
} from "../types";
import {
  checkOpencodeAgents,
  installOpencodeAgents,
  renderOpencodeAgents,
  uninstallOpencodeAgents,
} from "./agents";
import {
  checkOpencodeCommands,
  installOpencodeCommands,
  uninstallOpencodeCommands,
} from "./commands";
import { isOpencodeModelId } from "./inference";
import { listOpencodeModels, listedModelId } from "./models";
import { renderOpencodePlugin } from "./plugin-template";
import { validateOpencodePluginSyntax } from "./plugin-validation";
import { opencodeVersionProblem, readOpencodeVersion } from "./version";

/** Resolve the global opencode config directory (XDG-compliant). */
function defaultOpencodeConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg ? join(xdg, "opencode") : join(homedir(), ".config", "opencode");
}

function tempPluginPath(pluginsDir: string): string {
  const nonce = Math.random().toString(36).slice(2, 8);
  return join(pluginsDir, `.shaka-${process.pid}-${Date.now()}-${nonce}.tmp.ts`);
}

async function writeValidatedPlugin(
  pluginsDir: string,
  pluginPath: string,
  pluginContent: string,
  validateSyntax: typeof validateOpencodePluginSyntax,
): Promise<Result<void, Error>> {
  const tempPath = tempPluginPath(pluginsDir);
  await Bun.write(tempPath, pluginContent);
  let installed = false;
  try {
    const validationResult = await validateSyntax(tempPath);
    if (!validationResult.ok) return validationResult;

    await rename(tempPath, pluginPath);
    installed = true;
    return ok(undefined);
  } finally {
    if (!installed) {
      await unlink(tempPath).catch(() => {});
    }
  }
}

export class OpencodeProviderConfigurer implements ProviderConfigurer {
  readonly name = "opencode" as const;
  readonly label = "opencode";
  readonly skillsDir: string;
  readonly commands = {
    install: (config: CommandInstallConfig) => this.installCommands(config),
  };
  private readonly opencodeConfigDir: string;
  private readonly validatePluginSyntax: typeof validateOpencodePluginSyntax;
  private readonly readOpencodeVersion: typeof readOpencodeVersion;
  private readonly listOpencodeModels: typeof listOpencodeModels;

  constructor(options?: {
    opencodeConfigDir?: string;
    validatePluginSyntax?: typeof validateOpencodePluginSyntax;
    readOpencodeVersion?: typeof readOpencodeVersion;
    listOpencodeModels?: typeof listOpencodeModels;
  }) {
    this.opencodeConfigDir = options?.opencodeConfigDir ?? defaultOpencodeConfigDir();
    this.validatePluginSyntax = options?.validatePluginSyntax ?? validateOpencodePluginSyntax;
    this.readOpencodeVersion = options?.readOpencodeVersion ?? readOpencodeVersion;
    this.listOpencodeModels = options?.listOpencodeModels ?? listOpencodeModels;
    this.skillsDir = join(this.opencodeConfigDir, "skills");
  }

  isInstalled(): boolean {
    return Bun.which("opencode") !== null;
  }

  async checkHealth(config: InstallConfig): Promise<ProviderHealthItem[]> {
    const problem = opencodeVersionProblem(await this.readOpencodeVersion());
    if (problem) return [{ label: "Version", ok: false, issue: problem }];
    return [{ label: "Version", ok: true }, ...(await this.checkSummaryModel(config.shakaHome))];
  }

  /**
   * Whether opencode can run the model Shaka summarizes sessions with. Each summary
   * with a model opencode cannot run fails at once and falls back to another
   * provider's CLI, so nothing else shows it.
   */
  private async checkSummaryModel(shakaHome: string): Promise<ProviderHealthItem[]> {
    const label = "Summary model";
    const model = await getSummarizationModel("opencode", shakaHome);
    if (!isOpencodeModelId(model)) return [];
    const listedId = listedModelId(model);
    if (listedId === null) {
      return [
        {
          label,
          ok: false,
          issue: `opencode refuses \`${model}\` as a model reference. Write it as \`provider/model\` or \`provider/model#variant\`.`,
        },
      ];
    }

    let models: string[];
    try {
      models = await this.listOpencodeModels();
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      return [{ label, ok: false, issue: `could not list opencode's models: ${cause}` }];
    }
    if (models.includes(listedId)) return [{ label, ok: true }];
    return [
      {
        label,
        ok: false,
        issue: `\`opencode models\` does not list \`${listedId}\`, so opencode cannot summarize sessions with it. Connect its provider with \`opencode auth login\`, or pick a listed model: \`shaka config set providers.opencode.summarization_model=<provider/model>\`.`,
      },
    ];
  }

  async install(config: InstallConfig): Promise<Result<void, Error>> {
    try {
      const versionProblem = opencodeVersionProblem(await this.readOpencodeVersion());
      if (versionProblem) return err(new Error(versionProblem));

      const manifests = await buildToolManifests(config.shakaHome);
      const hooks = await discoverAllHooks(config.shakaHome);
      const pluginContent = await renderOpencodePlugin(config.shakaHome, hooks, manifests);
      // Before anything is written, so an agent it cannot render changes nothing.
      const agents = await renderOpencodeAgents(config.shakaHome);

      const pluginsDir = join(this.opencodeConfigDir, "plugins");
      await mkdir(pluginsDir, { recursive: true });
      const pluginPath = join(pluginsDir, "shaka.ts");
      const pluginResult = await writeValidatedPlugin(
        pluginsDir,
        pluginPath,
        pluginContent,
        this.validatePluginSyntax,
      );
      if (!pluginResult.ok) return pluginResult;

      await installOpencodeAgents(config.shakaHome, this.opencodeConfigDir, agents);

      // Clean up legacy single-directory symlink (shaka → system/skills/) if present
      await uninstallAssetSymlink(
        join(config.shakaHome, "system", "skills"),
        join(this.opencodeConfigDir, "skills"),
      );

      // System skills: per-skill symlinks so providers discover each as a direct child
      await installPerSkillSymlinks(
        join(config.shakaHome, "system", "skills"),
        join(this.opencodeConfigDir, "skills"),
      );

      // Installed third-party skills: per-skill symlinks
      const skillsTarget = join(this.opencodeConfigDir, "skills");
      await installPerSkillSymlinks(join(config.shakaHome, "skills"), skillsTarget);

      return ok(undefined);
    } catch (e) {
      return err(e instanceof Error ? e : new Error(String(e)));
    }
  }

  async uninstall(config: InstallConfig): Promise<Result<void, Error>> {
    try {
      const pluginPath = join(this.opencodeConfigDir, "plugins", "shaka.ts");
      const pluginFile = Bun.file(pluginPath);
      if (await pluginFile.exists()) {
        await unlink(pluginPath);
      }

      // Remove agents and skills installed by shaka
      await uninstallOpencodeAgents(config.shakaHome, this.opencodeConfigDir);
      // Clean up legacy single-directory symlink if present
      await uninstallAssetSymlink(
        join(config.shakaHome, "system", "skills"),
        join(this.opencodeConfigDir, "skills"),
      );
      // Remove per-skill symlinks for system skills
      await uninstallPerSkillSymlinks(
        join(config.shakaHome, "system", "skills"),
        join(this.opencodeConfigDir, "skills"),
      );
      // Remove installed third-party skill symlinks
      const skillsTarget = join(this.opencodeConfigDir, "skills");
      await uninstallPerSkillSymlinks(join(config.shakaHome, "skills"), skillsTarget);

      // Remove commands
      await this.uninstallCommands(config);

      return ok(undefined);
    } catch (e) {
      return err(e instanceof Error ? e : new Error(String(e)));
    }
  }

  async checkInstallation(config: InstallConfig): Promise<InstallationStatus> {
    const hooks = await this.checkHooks();
    const agents = await checkOpencodeAgents(config.shakaHome, this.opencodeConfigDir);
    const skills = await verifyPerSkillSymlinks(
      join(config.shakaHome, "system", "skills"),
      join(this.opencodeConfigDir, "skills"),
      "system skills",
    );
    const installedSkills = await verifyPerSkillSymlinks(
      join(config.shakaHome, "skills"),
      join(this.opencodeConfigDir, "skills"),
      "installed skills",
    );
    const commands = await this.checkCommands(config);

    return { hooks, agents, skills, installedSkills, commands };
  }

  private async checkHooks(): Promise<{ ok: boolean; issue?: string }> {
    const pluginPath = join(this.opencodeConfigDir, "plugins", "shaka.ts");
    const pluginFile = Bun.file(pluginPath);
    if (!(await pluginFile.exists())) {
      return { ok: false, issue: "shaka.ts plugin not found" };
    }
    return { ok: true };
  }

  async installCommands(config: CommandInstallConfig): Promise<void> {
    await installOpencodeCommands(config, this.opencodeConfigDir);
  }

  private async uninstallCommands(config: InstallConfig): Promise<void> {
    await uninstallOpencodeCommands(config, this.opencodeConfigDir);
  }

  private async checkCommands(config: InstallConfig): Promise<{ ok: boolean; issue?: string }> {
    return checkOpencodeCommands(config, this.opencodeConfigDir);
  }
}
