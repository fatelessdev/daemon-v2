import { ModelKind } from '@factory/droid-sdk-core/protocol/llm';
import { findClosestModelId } from '@factory/utils/llm';

import { listModels } from '@/models/availability';

import type { ModelInfo } from '@factory/droid-sdk-core/protocol/models';

/**
 * Alias resolved deterministically to the lowest-cost available built-in
 * model. Lets callers (notably the SF-workstream skill) request "the cheap
 * model" without naming an id that may be org- or time-dependent.
 */
const CHEAPEST_MODEL_ALIAS = 'cheapest';

type AutomationModelResolution =
  | {
      /** Input mapped to a catalog model; `modelId` is safe to pin. */
      outcome: 'resolved';
      modelId: string;
      /** Present when the pin needs explanation (name-resolved, alias, or org-disabled). */
      note?: string;
    }
  | {
      /**
       * Input pinned verbatim without catalog confirmation (id-shaped unknown,
       * remote BYOK id, or catalog read failure). Resolution fails open here:
       * an unresolvable pin already falls back to the default model at run
       * time, so refusing the create would only lose the user's intent.
       */
      outcome: 'verbatim';
      modelId: string;
      note: string;
    }
  | {
      /** Fuzzy input matched nothing; `message` carries the catalog so the calling agent can decide. */
      outcome: 'no-match';
      message: string;
    };

const RUN_TIME_FALLBACK =
  'runs fall back to the default model if the target cannot resolve it';

/** Input with no spaces that contains id punctuation or digits, e.g. "gpt-6-nano". */
function looksLikeModelId(input: string): boolean {
  return !/\s/.test(input) && /[0-9.:-]/.test(input);
}

function formatCatalogEntry(model: ModelInfo): string {
  const multiplier =
    model.tokenMultiplier !== undefined
      ? ` (x${model.tokenMultiplier} credit multiplier)`
      : '';
  const custom = model.isCustom ? ' (custom/BYOK)' : '';
  const disabled = model.disabled ? ` (disabled: ${model.disabledReason})` : '';
  return `- ${model.id} — ${model.displayName}${multiplier}${custom}${disabled}`;
}

function formatGuidance(): string {
  return `Pass one of these ids or display names, pass "${CHEAPEST_MODEL_ALIAS}" to pin the lowest-cost available model, or omit \`model\` to use the default model.`;
}

function noMatchMessage(input: string, catalog: ModelInfo[]): string {
  const listing = catalog.filter((m) => !m.disabled).map(formatCatalogEntry);
  return [
    `No available model matches "${input}". Available models:`,
    ...listing,
    formatGuidance(),
  ].join('\n');
}

function ambiguousMessage(input: string, candidates: ModelInfo[]): string {
  return [
    `"${input}" is ambiguous; it matches:`,
    ...candidates.map(formatCatalogEntry),
    formatGuidance(),
  ].join('\n');
}

function resolveFromCatalog(
  input: string,
  model: ModelInfo,
  { viaName }: { viaName: boolean }
): AutomationModelResolution {
  const notes: string[] = [];
  if (viaName) {
    notes.push(`Resolved "${input}" to ${model.id} (${model.displayName}).`);
  }
  if (model.disabled) {
    notes.push(
      `Warning: ${model.id} is currently disabled for this org (${model.disabledReason}); ${RUN_TIME_FALLBACK}.`
    );
  }
  return {
    outcome: 'resolved',
    modelId: model.id,
    ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
  };
}

function resolveCheapest(catalog: ModelInfo[]): AutomationModelResolution {
  const candidates = catalog.filter(
    (m) =>
      !m.disabled &&
      !m.isCustom &&
      m.kind !== ModelKind.Router &&
      m.tokenMultiplier !== undefined
  );
  const cheapest = [...candidates].sort(
    (a, b) =>
      (a.tokenMultiplier ?? 0) - (b.tokenMultiplier ?? 0) ||
      a.id.localeCompare(b.id)
  )[0];
  if (!cheapest) {
    return {
      outcome: 'no-match',
      message: noMatchMessage(CHEAPEST_MODEL_ALIAS, catalog),
    };
  }
  return {
    outcome: 'resolved',
    modelId: cheapest.id,
    note: `Pinned cheapest available model: ${cheapest.id} (${cheapest.displayName}, x${cheapest.tokenMultiplier} credit multiplier).`,
  };
}

/**
 * Resolve a user/agent-supplied model string to a pinnable model id.
 *
 * Stages, in order: `cheapest` alias -> exact/case-insensitive id ->
 * display-name match -> unique substring -> id-shaped verbatim (fail-open) ->
 * registry matchPatterns fuzzy match -> no-match with the catalog inline.
 *
 * Id-shaped unknowns deliberately pin verbatim BEFORE the fuzzy stage:
 * `findClosestModelId`'s substring/pattern paths are aggressive enough to
 * silently map e.g. `sonnet-4-6` onto the wrong model (see the alias-only
 * migration rationale in SettingsService), and run time already falls back
 * to the default for pins the target cannot resolve.
 */
export async function resolveAutomationModelInput(
  input: string,
  executionLocation: 'local' | 'remote'
): Promise<AutomationModelResolution> {
  const trimmed = input.trim();
  const lower = trimmed.toLowerCase();

  // Remote BYOK pins resolve against the target machine's settings, which no
  // local catalog can see; validate nothing and say so.
  if (executionLocation === 'remote' && lower.startsWith('custom:')) {
    return {
      outcome: 'verbatim',
      modelId: trimmed,
      note: `Pinned BYOK model "${trimmed}"; custom model ids resolve against the target machine's own settings, so availability cannot be verified from here.`,
    };
  }

  let catalog: ModelInfo[];
  try {
    catalog = (await listModels({ includeDisabled: true })) ?? [];
  } catch {
    // Resolution is a UX layer, not a correctness gate: never block the
    // create/edit because the catalog read broke.
    return {
      outcome: 'verbatim',
      modelId: trimmed,
      note: `Pinned "${trimmed}" as requested; the model catalog could not be read to verify it, and ${RUN_TIME_FALLBACK}.`,
    };
  }

  if (lower === CHEAPEST_MODEL_ALIAS) {
    return resolveCheapest(catalog);
  }

  const exactId = catalog.find((m) => m.id === trimmed);
  if (exactId) return resolveFromCatalog(trimmed, exactId, { viaName: false });

  const ciId = catalog.find((m) => m.id.toLowerCase() === lower);
  if (ciId) return resolveFromCatalog(trimmed, ciId, { viaName: true });

  const byName = catalog.filter(
    (m) =>
      m.displayName.toLowerCase() === lower ||
      m.shortDisplayName.toLowerCase() === lower
  );
  if (byName.length === 1 && byName[0]) {
    return resolveFromCatalog(trimmed, byName[0], { viaName: true });
  }

  if (lower.length >= 2) {
    const bySubstring = catalog.filter(
      (m) =>
        m.id.toLowerCase().includes(lower) ||
        m.displayName.toLowerCase().includes(lower) ||
        m.shortDisplayName.toLowerCase().includes(lower)
    );
    if (bySubstring.length === 1 && bySubstring[0]) {
      return resolveFromCatalog(trimmed, bySubstring[0], { viaName: true });
    }
    if (bySubstring.length > 1) {
      return {
        outcome: 'no-match',
        message: ambiguousMessage(trimmed, bySubstring),
      };
    }
  }

  if (looksLikeModelId(trimmed)) {
    return {
      outcome: 'verbatim',
      modelId: trimmed,
      note: `Pinned "${trimmed}" as requested; it is not in the current model catalog, and ${RUN_TIME_FALLBACK}.`,
    };
  }

  const fuzzy = findClosestModelId(trimmed);
  if (fuzzy) {
    const inCatalog = catalog.find((m) => m.id === fuzzy);
    if (inCatalog)
      return resolveFromCatalog(trimmed, inCatalog, { viaName: true });
    return {
      outcome: 'verbatim',
      modelId: fuzzy,
      note: `Resolved "${trimmed}" to ${fuzzy}, which is not currently available to this org; ${RUN_TIME_FALLBACK}.`,
    };
  }

  return { outcome: 'no-match', message: noMatchMessage(trimmed, catalog) };
}

/**
 * Ids the automation read/list output can treat as resolvable when annotating
 * model pins. Returns undefined when the catalog cannot be read (annotation
 * then stays silent rather than crying wolf).
 */
export async function getKnownPinnableModelIds(): Promise<
  ReadonlySet<string> | undefined
> {
  try {
    const catalog = (await listModels({ includeDisabled: true })) ?? [];
    return new Set(catalog.map((m) => m.id));
  } catch {
    return undefined;
  }
}
