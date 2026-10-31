/**
 * Resolution rules Factory's toolchain applied that Bun does not by default.
 * Used by scripts/build.ts and, through bunfig.toml's preload, by source runs.
 *
 * - `./x.sql?raw`: a Vite-style raw import (the session-index migrations).
 *   The query is dropped; `with { type: 'text' }` already loads it as text.
 * - `../node_modules/<pkg>/...` from inside a package: Factory's ink patch
 *   imports its own nested string-width this way so a hoisted root copy
 *   cannot stand in for it. Bun's isolated install gives every package only
 *   its own dependencies, so the same guarantee holds when the import
 *   resolves `<pkg>` from the importing package.
 */
import type { BunPlugin } from 'bun';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const NESTED = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\/(.*)$/;

export const resolvePlugin: BunPlugin = {
  name: 'droid-resolve',
  setup(build) {
    build.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: resolve(dirname(args.importer), args.path.slice(0, -'?raw'.length)),
    }));

    build.onResolve({ filter: /^\.\.?\/.*node_modules\// }, (args) => {
      const literal = resolve(dirname(args.importer), args.path);
      if (existsSync(literal)) return { path: literal };
      const match = NESTED.exec(args.path.replaceAll('\\', '/'));
      if (!match) return undefined;
      const [, pkg, subpath] = match;
      const entry = Bun.resolveSync(`${pkg}/package.json`, dirname(args.importer));
      return { path: resolve(dirname(entry), subpath) };
    });
  },
};
