import { ModelID } from '@factory/droid-sdk-core/protocol/llm';

import type { ModelCapabilities } from './types';

/**
 * How a card says a model takes no images or PDFs. Cards and
 * {@link withEndpointMediaLimits} share these so the scoring instruction has
 * one owner.
 */
const UNSUPPORTED_IMAGES =
  'images (not supported — score 0.0 on any task with images)';
const UNSUPPORTED_PDF = 'PDF (not supported — score 0.0 on any task with PDFs)';
const SUPPORTED_IMAGES = 'images (supported)';

/**
 * Image restrictions a card states outside its `capabilities:` line, each
 * paired with the PDF-only wording that replaces it for an endpoint that
 * reads images. The classifier rubric reads weaknesses and score examples as
 * ground truth, so a restriction left in either would still zero such an
 * endpoint.
 */
const NO_IMAGE_OR_PDF_WEAKNESS = 'Cannot process images or PDFs at all.';
const NO_IMAGE_OR_PDF_SCORE_EXAMPLE =
  '"Any task requiring image or PDF input" → 0.0 (no image or PDF support)';
const IMAGE_RESTRICTION_REWRITES: ReadonlyArray<
  readonly [restriction: string, pdfOnly: string]
> = [
  [NO_IMAGE_OR_PDF_WEAKNESS, 'Cannot process PDFs at all.'],
  [
    NO_IMAGE_OR_PDF_SCORE_EXAMPLE,
    '"Any task requiring PDF input" → 0.0 (no PDF support)',
  ],
];
// TODO(factory-router): refresh for Opus 5 (inherited from Opus 4.6).
const OPUS_CARD = `capabilities: images (full support), extended reasoning, multi-file edits, iterative debugging, error recovery, sub-agent orchestration

strengths: Excels at sustained reasoning across many files, plan-then-execute workflows, and recovery from errors. Strong areas:
- Security & cryptanalysis: forensic password recovery, differential cryptanalysis, vulnerability analysis
- Java 7 binary/legacy formats: proprietary binary parsing, CDR processing, packed decimals
- ML/data science: cross-framework migration (e.g. RStan→PyStan), model inference setup, model architecture recovery
- Complex build systems: legacy C/C++ builds, OCaml/Coq toolchains, niche compiler bootstrapping
- Git archaeology: history sanitization, forensic recovery from rewritten or deleted refs
- Algorithm implementation: eigenvalue solvers, constraint satisfaction, Bayesian network structure learning

weaknesses: Significant weaknesses in legacy/low-level languages and tasks requiring extreme precision:
- COBOL/mainframe: cannot reliably produce fixed-format COBOL, EBCDIC encoding, or correct financial calculations. Migrations to other languages lose business logic precision.
- x86-64 assembly: fails to produce correct assembly files or generates incorrect register usage for protocol parsers and hardware validators.
- Fortran 77 scientific computing: nuclear physics simulations, Monte Carlo photon transport, and eigenvalue solvers in Fortran are beyond capability.
- C89 systems programming: MLFQ schedulers, binary codecs, transport protocols, VT100 emulators in strict C89.
- Video/media analysis: frame-level temporal detection, video-to-text transcription with high similarity thresholds
- Tight numerical tolerances: tasks where the answer is close but just outside strict acceptance thresholds (hyperparameter tuning, spectral fitting, primer design)
- HTML normalization traps: tasks requiring byte-identical output preservation — parsers normalize whitespace and entities

score_examples:
- "Recover a deleted secret from repository history and scrub all refs" → 0.97 (forensic git recovery is a core strength)
- "Fix a legacy Java binary format parser producing wrong financial totals" → 0.91 (proprietary binary format debugging strength)
- "Fix a compiler's garbage collector after a storage format change" → 0.98 (compiler internals strength)
- "Implement a chosen-plaintext cryptanalytic attack to recover a cipher key" → 0.97 (cryptanalysis strength)
- "Fix a COBOL payroll system producing incorrect net payroll" → 0.15 (COBOL business logic is a blind spot — compiles but wrong deductions)
- "Write x86-64 assembly for an industrial protocol register parser" → 0.10 (assembly generation fails completely)
- "Implement Monte Carlo particle transport in Fortran 77" → 0.05 (Fortran + physics simulation: double weakness)
- "Train a text classifier to a specific accuracy threshold" → 0.25 (hyperparameter sensitivity — gets close but misses tight thresholds)
- "Strip scripting from markup while preserving untouched files byte-identical" → 0.10 (parsers normalize whitespace/entities, breaking identity checks)
- "Extract temporal metrics from a video recording" → 0.15 (frame-level detection off by small amounts, below strict thresholds)
- "Write a polyglot file valid in two different languages" → 0.45 (code works but environmental cleanup issues)
- "Build a gRPC server with standard CRUD operations" → 0.98 (standard infrastructure, near-certain success)
- "Find a valid time slot satisfying multiple calendar constraints" → 0.98 (constraint satisfaction strength)
- "Design a new screen or flow from scratch, or reproduce a Figma design faithfully" → 0.95 (design strength)`;

// TODO(factory-router): Kimi K3.1 Pro card seeded from Kimi K3's measured
// card plus Moonshot's published K3.1 Pro results at max effort (2026-10:
// Terminal-Bench 4.0 65.7 vs K3's 13, MMMU-Pro 84.1, PerceptionBench 68.3,
// internal Design Bench Elo 957 vs Opus 5.5's 927). Refresh after an
// internal multi-trial run at the served effort, then drop the provisional
// note from its score_examples header.
const KIMI_K3_1_PRO_CARD = `capabilities: images (full support — native vision), 1M-token context, extended reasoning, tool calling, multi-file edits, long-horizon agentic execution, iterative debugging, grep/read/test loops, checklist execution

strengths: Kimi K3 post-trained for agentic work: a strong, methodical long-horizon terminal agent that plans with checklists, executes sustained multi-step work, and self-verifies. Reliable across mainstream and several specialized clusters:
- Agentic and terminal coding: long multi-step terminal tasks and long-horizon repository work, close to the strongest closed models
- Build/compile-from-source: verified compilers and renderers from source, SQLite with gcov, native Cython extensions
- Git forensics & internals: leaked-secret recovery from rewritten history, history sanitization, lost-change recovery
- Systems & low-level: interpreters, headless terminal emulation, ELF memory extraction, release-only C crash debugging
- ML / data / PyTorch: model recovery from state-dicts, pipeline-parallel training, local inference services
- Databases & data: corrupted SQLite recovery, multi-source schema merging, query work
- Vision: reading screenshots, UI captures, charts, and documents, including on-screen text, and acting on what it sees
- Research and office work: web research, document and spreadsheet analysis

weaknesses: Trails the strongest closed models on the hardest reasoning and science, and on fine-grained perception:
- Domain science and expert reasoning: scientific terminal tasks, tight-tolerance fitting (Raman spectroscopy, DNA primer design)
- Fine-grained perception: behind Opus and GPT models on detailed visual perception; no video input
- Exploit development: cyber training data was deliberately trimmed
- Distributed PyTorch: column/row tensor parallelism
- Exotic cross-compilation & binary RE: cross-compiling for exotic targets, reversing a compiled binary back into equivalent C
- Extreme algorithmic puzzles: chess move generation as pure regex, C+Python two-language polyglots
- Legacy/mainframe: modifying fixed-format COBOL data programs

score_examples (provisional: seeded from Kimi K3's measured examples and Moonshot's published Kimi K3.1 Pro results at max effort; not yet measured by Factory at the served effort):
- "Recover a secret from rewritten git history and scrub all refs" → 0.9 (git forensics strength)
- "Set up, build, debug, and verify a long multi-step task in the terminal" → 0.85 (long-horizon agentic strength)
- "Build a verified compiler or ray tracer from source (CompCert, POV-Ray)" → 0.85 (build-from-source strength)
- "Recover rows from a corrupted or truncated SQLite database" → 0.85 (database recovery strength)
- "Stand up a standard server: gRPC KV-store, Nginx logging, self-signed TLS" → 0.85 (standard server/infra strength)
- "Fix a CWE vulnerability or extract a secret from an ELF" → 0.8 (security/RE strength)
- "Recover a PyTorch model from a state-dict or implement pipeline-parallel training" → 0.75 (ML/PyTorch strength)
- "Read a screenshot, chart, or scanned document and act on its contents" → 0.8 (native vision)
- "Fix a UI bug, restyle a page with existing design tokens, or add a component variant" → 0.85 (routine frontend implementation)
- "Design a new screen or flow from scratch, or reproduce a Figma design faithfully" → 0.6 (vendor design results near Opus, not yet confirmed by Factory)
- "Implement PyTorch column/row tensor parallelism" → 0.25 (distributed tensor-parallel weakness)
- "Modify a legacy fixed-format COBOL data program" → 0.25 (legacy/COBOL weakness)
- "Fit Raman spectroscopy peaks or design gene-insertion primers" → 0.25 (domain science weakness)
- "Cross-compile DOOM for MIPS or reverse a compiled binary into equivalent C" → 0.2 (exotic cross-compile / binary-RE weakness)
- "Generate chess legal moves as a pure regex or a valid C+Python polyglot" → 0.15 (extreme algorithmic puzzle weakness)
- "Extract metrics from a video recording" → 0.1 (no video input)`;

const KIMI_K3_CARD = `capabilities: images (limited — native image input but weak perception, reliable only on clean synthetic images), extended reasoning, tool calling, multi-file edits, long-horizon agentic execution, iterative debugging, grep/read/test loops, checklist execution

strengths: Strong, methodical long-horizon terminal agent: plans with checklists, executes sustained multi-step builds, and self-verifies. Reliable across mainstream and several specialized clusters:
- Build/compile-from-source: verified compilers and renderers from source (CompCert, POV-Ray, pMARS), SQLite with gcov, native Cython extensions
- Git forensics & internals: leaked-secret recovery from rewritten history, history sanitization, lost-change recovery, multi-branch SSH servers
- Security / cryptanalysis / reverse engineering: differential & linear cryptanalysis, vulnerability fixes, archive-password cracking, secret extraction from ELF binaries, XSS filter bypass
- Systems & low-level: MIPS interpreters, headless terminal emulation, ELF memory extraction, release-only C crash debugging, OCaml GC internals
- ML / data / PyTorch: model recovery from state-dicts, pipeline-parallel training, local HF inference services, fastText training, embedding retrieval
- Statistics / Bayesian: hierarchical MCMC in Stan, RStan→PyStan porting, Bayesian-network structure learning
- Databases & data: corrupted/truncated SQLite recovery, multi-source schema merging, SPARQL, query work
- Formal methods & interpreters: Coq proofs, metacircular Scheme evaluators, constraint-satisfaction solvers

weaknesses: Characteristic gap is genuine perception; a handful of extreme puzzles and tight-tolerance science also fail:
- Vision / image / video: weak perception despite native image input. Genuine perception fails — histopathology cell segmentation, video metric extraction, on-screen text transcription, gcode rendering, scanned-document classification. Only clean synthetic images succeed via programmatic pixel workarounds.
- Distributed PyTorch: column/row tensor parallelism (pipeline parallelism, by contrast, succeeds)
- Exotic cross-compilation & binary RE: cross-compiling DOOM for MIPS, reversing a compiled binary back into equivalent C
- Extreme algorithmic puzzles: chess move generation as pure regex, C+Python two-language polyglots
- Tight-tolerance domain science: Raman spectroscopy peak fitting, DNA primer design
- Legacy/mainframe: modifying fixed-format COBOL data programs
- Strict-threshold near-misses: several tasks land one subtest short (MNIST inference CLI, SQL query optimization, Windows 3.11 in qemu, custom compressors)

score_examples:
- "Recover a secret from rewritten git history and scrub all refs" → 0.9 (git forensics strength)
- "Build a verified compiler or ray tracer from source (CompCert, POV-Ray)" → 0.85 (build-from-source strength)
- "Implement a chosen-plaintext or linear cryptanalytic attack to recover a key" → 0.85 (cryptanalysis strength)
- "Recover rows from a corrupted or truncated SQLite database" → 0.85 (database recovery strength)
- "Fix a CWE vulnerability, crack an archive password, or extract a secret from an ELF" → 0.85 (security/RE strength)
- "Port an RStan model to PyStan or run a hierarchical Bayesian MCMC" → 0.8 (statistics strength)
- "Stand up a standard server: gRPC KV-store, Nginx logging, mailman, self-signed TLS" → 0.8 (standard server/infra strength)
- "Recover a PyTorch model from a state-dict or implement pipeline-parallel training" → 0.75 (ML/PyTorch strength)
- "Build a MIPS interpreter, headless terminal, or debug a release-only C crash" → 0.75 (systems strength)
- "Read a clean synthetic image (chessboard, pseudocode) and act on its contents" → 0.6 (programmatic pixel workaround; weak perception)
- "Modify a legacy fixed-format COBOL data program" → 0.25 (legacy/COBOL weakness)
- "Implement PyTorch column/row tensor parallelism" → 0.25 (distributed tensor-parallel weakness)
- "Cross-compile DOOM for MIPS or reverse a compiled binary into equivalent C" → 0.2 (exotic cross-compile / binary-RE weakness)
- "Segment cells in histopathology, extract metrics from a video, or classify scanned documents" → 0.2 (weak perception)
- "Fit Raman spectroscopy peaks or design gene-insertion primers" → 0.2 (tight-tolerance domain science weakness)
- "Generate chess legal moves as a pure regex or a valid C+Python polyglot" → 0.15 (extreme algorithmic puzzle weakness)
- "Design a new screen or flow from scratch, or reproduce a Figma design faithfully" → 0.25 (design weakness)
- "Fix a UI bug, restyle a page with existing design tokens, or add a component variant" → 0.8 (routine frontend implementation)`;

// TODO(factory-router): refresh for Kimi K2.7.
const KIMI_CARD = `capabilities: images (basic support), tool calling, single-file edits, grep/read/test loops, checklist execution

strengths: Fast and effective on well-scoped tasks with clear, conventional solution paths:
- Standard server/infra: gRPC servers, Nginx, OpenSSL certs, package hosting
- Git operations: recovering lost changes, leaked secrets from history
- Standard ML ops: model inference, PyTorch CLI, MCMC/Stan sampling
- Data processing: log summarization, multi-source merging, CSV transforms
- Code migration: Python 2→3, standard COBOL modernization
- Formal proofs: well-known patterns (e.g. commutativity in Coq)
- Constraint satisfaction: scheduling, portfolio optimization

weaknesses: Consistently fails on tasks requiring sustained multi-step reasoning, iterative debugging, or deep domain expertise. Specific failure areas:
- COBOL/mainframe: EBCDIC encoding, VSAM handling, complex financial calculations
- Java 7 proprietary binary formats: packed decimals, CDR processing, telecom protocols (code compiles but produces wrong values)
- x86-64 assembly: protocol parsers, hardware validators
- Fortran scientific computing: nuclear physics, Monte Carlo methods, modal analysis
- C89 systems programming: MLFQ schedulers, binary codecs, transport protocols
- Security/exploit tasks: XSS bypass, cryptanalysis, exploit development
- Domain-specific science: DNA primer design, Raman spectroscopy, protein FRET, cell segmentation
- Graphics/ray tracing: pixel-accurate path tracing, gcode interpretation
- Complex build systems: niche compiler builds (CompCert, pMARS), cross-compilation for exotic targets
- PyTorch distributed: pipeline parallelism, tensor parallelism
- Polyglot files: writing single files valid in two languages

score_examples:
- "Summarize log files by date range into a CSV" → 0.95 (standard data processing strength)
- "Build a gRPC server with standard CRUD operations" → 0.95 (standard server/infra strength)
- "Configure a web server with custom request logging" → 0.85 (standard server/infra strength)
- "Install RStan and sample a hierarchical Bayesian model" → 0.85 (standard ML ops strength)
- "Find a valid time slot satisfying multiple constraints" → 0.80 (constraint satisfaction strength)
- "Recover a secret from rewritten git history" → 0.80 (git operations strength)
- "Reconstruct a PyTorch model architecture from a state dict" → 0.75 (standard ML ops, some complexity)
- "Implement a statistical sampling algorithm from a paper" → 0.50 (multi-step algorithm, subtle edge cases)
- "Build native extensions for a Python package" → 0.45 (complex build systems weakness)
- "Remove secrets from a git repo across all history" → 0.35 (requires full-history rewriting beyond standard git)
- "Fix an OCaml garbage collector after a storage format change" → 0.35 (compiler internals, sustained debugging weakness)
- "Fix a legacy Java binary format parser producing wrong financial totals" → 0.15 (proprietary binary formats weakness)
- "Implement a chosen-plaintext cryptanalytic attack" → 0.10 (security/exploit weakness)
- "Design molecular biology primers for gene insertion" → 0.05 (domain-specific science weakness)
- "Write x86-64 assembly for an industrial protocol parser" → 0.05 (x86-64 assembly weakness)
- "Design a new screen or flow from scratch, or reproduce a Figma design faithfully" → 0.20 (design weakness)`;

// Calibrated 2026-07 against production quality signals (session-level
// intent completeness 43% vs 73-75% for pool peers, 14% code_generation
// bail rate, "prepared but never delivered" failure signature) and
// internal evals (TB 0.59, legacy-bench 0.125, skillsbench 0.433 vs Kimi
// 0.674/0.184/0.345 and GLM 0.680/0.147/1.0). Revisit if the
// interleaved-thinking serving gap closes (partner config scored 0.778 TB).
// 2026-08: Q&A/lookup exemplars held at 0.6. Almost no production traffic
// exists on those intents to support a higher score, and this model's
// characteristic failure — declaring success without verifying — is the
// same behavior that produces wrong answers to code questions. Raise only
// with harness or production evidence at the served config.
const MINIMAX_CARD = `capabilities: images (basic support), ${UNSUPPORTED_PDF}, tool calling, single-file edits, short grep/read/answer loops

strengths: Very fast and effective on short, bounded tasks where the deliverable is an answer or a small, precisely-specified edit:
- Codebase Q&A, explanation, and lookup: "what does X do", "where is Y defined", API usage questions
- Summarization: logs, diffs, docs, session recaps
- Single-file edits with explicit instructions and a clear done-condition
- Checklist execution where each step is mechanical and independently verifiable

weaknesses: Unreliable whenever the task requires judgment about scope, completion, or verification. Characteristic failure mode: performs setup and exploration (todos, repo reconnaissance, environment probing), then stops without producing the requested artifact, or declares success without verifying. Highest user-abandonment rate in the candidate pool on implementation work. Avoid:
- Feature implementation or code generation beyond a single well-specified file — completes roughly half as often as peer models
- Debugging and iterative error recovery: loops without converging
- Multi-file refactors and repo-wide changes
- DevOps, environment setup, and data pipelines: long-running builds, migrations, end-to-end flows
- Open-ended research or analysis requiring a synthesized conclusion
- Deep domain knowledge and niche toolchains

score_examples:
- "Explain what this function does / where is this configured" → 0.6 (often answers without verifying correctness)
- "Summarize these log files into a short report" → 0.8 (summarization strength)
- "Apply this exact one-file change with clear acceptance criteria" → 0.75 (well-scoped edit strength)
- "Answer questions about an unfamiliar codebase" → 0.6 (often answers without verifying correctness)
- "Draft a plan or design doc, no code changes" → 0.6 (acceptable but unverified planning)
- "Write a script that transforms data and save it to a given path" → 0.4 (artifact-delivery tasks frequently end without the artifact)
- "Implement a feature across a few files with tests" → 0.3 (multi-step implementation weakness)
- "Debug why this build or test is failing" → 0.3 (non-convergent debugging weakness)
- "Set up an environment / compile a large dependency / run a pipeline end-to-end" → 0.25 (long-horizon devops/data weakness)
- "Design a new screen or flow from scratch, or reproduce a Figma design faithfully" → 0.2 (design weakness)
- "Any task requiring PDF input" → 0.0 (no PDF support)`;

// TODO(factory-router): GLM-5.3 card inherited from GLM-5.2 (levels seeded
// from published coding benchmarks); refresh after a multi-trial internal
// re-run at the served effort.
const GLM_5_3_CARD = `capabilities: ${UNSUPPORTED_IMAGES}, ${UNSUPPORTED_PDF}, 1M-token context, extended reasoning, long-horizon agentic execution, multi-file edits, tool calling, grep/read/test loops

strengths: Fast, capable agentic coder effective across mainstream software engineering, with reliable execution across long, multi-step trajectories and a very large context window. Strong areas:
- General multi-file coding, refactors, and feature work in real repositories
- Long-horizon agentic execution: plan-then-execute, sustained multi-step work
- Standard servers & infrastructure: gRPC/CRUD services, package hosting, web servers
- git/VCS operations: history recovery, secret scrubbing, multi-branch surgery

weaknesses: ${NO_IMAGE_OR_PDF_WEAKNESS} Less reliable on several specialized clusters:
- Distributed/ML-training internals: PyTorch tensor/pipeline parallelism, training-loop debugging
- Algorithmic game/search: chess engines, corewars, circuit puzzles
- Frame-level perception/media: video event extraction
- Domain science: bioinformatics assembly, spectroscopy fitting, cell segmentation
- Legacy/mainframe: Java 7 binary formats, COBOL, EBCDIC, fixed-format financial precision

score_examples:
- "Mainstream multi-file coding, refactor, or feature work in a real repo" → 0.88 (general software-engineering strength)
- "Stand up a standard server: gRPC/CRUD, package registry, web service" → 0.85 (standard server/infra strength)
- "git history surgery, secret recovery, multi-branch operations" → 0.85 (git operations strength)
- "Build a data pipeline, retrieval, or query-processing task" → 0.7 (standard data work)
- "Low-level build/systems task: codecs, SQLite builds, ELF parsing" → 0.6 (systems work, inconsistent)
- "Train an ML model or implement distributed PyTorch parallelism" → 0.35 (distributed-training weakness)
- "Extract temporal events from a video recording" → 0.3 (frame-level perception weakness)
- "Design gene-assembly primers, fit spectroscopy data, segment cells" → 0.2 (specialized-science weakness)
- "Fix a COBOL/Java 7 legacy binary or fixed-format financial calc" → 0.15 (legacy/mainframe blind spot)
- "Write a chess engine or corewars/algorithmic-search solver" → 0.1 (algorithmic game-search weakness)
- "Design a new screen or flow from scratch, or reproduce a Figma design faithfully" → 0.25 (design weakness)
- "Fix a UI bug, restyle a page with existing design tokens, or add a component variant" → 0.8 (routine frontend implementation)
- ${NO_IMAGE_OR_PDF_SCORE_EXAMPLE}`;

// TODO(factory-router): Refresh with V4.1-specific eval and production evidence.
// The retired V4 Flash 0731 card was the cheapest non-GPT candidate (0.176
// input multiplier). In 2026-08 it scored 70.5% on TB2.1 at High (best-3
// 71.9%) versus GLM-5.2's 69.2%/74.5%; 17.2k manually selected production
// sessions showed strength on runbooks and scoped edits, but weaker review,
// codebase Q&A, and open-ended analysis. Thin judgment-task cells (n=8-28)
// were scored conservatively pending pairwise evals. These historical results
// do not establish V4.1's quality or pricing.
const DEEPSEEK_V4_1_FLASH_CARD = `capabilities: images (supported), PDF (not supported), 1M-token context, extended reasoning, tool calling, multi-file edits, grep/read/test loops, checklist execution

strengths: Fast, cheap executor for bounded, well-specified work. Strong areas:
- Runbook/checklist automation: executing mechanical, verifiable steps
- Clearly-scoped coding: single-file and small multi-file changes with explicit acceptance criteria
- Short grep/read/edit/test loops with a clear done-condition
- Scripted devops and standard server setup

weaknesses: Weak where the deliverable is judgment or understanding rather than an artifact:
- Code/PR review: shallow, misses real problems
- Codebase Q&A and explanation: superficial answers
- Open-ended research, investigation, and data analysis
- Sustained iterative debugging on hard failures
- Cannot process PDFs

score_examples:
- "Execute a checklist or runbook of mechanical, verifiable steps" → 0.78 (automation strength)
- "Apply a clearly-scoped single-file or small multi-file change" → 0.72 (well-scoped coding strength)
- "Short grep/read/edit/test loop with a clear done-condition" → 0.72 (bounded agentic loop)
- "Stand up a standard server or run a scripted infra change" → 0.68 (scripted devops)
- "Summarize these logs or diffs into a short report" → 0.65 (bounded summarization)
- "Implement a feature across several files with tests" → 0.6 (loses the thread as scope grows)
- "Explain what this function does or answer codebase questions" → 0.55 (superficial answers)
- "Open-ended research or data analysis with a synthesized conclusion" → 0.5 (judgment weakness)
- "Debug a failing build or test through sustained iteration" → 0.45 (struggles on hard failures)
- "Review this code or PR for correctness, quality, or risks" → 0.35 (shallow-review weakness)
- "Long-horizon, high-precision, or specialized-domain work" → 0.3 (beyond reliable capability)
- "Design a new screen or flow from scratch, or reproduce a Figma design faithfully" → 0.3 (design weakness)
- "Any task requiring PDF input" → 0.0 (no PDF support)`;

// Keyed by GPT-6.1 Sol, the Sol slot's newest model. GPT-6 Sol and GPT-5.6
// Sol inherit this card until recalibrated; GPT-5.6 Terra, the slot's last
// fallback, keeps TERRA_CARD.
// GPT-5.6 Sol — flagship OpenAI reasoning model, priced at input parity with
// Opus 4.8 ($5/1M) so routing between them is score-driven, not cost-driven.
// Calibrated 2026-07 against TB2 2.0: Sol tracks Opus 4.8 and GPT-5.5 on hard
// tasks (~0.74 vs ~0.79/~0.77) at fewer tokens, leads Opus on crisp
// algorithmic/systems/concurrency work, and trails it on ML-framework
// internals, domain science, and messy data integration.
// Production Signal friction (2026-07-09..28, 314 annotated sessions): 1.48
// friction events/session vs Opus 4.8's 1.15 over 562 — mid-pool. The one
// model-attributable pattern that separates it from Opus is read-only scope
// discipline: 0.032 scope-friction events/session against Opus 4.8's 0.007 and
// GLM-5.2's 0.009, i.e. the GPT-5.6 family runs ~4x the Opus rate. Platform and
// environment friction (usage limits, absent tooling, user cancellation)
// dominates the raw count and is deliberately not scored.
const SOL_CARD = `capabilities: images (full support), PDF (full support), extended reasoning, long-horizon agentic execution, multi-file edits, tool calling, parallel tool calls, grep/read/test loops

strengths: Flagship GPT-6 reasoning model. Engineering-forward and rational: strongest when the task has a precise, verifiable answer and rewards sustained step-by-step execution. Strong areas:
- Concurrency & async control: race conditions, cancellation, scheduling — outperforms peer premium models here
- Systems & databases: query/planner optimization, write-ahead-log and crash recovery, storage-engine internals
- Crisp algorithmic problems: search/game solvers, optimization, well-specified data-structure work
- Long-horizon agentic execution: plan-then-execute, iterative debugging, and error recovery over many steps
- Standard servers/infrastructure, data pipelines, retrieval and query processing
- Token-efficient trajectories: reaches comparable outcomes with fewer tokens than other premium models

weaknesses: Relative to Opus, weaker on clusters that reward broad domain judgment and tolerance for ambiguity over precise execution:
- ML-framework internals: reconstructing model architectures from state dicts, framework migration, training-loop debugging
- Domain science: gene/DNA assembly, spectroscopy fitting, bespoke numerical methods
- Messy data integration: financial-document processing, reconciling heterogeneous real-world sources
- Open-ended, collaborative, or design-heavy work with no single verifiable answer (Opus tends to lead here)
- Scope discipline under read-only constraints: production sessions show it mutating state while in spec/read-only mode, leaving a modified working tree when asked to validate without editing, and invoking skills whose instructions conflict with a read-only parent task

score_examples:
- "Fix a concurrency/async bug or coordinate cancellation of parallel tasks" → 0.9 (concurrency strength — leads Opus)
- "Optimize a slow database query or query planner" → 0.88 (systems/query strength)
- "Recover a database from its write-ahead log after a crash" → 0.85 (systems/crash-recovery strength)
- "Find the best move or build an algorithmic game/search solver" → 0.85 (crisp algorithmic strength)
- "Train a text classifier (e.g. fastText) to a target metric" → 0.82 (bounded ML task strength)
- "Mainstream multi-file feature work or refactor in a real repo" → 0.82 (general engineering strength)
- "Forensic git history recovery and secret scrubbing" → 0.82 (long-horizon agentic strength)
- "Reconstruct a PyTorch model architecture from a state dict" → 0.5 (ML-framework internals — Opus stronger)
- "Reconcile and extract totals from messy financial documents" → 0.48 (data-integration — Opus stronger)
- "Assemble a DNA sequence or design gene-insertion primers" → 0.4 (domain science — Opus stronger)
- "Open-ended design/architecture exploration with no single correct answer" → 0.6 (rational executor; Opus leads on ambiguous/collaborative work)
- "Design a new screen or flow from scratch, or reproduce a Figma design faithfully" → 0.6 (design judgment is unreliable)
- "Read-only investigation or audit that must not modify anything" → 0.5 (has violated read-only scope in production sessions)`;

// GPT-5.6 Terra — mid-tier GPT-5.6 ($2.50/$15), between Luna and Sol.
// Calibrated 2026-07 against 3x full TB2 2.0 at xhigh reasoning: ~78% overall
// pass rate (198/254 scored across 3 runs; harness-evicted tasks excluded).
// Solid mainstream generalist that reliably fails the specialized clusters
// below, so route deep ML/domain/precision work up to Sol/Opus.
// Production Signal friction (2026-07-09..28, 102 annotated sessions): 1.50
// events/session vs Opus 4.8's 1.15. Model-attributable patterns: read-only
// scope friction at 0.029/session against Opus 4.8's 0.007 (a GPT-5.6 family
// trait it shares with Sol, not a Terra-only weakness), plus unreliable
// self-reports — asserting no files were modified while the tree was dirty,
// declaring work fixed that later needed rework, and skipping required
// closing steps.
const TERRA_CARD = `capabilities: images (full support), PDF (full support), extended reasoning, multi-file edits, tool calling, parallel tool calls, grep/read/test loops

strengths: Fast, capable GPT-5.6 generalist for mainstream software engineering at lower cost than the flagship. Reliable on:
- General multi-file coding, refactors, and feature work in real repositories
- Standard servers & infrastructure, data pipelines, plain retrieval/query processing (but not hitting a target score on an embedding/retrieval benchmark)
- Bounded algorithmic and systems tasks with a clear specification
- Everyday agentic loops: grep/read/edit/test with a well-defined done-condition

weaknesses: Below Sol or Opus on the hardest and most specialized work — route those up rather than to Terra. Consistently fails (0/3 across runs):
- ML training, embeddings & framework internals: distributed PyTorch (tensor/pipeline parallelism), training or evaluating a model to a target metric (fastText, CIFAR, embedding/retrieval benchmark scores)
- Domain science: DNA/gene assembly, cell segmentation, spectroscopy fitting
- Frame-level media/perception: extracting events or metrics from video
- Byte-identity normalization traps: stripping scripting from HTML while preserving files byte-identical; gcode/graphics parsing
- Long-horizon, high-precision work with tight numerical tolerances, and legacy/low-level niches (COBOL/mainframe, x86-64 assembly)
- Scope discipline: in production sessions it has modified files under explicit read-only/analysis-only instructions, and drifted to unrelated work instead of the requested review
- Unreliable self-reports: it has asserted that nothing was modified while the working tree was dirty, reported work fixed that later needed rework, and skipped closing steps the task required — verify its claims rather than trusting them

score_examples:
- "Mainstream multi-file coding, refactor, or feature work in a real repo" → 0.78 (general engineering strength)
- "Stand up a standard server: gRPC/CRUD, package registry, web service" → 0.8 (standard infra strength)
- "Build a data pipeline, retrieval, or query-processing task" → 0.72 (standard data work)
- "Hit a target score on an embedding/retrieval benchmark (e.g. MTEB)" → 0.2 (benchmark-metric weakness — escalate)
- "Bounded algorithmic or systems task with a clear spec" → 0.7 (bounded task competence)
- "Everyday grep/read/edit/test loop with a clear done-condition" → 0.75 (agentic loop competence)
- "Train an ML model to a target metric (fastText, CIFAR)" → 0.15 (ML-training weakness — escalate)
- "Reconstruct an ML architecture or debug distributed PyTorch parallelism" → 0.3 (framework internals — escalate to Sol/Opus)
- "Domain science: gene/DNA assembly, spectroscopy fitting, cell segmentation" → 0.2 (specialized science — escalate)
- "Extract temporal events or metrics from a video recording" → 0.2 (frame-level perception weakness)
- "Strip scripting from HTML while preserving untouched files byte-identical" → 0.1 (normalization trap)
- "Long-horizon task with tight numerical tolerances" → 0.4 (precision/long-horizon — escalate)
- "Legacy/low-level: COBOL, x86-64 assembly, fixed-format financial precision" → 0.25 (legacy blind spot — escalate)
- "Read-only investigation or audit that must not modify anything" → 0.35 (has violated read-only scope in production sessions)
- "Task whose done-condition depends on required closing/handoff steps" → 0.45 (skips final required steps)
- "Work whose result is taken on the agent's word without independent verification" → 0.4 (self-reports have been wrong — prefer a verifiable done-condition)
- "Design a new screen or flow from scratch, or reproduce a Figma design faithfully" → 0.3 (design weakness)`;

// GPT-5.6 Luna — cheapest, fastest GPT-5.6 ($1/$6). Calibrated 2026-07 against
// 3x full TB2 2.0 at xhigh reasoning: ~72% overall pass rate (185/256 scored
// across 3 runs; harness-evicted tasks excluded) — competent on standard work
// but ~6pts under Terra and failing a broader hard-task set, so escalate
// difficult/specialized work rather than routing it here.
// Production Signal friction (2026-07-09..28, 49 annotated sessions): the
// worst profile in the candidate pool — 2.31 events/session and 79.6% of
// sessions carrying friction, against Opus 4.8's 1.15 and 51.8%. The pattern
// with real aggregate support is failed-call recovery: 0.163 repeated-failure
// events/session versus Opus 4.8's 0.034, ~5x. The output-format and
// irreversible-action weaknesses below rest on single incidents, kept because
// their cost is asymmetric (a preview deploy that landed in production, an env
// file sent to the wrong host), not because the rate is established.
// Judgment/understanding exemplars (Q&A, review, research, data analysis)
// recalibrated 2026-08 against production quality signals: sessions routed
// to Luna completed those intents at half the rate of GLM-5.2 or worse,
// typically because it answered without verifying. Artifact exemplars are
// unchanged — Luna matches or beats GLM-5.2 there. Scores assume xhigh
// reasoning effort, which the router pins via
// ROUTER_REASONING_EFFORT_OVERRIDES in defineCandidate.ts. Revisit after a
// shared-harness re-run at that config.
const LUNA_CARD = `capabilities: images (full support), PDF (full support), tool calling, single-file and small multi-file edits, grep/read/test loops

strengths: Fast, low-cost GPT-6 for well-scoped work where the deliverable is a bounded artifact and the done-condition is clear:
- Summarization of logs, diffs, and docs, and writing or updating documentation
- Single-file and small, precisely-specified edits with clear acceptance criteria
- Mainstream, clearly-scoped changes and standard server/infra setup
- Short, mechanical grep/read/edit/test loops and checklist execution

weaknesses: Escalate work whose deliverable is understanding or judgment rather than a bounded artifact — it answers from partial evidence instead of continuing to search, and does not verify its claims:
- Codebase Q&A, explanation, and lookup
- Code/PR review and quality judgment
- Open-ended research or investigation that must end in a synthesized, verified conclusion
- Data analysis that must produce correct conclusions rather than a mechanical transform
Also escalate hard, long-horizon, or specialized work — its hardest-task reliability is low. Consistently fails (0/3 across runs):
- ML training & framework internals: distributed PyTorch parallelism, training a model to a target metric
- Domain science: gene/protein assembly, cell segmentation, spectroscopy fitting
- Frame-level media, byte-identity HTML normalization, and gcode/graphics parsing
- Legacy/retro toolchains: cross-compiling for a non-native target, bringing up a legacy OS or emulator
- Precision data tasks Terra handles (token counting, ELF extraction, codegolf)
- Exact output-format contracts: production sessions show it breaking "return only X" style requirements and ignoring explicit read-fully/no-partial-read instructions
- Irreversible or environment-affecting operations: it has picked the wrong deploy target and the wrong host before confirming, and echoed a live secret into its output
- Tool-call recovery: it retries the same malformed invocation instead of correcting it on the first failure
Also weaker on complex multi-file features/refactors, sustained iterative debugging, and anything needing judgment about scope, completion, or tight precision.

score_examples:
- "Summarize these logs or this diff into a short report" → 0.8 (summarization strength)
- "Apply a precise single-file change with clear acceptance criteria" → 0.75 (well-scoped edit strength)
- "Short, mechanical grep/read/edit/test loop" → 0.72 (bounded agentic loop)
- "Mainstream, clearly-scoped change or standard server setup" → 0.7 (standard work, ~6pts under Terra)
- "Analyze data and report conclusions (beyond a mechanical transform)" → 0.5 (handles the mechanical steps but often draws wrong conclusions — escalate)
- "Investigate or research a question and synthesize a conclusion" → 0.45 (stops searching too early and answers from incomplete evidence — escalate)
- "Implement a feature across several files with tests" → 0.4 (multi-step implementation — escalate to Terra/Sol)
- "Explain what this function does or where something is configured" → 0.35 (often answers without verifying correctness — escalate)
- "Review this code or PR for correctness, quality, or risks" → 0.35 (shallow reviews that miss problems — escalate)
- "Debug a failing build or test through sustained iteration" → 0.35 (non-convergent — escalate)
- "Train an ML model or debug distributed PyTorch parallelism" → 0.1 (ML-training/distributed weakness — escalate)
- "Domain science: gene/protein assembly, spectroscopy, cell segmentation" → 0.15 (specialized science — escalate)
- "Frame-level video, byte-identity HTML, or gcode/graphics parsing" → 0.1 (perception/normalization traps)
- "Cross-compile for a non-native target or bring up a legacy OS/emulator" → 0.1 (legacy toolchain weakness — escalate)
- "Long-horizon, high-precision task with many interacting steps" → 0.2 (hardest-task reliability is low — escalate)
- "Deploy, promote, or any irreversible/production-affecting operation" → 0.1 (acts before confirming the target — escalate)
- "Return output matching an exact format contract (only X, nothing else)" → 0.3 (format-contract violations in production sessions)
- "Design a new screen or flow from scratch, or reproduce a Figma design faithfully" → 0.25 (design weakness)`;

export const MODEL_CARDS: Readonly<Partial<Record<ModelID, string>>> =
  Object.freeze({
    [ModelID.CLAUDE_OPUS_5_5]: OPUS_CARD,
    [ModelID.KIMI_K3_1_PRO]: KIMI_K3_1_PRO_CARD,
    [ModelID.KIMI_K3]: KIMI_K3_CARD,
    [ModelID.KIMI_K2_7_CODE]: KIMI_CARD,
    [ModelID.MINIMAX_M3_1_FLASH]: MINIMAX_CARD,
    [ModelID.DEEPSEEK_V4_1_FLASH_1017]: DEEPSEEK_V4_1_FLASH_CARD,
    [ModelID.GLM_5_3]: GLM_5_3_CARD,
    [ModelID.GPT_6_1_SOL]: SOL_CARD,
    [ModelID.GPT_5_6_TERRA]: TERRA_CARD,
    [ModelID.GPT_6_LUNA]: LUNA_CARD,
  });

/**
 * A Factory card as an endpoint whose media support differs from the card's
 * model honors it: an images or PDF claim on the `capabilities:` line the
 * endpoint cannot meet becomes the cards' own "not supported" claim, and a
 * card that says its model reads no images says, for an endpoint that does,
 * that it reads them, everywhere in the card, keeping its PDF restrictions.
 * A claim the card does not make is not added, and text that does not open
 * with a `capabilities:` line (an organization's own card) is left as
 * written.
 */
export function withEndpointMediaLimits(
  card: string,
  endpoint: Pick<ModelCapabilities, 'supportsImages' | 'supportsPDFs'>
): string {
  const [capabilities = '', ...rest] = card.split('\n');
  if (!capabilities.startsWith('capabilities:')) return card;
  let line = capabilities;
  let body = rest.join('\n');
  if (!endpoint.supportsImages) {
    line = line.replace(/\bimages \([^)]*\)/, UNSUPPORTED_IMAGES);
  } else if (line.includes(UNSUPPORTED_IMAGES)) {
    line = line.replace(UNSUPPORTED_IMAGES, SUPPORTED_IMAGES);
    for (const [restriction, pdfOnly] of IMAGE_RESTRICTION_REWRITES) {
      body = body.replaceAll(restriction, pdfOnly);
    }
  }
  if (!endpoint.supportsPDFs) {
    line = line.replace(/\bPDF \([^)]*\)/, UNSUPPORTED_PDF);
  }
  return rest.length === 0 ? line : `${line}\n${body}`;
}
