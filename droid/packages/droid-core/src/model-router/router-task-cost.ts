import { ModelID } from '@factory/droid-sdk-core/protocol/llm';

import type { BuiltInModelID } from '@factory/droid-sdk-core/protocol/llm';

/**
 * Router cost weights: each model's cost per task at the reasoning effort the
 * router serves it at, relative to GPT-6.1 Sol at medium (= 1). The
 * registry's `cost.tokenMultiplier` prices one input token and ignores how
 * many tokens a model spends per task and its output and cache prices, so it
 * misorders the pool: GLM-5.3 is cheaper than Sol per input token but costs
 * about 5x Sol per task.
 *
 * Sources, measured 2026-10:
 * - Opus 5.5 and GLM-5.3: Factory's Droid runs on Terminal-Bench 4.0, ratio of
 *   summed cost on tasks also run with Sol at medium (42 and 36 tasks).
 * - GPT-6 Luna, Kimi K3, DeepSeek V4.1 Flash, MiniMax M3, GLM-5.3 Flash:
 *   Artificial Analysis cost per task, geometric mean of the ratio to Sol at
 *   medium over 14-15 benchmarks. Kimi K3, DeepSeek V4.1 Flash and GLM-5.3
 *   Flash use their max-effort figures in place of their served high; MiniMax
 *   M3 has no effort label. GLM-5.3 Flash was added 2026-11 against the same
 *   Sol figures, on Kimi K3's 15 benchmarks less MMMU-Pro, which has no Flash
 *   figure.
 * - MiniMax M3.1 Flash: Artificial Analysis Intelligence Index cost per task
 *   ($0.22 against Sol at medium's $0.21), no effort label.
 * - DeepSeek V4.1 Flash 1017: DeepSeek V4.1 Flash's weight, until 1017 is
 *   measured.
 * - Kimi K3.1 Pro: Artificial Analysis cost per task, geometric mean of the
 *   ratio to Sol at medium over Kimi K3's 15 benchmarks (7.51), added 2026-11
 *   against the same Sol figures; no effort label. Its 10 model-page figures
 *   are from 2026-10-26; its 5 evaluation-page figures were read 2026-11-11.
 *
 * Every Auto Model pool candidate must have its own entry; a unit test
 * enforces this. Other models are priced by `getRouterRelativeTaskCost` in
 * defineCandidate.
 */
export const ROUTER_RELATIVE_TASK_COST: Readonly<
  Partial<Record<BuiltInModelID, number>>
> = Object.freeze({
  [ModelID.GPT_6_1_SOL]: 1,
  [ModelID.GPT_6_LUNA]: 0.18,
  [ModelID.GLM_5_3_FLASH]: 0.72,
  [ModelID.MINIMAX_M3_1_FLASH]: 1.05,
  [ModelID.MINIMAX_M3]: 1.43,
  [ModelID.DEEPSEEK_V4_1_FLASH_1017]: 1.27,
  [ModelID.DEEPSEEK_V4_1_FLASH]: 1.27,
  [ModelID.CLAUDE_OPUS_5_5]: 5.0,
  [ModelID.GLM_5_3]: 5.1,
  [ModelID.KIMI_K3_1_PRO]: 7.5,
  [ModelID.KIMI_K3]: 10.1,
});
