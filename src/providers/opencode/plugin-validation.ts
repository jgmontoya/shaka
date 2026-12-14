import { type Result, err, ok } from "../../domain/result";

/** Bundles the generated plugin, so a broken template fails the install, not OpenCode. */
export async function validateOpencodePluginSyntax(
  pluginPath: string,
): Promise<Result<void, Error>> {
  const result = await Bun.build({ entrypoints: [pluginPath], throw: false });

  if (!result.success) {
    const errors = result.logs
      .filter((log) => log.level === "error")
      .map((log) => log.message)
      .join("\n");
    return err(new Error(`Generated plugin has syntax errors:\n${errors}`));
  }

  return ok(undefined);
}
