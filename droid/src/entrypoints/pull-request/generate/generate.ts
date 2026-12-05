import { logWarn } from '@factory/logging';
import { getErrorKind } from '@factory/utils/errors/errorCode';
import { isRecord } from '@factory/utils/json';

import {
  buildUpdatePack,
  Carry,
} from '@/entrypoints/pull-request/generate/carry';
import { CoverageUniverse } from '@/entrypoints/pull-request/generate/claims';
import {
  applyInsightIssues,
  applyLabelRenames,
  applyOverview,
  compilePlan,
  flaggedLabels,
  hasOverviewPoints,
} from '@/entrypoints/pull-request/generate/compile';
import {
  FOLLOW_UP_CALL_MIN_REMAINING_MS,
  GENERATION_REASONING_EFFORT,
  MAX_INSIGHT_FIX_ROUNDS,
  MEDIUM_EFFORT_MAX_PACK_CHARS,
  NEW_GENERATION_REASONING_EFFORT,
} from '@/entrypoints/pull-request/generate/constants';
import { ManifestGenerateFallbackCode } from '@/entrypoints/pull-request/generate/enums';
import { ModelUnavailableError } from '@/entrypoints/pull-request/generate/errors';
import { RevisionFiles } from '@/entrypoints/pull-request/generate/files';
import { extractJson } from '@/entrypoints/pull-request/generate/model';
import { buildNewPack } from '@/entrypoints/pull-request/generate/pack';
import {
  finishPrompt,
  productChangeCheckPrompt,
  repairPrompt,
  systemPrompt,
  updateReviewPrompt,
  writePrompt,
} from '@/entrypoints/pull-request/generate/prompts';
import {
  mergeReview,
  reviewUpdate,
} from '@/entrypoints/pull-request/generate/review';
import type {
  CompileNotes,
  GenerationRequest,
  GenerationResult,
  GenerationSummary,
  JsonObject,
  ModelPack,
  ModelSession,
} from '@/entrypoints/pull-request/generate/types';
import {
  asArray,
  charLength,
  estimateTokens,
  hasValue,
  toText,
} from '@/entrypoints/pull-request/generate/utils';
import type { ManifestCheckResult } from '@/entrypoints/pull-request/types';

import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

interface Attempt {
  plan: JsonObject;
  manifest: JsonObject;
  notes: CompileNotes;
  check: ManifestCheckResult;
}

type ParsedPlan = { plan: JsonObject } | { problems: string[] };

/**
 * The plan in a model answer, with `primaryLayers` read as `layers`, or
 * what a repair prompt should name.
 */
function parsePlan(
  answer: string,
  previous: JsonObject | undefined
): ParsedPlan {
  let value: unknown;
  try {
    value = extractJson(answer);
  } catch (error) {
    return {
      problems: [
        `could not parse JSON: ${error instanceof Error ? error.message : 'unknown error'}`,
      ],
    };
  }
  if (!isRecord(value)) return { problems: ['answer is not a JSON object'] };
  const { primaryLayers, ...plan } = value;
  const layers = hasValue(plan.layers) ? plan.layers : primaryLayers;
  const problems: string[] = [];
  if (!Array.isArray(layers)) problems.push('missing "layers" array');
  // The submission schema requires an overview.
  const kept = plan.overview === 'keep';
  if (toText(kept ? previous?.overview : plan.overview).trim() === '') {
    problems.push(
      kept
        ? '"overview" is "keep", but the previous walkthrough has no overview; write one'
        : 'missing "overview" text'
    );
  }
  return problems.length > 0 ? { problems } : { plan: { ...plan, layers } };
}

/** The validator's failure fields a repair prompt shows. */
function repairReport(failure: JsonObject): string {
  const report: JsonObject = {};
  for (const key of [
    'code',
    'message',
    'issues',
    'validation',
    'insightIssues',
    'labelWarnings',
  ]) {
    if (hasValue(failure[key])) report[key] = failure[key];
  }
  return JSON.stringify(report).slice(0, 12_000);
}

/** A follow-up call whose failure keeps the walkthrough it would revise. */
function logFollowUpFailure(error: unknown): void {
  logWarn('A walkthrough follow-up model call failed', {
    errorName: getErrorKind(error),
  });
}

/**
 * Writes a walkthrough with one model call over a precomputed pack: the
 * pull request's inventory and numbered patches, or for an update the
 * previous walkthrough with its carried-forward ownership and the changes
 * since. Follow-up calls repair an unusable answer, check entry points
 * the answer left out of product changes, review stale text in an update,
 * and add the overview's labeled points or rename architecture labels that
 * break their kind's format. Returns a
 * fallback whenever the agent should write the walkthrough itself.
 */
export async function generateManifest(
  request: GenerationRequest
): Promise<GenerationResult> {
  const { prUrl, baseSha, headSha, git, previousManifest: previous } = request;
  const notes: JsonObject = {};
  let repairs = 0;
  let reasoning: ReasoningEffort | undefined;
  let session: ModelSession | undefined;
  const summary = (): GenerationSummary => ({
    mode: previous ? 'update' : 'new',
    modelCalls: session?.calls.length ?? 0,
    repairs,
    ...(reasoning ? { reasoning } : {}),
    notes,
    ...(session && session.calls.length > 0
      ? { usage: session.calls[session.calls.length - 1]?.usage }
      : {}),
  });
  const fallback = (
    code: ManifestGenerateFallbackCode,
    message: string
  ): GenerationResult => ({
    status: 'fallback',
    code,
    message,
    summary: summary(),
  });

  let carry: Carry | undefined;
  let pack: ModelPack;
  if (previous) {
    carry = await Carry.create({
      git,
      base: baseSha,
      head: headSha,
      previousManifest: previous,
    });
    pack = await buildUpdatePack({ carry, prUrl });
    notes.carry = { ...carry.stats };
  } else {
    pack = await buildNewPack({ git, prUrl, baseSha, headSha });
  }
  notes.pack = {
    files: pack.inventory.length,
    chars: pack.text.length,
    estimatedTokens: estimateTokens(pack.text),
    fullPatches: pack.fit.full.size,
    outlineLevel: pack.fit.level,
    droppedPatches: pack.fit.droppedPatches,
  };
  await request.writeArtifact?.('pack.txt', pack.text);
  if (pack.fit.level >= 2 || pack.fit.droppedPatches > 0) {
    return fallback(
      ManifestGenerateFallbackCode.PackTooLarge,
      'The pull request is too large to write in one model call.'
    );
  }
  const universe = carry?.current ?? new CoverageUniverse(pack.inventory);

  const files = new RevisionFiles(git, { old: baseSha, new: headSha });
  const compile = async (plan: JsonObject): Promise<Attempt> => {
    const { manifest, notes: compileNotes } = await compilePlan({
      plan,
      universe,
      files,
      prUrl,
      baseSha,
      headSha,
      ...(previous ? { previous } : {}),
      ...(carry ? { carried: carry.carried, refMap: carry.refMap } : {}),
    });
    let check = await request.checkManifest(manifest);
    for (let round = 0; round < MAX_INSIGHT_FIX_ROUNDS; round += 1) {
      if (check.status === 'valid') break;
      const issues = asArray(check.failure.insightIssues);
      if (!applyInsightIssues(manifest, issues)) break;
      check = await request.checkManifest(manifest);
    }
    return { plan, manifest, notes: compileNotes, check };
  };
  const canFollowUp = () =>
    request.remainingMs() >= FOLLOW_UP_CALL_MIN_REMAINING_MS;

  const lowEffort =
    previous !== undefined ||
    charLength(pack.text) > MEDIUM_EFFORT_MAX_PACK_CHARS;
  reasoning = lowEffort
    ? GENERATION_REASONING_EFFORT
    : NEW_GENERATION_REASONING_EFFORT;
  session = await request.openSession(
    systemPrompt(previous !== undefined),
    reasoning
  );
  let parsed: ParsedPlan;
  try {
    parsed = parsePlan(
      await session.ask(
        writePrompt(pack.text, { thinkFirst: lowEffort && !previous }),
        'write'
      ),
      previous
    );
    if ('problems' in parsed && canFollowUp()) {
      repairs += 1;
      parsed = parsePlan(
        await session.ask(repairPrompt(parsed.problems.join('\n')), 'repair'),
        previous
      );
    }
  } catch (error) {
    if (error instanceof ModelUnavailableError) {
      return fallback(
        ManifestGenerateFallbackCode.ModelUnavailable,
        'The walkthrough model is blocked by the organization policy or not available.'
      );
    }
    return fallback(
      ManifestGenerateFallbackCode.ModelCallFailed,
      error instanceof Error ? error.message : 'The model call failed.'
    );
  }
  if ('problems' in parsed) {
    return fallback(
      ManifestGenerateFallbackCode.UnusableAnswer,
      'The model did not return a usable walkthrough.'
    );
  }
  let best = await compile(parsed.plan);

  const { hints } = pack;
  if (
    hints.length > 0 &&
    !hasValue(best.manifest.productChanges) &&
    best.check.status === 'valid' &&
    canFollowUp()
  ) {
    // New entry points but no product changes: ask once, and keep the
    // first answer when the second is unusable.
    notes.productChangeCheck = 'asked';
    try {
      const checked = parsePlan(
        await session.ask(productChangeCheckPrompt(hints), 'pc-check'),
        previous
      );
      if ('plan' in checked) {
        const attempt = await compile(checked.plan);
        if (attempt.check.status === 'valid') {
          best = attempt;
          notes.productChangeCheck = 'applied';
        }
      }
    } catch (error) {
      logFollowUpFailure(error);
      notes.productChangeCheck = 'failed';
    }
  }

  if (carry && previous && best.check.status === 'valid' && canFollowUp()) {
    const review = reviewUpdate(best.plan, previous, carry);
    const reviewNotes: JsonObject = {
      keptFlagged: review.stale.length,
      addedProductChanges: review.droppable.length,
    };
    notes.updateReview = reviewNotes;
    if (review.stale.length > 0 || review.added.length > 0) {
      try {
        const answer = await session.ask(
          updateReviewPrompt(review),
          'update-review'
        );
        const merged = mergeReview(
          best.plan,
          extractJson(answer),
          previous,
          review.droppable
        );
        reviewNotes.rewritten = merged.changed;
        if (merged.changed > 0) {
          const attempt = await compile(merged.plan);
          if (attempt.check.status === 'valid') {
            best = attempt;
            reviewNotes.applied = true;
          }
        }
      } catch (error) {
        logFollowUpFailure(error);
        reviewNotes.failed = true;
      }
    }
  }

  if (best.check.status === 'invalid' && repairs === 0 && canFollowUp()) {
    repairs += 1;
    try {
      const repaired = parsePlan(
        await session.ask(
          repairPrompt(repairReport(best.check.failure)),
          'repair'
        ),
        previous
      );
      if ('plan' in repaired) best = await compile(repaired.plan);
    } catch (error) {
      logFollowUpFailure(error);
      notes.repairFailed = true;
    }
  }

  const checked = best.check;
  if (checked.status === 'valid' && canFollowUp()) {
    const overview = toText(checked.manifest.overview);
    const missingPoints = overview !== '' && !hasOverviewPoints(overview);
    const flagged = flaggedLabels(
      checked.manifest.architecture?.nodes ?? [],
      checked.labelWarnings
    );
    // No code can write overview points or fix a label, so ask once for
    // both. Keep the overview only when it has points and the renames only
    // when they leave fewer warnings.
    if (missingPoints) notes.overviewFix = 'asked';
    if (flagged.length > 0) notes.labelFix = 'asked';
    if (missingPoints || flagged.length > 0) {
      try {
        const answer = extractJson(
          await session.ask(
            finishPrompt({ ...(missingPoints ? { overview } : {}), flagged }),
            'finish'
          )
        );
        if (missingPoints) {
          const manifest = structuredClone(best.manifest);
          if (applyOverview(manifest, answer)) {
            const check = await request.checkManifest(manifest);
            if (check.status === 'valid') {
              best = { ...best, manifest, check };
              notes.overviewFix = 'applied';
            }
          }
        }
        const manifest = structuredClone(best.manifest);
        const ids = new Set(flagged.map(({ id }) => id));
        if (applyLabelRenames(manifest, answer, ids)) {
          const check = await request.checkManifest(manifest);
          if (
            check.status === 'valid' &&
            check.labelWarnings.length < checked.labelWarnings.length
          ) {
            best = { ...best, manifest, check };
            notes.labelFix = 'applied';
          }
        }
      } catch (error) {
        logFollowUpFailure(error);
        if (missingPoints) notes.overviewFix = 'failed';
        if (flagged.length > 0) notes.labelFix = 'failed';
      }
    }
  }

  const { claimErrors, ...compileNotes } = best.notes;
  notes.compile = { ...compileNotes, claimErrors: claimErrors.length };
  await request.writeArtifact?.(
    'plan.json',
    JSON.stringify(best.plan, null, 1)
  );
  await request.writeArtifact?.(
    'manifest.json',
    JSON.stringify(best.manifest, null, 1)
  );
  const { check } = best;
  if (check.status === 'valid')
    notes.labelWarnings = check.labelWarnings.length;
  if (check.status === 'invalid') {
    await request.writeArtifact?.(
      'validation-failure.json',
      JSON.stringify(check.failure, null, 1)
    );
    return fallback(
      ManifestGenerateFallbackCode.InvalidManifest,
      'The generated walkthrough failed local validation.'
    );
  }
  return { status: 'valid', checked: check, summary: summary() };
}
