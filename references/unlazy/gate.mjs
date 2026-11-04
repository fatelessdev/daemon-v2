// Runs one named gate check for references/unlazy/GATES.md and prints
// "GATE <name> PASSED" only when every step of it exits 0. Rust steps run in
// PowerShell 7 with the MSVC environment loaded (vcvars64), as every build on
// this machine needs; Droid steps run with Bun in the droid folder.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const repo = 'C:/Users/dashi/Documents/daemon-v2';
const vcvars =
  "cmd /c '\"C:\\Program\\VC\\Auxiliary\\Build\\vcvars64.bat\" >nul 2>nul && set' | " +
  "ForEach-Object { if ($_ -match '^([^=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($matches[1], $matches[2]) } }; ";
const live =
  "$env:DROID_EXECUTABLE = \"$env:USERPROFILE\\bin\\droid.exe\"; $env:DROID_LIVE_HOME = $env:USERPROFILE; " +
  "$env:DROID_LIVE_MODEL = 'custom:Gemini-3.8-Flash-2'; ";
const pwsh = existsSync('C:/Program Files/PowerShell/7/pwsh.exe')
  ? 'C:/Program Files/PowerShell/7/pwsh.exe'
  : 'pwsh';

function rust(command, { liveEnv = false } = {}) {
  return {
    cmd: pwsh,
    args: ['-NoProfile', '-Command', vcvars + (liveEnv ? live : '') + `Set-Location '${repo}'; ` + command + '; exit $LASTEXITCODE'],
  };
}

function bun(args, cwd = join(repo, 'droid')) {
  return { cmd: 'bun', args, cwd };
}

const parity = bun([
  'scripts/parity.ts',
  '--factory',
  'C:/Users/dashi/Documents/Reverse Engineer/droid-re/runtime/bin/1.0.0/droid.exe',
  '--flags',
  'C:/Users/dashi/Documents/Reverse Engineer/droid-re/runtime/home-airgap/feature-flags-snapshot.json',
]);

const checks = {
  'ui-tests': [rust('cargo test -p zeron-ui --lib -- mission workstream automations navigation harness_mode pickers chat_rename')],
  'harness-tests': [rust('cargo test -p zeron-harness --lib droid::')],
  'engine-check': [rust('cargo check -p zeron-engine --lib')],
  'live-workstreams': [
    rust('cargo test -p zeron-harness --test droid -- --ignored live_missions_v2 live_workstream --test-threads 1', {
      liveEnv: true,
    }),
  ],
  'live-automations': [
    rust('cargo test -p zeron-harness --test droid -- --ignored live_automation --test-threads 1', {
      liveEnv: true,
    }),
  ],
  'droid-build': [bun(['scripts/build.ts'])],
  parity: [parity],
  'parity-identical': [parity],
};

const name = process.argv[2];
const steps = checks[name];
if (!steps) {
  console.error(`unknown gate check: ${name}`);
  process.exit(2);
}
for (const step of steps) {
  const result = spawnSync(step.cmd, step.args, {
    cwd: step.cwd ?? repo,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (result.status !== 0) {
    process.stdout.write(out.slice(-4000));
    console.error(`step failed (${result.status}): ${step.cmd} ${step.args.slice(-1)}`);
    process.exit(1);
  }
  if (name === 'parity-identical') {
    const rows = out.split(/\r?\n/).filter((line) => /^(anthropic|openai|openai-script|chat-completions):/.test(line));
    if (rows.length !== 4 || rows.some((line) => !line.includes(': identical'))) {
      process.stdout.write(rows.join('\n'));
      console.error('parity is not identical on all four rows');
      process.exit(1);
    }
  }
  if (/test result: FAILED|\bpanicked at\b/.test(out)) {
    process.stdout.write(out.slice(-4000));
    process.exit(1);
  }
  if (/running \d+ tests?/.test(out) && /test result: ok\. 0 passed/.test(out) && !/test result: ok\. [1-9]/.test(out)) {
    console.error('no tests ran');
    process.exit(1);
  }
  // Evidence: which tests ran and how each suite ended.
  const ran = out.split(/\r?\n/).filter((line) => /^test \S+ \.\.\. |^test result: /.test(line));
  if (ran.length) console.log(ran.join('\n'));
}
console.log(`GATE ${name} PASSED`);
