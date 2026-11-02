# droid

Factory's Droid CLI 1.0.0, rebuilt from the source recovered from its release
binary, with daemon's changes on top. It builds a `droid.exe` that sends the
same model requests as Factory's own 1.0.0 release (see [Parity](#parity)).

The recovered source comes from `Documents/Reverse Engineer/droid-re`: the
release binary in `runtime/bin/<version>/` and what droid-re extracted from it
in `extracted/<version>/`. Several scripts here read from those two folders.

## Branches

| Branch | Holds |
| --- | --- |
| `droid/upstream` | Factory's files only, one commit per imported release. Never edited by hand. |
| `daemon/droid` | zeron `main`, with `droid/upstream` merged in, the build setup, and daemon's changes. |

A new Droid release is imported on `droid/upstream` and merged into
`daemon/droid`, the same way zeron upstream is merged. Git then shows Factory's
changes and ours apart.

`.gitattributes` stores Factory's files byte for byte (`* -text`), so
imports diff exactly. The files this repo adds (`scripts/`, the manifests,
this README) are marked `text eol=lf`, so git stores them with LF whatever
line endings an editor writes. A new top-level file of ours needs its own
line there.

## Layout

```
droid/
  packages/            Factory's workspaces (@factory/common, droid-core, runtime, ...)
  src/                 the CLI app: agent, exec, tools, services, TUI
  builtin-skills/      skills compiled into the binary
  scripts/             build tooling (below), all ours
  patches/             Factory's changes to npm packages, as patchedDependencies
  package.json         workspaces, exact pins, overrides; rebuilt, not Factory's
  bun.lock, bunfig.toml, tsconfig.json
  reconstructed.json   every file scripts/reconstruct.ts generated
  dist/                build output (gitignored)
```

## Build

Droid 1.0.0 was compiled with Bun 1.4.4, and the build refuses any other
version (`bun upgrade --version 1.4.4`).

```bash
bun install
bun scripts/natives.ts "<droid-re>/extracted/1.0.0"
bun scripts/build.ts
```

`natives.ts` copies the native binaries Droid embeds (ripgrep, keytar, the
Script runtime, agent-browser, bun-pty) out of the extracted release. Run it
again after a fresh `bun install`, since part of it lands in `node_modules`.
`build.ts` writes `dist/droid.exe`.

`bun src/index.ts` runs Droid from source without building.

### How this build differs from Factory's

`scripts/build.ts` uses the build-time values compiled into Factory's 1.0.0
(`FACTORY_RELEASE_DEFINES`), except for three in `HARNESS_DEFINES`:

- **Auto-update off.** Otherwise Factory's updater would replace this build
  with Factory's binary.
- **Airgap on.** Runs against your own model endpoints, with no Factory
  account or backend.
- **Feature-flag overrides allowed.** `FACTORY_FEATURE_FLAGS_OVERRIDES` works,
  as it does in Factory's development builds.

Behaviour changes in Factory's code (commits on `daemon/droid`):

- **Script mode for any model.** Factory runs Script only for models in the
  account's `script_tool_models`, and an explicit mode could only turn it off.
  Here an explicit `toolExecutionMode` wins for any model
  (`src/repl/toolExecutionMode.ts`); the model keeps its own prompt, file-edit
  tools and Script variant. `droid.update_session_settings` accepts
  `toolExecutionMode` (`null` = the model's default) and applies it at the next
  turn boundary, like a model switch; the transition notice says the tool
  setup changed instead of the model. `droid.list_models` reports each model's
  `defaultToolExecutionMode`. Daemon's Droid driver offers this as the "Script
  mode" option in the model picker.
- **Mission workers over exec.** Mission workers run inside the orchestrator's
  process, and Factory's exec protocol could only kill one. Two methods do
  what the TUI's Mission Control session viewer does with a worker:
  `droid.interrupt_worker_session {workerSessionId}` stops its turn and
  `droid.send_worker_message {workerSessionId, text}` sends it a message.
  With `forwardMissionWorkerNotifications: true` on `initialize_session` or
  `load_session`, each worker's own session notifications reach the client
  as `mission_worker_notification {workerSessionId, notification}` from its
  `mission_worker_started` to its `mission_worker_completed`
  (`src/adapters/JsonRpcProtocolAdapter.ts`). Daemon's Mission Control uses
  them for its live worker view.
- **Internet under airgap.** Airgap here keeps Droid off Factory's servers,
  not off the internet. FetchUrl and WebSearch, which Factory runs on its
  backend and airgap hides, run on this machine instead
  (`src/tools/executors/client/local-web/`): WebSearch asks TinyFish's Search
  API when `TINYFISH_API_KEY` is set, then DuckDuckGo's and Bing's HTML pages;
  FetchUrl reads the page itself (Readability, then Turndown to Markdown,
  redirects and private addresses checked hop by hop) and hands script-built
  or blocked pages to TinyFish's Fetch API. Factory's docs read as Markdown.
  The system prompt keeps Factory's docs bullet instead of the airgap "the
  internet is unreachable" bullet, the security reviews get no airgap
  network policy, and plugin marketplaces (git repositories) sync as usual.
  Factory's backend paths for both tools are left in place.
- **Local automations under airgap.** Factory hides automations in airgap
  and its daemon still posted each sync to Factory's host, since its airgap
  veto covered only a customer deployment. Here the automation tools and
  `/automations` stay, the due-run poller dispatches without the backend's
  product gate, and every backend write-back (sync, run reports, visuals,
  verdicts, events, catch-up) is skipped or vetoed
  (`packages/daemon-core/src/automations/`). Local automations are
  schedule-only, as in Factory; remote ones fail on the airgap veto.
- **`droid automation pause|resume|run|delete <id>`** (`src/entrypoints/automation/`),
  for Daemon's Automations page. Pause and resume write `HEARTBEAT.md`;
  the daemon now follows the file both ways (Factory's only took a pause
  from it), keeping only a pause whose own write failed
  (`skeleton-state.ts`). Run leaves `memory/run-requested`, which the
  daemon's poller takes at once (a folder watch brings the check forward)
  and dispatches as a manual run (`run-request.ts`, `poller.ts`). Delete
  removes the folder.
- **Missions 2.0 messages reach an exec-hosted lead.** A `droid exec` that
  owns its process (how Daemon drives Droid) registers its live session as a
  local mission recipient (`src/services/mission-v2/localRecipients.ts`), so
  an agent's SendMessage to its lead is queued there as an ordinary
  `droid.add_user_message` with its sender. Factory delivered it through the
  process's daemon core, which loaded a second copy of the lead from disk:
  the exec client never saw the turn and two hosts wrote one transcript.
  Same fix Factory made for background Task completions
  (`registerLocalSessionTurnHost`).
- **Workstream agents' questions reach an exec client.** A workstream agent's
  AskUser or permission request is left pending in Factory's daemon core for
  the agent's own window. With `forwardMissionWorkerNotifications`, a `droid
  exec` lead now relays its agents' requests to its client (marked
  `agentSessionId`, `agentTitle`) and sends the answers back
  (`relayWorkstreamAgentPrompts` in `src/adapters/JsonRpcProtocolAdapter.ts`);
  without it such an agent waited forever under Daemon.
- **Local Missions 2.0 under airgap.** The flag layer pins `missions_v2_tui`
  on in airgap (`AIRGAP_PINNED_FLAGS`,
  `packages/runtime/feature-flags/src/service.ts`) and mission discovery
  treats cloud session sync as off (`src/services/mission-v2/mode.ts`), so a
  mission's lead and agents run and list on this machine. `missions_v2`
  (shared context spaces, listeners) stays the account's, since it needs
  Factory's Context API.
- **No Factory co-author.** `includeCoAuthoredByDroid` defaults to off, so
  Execute no longer asks for a `Co-authored-by: factory-droid[bot]` trailer;
  the setting turns it back on.
- **agent-browser skill text.** `import-upstream.ts` matched a module that
  embeds one `SKILL.md` to the first SKILL.md in any chunk, which gave
  agent-browser the browse-wiki skill's text; it now matches a skill by the
  `name:` in its front matter.

`parity.ts` strips these differences from both sides before comparing
(`INTENDED_TEXT`, `INTENDED_TOOLS`), so it still reports any other drift.

## Scripts

| Script | Does |
| --- | --- |
| `build.ts` | Compiles `dist/droid.exe`. |
| `natives.ts` | Stages the embedded native binaries from an extracted release. |
| `import-upstream.ts` | Replaces Factory's files with one release's (on `droid/upstream` only). |
| `reconstruct.ts` | Regenerates the modules the sourcemaps don't carry (below). |
| `check-dependencies.ts` | Compares installed npm packages with the release's bundled copies, file by file; writes patches. |
| `parity.ts` | Diffs this build's first model request against Factory's release. |
| `lib/bun-module-graph.ts` | Reads the module graph in a Bun `--compile` Windows executable. |
| `lib/bun-sourcemap.ts` | Reads Bun 1.4's embedded sourcemap format. |
| `lib/resolve-plugin.ts` | Two import styles Factory's toolchain allowed that Bun does not by default. |

## What was rebuilt, and how

A compiled binary keeps the source of every module that still has code after
bundling. Everything else had to be rebuilt from the release.

- **Embedded assets** (skills, SQL migrations, prompt files). `import-upstream.ts`
  reads them from the release binary's module graph. Bun stores text assets
  as Latin-1 or UTF-16 and records which, and they are written back as UTF-8.
- **Package manifests.** `package.json`, the workspace manifests and the
  overrides are written from scratch. Every npm version is matched file by
  file against the copy bundled in the release. Copies that differ under one
  parent package (the three nested zod copies, for example) are pinned with
  nested overrides. Factory's own changes to seven packages (ink,
  ansi-escapes 7.2.0 and 7.3.0, string-width, wrap-ansi, tree-kill,
  sandbox-runtime, fff-bun) are kept as patch files.
- **Generated modules** (`reconstruct.ts`, listed in `reconstructed.json`):
  - re-export modules: folder `index.ts` barrels and forwarding files.
  - 308 enums Bun inlined at every use. Each value is read at its use sites
    through the sourcemap. For 59 members, a few uses could not be read
    cleanly, so the value most uses agree on was taken; the script prints
    these as `majority`.
  - 16 i18n locale JSON files, parsed back out of the bundle.
  - 4 exports that were renamed on re-export, traced through the bundle.
  - 37 placeholders that throw if called. They stand in for code Factory's
    build removed as unreachable, so nothing in this build calls them.
  - One enum member, `UpdateArch.Arm64`, could not be recovered: the x64
    release compiled its only use away.

Run `reconstruct.ts` again after every import. It deletes the files it
generated last time and writes them fresh.

## Importing a new Droid release

1. In droid-re, extract the new release into `extracted/<version>/`.
2. In a checkout of `droid/upstream`:
   ```bash
   bun scripts/import-upstream.ts "<droid-re>/extracted/<version>" "<droid-re>/runtime/bin/<version>/droid.exe" <checkout>/droid
   ```
   Run the script from a `daemon/droid` checkout; `droid/upstream` has no
   scripts. Commit the result as that release.
3. Merge `droid/upstream` into `daemon/droid`, then:
   - set `version` in `package.json` to the new version.
   - if the release was built with a different Bun, change `packageManager` and `engines`.
   - rerun `check-dependencies.ts` and fix pins until only the
     [known differences](#known-dependency-differences) remain.
   - run `natives.ts`, `reconstruct.ts` and `build.ts`.
   - run `parity.ts`.

## Parity

```bash
bun scripts/parity.ts --factory "<droid-re>/runtime/bin/1.0.0/droid.exe" --flags "<droid-re>/runtime/home-airgap/feature-flags-snapshot.json"
```

The script runs `droid exec` in Airgap Mode with Factory's binary and with
ours. Both use identical fresh home and work folders and point at a local
endpoint that records each request and answers with an error. Each run sends
its first request and stops, so no model tokens are spent. It checks four
model rows: Anthropic Messages, OpenAI Responses, OpenAI Responses with
Script mode, and a generic Chat Completions endpoint. It reports any field
where ours differs from Factory's. Fields that also differ between two runs
of Factory's own binary, such as session ids, are ignored.

At `daemon/droid`'s current head, all four requests are identical:

- the system prompt
- tools
- skills
- parameters
- headers

## Known dependency differences

`check-dependencies.ts` compares every npm package bundled in the release, file
by file, with the installed copy. All of them match except the ones listed in
its `KNOWN_DIFFERENCES`, each with its reason. In short:

- **AWS SDK internals** (`@smithy/*`, `@aws-crypto/*`, `tslib`). Only the
  Bedrock provider uses them. Bun resolves the SDK's mix of `@smithy` v2–v4
  copies differently from Factory's hoisted tree.
- **string-width.** Factory patched only the copy ink imports. Bun patches
  every copy of a version, so the other copies are patched here too. The
  patch changes speed, not results.
- **ansi-regex under cli-truncate.** Bun keeps one `string-width@8.1.1` that
  uses the root `strip-ansi` and `ansi-regex` everywhere. Factory gave
  cli-truncate's copy newer ones.
- **supports-color, has-flag.** Not installed here. Only `debug` loads
  supports-color, inside a try/catch, to color its output.

The check exits non-zero on any other difference.

When writing a patch with `--write-patches=<name>@<version>`, the base is the
installed copy. If that copy may already be modified, delete its folder in
`node_modules/.bun/` and run `bun install` first.
