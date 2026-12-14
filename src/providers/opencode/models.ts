/**
 * The models opencode can run: `opencode models` lists one `provider/model` id
 * per line, for the providers it has credentials for. A model it does not list
 * fails each run at once with "Model unavailable".
 */
export async function listOpencodeModels(): Promise<string[]> {
  // `--standalone` keeps the check off the user's background service.
  const result = await Bun.$`opencode models --standalone`.quiet().nothrow();
  if (result.exitCode !== 0) {
    const output = `${result.stderr}${result.stdout}`.trim();
    throw new Error(`\`opencode models\` exited ${result.exitCode}: ${output}`);
  }
  return result.stdout
    .toString()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** The model references opencode accepts: `provider/model`, optionally `#variant`. */
const MODEL_REFERENCE = /^(?<model>[^#/]+\/[^#]+)(?:#[^#]+)?$/;

/**
 * The id `opencode models` lists for a model reference, or null when opencode
 * refuses the reference. A reference may pick a variant, as
 * `venice/claude-haiku-5-5#low` does, and the list names models only.
 */
export function listedModelId(reference: string): string | null {
  return MODEL_REFERENCE.exec(reference)?.groups?.model ?? null;
}
