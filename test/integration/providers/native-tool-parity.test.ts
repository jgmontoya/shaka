import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { discoverToolsWithOverrides } from "../../../src/mcp/tool-discovery";
import { OpencodeProviderConfigurer } from "../../../src/providers/opencode/configurer";
import { PiProviderConfigurer } from "../../../src/providers/pi/configurer";
import { buildToolManifests } from "../../../src/providers/tool-manifest";
import { fakeOpencode } from "./opencode/fake-opencode";

describe.skipIf(process.platform === "win32")("native tool schema parity", () => {
  let root: string;
  let shakaHome: string;
  let piHome: string;
  let opencodeConfigDir: string;
  let inheritedGuard: string | undefined;

  beforeEach(async () => {
    // The recursion guard turns the plugin off, which would leave it no tools.
    inheritedGuard = process.env.SHAKA_OPENCODE_SUBAGENT;
    delete process.env.SHAKA_OPENCODE_SUBAGENT;
    root = await mkdtemp(join(tmpdir(), "shaka-native-tool-parity-"));
    shakaHome = join(root, "shaka");
    piHome = join(root, "pi", "agent");
    opencodeConfigDir = join(root, "opencode");
    await mkdir(shakaHome, { recursive: true });
    await mkdir(join(shakaHome, "skills"), { recursive: true });
    const shippedSystem = join(import.meta.dir, "..", "..", "..", "defaults", "system");
    await symlink(shippedSystem, join(shakaHome, "system"), "dir");
  });

  afterEach(async () => {
    if (inheritedGuard !== undefined) process.env.SHAKA_OPENCODE_SUBAGENT = inheritedGuard;
    await rm(root, { recursive: true, force: true });
  });

  test("MCP, Pi, and OpenCode get every shipped canonical schema unchanged", async () => {
    const manifests = await buildToolManifests(shakaHome);
    const mcpTools = await discoverToolsWithOverrides(
      join(shakaHome, "system", "tools"),
      join(shakaHome, "customizations", "tools"),
    );

    expect(
      mcpTools
        .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
        .sort((left, right) => left.name.localeCompare(right.name)),
    ).toEqual(manifests);

    const piConfigurer = new PiProviderConfigurer({
      piHome,
      runSmokeLoad: async () => ({ exitCode: 0, stderr: "" }),
    });
    const piInstall = await piConfigurer.install({ shakaHome });
    if (!piInstall.ok) throw piInstall.error;
    const piTools: Array<{ name: string; description: string; parameters: unknown }> = [];
    const extension = await import(
      `${pathToFileURL(join(piHome, "extensions", "shaka.ts")).href}?t=${Date.now()}`
    );
    extension.default({
      on() {},
      registerTool(tool: (typeof piTools)[number]) {
        piTools.push(tool);
      },
    });

    const opencodeConfigurer = new OpencodeProviderConfigurer({
      opencodeConfigDir,
      readOpencodeVersion: async () => "opencode v2.5.1",
    });
    const opencodeInstall = await opencodeConfigurer.install({ shakaHome });
    if (!opencodeInstall.ok) throw opencodeInstall.error;
    const plugin = await import(
      `${pathToFileURL(join(opencodeConfigDir, "plugins", "shaka.ts")).href}?t=${Date.now()}`
    );
    const opencode = fakeOpencode(root);
    const stopPlugin = await plugin.default.setup(opencode.ctx);
    await stopPlugin?.();

    expect(
      piTools.map(({ name, description, parameters }) => ({ name, description, parameters })),
    ).toEqual(
      manifests.map(({ name, description, inputSchema }) => ({
        name,
        description,
        parameters: inputSchema,
      })),
    );
    expect(
      opencode.tools.map(({ name, description, input }) => ({
        name,
        description,
        inputSchema: input,
      })),
    ).toEqual(manifests);
  });
});
