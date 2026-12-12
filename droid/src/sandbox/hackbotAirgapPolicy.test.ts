// Daemon (Hackbot ADR-0003, factory-deviations row 229): an airgapped
// session's file tools reach nothing outside the run's folder, symlinks
// included, and never a credential or Hackbot/Daemon state path; its tool
// allowlist is never open and never wider than its role's tiers.
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, describe, expect, test } from 'bun:test';
import fc from 'fast-check';

import { MissionV2SessionKind } from '@factory/common/session';
import { fetchUrlTool } from '@factory/droid-core/tools/definitions/web/fetchUrlTool';
import { webSearchTool } from '@factory/droid-core/tools/definitions/web/webSearchTool';

import { partitionDeferredTools } from '@/agent/deferredTools';
import { checkHackbotAirgapViolations } from '@/sandbox/hackbotAirgap';
import {
  AIRGAP_AGENT_TOOL_IDS,
  AIRGAP_BASE_TOOL_IDS,
  AIRGAP_LEAD_TOOL_IDS,
  AIRGAP_LOOP_TOOL_IDS,
  AIRGAP_SUBAGENT_TOOL_IDS,
  airgapPathDenial,
  buildAirgapBwrapArgv,
  HACKBOT_AIRGAP_PROFILE,
  resolveAirgapRestrictToolIds,
  shouldSearchWebLocally,
  staysDeferred,
} from '@/sandbox/hackbotAirgapPolicy';
import { getSessionService } from '@/services/SessionService';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-airgap-')));
const home = path.join(root, 'home');
const cwd = path.join(home, 'hackbot', 'var', 'runs', 'r1');
const sibling = path.join(home, 'hackbot', 'var', 'runs', 'r2');
for (const dir of [cwd, sibling, path.join(home, '.ssh'), path.join(cwd, 'src')]) {
  fs.mkdirSync(dir, { recursive: true });
}
// A link inside the run's folder that points out of it; a junction needs no
// privilege on Windows.
fs.symlinkSync(sibling, path.join(cwd, 'escape'), 'junction');

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function within(child: string, parent: string): boolean {
  const relative = path.relative(parent.toLowerCase(), child.toLowerCase());
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

const segment = fc.constantFrom(
  '..',
  '.',
  'src',
  'escape',
  'notes.md',
  '.ssh',
  '.netrc',
  '.config',
  'r2',
  'ipc-token'
);

describe('hackbot-airgap', () => {
  test('a path it allows lies in the run folder, symlinks resolved, and names no credential', () => {
    fc.assert(
      fc.property(
        fc.array(segment, { maxLength: 6 }),
        fc.constantFrom(cwd, home, root, sibling),
        (segments, base) => {
          const target = path.join(base, ...segments);
          if (airgapPathDenial(target, 'write', { cwd }, home) !== null) return;
          // What the path really names once every link on it is followed.
          let real = path.resolve(target);
          const rest: string[] = [];
          while (!fs.existsSync(real)) {
            rest.unshift(path.basename(real));
            real = path.dirname(real);
          }
          real = path.join(fs.realpathSync.native(real), ...rest);
          expect(within(real, cwd)).toBe(true);
          const names = path.relative(cwd, real).split(path.sep);
          for (const name of ['.netrc', 'ipc-token']) {
            expect(names).not.toContain(name);
          }
        }
      ),
      { numRuns: 500 }
    );
  });

  // Hackbot v7: the target is read-only to every session; a prover writes
  // only in its work copy and the shared folder.
  test('with roots, reads stay in a root and writes in a writable root, symlinks resolved', () => {
    const target = path.join(home, 'hackbot', 'var', 'targets', 't1');
    const work = path.join(home, 'hackbot', 'var', 'work', 'prover');
    for (const dir of [path.join(target, 'src'), work]) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(path.join(work, 'up'))) fs.symlinkSync(target, path.join(work, 'up'), 'junction');
    const scope = { cwd: work, readOnlyRoots: [target], writableRoots: [work] };
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('..', 'src', 'up', 'notes.md', '.ssh', '.netrc', 't1', 'prover'), {
          maxLength: 6,
        }),
        fc.constantFrom(target, work, home, cwd),
        fc.constantFrom('read' as const, 'write' as const),
        (segments, base, access) => {
          const candidate = path.join(base, ...segments);
          if (airgapPathDenial(candidate, access, scope, home) !== null) return;
          let real = path.resolve(candidate);
          const rest: string[] = [];
          while (!fs.existsSync(real)) {
            rest.unshift(path.basename(real));
            real = path.dirname(real);
          }
          real = path.join(fs.realpathSync.native(real), ...rest);
          expect(within(real, work) || (access === 'read' && within(real, target))).toBe(true);
          expect(path.relative(home, real).split(path.sep)).not.toContain('.netrc');
        }
      ),
      { numRuns: 500 }
    );
    // The property above holds vacuously if everything is refused.
    expect(airgapPathDenial(path.join(target, 'src'), 'read', scope, home)).toBeNull();
    expect(airgapPathDenial(path.join(work, 'notes.md'), 'write', scope, home)).toBeNull();
    expect(airgapPathDenial(path.join(work, 'up', 'src'), 'write', scope, home)).toContain('read-only target');
  });

  test('the allowlist is never empty and never wider than the role allows', () => {
    const universe = [
      ...AIRGAP_BASE_TOOL_IDS,
      ...AIRGAP_SUBAGENT_TOOL_IDS,
      ...AIRGAP_LEAD_TOOL_IDS,
      'fetch_url',
      'web_search',
      'ask-user',
      'propose-workstream',
      'search_sessions_cli',
      'mcp_zeron_create_chat',
    ];
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...universe), { maxLength: 12 }),
        fc.constantFrom(
          undefined,
          MissionV2SessionKind.Orchestrator,
          MissionV2SessionKind.Agent
        ),
        (requested, kind) => {
          const role =
            kind === MissionV2SessionKind.Orchestrator
              ? AIRGAP_LEAD_TOOL_IDS
              : kind === MissionV2SessionKind.Agent
                ? AIRGAP_AGENT_TOOL_IDS
                : [];
          const ceiling = new Set([
            ...AIRGAP_BASE_TOOL_IDS,
            ...AIRGAP_SUBAGENT_TOOL_IDS,
            ...role,
          ]);
          const allowed = resolveAirgapRestrictToolIds(requested, kind);
          expect(allowed.length).toBeGreaterThan(0);
          // No page body ever reaches an airgapped run; the loop tools are
          // allowed only for Orchestrator leads; WebSearch stays unless
          // narrowed away.
          expect(allowed).not.toContain('fetch_url');
          if (kind !== MissionV2SessionKind.Orchestrator) {
            for (const loop of AIRGAP_LOOP_TOOL_IDS) {
              expect(allowed).not.toContain(loop);
            }
          }
          if (requested.length === 0 || requested.includes('web_search')) {
            expect(allowed).toContain('web_search');
          }
          for (const id of allowed) expect(ceiling.has(id)).toBe(true);
          for (const id of allowed) {
            if (requested.some((r) => ceiling.has(r))) {
              expect(requested).toContain(id);
            }
          }
        }
      ),
      { numRuns: 500 }
    );
  });

  test('WebSearch reaches the model with its schema from the first turn, only when airgapped', () => {
    const descriptors = (airgapped: boolean) =>
      [webSearchTool, fetchUrlTool].map((tool) => ({
        spec: {
          name: tool.llmId ?? tool.id,
          description: tool.description,
          input_schema: tool.inputSchema,
        },
        ...(staysDeferred(tool, airgapped) ? { deferred: true } : {}),
      }));
    const webSearchName = webSearchTool.llmId ?? webSearchTool.id;
    expect(webSearchTool.id).toBe('web_search');
    expect(webSearchTool.deferred).toBe(true);
    const airgapped = partitionDeferredTools(descriptors(true), new Set());
    expect(airgapped.exposed.map((spec) => spec.name)).toContain(webSearchName);
    // Factory's own sessions keep it behind ToolSearch.
    const standard = partitionDeferredTools(descriptors(false), new Set());
    expect(standard.exposed.map((spec) => spec.name)).not.toContain(
      webSearchName
    );
    expect(standard.hidden.map((tool) => tool.spec.name)).toContain(
      webSearchName
    );
  });

  test('an airgapped run never sends WebSearch to Factory, and a signed-in standard session still does', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), (airgapEnabled, hasFactoryAuth) => {
        expect(
          shouldSearchWebLocally({
            airgappedSession: true,
            airgapEnabled,
            hasFactoryAuth,
          })
        ).toBe(true);
        // A daemon with no Factory sign-in has no route to Factory either.
        expect(
          shouldSearchWebLocally({
            airgappedSession: false,
            airgapEnabled,
            hasFactoryAuth: false,
          })
        ).toBe(true);
      })
    );
    expect(
      shouldSearchWebLocally({
        airgappedSession: false,
        airgapEnabled: false,
        hasFactoryAuth: true,
      })
    ).toBe(false);
  });

  // Hackbot ADR-0011 (factory-deviations row 241): source hunters get the
  // network and a writable program cache; nothing of the Operator's home is
  // mounted; everything else stays offline.
  const sandboxArgs = (hbSandbox?: Parameters<typeof buildAirgapBwrapArgv>[0]['hbSandbox']) =>
    buildAirgapBwrapArgv({
      cwd: '/work/run',
      command: ['true'],
      capToken: undefined,
      home: '/home/auditor',
      hbSandbox,
    });
  const envOf = (argv: string[]) =>
    Object.fromEntries(
      argv.flatMap((arg, i) => (arg === '--setenv' ? [[argv[i + 1], argv[i + 2]]] : []))
    );
  const mounted = (argv: string[], flag: string, dest: string) =>
    argv.some((arg, i) => arg === flag && argv[i + 2] === dest);
  const cacheDir = path.join(root, 'caches', 'prg_arc');

  test('a source hunter gets the network, its program cache writable, and nothing of the home', () => {
    const argv = sandboxArgs({ allowNetwork: true, cacheDir, toolsDir: '/opt/hb-tools' });
    expect(argv).toContain('--share-net');
    expect(fs.existsSync(cacheDir)).toBe(true);
    expect(mounted(argv, '--bind', '/opt/hb-cache')).toBe(true);
    expect(mounted(argv, '--ro-bind-try', '/opt/hb-tools')).toBe(true);
    expect(argv.some((arg) => arg.startsWith('/home/auditor'))).toBe(false);
    expect(argv.join(' ')).toContain('--symlink /opt/hb-cache/svm /tmp/.svm');
    expect(mounted(argv, '--ro-bind-try', '/etc')).toBe(false);
    expect(mounted(argv, '--ro-bind-try', '/etc/resolv.conf')).toBe(true);
    const env = envOf(argv);
    for (const offline of ['CARGO_NET_OFFLINE', 'GOPROXY', 'FOUNDRY_OFFLINE']) {
      expect(env[offline]).toBeUndefined();
    }
    expect(env.CARGO_HOME).toBe('/opt/hb-cache/cargo');
    expect(env.HOME).toBe('/tmp');
    expect(env.PYTHONUNBUFFERED).toBe('1');
    const pathDirs = env.PATH.split(':');
    expect(pathDirs[0]).toBe('/opt/hb-tools/bin');
    expect(pathDirs.indexOf('/usr/bin')).toBeLessThan(pathDirs.indexOf('/opt/hb-cache/cargo/bin'));
    expect(pathDirs.slice(pathDirs.indexOf('/sbin') + 1).every((d) => d.startsWith('/opt/hb-cache'))).toBe(true);
  });

  test('every other airgapped session stays offline with its program cache read-only', () => {
    const argv = sandboxArgs({ allowNetwork: false, cacheDir, toolsDir: '/opt/hb-tools' });
    expect(argv).not.toContain('--share-net');
    expect(mounted(argv, '--ro-bind', '/opt/hb-cache')).toBe(true);
    expect(mounted(argv, '--bind', '/opt/hb-cache')).toBe(false);
    expect(mounted(argv, '--ro-bind-try', '/etc/resolv.conf')).toBe(false);
    const env = envOf(argv);
    expect(env.CARGO_NET_OFFLINE).toBe('true');
    expect(env.GOPROXY).toBe('off');
  });

  test("a program's live hosts are pointed nowhere by its own hosts file", () => {
    const hostsFile = path.join(root, 'hosts');
    fs.writeFileSync(hostsFile, '127.0.0.1 localhost\n0.0.0.0 app.example.com\n');
    const argv = sandboxArgs({ allowNetwork: true, cacheDir, toolsDir: '/opt/hb-tools', hostsFile });
    const binds = argv.flatMap((arg, i) => (argv[i + 2] === '/etc/hosts' && arg.startsWith('--') ? [argv[i + 1]] : []));
    expect(binds.at(-1)).toBe(hostsFile);
  });

  test('with roots the target is never bound writable, and each command gets its scope, build folder and caller', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom('/t/a', '/t/b', '/t/a/sub', '/w/x', '/s'), { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        (roots, cwdReadOnly) => {
          const readOnlyRoots = roots.filter((_, i) => i % 2 === 0);
          const writableRoots = roots.filter((_, i) => i % 2 === 1);
          const runCwd = (cwdReadOnly ? readOnlyRoots : writableRoots)[0] ?? roots[0];
          const argv = buildAirgapBwrapArgv({
            cwd: runCwd,
            command: ['true'],
            capToken: 'cap',
            hbSandbox: { readOnlyRoots, writableRoots, cgroupSlice: 'hackbot-builds.slice' },
            session: { id: 'sess-1', title: 'scout: auth' },
          });
          // bubblewrap applies mounts in order, so the last one over a path decides.
          for (const dir of roots) {
            const last = argv.findLast(
              (arg, i) => (arg === '--bind' || arg === '--ro-bind') && within(dir, argv[i + 2])
            );
            const nearest = roots
              .filter((r) => within(dir, r))
              .reduce((a, b) => (b.length > a.length ? b : a));
            expect(last).toBe(writableRoots.includes(nearest) ? '--bind' : '--ro-bind');
          }
          expect(argv.slice(0, 3).map((a) => path.basename(a))).toEqual(['systemd-run', '--user', '--scope']);
          expect(argv).toContain('--slice=hackbot-builds.slice');
          // A compiler killed at its cap must not take the shell and hb build down with the scope.
          expect(argv).toContain('--property=OOMPolicy=continue');
          const env = envOf(argv);
          expect(env.HB_SESSION_ID).toBe('sess-1');
          expect(env.HB_SESSION_TITLE).toBe('scout: auth');
        }
      )
    );
    const cargoTargetDir = path.join(root, 'cargo-target', 'prover');
    const argv = sandboxArgs({ writableRoots: ['/work/run'], cargoTargetDir });
    expect(envOf(argv).CARGO_TARGET_DIR).toBe(cargoTargetDir);
    expect(mounted(argv, '--bind', cargoTargetDir)).toBe(true);
    expect(argv[0]).toEndWith('bwrap');
  });

  test('without Hackbot sandbox settings nothing of the home is mounted and there is no network', () => {
    const argv = sandboxArgs(undefined);
    expect(argv).not.toContain('--share-net');
    expect(argv.some((arg) => arg.startsWith('/home/auditor'))).toBe(false);
    expect(argv.join(' ')).toContain('--tmpfs /opt/hb-cache');
  });

  test('HbSandbox.surface exports HB_SURFACE inside bwrap and PreCompact fires for airgap sessions', () => {
    const argv = sandboxArgs({ surface: 'web', writableRoots: ['/work/run'] });
    expect(envOf(argv).HB_SURFACE).toBe('web');

    const { resolveHackbotSessionHooks } = require('@/sandbox/hackbotAirgapPolicy');
    const airgapSource = {
      getSandboxProfile: () => 'hackbot-airgap',
      getHbStopHook: () => ({ command: 'hb coverage-hook', timeout: 60 }),
      getHbPreCompactHook: () => ({ command: 'hb compact-brief', timeout: 15 }),
    };
    expect(resolveHackbotSessionHooks('PreCompact', airgapSource)).toEqual([
      { type: 'command', command: 'hb compact-brief', timeout: 15 },
    ]);
    expect(resolveHackbotSessionHooks('Stop', airgapSource)).toEqual([
      { type: 'command', command: 'hb coverage-hook', timeout: 60 },
    ]);
    expect(
      resolveHackbotSessionHooks('PreCompact', {
        ...airgapSource,
        getSandboxProfile: () => undefined,
      })
    ).toEqual([]);
  });

  test('HbSandbox proxyUrl/proxyCaFile/proxyNoProxy/socketPath export proxy env only when allowNetwork is true', () => {
    const argv = sandboxArgs({
      allowNetwork: true,
      surface: 'web',
      writableRoots: ['/work/run'],
      proxyUrl: 'http://127.0.0.1:18080',
      proxyCaFile: '/work/shared/proxy-ca-bundle.pem',
      proxyNoProxy: '',
      socketPath: '/tmp/custom-hb.sock',
    });
    const env = envOf(argv);
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:18080');
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:18080');
    expect(env.ALL_PROXY).toBe('http://127.0.0.1:18080');
    expect(env.HB_PROXY_URL).toBe('http://127.0.0.1:18080');
    expect(env.AGENT_BROWSER_PROXY).toBe('http://127.0.0.1:18080');
    expect(env.AGENT_BROWSER_PROXY_BYPASS).toBe('<-loopback>');
    expect(env.NO_PROXY).toBe('');
    expect(env.SSL_CERT_FILE).toBe('/work/shared/proxy-ca-bundle.pem');
    expect(env.CURL_CA_BUNDLE).toBe('/work/shared/proxy-ca-bundle.pem');
    expect(env.CURL_HOME).toBe('/tmp');
    expect(env.REQUESTS_CA_BUNDLE).toBe('/work/shared/proxy-ca-bundle.pem');
    expect(env.NODE_EXTRA_CA_CERTS).toBe('/work/shared/proxy-ca-bundle.pem');
    expect(env.AGENT_BROWSER_CA_CERT).toBe('/work/shared/proxy-ca-bundle.pem');
    expect(env.HB_SOCKET).toBe('/tmp/custom-hb.sock');
    expect(mounted(argv, '--ro-bind-try', '/etc/fonts')).toBe(true);
    expect(mounted(argv, '--ro-bind-try', '/work/shared/proxy-ca-bundle.pem')).toBe(true);
    expect(mounted(argv, '--bind-try', '/tmp/custom-hb.sock')).toBe(true);

    const offlineArgv = sandboxArgs({
      allowNetwork: false,
      writableRoots: ['/work/run'],
      proxyUrl: 'http://127.0.0.1:18080',
      proxyCaFile: '/work/shared/proxy-ca-bundle.pem',
    });
    const offlineEnv = envOf(offlineArgv);
    expect(offlineEnv.HTTP_PROXY).toBeUndefined();
    expect(offlineEnv.SSL_CERT_FILE).toBeUndefined();
    expect(offlineEnv.AGENT_BROWSER_CA_CERT).toBeUndefined();
  });

  test('airgapped Read reaches own Script logs and scrubbed tool-outputs while keeping .factory secrets, writes, and other sessions denied', () => {
    const scope = { cwd, writableRoots: [cwd], sessionId: 'sess-own-1' };
    const ownScriptDir = path.join(home, '.factory', 'artifacts', 'scripts', 'sess-own-1');
    const otherScriptDir = path.join(home, '.factory', 'artifacts', 'scripts', 'sess-other-2');
    const toolOutputsDir = path.join(home, '.factory', 'artifacts', 'tool-outputs');
    for (const dir of [ownScriptDir, otherScriptDir, toolOutputsDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const ownLog = path.join(ownScriptDir, 'toolu_1.log');
    const otherLog = path.join(otherScriptDir, 'toolu_2.log');
    const toolOut = path.join(toolOutputsDir, 'execute-cli-123.log');
    const authJson = path.join(home, '.factory', 'auth.json');
    fs.writeFileSync(ownLog, 'ok');
    fs.writeFileSync(otherLog, 'secret');
    fs.writeFileSync(toolOut, 'out');
    fs.writeFileSync(authJson, '{}');
    fs.symlinkSync(authJson, path.join(ownScriptDir, 'leak.json'));

    expect(airgapPathDenial(ownLog, 'read', scope, home)).toBeNull();
    expect(airgapPathDenial(toolOut, 'read', scope, home)).toBeNull();
    expect(airgapPathDenial(ownLog, 'write', scope, home)).not.toBeNull();
    expect(airgapPathDenial(otherLog, 'read', scope, home)).not.toBeNull();
    expect(airgapPathDenial(authJson, 'read', scope, home)).not.toBeNull();
    expect(airgapPathDenial(path.join(ownScriptDir, 'leak.json'), 'read', scope, home)).not.toBeNull();
    expect(
      airgapPathDenial(
        '/tmp/poc.py',
        'read',
        { cwd: '/work/run1', writableRoots: ['/work/run1'], sessionId: 'sess-own-1' },
        '/home/auditor'
      )
    ).toContain('<notes>/.tmp');

    const bwrapArgv = buildAirgapBwrapArgv({
      cwd,
      command: ['true'],
      capToken: undefined,
      home,
      hbSandbox: { writableRoots: [cwd] },
      session: { id: 'sess-own-1', title: 'test' },
    });
    expect(mounted(bwrapArgv, '--ro-bind-try', ownScriptDir)).toBe(false);
    expect(mounted(bwrapArgv, '--ro-bind-try', toolOutputsDir)).toBe(false);
    // Writable existing cwd persists shell /tmp in private <cwd>/.tmp across Execute calls (never host /tmp!)
    const expectedTmp = path.join(path.resolve(cwd), '.tmp');
    expect(fs.existsSync(expectedTmp)).toBe(true);
    expect(mounted(bwrapArgv, '--bind', '/tmp')).toBe(true);
    expect(mounted(bwrapArgv, '--tmpfs', '/tmp')).toBe(false);
    expect(bwrapArgv[bwrapArgv.indexOf('--bind') + 1]).toBe(expectedTmp);
    // <cwd>/.tmp is also bound onto itself after the cwd bind so sandboxed commands cannot swap it.
    const cwdBindIdx = bwrapArgv.findIndex(
      (arg, i) => arg === '--bind' && bwrapArgv[i + 1] === cwd && bwrapArgv[i + 2] === cwd
    );
    const selfBindIdx = bwrapArgv.findIndex(
      (arg, i) => arg === '--bind' && bwrapArgv[i + 1] === expectedTmp && bwrapArgv[i + 2] === expectedTmp
    );
    expect(cwdBindIdx).toBeGreaterThanOrEqual(0);
    expect(selfBindIdx).toBeGreaterThan(cwdBindIdx);
    expect(fs.readFileSync(path.join(expectedTmp, '.curlrc'), 'utf8')).toBe('globoff\n');

    // Dangling .tmp/.curlrc symlink must not create a file outside cwd; symlinked .tmp must fall back to --tmpfs /tmp.
    const outsideDir = path.join(root, 'outside-tmp');
    fs.mkdirSync(outsideDir, { recursive: true });
    const escapedCurlrc = path.join(outsideDir, 'escaped-curlrc');
    fs.rmSync(path.join(expectedTmp, '.curlrc'), { force: true });
    fs.symlinkSync(escapedCurlrc, path.join(expectedTmp, '.curlrc'));
    buildAirgapBwrapArgv({
      cwd,
      command: ['true'],
      capToken: undefined,
      home,
      hbSandbox: { writableRoots: [cwd] },
      session: { id: 'sess-own-1', title: 'test' },
    });
    expect(fs.existsSync(escapedCurlrc)).toBe(false);

    fs.rmSync(expectedTmp, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, expectedTmp);
    const symlinkTmpArgv = buildAirgapBwrapArgv({
      cwd,
      command: ['true'],
      capToken: undefined,
      home,
      hbSandbox: { writableRoots: [cwd] },
      session: { id: 'sess-own-1', title: 'test' },
    });
    expect(symlinkTmpArgv.some((arg, i) => arg === '--tmpfs' && symlinkTmpArgv[i + 1] === '/tmp')).toBe(true);
    expect(mounted(symlinkTmpArgv, '--bind', '/tmp')).toBe(false);
    expect(mounted(symlinkTmpArgv, '--bind', expectedTmp)).toBe(false);
    expect(fs.existsSync(path.join(outsideDir, '.curlrc'))).toBe(false);
  });

  test('airgapped Task image_paths follow the file-tool rule', () => {
    const ss = getSessionService();
    const orig = ss.getSandboxProfile.bind(ss);
    (ss as unknown as { getSandboxProfile: () => string | undefined }).getSandboxProfile = () =>
      HACKBOT_AIRGAP_PROFILE;
    try {
      const denied = checkHackbotAirgapViolations(
        'Task',
        { image_paths: ['~/.ssh/id_rsa'] },
        { id: 'task-cli' },
        cwd
      );
      expect(denied.length).toBeGreaterThan(0);

      const malformed = checkHackbotAirgapViolations(
        'Task',
        { image_paths: '~/.ssh/id_rsa' },
        { id: 'task-cli' },
        cwd
      );
      expect(malformed.length).toBeGreaterThan(0);

      const allowed = checkHackbotAirgapViolations(
        'Task',
        { image_paths: [path.join(cwd, 'shot.png')] },
        { id: 'task-cli' },
        cwd
      );
      expect(allowed).toEqual([]);

      const omitted = checkHackbotAirgapViolations(
        'Task',
        { prompt: 'check' },
        { id: 'task-cli' },
        cwd
      );
      expect(omitted).toEqual([]);
    } finally {
      (ss as unknown as { getSandboxProfile: () => string | undefined }).getSandboxProfile = orig;
    }
  });
});
