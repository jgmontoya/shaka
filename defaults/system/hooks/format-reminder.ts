#!/usr/bin/env bun
/**
 * FormatReminder hook - Algorithm enforcement via AI inference
 *
 * Dynamically discovers capabilities from agent files and thinking tools
 * from skills. No centralized registry needed.
 *
 * Architecture:
 * - Agents: SHAKA_HOME/system/agents/NAME.md and SHAKA_HOME/customizations/agents/NAME.md
 * - Skills: SHAKA_HOME/system/skills/NAME/SKILL.md and SHAKA_HOME/skills/NAME/SKILL.md
 * - Templates: SHAKA_HOME/system/templates/NAME.eta
 * - Inference: imported from shaka package
 */

import { join } from "node:path";
import { Eta } from "eta";
import {
  appendMemoryEvent,
  getAssistantName,
  type InferenceResult,
  inference,
  isDelegatedCompletionNotice,
  isMachinePrompt,
  isSubagent,
  loadConfig,
  reasoningMode,
  resolveShakaHome,
} from "shaka";
import { parse as parseYaml } from "yaml";

/** Hook trigger events - Shaka canonical names (provider configurers handle conversion) */
export const TRIGGER = ["prompt.submit"] as const;
export const HOOK_VERSION = "0.6.0";

/**
 * Render one of Shaka's templates. They render line for line, so a value that
 * ends a line keeps its line break. A control tag that should leave no line of
 * its own ends in `-%>`.
 */
function renderTemplate(shakaHome: string, name: string, data: object): Promise<string> {
  const eta = new Eta({ views: join(shakaHome, "system", "templates"), autoTrim: false });
  return eta.renderAsync(name, data);
}

// Types
interface AgentMeta {
  name: string;
  capability: string;
  capability_description: string;
}

interface ThinkingToolMeta {
  key: string;
  name: string;
  description: string;
  include_when: string;
}

interface Capability {
  key: string;
  name: string;
  description: string;
  agents: string;
}

interface ThinkingTool {
  key: string;
  name: string;
  description: string;
  includeWhen: string;
}

interface ClassificationResult {
  depth: "FULL" | "ITERATION" | "MINIMAL";
  capabilities: string[];
  thinking: string[];
}

/** A classification, and whether it came from the model or the FULL fallback. */
interface Classification {
  readonly result: ClassificationResult;
  readonly outcome: "ok" | "fallback_used";
  readonly attempts?: InferenceResult["attempts"];
}

const FALLBACK_CLASSIFICATION: Classification = {
  result: { depth: "FULL", capabilities: [], thinking: [] },
  outcome: "fallback_used",
};

interface TemplateData {
  assistantName: string;
  capabilities: Array<{ name: string; agents: string }>;
  thinking: Array<{ name: string; description: string }>;
}

// Cache for loaded data
let capabilitiesCache: Capability[] | null = null;
let thinkingToolsCache: ThinkingTool[] | null = null;

/**
 * Parse YAML frontmatter from markdown content
 */
function parseFrontmatter(content: string): Record<string, unknown> | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match?.[1]) return null;

  try {
    return parseYaml(match[1]) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Scan a single agents directory and merge results into the capabilities map.
 * Later calls override earlier entries with the same capability key.
 */
async function scanAgentsDir(dir: string, capabilities: Map<string, Capability>): Promise<void> {
  try {
    const glob = new Bun.Glob("*.md");
    for await (const file of glob.scan({ cwd: dir })) {
      const content = await Bun.file(join(dir, file)).text();
      const meta = parseFrontmatter(content) as AgentMeta | null;

      if (meta?.capability && meta?.name) {
        const capKey = meta.capability;
        const existing = capabilities.get(capKey);

        if (existing) {
          existing.agents += `, ${meta.name} (subagent_type=${meta.name})`;
        } else {
          capabilities.set(capKey, {
            key: capKey,
            name: capitalize(capKey),
            description: meta.capability_description || capKey,
            agents: `${meta.name} (subagent_type=${meta.name})`,
          });
        }
      }
    }
  } catch {
    // Directory doesn't exist or can't be read
  }
}

/**
 * Discover capabilities by scanning agent files from both
 * system/agents/ and customizations/agents/.
 * Customization agents with the same capability key extend system ones.
 */
async function discoverCapabilities(shakaHome: string): Promise<Capability[]> {
  if (capabilitiesCache) return capabilitiesCache;

  const capabilities = new Map<string, Capability>();

  await scanAgentsDir(join(shakaHome, "system", "agents"), capabilities);
  await scanAgentsDir(join(shakaHome, "customizations", "agents"), capabilities);

  capabilitiesCache = Array.from(capabilities.values());
  return capabilitiesCache;
}

/**
 * Scan a single skills directory for SKILL.md files with thinking tool metadata.
 * Later calls override earlier entries with the same key.
 */
async function scanSkillsDir(dir: string, toolsMap: Map<string, ThinkingTool>): Promise<void> {
  try {
    const glob = new Bun.Glob("*/SKILL.md");
    for await (const file of glob.scan({ cwd: dir })) {
      const content = await Bun.file(join(dir, file)).text();
      const meta = parseFrontmatter(content) as ThinkingToolMeta | null;

      // Only include skills that have key and include_when (thinking tools)
      if (meta?.key && meta?.name && meta?.include_when) {
        toolsMap.set(meta.key, {
          key: meta.key,
          name: meta.name,
          description: meta.description || "",
          includeWhen: meta.include_when,
        });
      }
    }
  } catch {
    // Directory doesn't exist or can't be read
  }
}

/**
 * Discover thinking tools by scanning skills directories for SKILL.md files
 * with key and include_when fields in frontmatter.
 * Scans system/skills/ first, then installed skills/.
 * Installed skills with the same key override system ones.
 */
async function discoverThinkingTools(shakaHome: string): Promise<ThinkingTool[]> {
  if (thinkingToolsCache) return thinkingToolsCache;

  const toolsMap = new Map<string, ThinkingTool>();

  await scanSkillsDir(join(shakaHome, "system", "skills"), toolsMap);
  await scanSkillsDir(join(shakaHome, "skills"), toolsMap);

  thinkingToolsCache = Array.from(toolsMap.values());
  return thinkingToolsCache;
}

/**
 * Capitalize first letter
 */
function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Read stdin with timeout
 */
async function readStdin(timeout = 3000): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    const timer = setTimeout(() => resolve(data), timeout);
    process.stdin.on("data", (chunk) => {
      data += chunk.toString();
    });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolve(data);
    });
    process.stdin.on("error", () => {
      clearTimeout(timer);
      resolve("");
    });
  });
}

/**
 * Classify prompt using AI inference
 */
async function classifyPrompt(shakaHome: string, prompt: string): Promise<Classification> {
  const capabilities = await discoverCapabilities(shakaHome);
  const thinkingTools = await discoverThinkingTools(shakaHome);

  // Build classification prompt from template
  const systemPrompt = await renderTemplate(shakaHome, "classification-prompt", {
    capabilities: capabilities.map((c) => ({
      key: c.key,
      description: c.description,
    })),
    thinkingTools: thinkingTools.map((t) => ({
      key: t.key,
      includeWhen: t.includeWhen,
    })),
  });

  // inference() resolves the per-provider summarization_model internally
  // based on which CLI actually wins dispatch — no manual resolution needed.
  const result = await inference({
    systemPrompt,
    userPrompt: `Classify this prompt:\n${prompt}`,
    timeout: 10000,
    expectJson: true,
  });

  if (result.success && result.parsed) {
    const parsed = result.parsed as {
      depth?: string;
      capabilities?: string[];
      thinking?: string[];
    };

    const validDepths = ["FULL", "ITERATION", "MINIMAL"];
    const depthIsValid = validDepths.includes(parsed.depth || "");
    const depth = depthIsValid ? (parsed.depth as "FULL" | "ITERATION" | "MINIMAL") : "FULL";

    const validCapKeys = capabilities.map((c) => c.key);
    const validCaps = Array.isArray(parsed.capabilities)
      ? parsed.capabilities.filter((c) => validCapKeys.includes(c))
      : [];

    const validToolKeys = thinkingTools.map((t) => t.key);
    const validTools = Array.isArray(parsed.thinking)
      ? parsed.thinking.filter((t) => validToolKeys.includes(t))
      : [];

    return {
      result: { depth, capabilities: validCaps, thinking: validTools },
      outcome: depthIsValid ? "ok" : "fallback_used",
      attempts: result.attempts,
    };
  }

  // Inference failed — safe default
  return { ...FALLBACK_CLASSIFICATION, attempts: result.attempts };
}

/** Record whether the reminder came from the model, so a broken backend stays visible. */
async function recordClassification(
  shakaHome: string,
  classification: Classification,
  origin: PromptOrigin,
): Promise<void> {
  try {
    await appendMemoryEvent(join(shakaHome, "memory"), {
      v: 1,
      at: new Date().toISOString(),
      operation: "classify",
      outcome: classification.outcome,
      attempts: classification.attempts,
      ...origin,
    });
  } catch {
    console.error("Shaka: failed to record the prompt classification outcome");
  }
}

/**
 * Build reminder from template
 */
async function buildReminder(
  shakaHome: string,
  result: ClassificationResult,
  assistantName: string,
): Promise<string> {
  const capabilities = await discoverCapabilities(shakaHome);
  const thinkingTools = await discoverThinkingTools(shakaHome);

  // Map capability keys to full capability info
  const selectedCaps = result.capabilities
    .map((key) => capabilities.find((c) => c.key === key))
    .filter((c): c is Capability => c !== undefined)
    .map((c) => ({ name: c.name, agents: c.agents }));

  // Map thinking tool keys to full tool info
  const selectedTools = result.thinking
    .map((key) => thinkingTools.find((t) => t.key === key))
    .filter((t): t is ThinkingTool => t !== undefined)
    .map((t) => ({ name: t.name, description: t.description }));

  const data: TemplateData = {
    assistantName,
    capabilities: selectedCaps,
    thinking: selectedTools,
  };

  // Select template based on depth
  const templateName = `reminder-${result.depth.toLowerCase()}`;

  try {
    return (await renderTemplate(shakaHome, templateName, data)) || "";
  } catch {
    // Fallback if template fails
    return `<system-reminder>
ALGORITHM REQUIRED — DEPTH: ${result.depth}
Nothing escapes the Algorithm. Use the ${result.depth} format.
</system-reminder>`;
  }
}

async function main(): Promise<void> {
  // Skip for subagents
  if (isSubagent()) return;

  const shakaHome = resolveShakaHome();
  const input = await readStdin();
  if (!input) return;

  if (reasoningMode(await loadConfig(shakaHome)) !== "structured") return;

  let classification = FALLBACK_CLASSIFICATION;
  let origin: PromptOrigin = {};
  try {
    const data = JSON.parse(input);
    const prompt = data.prompt || data.user_prompt || "";
    if (!prompt || isMachinePrompt(prompt) || isDelegatedCompletionNotice(prompt)) return;
    origin = promptOrigin(data);

    const assistantName = await getAssistantName(shakaHome);
    classification = await classifyPrompt(shakaHome, prompt);
    console.log(await buildReminder(shakaHome, classification.result, assistantName));
  } catch {
    // On any error, output FULL as safe default
    classification = FALLBACK_CLASSIFICATION;
    console.log(`<system-reminder>
ALGORITHM REQUIRED — DEPTH: FULL
Nothing escapes the Algorithm. Your response MUST use the 7-phase format.
</system-reminder>`);
  }
  await recordClassification(shakaHome, classification, origin);
}

/** The session a prompt came from, as the hook input reports it. */
interface PromptOrigin {
  readonly sessionId?: string;
  readonly cwd?: string;
}

function promptOrigin(data: { session_id?: unknown; cwd?: unknown }): PromptOrigin {
  return {
    ...(typeof data.session_id === "string" && { sessionId: data.session_id }),
    ...(typeof data.cwd === "string" && { cwd: data.cwd }),
  };
}

if (import.meta.main) {
  await main().catch((err) => {
    console.error(`❌ Error: ${err.message}`);
    process.exit(1);
  });
  process.exit(0);
}
