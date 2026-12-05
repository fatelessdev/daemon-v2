/**
 * Compiles Droid into a single executable.
 *
 *   bun scripts/build.ts [--target bun-windows-x64] [--outfile dist/droid]
 *
 * Mirrors Factory's release build (their scripts/build-sea.ts is not in the
 * sourcemaps): one `bun build --compile` of src/index.ts, minified, with
 * code splitting and the build-time defines src/environmentResolution.ts and
 * the feature-flag service read. FACTORY_RELEASE_DEFINES holds the values
 * Droid 1.28.0 shipped with (the same as 1.27.0), read from its bundle; HARNESS_DEFINES is where
 * this build departs from them.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { PRODUCTION_BUNDLE_DEFINES } from '../src/utils/constants';
import { resolvePlugin } from './lib/resolve-plugin';
import { nativesStaged } from './natives';

const droidRoot = join(import.meta.dir, '..');
const manifest = JSON.parse(readFileSync(join(droidRoot, 'package.json'), 'utf8'));

/** The values compiled into Factory's Droid 1.28.0 release (its environment
 * resolution chunk; the overrides flag Inferred, its gate folded away). */
const FACTORY_RELEASE_DEFINES = {
  __FACTORY_ENV__: 'production',
  __FACTORY_DEPLOYMENT_ENV__: 'production',
  __FACTORY_API_BASE_URL__: 'https://api.factory.ai',
  __FACTORY_API_BASE_URL_EU__: 'https://api.eu.factory.ai',
  __FACTORY_APP_BASE_URL__: 'https://app.factory.ai',
  __FACTORY_DOWNLOADS_BUCKET__: 'downloads.factory.ai',
  __FACTORY_DOWNLOADS_PREFIX__: '',
  __FACTORY_AUTO_UPDATE_ENABLED__: true,
  __FACTORY_AIRGAP_ENABLED__: false,
  __FACTORY_ALLOW_FEATURE_FLAG_OVERRIDES__: false,
};

/** Where this build differs from Factory's release. */
const HARNESS_DEFINES = {
  // Factory's updater would replace this build with Factory's own binary.
  __FACTORY_AUTO_UPDATE_ENABLED__: false,
  // Run against your own model endpoints with no Factory account or backend.
  __FACTORY_AIRGAP_ENABLED__: true,
  // Let FACTORY_FEATURE_FLAGS_OVERRIDES switch flags, as development builds do.
  __FACTORY_ALLOW_FEATURE_FLAG_OVERRIDES__: true,
};

/** Imports the release left to Bun at runtime instead of bundling. */
const EXTERNAL = [
  'ws', // Bun's built-in implementation
  'undici', // Bun's built-in implementation
  'keytar', // loaded from the embedded .node file (src/utils/keytarEmbedded.ts)
  '@ff-labs/fff-node', // Node fallback of @ff-labs/fff-bun, never used under Bun
  // Lazy imports of @factory/utils' DOCX and spreadsheet text extraction; the
  // 1.27.0 release carries no copy of either package nor any of their code.
  'mammoth',
  'xlsx',
];

function defines(): Record<string, string> {
  const values = { ...FACTORY_RELEASE_DEFINES, ...HARNESS_DEFINES };
  return {
    ...Object.fromEntries(Object.entries(values).map(([key, value]) => [key, JSON.stringify(value)])),
    ...PRODUCTION_BUNDLE_DEFINES,
    'process.env.CLI_VERSION': JSON.stringify(manifest.version),
  };
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      target: { type: 'string', default: `bun-${process.platform}-${process.arch}` },
      outfile: { type: 'string', default: join('dist', 'droid') },
    },
  });

  const wantedBun = (manifest.packageManager as string).replace(/^bun@/, '');
  if (Bun.version !== wantedBun) {
    console.error(`Droid ${manifest.version} builds with Bun ${wantedBun}; this is Bun ${Bun.version}. Run: bun upgrade --version ${wantedBun}`);
    process.exit(1);
  }
  if (!nativesStaged()) {
    console.error('Native binaries are missing. Run: bun scripts/natives.ts <droid binary | droid-re/extracted/<version>>');
    process.exit(1);
  }

  const result = await Bun.build({
    entrypoints: [join(droidRoot, 'src', 'index.ts')],
    compile: {
      target: args.target as Bun.Build.CompileTarget,
      outfile: join(droidRoot, args.outfile!),
      // Factory's release starts with this flag (see notes/10-architecture.md).
      execArgv: ['--use-system-ca'],
    },
    minify: true,
    splitting: true,
    sourcemap: 'linked',
    define: defines(),
    external: EXTERNAL,
    plugins: [resolvePlugin],
  });

  for (const log of result.logs) console.error(log);
  if (!result.success) process.exit(1);
  for (const output of result.outputs) {
    if (output.kind === 'entry-point') console.log(`built ${output.path}`);
  }
}

await main();
