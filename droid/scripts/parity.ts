/**
 * Compares the first model request of this build against Factory's release.
 *
 *   bun scripts/parity.ts --factory <Factory's build> [--ours dist/droid]
 *     [--flags <feature-flags-snapshot.json>] [--dump <dir>] [--keep]
 *
 * Factory's build can also come from DROID_FACTORY_BIN. Since Droid 1.28.0
 * Factory's public release refuses Airgap Mode (`assertAirgapSupported`,
 * src/environmentResolution.ts), so from 1.28.0 on it is `droid/upstream`'s
 * release built with this build's defines (README, Parity). Both binaries run
 * `droid exec` in Airgap Mode once per model row below, against a local
 * endpoint that records each request and answers with a non-retryable 400,
 * so a run sends its first request and stops: no model tokens are spent.
 * Every run gets the same freshly made home and work folders, so paths in
 * the system prompt line up.
 *
 * Factory's binary runs twice. Whatever differs between those two runs
 * (session ids, timestamps) is run-to-run noise and is left out, and so are
 * the differences this build makes on purpose (INTENDED_TEXT, INTENDED_TOOLS);
 * anything else where ours differs from Factory's is reported. Exits 1 on any
 * difference.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const droidRoot = join(import.meta.dir, '..');
const PROMPT = 'List the files in this folder.';
const RUN_TIMEOUT_MS = 120_000;

/** One row per wire format and prompt family Droid has. */
const MODELS = [
  { name: 'anthropic', provider: 'anthropic', baseModelId: 'claude-opus-5-5' },
  { name: 'openai', provider: 'openai', baseModelId: 'gpt-6-luna' },
  { name: 'openai-script', provider: 'openai', baseModelId: 'gpt-6.1-sol' },
  { name: 'chat-completions', provider: 'generic-chat-completion-api' },
] as const;

type Model = (typeof MODELS)[number];
interface Recorded {
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Headers that carry no request content: transport, or the caller's credentials. */
const IGNORED_HEADERS = new Set(['authorization', 'x-api-key', 'api-key', 'host', 'content-length', 'connection']);

function startRecorder() {
  let current: Recorded[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (request.method !== 'POST') return new Response(null, { status: 404 });
      const headers = Object.fromEntries(
        [...request.headers].filter(([name]) => !IGNORED_HEADERS.has(name.toLowerCase())),
      );
      const text = await request.text();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = { raw: text };
      }
      current.push({ path: new URL(request.url).pathname, headers, body });
      return Response.json(
        { type: 'error', error: { type: 'invalid_request_error', message: 'parity: request recorded' } },
        { status: 400 },
      );
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    take() {
      const taken = current;
      current = [];
      return taken;
    },
    stop: () => server.stop(true),
  };
}

function settingsRow(model: Model, index: number, baseUrl: string) {
  const displayName = `parity ${model.name}`;
  return {
    model: `parity-${model.name}`,
    id: `custom:${displayName.replace(/ /g, '-')}-${index}`,
    index,
    baseUrl: model.provider === 'anthropic' ? baseUrl : `${baseUrl}/v1`,
    apiKey: 'parity',
    provider: model.provider,
    displayName,
    noImageSupport: false,
    ...('baseModelId' in model ? { baseModelId: model.baseModelId } : {}),
  };
}

/** A fresh home and work folder, identical for every run. */
function prepare(scratch: string, rows: ReturnType<typeof settingsRow>[]) {
  const home = join(scratch, 'home');
  const work = join(scratch, 'work');
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(join(home, '.factory'), { recursive: true });
  mkdirSync(join(work, 'src'), { recursive: true });
  writeFileSync(join(home, '.factory', 'settings.json'), JSON.stringify({ customModels: rows, logoAnimation: 'off' }, null, 1));
  writeFileSync(join(work, 'README.md'), '# parity\n');
  writeFileSync(join(work, 'src', 'main.ts'), 'console.log("parity");\n');
  return { home, work };
}

async function runOnce(binary: string, modelId: string, home: string, work: string, flags?: string) {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    FACTORY_AIRGAP_ENABLED: 'true',
    FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false',
    FACTORY_HOME_OVERRIDE: home,
  };
  if (flags) env.FACTORY_FEATURE_FLAGS_SNAPSHOT_PATH = flags;
  const child = Bun.spawn([binary, 'exec', '-m', modelId, '--auto', 'low', PROMPT], {
    cwd: work,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: RUN_TIMEOUT_MS,
  });
  const output = (await new Response(child.stdout).text()) + (await new Response(child.stderr).text());
  return { exitCode: await child.exited, output };
}

/**
 * Where this build's requests differ from Factory's on purpose (README, "How
 * this build differs"). Both sides lose these before the comparison, so any
 * other difference still fails it.
 */
const INTENDED_TEXT = [
  // Airgap keeps Factory's servers away but not the internet: Factory's
  // "treat the internet as unreachable" bullet gives way to its docs bullet.
  /\n- Airgap Mode: this machine is on an isolated network\.[^\n]*\n- Internal-network destinations may still work:[^\n]*/g,
  /\n- Use FetchUrl to read the Factory docs[^\n]*/g,
  // No Factory bot co-author on the user's commits.
  / Include `Co-authored-by: factory-droid\[bot\] <[^>]+>` in commit messages\./g,
  // FetchUrl and WebSearch run on this machine under airgap, so they are
  // listed as deferred tools, with the reminder's sentence about them.
  / Examples: FetchUrl instead of `curl\/wget\/gh pr view`, WebSearch instead of Execute `gh search` or scraping search engines\./g,
  /\n(?:WebSearch|FetchUrl)(?=\n)/g,
  // Local automations stay under airgap, so their tools are listed too.
  /\n(?:ListAutomationTemplates|(?:Create|Read|Edit|Delete|Run)Automation|ListAutomations)(?=\n)/g,
  // So are an automation's memory tools and skill, with their flags pinned
  // (deviation 251): Factory vetoes them under airgap.
  /\n(?:ReadAutomationFiles|EditAutomationFiles|SetAutomationRunOutcome)(?=\n)/g,
  /\nautomation-memory: [^\n]*/g,
];
const INTENDED_TOOLS = new Set([
  'WebSearch',
  'FetchUrl',
  'ListAutomationTemplates',
  'CreateAutomation',
  'ListAutomations',
  'ReadAutomation',
  'EditAutomation',
  'DeleteAutomation',
  'RunAutomation',
  'ReadAutomationFiles',
  'EditAutomationFiles',
  'SetAutomationRunOutcome',
]);

/**
 * Host state that changes between runs on its own, whichever binary sends it:
 * free disk space in the environment block ("/tmp: 3.5 GB of 7.5 GB"). Two
 * Factory runs can agree on it and the next one not, so it is read the same on
 * every side instead of left to the run-to-run check.
 */
const HOST_STATE: [RegExp, string][] = [[/\b\d+(?:\.\d+)? [KMGT]?B of (\d+(?:\.\d+)? [KMGT]?B)\b/g, '<free> of $1']];

function withoutIntended(value: unknown): unknown {
  if (typeof value === 'string') {
    const steady = HOST_STATE.reduce((text, [pattern, to]) => text.replace(pattern, to), value);
    return INTENDED_TEXT.reduce((text, pattern) => text.replace(pattern, ''), steady);
  }
  if (Array.isArray(value)) {
    return value
      .filter((item) => {
        const tool = item as { name?: unknown; function?: { name?: unknown } } | null;
        const name = tool?.name ?? tool?.function?.name;
        return !(typeof name === 'string' && INTENDED_TOOLS.has(name));
      })
      .map(withoutIntended);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutIntended(item)]));
  }
  return value;
}

/** Leaf values by JSON path. Long strings are split into lines so a diff points at the line. */
function flatten(value: unknown, path = '', out = new Map<string, string>()) {
  if (Array.isArray(value)) {
    value.forEach((item, i) => flatten(item, `${path}[${i}]`, out));
    if (value.length === 0) out.set(path, '[]');
  } else if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    for (const [key, item] of entries) flatten(item, path ? `${path}.${key}` : key, out);
    if (entries.length === 0) out.set(path, '{}');
  } else if (typeof value === 'string' && value.includes('\n')) {
    value.split('\n').forEach((line, i) => out.set(`${path}:${i + 1}`, JSON.stringify(line)));
  } else {
    out.set(path, JSON.stringify(value));
  }
  return out;
}

function differingPaths(a: Map<string, string>, b: Map<string, string>) {
  return new Set([...new Set([...a.keys(), ...b.keys()])].filter((key) => a.get(key) !== b.get(key)));
}

function clip(value: string | undefined) {
  if (value === undefined) return '(missing)';
  return value.length > 160 ? `${value.slice(0, 157)}...` : value;
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      factory: { type: 'string', default: process.env.DROID_FACTORY_BIN },
      ours: { type: 'string', default: join(droidRoot, 'dist', process.platform === 'win32' ? 'droid.exe' : 'droid') },
      flags: { type: 'string' },
      dump: { type: 'string' },
      keep: { type: 'boolean', default: false },
    },
  });
  if (!args.factory) {
    console.error('usage: bun scripts/parity.ts --factory <droid-re/runtime/bin/<version>/droid.exe>  (or set DROID_FACTORY_BIN)');
    process.exit(2);
  }
  const binaries = { factory: resolve(args.factory), ours: resolve(args.ours!) };
  const flags = args.flags && resolve(args.flags);

  const recorder = startRecorder();
  const scratch = join(tmpdir(), 'droid-parity');
  const rows = MODELS.map((model, i) => settingsRow(model, i, recorder.url));
  let failed = false;

  try {
    for (const [i, model] of MODELS.entries()) {
      const runs: Record<string, Recorded[]> = {};
      for (const label of ['factory', 'factory-again', 'ours'] as const) {
        const { home, work } = prepare(scratch, rows);
        const binary = label === 'ours' ? binaries.ours : binaries.factory;
        const { exitCode, output } = await runOnce(binary, rows[i].id, home, work, flags);
        runs[label] = recorder.take();
        if (runs[label].length === 0) {
          console.error(`${model.name}: ${label} sent no request (exit ${exitCode})\n${output.slice(-600)}`);
          failed = true;
        }
      }
      if (args.dump) {
        mkdirSync(args.dump, { recursive: true });
        for (const [label, recorded] of Object.entries(runs)) {
          writeFileSync(join(args.dump, `${model.name}.${label}.json`), JSON.stringify(recorded, null, 1));
        }
      }
      if (runs.factory.length === 0 || runs.ours.length === 0) continue;

      const flat = (label: string) => flatten(withoutIntended(runs[label]));
      const [factory, again, ours] = [flat('factory'), flat('factory-again'), flat('ours')];
      const noise = differingPaths(factory, again);
      const differences = [...differingPaths(factory, ours)].filter((path) => !noise.has(path));

      const requests = runs.ours.map((r) => r.path).join(', ');
      if (differences.length === 0) {
        console.log(`${model.name}: identical (${requests}; ${noise.size} run-to-run fields ignored)`);
        continue;
      }
      failed = true;
      console.log(`${model.name}: ${differences.length} difference(s) (${requests})`);
      for (const path of differences.slice(0, 40)) {
        console.log(`  ${path}\n    factory: ${clip(factory.get(path))}\n    ours:    ${clip(ours.get(path))}`);
      }
      if (differences.length > 40) console.log(`  ... and ${differences.length - 40} more`);
    }
  } finally {
    recorder.stop();
    if (!args.keep) rmSync(scratch, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
}

if (import.meta.main) await main();
