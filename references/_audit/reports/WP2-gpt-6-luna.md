## WP2 State, persistence and performance architecture — GPT-6

### Findings

#### F1. Process memory pressure can freeze idle agent sessions
- **Donor:** diri · **Kind:** architecture · **Verdict:** zeron-lacks
- **Donor does:** A background governor samples session process trees and applies memory policies to sessions that are idle and unattended. Defaults include a 16 GiB per-session threshold, a global budget of 90% of physical memory, and a 30-minute minimum idle period; when over budget, it freezes eligible sessions oldest-first. Evidence: `diri/diri/crates/diri-engine/src/governor.rs:1-10,46-70,186-222,391-405`.
- **Zeron does:** The document host limits resident documents by count and estimated bytes, evicting least-recently-touched unpinned documents and flushing before eviction. That bounds Zeron’s document residency, but I found no matching governor for agent process trees: searched `governor` and `physical_memory` in `zeron/crates/engine/src`. Evidence: `zeron/crates/engine/src/doc_host.rs:55-79,2994-3042`.
- **Value for an agent desktop app:** high — it can reclaim memory held by unattended agent processes, not just the app’s own cached state.
- **Windows:** yes — the governor calls the platform process API, and Diri has a Windows implementation. Evidence: `diri/diri/crates/diri-engine/src/governor.rs:680-689`; `diri/diri/crates/diri-platform/src/process.rs:1-6,84`.
- **New since the old audit:** unverified — I did not compare this mechanism against the older audit.

#### F2. Event delivery has explicit count and byte bounds with gap reporting
- **Donor:** diri · **Kind:** architecture · **Verdict:** zeron-weaker
- **Donor does:** Diri’s event bus bounds both its replay ring and each subscriber queue by event count and bytes. Defaults are 4,096 events and 8 MiB for the ring; subscriber capacity defaults to twice the ring, with a byte bound derived from the ring budget. On overflow, it evicts the oldest queued event and records a gap so consumers can detect missed state and resync. Evidence: `diri/diri/crates/diri-engine/src/events.rs:98-101,124-146,169-190,233-263,342-346,397-420`.
- **Zeron does:** Zeron’s UI has change and presence watchers, and its document host manages synced documents and update queues. I found no comparable general event replay ring with subscriber byte budgets and explicit gap markers; searched `ring_capacity` and `subscriber_byte_capacity` in `zeron/crates/engine` and `zeron/crates/ui/src/state.rs`. Evidence: `zeron/crates/ui/src/state.rs:3271-3336,3405-3472`; `zeron/crates/engine/src/doc_host.rs:573-602`.
- **Value for an agent desktop app:** medium — the limits prevent a slow consumer from accumulating unbounded event payloads and make missed updates visible.
- **Windows:** yes — the event queue is Rust engine code; Diri also has Windows platform support. Evidence: `diri/diri/crates/diri-engine/src/events.rs:16-18`; `diri/diri/crates/diri-platform/src/process.rs:1-6`.
- **New since the old audit:** unverified.

#### F3. Background query results are protected by generations and keyed single-flight state
- **Donor:** waku, diri · **Kind:** behavior · **Verdict:** zeron-weaker
- **Donor does:** Waku’s `QueryCache` returns a single fetch token on a miss, reports subsequent reads as pending, and rejects a result if invalidation or a newer request superseded its generation. Failed work can be abandoned so later reads retry. Ready values use least-recently-used eviction; in-flight entries are retained, so the cache can temporarily exceed its configured capacity while requests remain pending. Diri also tags workspace requests with generations and checks that a response is still current before applying it. Evidence: `waku/src/query.rs:39-48,78-96,104-124,144-181,190-201`; `diri/diri/crates/diri-app/src/store/mod.rs:157-163,4141-4168`.
- **Zeron does:** Zeron has cancellation for scoped watches and a transcript revisit cache capped at 12 entries and 64 MiB. That cache is useful for revisiting chats, but I found no equivalent general keyed single-flight query cache with generation-checked fulfillment; searched `QueryCache` and `generation` in `zeron/crates/ui/src/state.rs` and `zeron/crates/engine/src`. Evidence: `zeron/crates/ui/src/state.rs:45-46,826,2747-2812,3271-3336`.
- **Value for an agent desktop app:** high — stale filesystem or daemon results cannot overwrite newer selections, and repeated reads avoid duplicate background work.
- **Windows:** yes — Waku has Windows target dependencies and platform code. Evidence: `waku/Cargo.toml:156-181`; `waku/src/platform.rs:112-132`.
- **New since the old audit:** unverified.

#### F4. The live performance overlay observes on-demand frames without creating a continuous frame loop
- **Donor:** diri · **Kind:** feature · **Verdict:** zeron-weaker
- **Donor does:** Diri’s developer overlay consumes existing frame-probe telemetry instead of requesting every frame. It reports recent frame cost, percentiles, dropped frames, rendered and reused views, and an idle state; it excludes the repaint that the overlay itself schedules to show “idle.” Its documented performance work also includes release measurements and budgeted interaction checks. Evidence: `diri/diri/crates/diri-app/src/perf_overlay.rs:7-15,32-54,254-308,611-613,763-800`; `diri/diri/PERF.md:268-282,1117-1119`.
- **Zeron does:** Zeron has offline performance reports and reproducible replay and composer measurements, but I found no live frame-cost overlay in `zeron/crates/ui/src`; searched `frame meter` and `record_frame`. Evidence: `zeron/docs/performance-macos.md:9-35,113-151`; `zeron/docs/performance-composer.md:17-70`.
- **Value for an agent desktop app:** medium — the overlay helps locate frame regressions during ordinary interactive use, while Zeron’s existing reports support deeper offline diagnosis.
- **Windows:** yes — the overlay is app-level GPUI instrumentation, and Diri’s platform crate includes Windows implementations. Evidence: `diri/diri/crates/diri-app/src/perf_overlay.rs:254-308`; `diri/diri/crates/diri-platform/src/process.rs:1-6`.
- **New since the old audit:** unverified.

#### F5. Persistence and crash recovery use different durable models, with strong protections on both sides
- **Donor:** waku, diri · **Kind:** architecture · **Verdict:** different
- **Donor does:** Waku stores session state in SQLite, enables WAL, and applies each named migration in its own transaction. It loads session-list columns at startup and hydrates message details when a session is selected; clean, persisted, unpinned transcripts can later be released and rehydrated. Binary images are externalized into blob files, and sweeping checks database references so unloaded sessions’ blobs are retained. Evidence: `waku/crates/waku-core/src/persistence.rs:323-334,631-635,657-662,832-871,1000-1006,1145-1148,1220-1226`; `waku/crates/waku-core/src/blob_store.rs:92-106,129-162`.
- **Zeron does:** Zeron uses per-chat documents and update persistence, with a JSONL run journal that identifies incomplete runs and handles torn tails on the next append. Its document host flushes before eviction and on shutdown; its UI also keeps a bounded transcript revisit cache. This gives Zeron durable synced documents and bounded residency, while Waku’s SQL schema and per-session hydration are a different storage and loading tradeoff. Evidence: `zeron/crates/engine/src/run_journal.rs:3-7,40,100-141,179-180`; `zeron/crates/engine/src/doc_host.rs:1106-1109,2994-3042,5959`; `zeron/crates/ui/src/state.rs:45-46,2812-2823`.
- **Value for an agent desktop app:** high — both designs support recovery and memory control; the choice depends on whether local relational persistence or synced document state is the priority.
- **Windows:** yes — Waku includes Windows targets; Zeron’s persistence is Rust code in the engine. Evidence: `waku/Cargo.toml:156-181`; `zeron/crates/engine/src/run_journal.rs:100-141`.
- **New since the old audit:** unverified.

#### F6. Live terminal attachment residency is capped at the selected session
- **Donor:** diri · **Kind:** behavior · **Verdict:** different
- **Donor does:** Diri’s terminal residency set defaults to one live attachment. Selecting another session touches it in the MRU list and returns the evicted session so the caller can detach its live attachment; the stated purpose is to keep background channels and grid buffers from growing with navigation history. Evidence: `diri/diri/crates/diri-app/src/store/residency.rs:7-9,19-45`; `diri/diri/crates/diri-app/src/store/mod.rs:3416-3419`.
- **Zeron does:** Zeron caps warm documents by count and estimated bytes, but pins watched documents against eviction and preserves up to 12 revisited transcripts within a 64 MiB cache budget. This retains more state for quick returns, while Diri applies a stricter cap to live terminal attachments. Evidence: `zeron/crates/engine/src/doc_host.rs:55-79,2994-3004`; `zeron/crates/ui/src/state.rs:45-46,826,2812-2823`.
- **Value for an agent desktop app:** medium — the stricter attachment cap reduces resident terminal buffers; Zeron’s larger revisit cache favors navigation speed.
- **Windows:** yes — Diri’s app state is Rust and its platform crate supports Windows. Evidence: `diri/diri/crates/diri-app/src/store/residency.rs:1-4`; `diri/diri/crates/diri-platform/src/process.rs:1-6`.
- **New since the old audit:** unverified.

### Checked, zeron equal or better

| Donor behavior | Zeron counterpart (`path:line`) | Note |
| --- | --- | --- |
| Bounded transcript revisit cache | `zeron/crates/ui/src/state.rs:45-46,2770-2823` | Zeron bounds by both entry count and bytes, and removes deleted-chat entries. |
| Lazy transcript/history opening | `zeron/crates/ui/src/state.rs:1620-1646,3302-3336`; `zeron/crates/engine/src/transcript_history.rs:159-172` | Opening-tail data is provisional; it does not replace or enter the complete-history cache. |
| Durable run recovery and torn-write handling | `zeron/crates/engine/src/run_journal.rs:3-7,40,100-141,179-180` | Incomplete runs are discoverable at startup; a torn JSONL tail is repaired before a later append. |
| Flush durable document state during eviction and shutdown | `zeron/crates/engine/src/doc_host.rs:1106-1109,2994-3042` | Eviction performs a final flush; shutdown calls `flush_all`. |
| Frame-path discipline | `waku/AGENTS.md:23-45`; `zeron/docs/performance-macos.md:21-35` | Waku documents “memory before frame” and moving filesystem work to background executors. Zeron documents parked clean-window callbacks and bounded rendering resources. |
| Reproducible performance measurements | `diri/diri/PERF.md:268-282`; `zeron/docs/performance-macos.md:113-151`; `zeron/docs/performance-composer.md:17-70` | Both have repeatable performance procedures and recorded measurements; Diri additionally exposes an in-app overlay. |

### Coverage

| Starting module | Read: full / partial / not | Note |
| --- | --- | --- |
| `waku/src/query.rs` | full | Cache states, generation checks, invalidation, eviction, and unit cases inspected. |
| `waku/src/app/drafts.rs` | partial | Draft debounce and background save path inspected. |
| `waku/src/app/sessions.rs` | partial | Session hydration, invalidation, transcript cache bound, and residency-related paths inspected. |
| `waku/src/daemon.rs` | partial | Startup and configured daemon path inspected. |
| `waku/src/platform.rs` | partial | Windows and background platform branches inspected. |
| `waku/crates/waku-core` | partial | SQLite persistence, lazy hydration, transcript release, and blob-store path inspected. |
| `waku/crates/waku-daemon` | partial | Daemon startup references inspected. |
| `waku/crates/waku-protocol` | partial | Persistence and blob protocol modules located; relevant core persistence behavior traced. |
| `waku/db` | partial | Migration files and schema entry inspected. |
| `waku/AGENTS.md` | partial | Frame-path rules inspected. |
| `diri/diri/crates/diri-app/src/store/` | partial | Residency and async generation/effect paths inspected. |
| `diri/diri/crates/diri-app/src/perf_overlay.rs` | partial | Overlay sampling, idle behavior, and readouts inspected. |
| `diri/diri/PERF.md` | partial | Benchmark and budget evidence sampled. |
| `diri/diri/PERF-AUDIT.md` | partial | Audit notes searched for frame-path and performance context. |
| `diri/diri/crates/diri-engine/src/governor.rs` | partial | Governor policy and memory thresholds inspected. |
| `diri/diri/crates/diri-engine/src/registry.rs` | partial | Recovery and background persistence paths located. |
| `diri/diri/crates/diri-engine/src/migrate.rs` | partial | Recovery-snapshot migration paths searched. |
| `diri/diri/crates/diri-engine/src/log.rs` | partial | In-memory and disk log bounds inspected. |
| `diri/diri/crates/diri-engine/src/events.rs` | partial | Queue capacities, overflow, and gap handling inspected. |
| `diri/diri/crates/diri-proto` | partial | Protocol tree searched for recovery and bounded-frame mechanisms. |
| `zeron/crates/engine/src/doc_host.rs` | partial | Document cache, flush, eviction, recovery, and migration paths searched. |
| `zeron/crates/engine/src/chat_persistence.rs` | partial | Generation-based coalesced persistence path located. |
| `zeron/crates/engine/src/transcript_history.rs` | partial | Transcript observer and history snapshot path inspected. |
| `zeron/crates/engine/src/run_journal.rs` | partial | Append, torn-tail, and crash-recovery paths inspected. |
| `zeron/crates/engine/src/home_index.rs` | partial | Index entry bounds and batch flushing inspected. |
| `zeron/crates/engine/src/uploads.rs` | partial | Upload byte limits and durable file-write path inspected. |
| `zeron/crates/doc` | partial | Document cache constants and registry behavior searched. |
| `zeron/crates/sync` | partial | Sync budget and queue-related paths searched. |
| `zeron/crates/ui/src/state.rs` | partial | Transcript cache, provisional history updates, and watcher cancellation inspected. |