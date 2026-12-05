/**
 * Lightweight bootstrap for non-interactive subcommands.
 *
 * Two paths share these options:
 * - `bootstrapLightweight` is the imperative bootstrap that every lightweight
 *   subcommand (plugin, mcp, search, update, computer, wiki-*, ...) uses.
 * - `runLightweight` builds the Effect layer graph in `effect/` and runs an
 *   Effect program inside it. Only `droid doctor` uses it, so the graph can be
 *   proven on one command before the other subcommands move to it.
 *
 * Both paths must perform the same startup steps; a change to one belongs in
 * the other. Heavy entrypoints (TUI, exec, daemon) have their own bootstrap
 * in their respective run.ts files.
 *
 * patch-console and dotenv run at module import time: console.* sinks must
 * be replaced before anything writes through them, and .env values must be
 * in process.env before the modules imported below evaluate.
 */
import '@/utils/patch-console';

import type { LightweightServices } from '@/entrypoints/bootstrap/effect/types';
import type { BootstrapLightweightOptions } from '@/entrypoints/bootstrap/types';
import { loadCliDotenv } from '@/utils/cliDotenv';

import type { Effect } from 'effect/Effect';

loadCliDotenv();

export async function bootstrapLightweight(
  options: BootstrapLightweightOptions = {}
): Promise<void> {
  const { configureCredentialsStorage } = await import('@factory/runtime/auth');
  const { getEmbeddedKeytar } = await import('@/utils/keytarEmbedded');
  configureCredentialsStorage({ keytarLoader: getEmbeddedKeytar });

  await import('@/api/init');

  const { CliTelemetryClient } = await import('@/utils/cliTelemetryClient');
  CliTelemetryClient.initializeSync();

  const { initI18nFromLocalSettings } = await import('@/i18n/localeDetection');
  await initI18nFromLocalSettings();

  const { bootstrapPlatform } = await import('./platform.js');
  await bootstrapPlatform();

  const [
    { bootstrapAuth, registerOrgIdentityProviders },
    { getRuntimeAuthConfig },
  ] = await Promise.all([import('./auth.js'), import('@/environment')]);
  registerOrgIdentityProviders(getRuntimeAuthConfig);
  if (!options.skipAuth) await bootstrapAuth(options);
}

/**
 * Bootstrap through the Effect layer graph and run an Effect program inside
 * it. The program reads Env, Certs, and the other graph services instead of
 * the process globals. Rejects with the original error.
 */
export async function runLightweight<A, E>(
  options: BootstrapLightweightOptions,
  program: Effect<A, E, LightweightServices>
): Promise<A> {
  const { runLightweightProgram } =
    await import('./effect/lightweight-graph.js');
  return runLightweightProgram(options, program);
}
