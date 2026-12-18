/**
 * Skill source provider setup and re-exports.
 *
 * Call registerDefaultProviders() from the CLI entry point before
 * using detectProvider/getProviderByName. Tests should call
 * clearProviders() before registering test-specific providers.
 */

import { createClawhubProvider } from "./clawhub";
import { createGitHubProvider } from "./github";
import { getAllSourceProviders, registerProvider } from "./registry";

let defaultsRegistered = false;

/**
 * Register the built-in providers in priority order.
 * Idempotent — safe to call multiple times.
 */
export function registerDefaultProviders(): void {
  const providers = getAllSourceProviders();
  if (defaultsRegistered && providers.length > 0) return;

  // GitHub first (matches `/`, `https://`, `git@`), Clawhub catches bare words.
  if (!providers.some((provider) => provider.name === "github")) {
    registerProvider(createGitHubProvider());
  }
  if (!providers.some((provider) => provider.name === "clawhub")) {
    registerProvider(createClawhubProvider());
  }

  defaultsRegistered = true;
}

export type {
  ClawdhubFetchFn,
  ClawdhubProviderOptions,
  ClawhubFetchFn,
  ClawhubProviderOptions,
} from "./clawhub";
export { createClawdhubProvider, createClawhubProvider } from "./clawhub";
export type { GitCloneFn, GitHubProviderOptions, GitRevParseFn } from "./github";
export { createGitHubProvider } from "./github";
export {
  clearProviders,
  detectProvider,
  getAllSourceProviders,
  getProviderByName,
} from "./registry";
export type { FetchOptions, FetchResult, SkillSourceProvider } from "./types";
