// Registers the build's resolution rules for `bun src/index.ts` source runs.
import { resolvePlugin } from './lib/resolve-plugin';

Bun.plugin(resolvePlugin);
