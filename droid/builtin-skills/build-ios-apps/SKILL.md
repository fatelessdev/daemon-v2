---
name: build-ios-apps
description: Build, run, test, and debug iOS apps in the iOS Simulator with the simulator mirrored into the Factory desktop app's embedded browser pane. Use when the user wants to build/run an iOS or SwiftUI app, watch or interact with it live, drive simulator UI (taps, gestures, keyboard), render SwiftUI previews, write or refactor SwiftUI code, audit SwiftUI performance, profile CPU or find memory leaks, design App Intents, or capture visual proof of an iOS flow.
---

# Build iOS Apps (simulator in the desktop browser pane)

Full loop for iOS work in a Factory desktop session: build the app, run it in
the iOS Simulator, mirror the simulator into the desktop app's embedded
browser pane with **baguette**, drive the UI programmatically, and verify with
screenshots and the accessibility tree. Also covers SwiftUI authoring and
refactoring guidelines, preview rendering, performance audits, CPU profiling,
memory-leak analysis, and App Intents design.

baguette is a macOS CLI that controls iOS simulators headlessly via Apple's
SimulatorKit HID path (the same path Xcode uses). No `Simulator.app`, no Xcode
window juggling.

## Prerequisites

Check before doing anything else:

```bash
baguette --version || brew install baguette
xcodebuild -version
jq --version || brew install jq
```

Hard requirements: Apple Silicon Mac, Xcode 26+, macOS 15+. If `baguette`
already works, do NOT reinstall. If Xcode is missing or too old, stop and
tell the user; do not attempt workarounds.

## Step 1: Build and run the app

```bash
# Discover schemes (project or workspace)
xcodebuild -list -json

# Pick a simulator: prefer an already-booted one
baguette list --json          # => {"running":[...], "available":[...]}
# or: xcrun simctl list devices available

# Boot one if nothing is running
baguette boot --udid <UDID>

# Build for the simulator destination
xcodebuild -scheme <Scheme> \
  -destination "platform=iOS Simulator,id=<UDID>" \
  -derivedDataPath build \
  build

# Install and launch
xcrun simctl install <UDID> build/Build/Products/Debug-iphonesimulator/<App>.app
xcrun simctl launch <UDID> <bundle-id>
```

After a code change, rebuild and relaunch. For SwiftUI package previews, use
the preview-host workflow below instead of rebuilding the whole app.

### Build failure troubleshooting

Work through these before escalating to the user:

- **Scheme/destination mismatch**: re-run `xcodebuild -list -json` and confirm
  the scheme is shared. If the project uses a workspace, pass
  `-workspace <X>.xcworkspace`, not `-project`.
- **Wrong app launches or install fails**: confirm the bundle id from the
  built product: `/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier'
<App>.app/Info.plist`.
- **SwiftPM resolution errors**: `xcodebuild -resolvePackageDependencies`
  first; check for pinned versions in `Package.resolved`.
- **CocoaPods projects**: build the `.xcworkspace`; run `pod install` if the
  Pods directory is missing or stale.
- **Signing errors on simulator builds**: simulator builds do not need
  signing; add `CODE_SIGNING_ALLOWED=NO CODE_SIGN_IDENTITY=""` if a project
  misconfiguration forces it.
- **Stale state**: delete the local `-derivedDataPath` you passed and rebuild
  before reaching for `xcodebuild clean`.
- **Read the first error, not the last**: `xcodebuild` output buries the root
  cause; search the log for `error:` from the top. Pipe through
  `xcbeautify`/`xcpretty` only if installed.
- If the failure is a Swift compile error in user code, fix the code (see the
  SwiftUI guidelines below) rather than fighting the build system.

## Step 2: Mirror the simulator into the desktop browser pane

This skill is desktop-only: `FACTORY_DESKTOP_CDP_PORT` and
`AGENT_BROWSER_CDP` are set, so the user can watch the simulator live in the
embedded browser pane.

1. Start the baguette server as a background process if it is not already
   running, then health-check it:

   ```bash
   # Skip the start if the server is already healthy
   if ! curl -sf http://localhost:8421/simulators >/dev/null; then
     baguette serve >/tmp/baguette-serve.log 2>&1 &
     sleep 0.5
     curl -sf http://localhost:8421/simulators >/dev/null || echo "baguette serve failed; check /tmp/baguette-serve.log"
   fi
   ```

   `baguette serve` blocks in the foreground, so it must be backgrounded
   (`&` above, or a fireAndForget/background process) or it will stall the
   rest of the flow.

2. Open the per-device focus page in the embedded pane:

   ```bash
   agent-browser --cdp "$AGENT_BROWSER_CDP" open "http://localhost:8421/simulators/<UDID>"
   ```

3. Verify a real frame is rendering before reporting success — a loaded page
   alone is not proof the stream is healthy. Capture proof with
   `baguette screenshot` (below) or an agent-browser screenshot showing the
   simulator frame.

Embedded-pane rules (same as agent-browser desktop CDP):

- Do NOT run `agent-browser close` — the pane is owned by the desktop app.
- Do NOT use `agent-browser reload` with CDP; re-open the same URL instead.
- Do NOT construct `ws://.../devtools/browser/...` URLs manually.

## Step 3: Drive the simulator

### The coordinate footgun (read this first)

All `x` / `y` / `startX` / `endX` values are in **device points**, in the
same units as the `width` / `height` you pass alongside. Not normalized 0-1,
not raw pixels. Resolve the screen size once per device and reuse it:

```bash
# The AX tree reports every frame in device points; the largest frame is the
# full screen, which gives the width/height to pass to every gesture.
read W H < <(baguette describe-ui --udid <UDID> \
  | jq -r '[.. | .frame? | select(.)] | max_by(.width * .height) | "\(.width) \(.height)"')
```

### Gestures and input

```bash
# One-shot gestures (fine for a handful of interactions)
baguette tap   --udid <UDID> --x 219 --y 478 --width "$W" --height "$H"
baguette swipe --udid <UDID> --startX 219 --startY 760 --endX 219 --endY 190 \
  --width "$W" --height "$H"

# Hardware buttons: home, lock, power, volume-up, volume-down, action,
# app-switcher, swipe-to-home, ...
baguette press --udid <UDID> --button home

# Keyboard (US-ASCII only)
baguette type --udid <UDID> --text "hello"
baguette key --udid <UDID> --code KeyA --modifiers shift,command

# Rotation
baguette orientation --udid <UDID> landscape-left
```

For long sequences (drags, multi-finger choreography, demo playback), use the
streaming pipe instead of one process per gesture:

```bash
( echo '{"type":"tap","x":219,"y":478,"width":438,"height":954,"duration":0.05}'
  echo '{"type":"swipe","startX":219,"startY":760,"endX":219,"endY":190,"width":438,"height":954,"duration":0.3}'
) | baguette input --udid <UDID>
```

### Finding what to tap: the accessibility tree

```bash
baguette describe-ui --udid <UDID>                # full AX tree as JSON
baguette describe-ui --udid <UDID> --x 100 --y 200  # hit-test one point
```

Each node has `role`, `label`, `value`, `identifier`, and `frame` in device
points, so `frame.x + frame.width/2`, `frame.y + frame.height/2` feed
straight back into `baguette tap`. Prefer this over guessing coordinates
from screenshots.

### Logs

```bash
baguette logs --udid <UDID> --bundle-id <bundle-id> --level debug
```

Streams the simulator's unified log to stdout; Ctrl-C tears down cleanly.

## Step 4: Verify and capture proof

```bash
baguette screenshot --udid <UDID> --output /tmp/frame.jpg
```

Then `Read /tmp/frame.jpg` to inspect the pixels and confirm they match
intent. Quirk: SimulatorKit only emits a frame when something on screen
changes, so an idle simulator can time out (`Failure.timeout`). Nudge it
first:

```bash
baguette tap --udid <UDID> --x 1 --y 1 --width "$W" --height "$H"
sleep 0.2
baguette screenshot --udid <UDID> --output /tmp/frame.jpg
```

For user-facing proof, also capture the desktop browser pane showing the
simulator frame.

## SwiftUI previews in the simulator (preview-host workflow)

When the user wants to see a SwiftUI `#Preview` / `PreviewProvider` outside
Xcode Canvas, or iterate on a single view without launching the whole app,
generate a disposable preview host instead of building the full app:

1. Confirm the previews live in an importable Swift package target (check
   `Package.swift`). Do NOT edit the user's `.xcodeproj`, `.xcworkspace`,
   `Package.swift`, schemes, or build settings to force preview support.
2. Generate a minimal host app OUTSIDE the user's source tree (e.g. under
   `$TMPDIR/preview-host`): an SPM-backed iOS app target whose `ContentView`
   imports the package and renders the requested views with in-app paging
   between preview variants. Use `@testable import` only if the previewed
   symbols are internal.
3. Build the host for the simulator destination, install, launch, and mirror
   it in the desktop browser pane like any other app.
4. Iterate: on each source edit to the package, rebuild the host and
   reinstall + relaunch (`xcrun simctl terminate` then `launch`). A tiny host
   over a small package rebuilds in seconds, so the loop stays fast even
   though there is no dylib hot-swap on this path.
5. Verify each iteration with `baguette screenshot`; report the changed frame
   after each edit, not just the build success.
6. Delete the generated host directory during cleanup.

If the previews depend on app-internal singletons or storyboard resources
that cannot be imported from a package, fall back to building the full app
and navigating to the screen with baguette gestures.

## SwiftUI authoring guidelines

Apply these whenever writing or modifying SwiftUI code in this loop. Prefer
the newest SwiftUI API that fits the deployment target, and state the
minimum OS whenever a pattern depends on it. Preserve existing local
conventions when editing legacy files.

### State ownership

Choose the ownership location first, then the narrowest wrapper:

| Scenario                               | Pattern                                            |
| -------------------------------------- | -------------------------------------------------- |
| Local UI state owned by one view       | `@State`                                           |
| Child mutates parent-owned value state | `@Binding`                                         |
| Root-owned reference model, iOS 17+    | `@State` with an `@Observable` type                |
| Injected `@Observable` model, iOS 17+  | Plain stored property                              |
| Shared app service / configuration     | `@Environment`                                     |
| Reference model, iOS 16 and earlier    | `@StateObject` at root, `@ObservedObject` injected |

Do not introduce a reference model when plain value state is enough, and do
not introduce a view model just to mirror local view state or wrap
environment dependencies. Default to MV, not MVVM: views are lightweight
state expressions; business logic lives in services and domain models.

### Navigation, sheets, async

- Own navigation with `NavigationStack` + an enum-based route path; per-tab
  history lives with the tab.
- Prefer `.sheet(item:)` over `.sheet(isPresented:)` when state represents a
  selected model. Avoid `if let` inside a sheet body. Sheets own their
  actions and call `dismiss()` internally rather than forwarding
  `onCancel`/`onConfirm` closures.
- Never use multiple boolean flags for mutually exclusive sheets, alerts, or
  destinations — one enum.
- Load with `.task` / `.task(id:)` and explicit loading/error states; rely on
  task cancellation for restarts and debouncing. No service calls directly in
  `body`.

### View structure and refactoring

When splitting large views or cleaning up structure:

- Member ordering top to bottom: environment, `let` properties, `@State` and
  stored properties, computed non-view vars, `init`, `body`, computed view
  builders, helper/async functions.
- Extract dedicated `View` types for non-trivial sections instead of building
  a screen out of computed `some View` helpers. Pass small explicit inputs
  (data, bindings, callbacks), not the whole parent state. Split any view
  file that exceeds ~300 lines.
- Keep a stable view tree: avoid `if/else` swapping entire root branches
  (identity churn, broad invalidation); push conditions into sections and
  modifiers (`overlay`, `opacity`, `disabled`, `toolbar`).
- Move non-trivial button actions and side effects out of `body` into small
  private methods; `body` should read as data flow plus layout.
- If a view model already exists, make it non-optional `@State` initialized
  in `init` from injected dependencies; do not add new ones without a clear
  need. Avoid `AnyView` workarounds and `bootstrapIfNeeded`-style deferred
  setup.

### Performance code smells

When diagnosing slow rendering, janky scrolling, or excessive updates, review
code first and check for:

- Invalidation storms from broad observation or environment reads: narrow the
  state each view actually reads.
- Unstable identity in `ForEach`/lists (index-based or recomputed IDs):
  stabilize IDs.
- Heavy derived work inside `body`: move to precomputed model state or
  memoized helpers. Do not abuse `@State` as a cache for arbitrary
  computation.
- Layout thrash from deep hierarchies, `GeometryReader`, or preference-key
  chains.
- Full-size image decode on the main thread: downsample before rendering.
- Animations or transitions applied too broadly.

Use `equatable()` only when equality is cheaper than recomputing the subtree.
Prioritize by impact, distinguish code-level suspicion from trace-backed
evidence, and when code review is inconclusive, capture an ETTrace profile
(below) instead of guessing. Report before/after metrics when you change
something.

### Liquid Glass (iOS 26+)

When adopting or reviewing iOS 26 Liquid Glass UI:

- Prefer native APIs (`.glassEffect(...)`, `GlassEffectContainer`,
  `.buttonStyle(.glass)` / `.glassProminent`) over custom blurs.
- Apply `.glassEffect` AFTER layout/appearance modifiers; wrap groups of
  glass elements in one `GlassEffectContainer`; use `.interactive()` only on
  tappable/focusable elements; use `glassEffectID` + `@Namespace` for
  morphing transitions.
- Always gate with `#available(iOS 26, *)` and provide a material-based
  fallback (e.g. `.background(.ultraThinMaterial, in: ...)`).
- Keep shapes, tinting, and spacing consistent across related elements.

## App Intents and App Shortcuts

When exposing app actions to Shortcuts, Siri, Spotlight, widgets, or
controls:

- Start from the 1-3 highest-value verbs (compose, open, find, continue),
  not from screens. Do not mirror the navigation tree or the persistence
  model.
- Add `AppEntity` types only for objects the system must understand; keep
  them narrower than the persistence model; use `AppEnum` for fixed choices
  before reaching for an entity; add `EntityQuery` only where disambiguation
  or suggestions genuinely help.
- Decide per action whether it completes inline or uses `openAppWhenRun` to
  land in a specific workflow; route open-style intents through one
  predictable handoff point in the root scene, never scattered side effects.
- Make the first set discoverable via `AppShortcutsProvider` with direct,
  task-oriented phrases.
- Keep intent types thin — business logic stays in services. Prefer a
  dedicated intents target/module.
- Validate: build the intents target, run one intent, and confirm the app
  routes to the expected place (drive it with baguette and screenshot the
  result).

## Runtime diagnostics

### CPU and launch profiling (ETTrace)

For "why is this slow" questions that code review cannot answer, capture a
symbolicated ETTrace profile from the simulator app:

1. `brew install emergetools/homebrew-tap/ettrace` (host runner). The app
   must also temporarily link a simulator-slice `ETTrace.xcframework` into
   the app target itself (not tests). Keep this wiring clearly temporary and
   remove it when done. Confirm launch logs print `Starting ETTrace`.
2. Symbolication gate: before capturing, collect UUID-matched dSYMs for the
   app executable and app-owned dynamic frameworks (build with dSYM
   generation; verify with `dwarfdump --uuid`). Do NOT draw conclusions from
   an unsymbolicated flamegraph — first-party "have library but no symbol"
   lines mean the trace failed.
3. Capture exactly ONE focused flow per trace: `ettrace --simulator --dsyms
<dsym-dir>` for runtime flows, add `--launch` only when measuring startup.
   Avoid broad "use the app for a while" captures.
4. Preserve the processed `output_*.json` immediately (the next run
   overwrites it); analyze only the processed flamegraph JSON.
5. Report: exact flow, device/runtime, top inclusive first-party stacks with
   sample weights, symbol completeness, and caveats (first-run setup,
   simulator-only cost, low sample count). Give before/after deltas only for
   identical flows with comparable setup.

### Memory leaks (memgraphs)

To prove leaks or retain cycles in a simulator app (simulator apps are host
processes, so macOS `leaks` works directly):

1. Build, launch, and drive the exact flow that should release objects, then
   return to a quiescent screen.
2. Find the pid (`pgrep -x <ExecutableName>`, scoped to the booted sim if
   several run) and capture: `leaks <pid> --outputGraph=/tmp/app.memgraph`.
3. Analyze: `leaks /tmp/app.memgraph` for the leak list,
   `leaks /tmp/app.memgraph --traceTree <addr>` for the ownership path that
   keeps an object alive, and `--groupByType` for unreachable/self-retained
   cycles where traceTree finds no root.
4. Root-cause rules: identify the first app-owned leaked type; determine its
   intended lifetime (process, session, view, request); prefer deleting the
   retaining edge over adding cleanup code; treat lazy allocation as scope
   reduction, not a leak fix.
5. Prove it: recapture the same flow after the patch and show the specific
   type or ownership path disappeared. A smaller total leak count alone is
   not proof. If the memgraph shows only framework/runtime noise, say so and
   propose a narrower capture instead of inventing an app leak.

## Known limitations

- Non-ASCII text (IME, accents, emoji) is not on the HID `type` path; use
  `xcrun simctl io <UDID> text "..."` for those strings.
- `button: "siri"` is refused (crashes backboardd); do not propose it.
- F-keys, Page Up/Down, Home/End are not in the supported key-code set.
- Code changes require rebuild + relaunch; there is no dylib hot-swap. Use
  the preview-host workflow to keep the loop fast for SwiftUI package views.

## Cleanup

When the task is done, kill the background `baguette serve` process you
started (leave it running if it was already up before the task). Leave the
desktop browser pane alone — never `agent-browser close` it. Remove any
generated preview-host directory and any temporary ETTrace wiring in the app
target. Shut down simulators only if you booted them and the user does not
need them anymore:

```bash
baguette shutdown --udid <UDID>
```
