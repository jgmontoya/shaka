/**
 * Filling a provider template's placeholder. A template that lost its
 * placeholder, or gained a second one, fails the install instead of shipping
 * a file that silently runs with the placeholder's value.
 */
export function replaceExactlyOnce(
  source: string,
  target: string,
  replacement: string,
  missingMessage: string,
  duplicateMessage: string,
): string {
  const index = source.indexOf(target);
  if (index === -1) {
    throw new Error(missingMessage);
  }
  if (source.indexOf(target, index + target.length) !== -1) {
    throw new Error(duplicateMessage);
  }

  return `${source.slice(0, index)}${replacement}${source.slice(index + target.length)}`;
}
