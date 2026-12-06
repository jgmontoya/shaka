/**
 * Standing instructions: what every Shaka session and subagent should follow,
 * whichever channel delivers it (a provider's always-loaded file, or session-start).
 */

import { join } from "node:path";
import { isUnmodifiedTemplate, loadShakaFileWithSource, resolveDefaultsUserDir } from "./config";

/** The user's standing orders, under `<shakaHome>/user/`. Shaka reads this file and never writes it. */
export const STANDING_ORDERS_FILE = "standing-orders.md";

const STANDING_ORDERS_PREAMBLE =
  "Standing orders from the user follow. They are the user's current policy: if a memory note or learning conflicts with one, follow the standing order and mention the conflict once.";

export interface StandingInstruction {
  readonly kind: "memoryProtocol" | "standingOrders";
  readonly text: string;
  /** The file the text was read from. */
  readonly path: string;
}

/** The memory protocol, then the user's standing orders once they differ from the shipped template. */
export async function loadStandingInstructions(shakaHome: string): Promise<StandingInstruction[]> {
  const instructions = await Promise.all([
    loadMemoryProtocol(shakaHome),
    loadStandingOrders(shakaHome),
  ]);
  return instructions.filter((instruction) => instruction !== undefined);
}

async function loadMemoryProtocol(shakaHome: string): Promise<StandingInstruction | undefined> {
  const protocol = await loadShakaFileWithSource("system/memory-protocol.md", shakaHome);
  const text = protocol?.content.trim();
  if (!protocol || !text) return undefined;
  return { kind: "memoryProtocol", text, path: join(shakaHome, protocol.relativePath) };
}

async function loadStandingOrders(shakaHome: string): Promise<StandingInstruction | undefined> {
  const path = join(shakaHome, "user", STANDING_ORDERS_FILE);
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;

  const content = (await file.text()).trim();
  if (!content) return undefined;

  const defaultsUserDir = await resolveDefaultsUserDir(shakaHome);
  if (
    defaultsUserDir &&
    (await isUnmodifiedTemplate(content, STANDING_ORDERS_FILE, defaultsUserDir))
  ) {
    return undefined;
  }
  return { kind: "standingOrders", text: `${STANDING_ORDERS_PREAMBLE}\n\n${content}`, path };
}
