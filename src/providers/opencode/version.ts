/**
 * Shaka's plugin, agent files and CLI calls use OpenCode 2's interfaces, which OpenCode 1
 * does not have (experiments 112-117), so OpenCode 1 is refused rather than half-wired.
 */

const MINIMUM_MAJOR = 2;

/** What `opencode --version` printed, stdout and stderr together; empty when it could not run. */
export async function readOpencodeVersion(): Promise<string> {
  const result = await Bun.$`opencode --version`.quiet().nothrow();
  return `${result.stdout}${result.stderr}`.trim();
}

/**
 * Why this OpenCode cannot run Shaka, or null when it can. OpenCode 2 prints
 * `opencode v2.5.1`; OpenCode 1 prints `1.19.6`.
 */
export function opencodeVersionProblem(versionOutput: string): string | null {
  const major = versionOutput.match(/^(?:opencode )?v?(\d+)\.\d+\.\d+/)?.[1];
  if (major !== undefined && Number(major) >= MINIMUM_MAJOR) return null;
  return `Shaka needs OpenCode ${MINIMUM_MAJOR} or later; \`opencode --version\` printed ${JSON.stringify(versionOutput)}. Upgrade with \`opencode upgrade --major\`, then run \`shaka reload\`.`;
}
