import {
  boundModelResult,
  boundResultContent,
} from '@factory/droid-core/tools/utils/large-output';
import { ToolResultContentSchema } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';
import { toolResultErrorMessage } from '@factory/utils/messages';

import { ProducedShape, ToolOutcomeKind } from '@/agent/enums';
import type {
  DirectResultView,
  ModelToolResult,
  ProducedOutcome,
  ProgramToolResult,
  ResultBound,
  ToolOutcome,
} from '@/agent/types';
import { ToolExecutionControlError, ToolFeedbackError } from '@/hooks/errors';
import type { ToolResultContent } from '@/hooks/types';
import { encodePayload } from '@/repl/protocol/frame';
import type { FramePayload } from '@/repl/protocol/types';
import { nestedPayloadOverCap } from '@/repl/ScriptRunPolicy';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';

/*
 * The two shapes a tool's outcome is read in: the model's stored result and
 * a program's value with the view its row shows. `runTool` in `tools.ts`
 * builds the outcome (`ToolOutcome` in `types.ts`); `boundedRow` is the one
 * place a result's row is cut, for a direct call and a nested call alike.
 */

/**
 * Guidance a tool attaches for the model alone follows its text as reminder
 * blocks, each body escaped so a path or file name cannot close one early.
 */
function withLlmReminders(text: string, reminders: readonly string[]): string {
  return reminders.reduce(
    (composed, body) =>
      `${composed}\n\n${wrapInSystemReminder(escapeUserMessageSystemTags(body))}`,
    text
  );
}

/** A structured result as its row shows it; what JSON cannot say is shown as a string. */
function jsonView(result: unknown): string {
  try {
    return JSON.stringify(result) ?? String(result);
  } catch {
    return String(result);
  }
}

/**
 * A result settled before any executor runs (a host-authored message, a
 * recorded or IDE payload) as its row shows it: the content it already is,
 * or its JSON when it is no tool result content.
 */
function settledContent(value: unknown): ToolResultContent {
  const content = ToolResultContentSchema.safeParse(value);
  return content.success ? content.data : jsonView(value);
}

/**
 * The frame payload of a program's value, or the call's error: a value JSON
 * cannot serialize, or one over the cap. The cap holds for two measures of a
 * result (`nestedPayloadOverCap`), so a structure of many small strings
 * cannot carry more than a string could.
 */
function programPayload(value: unknown, toolName: string): FramePayload {
  let payload: FramePayload;
  try {
    payload = encodePayload(value);
  } catch (error) {
    throw new ToolExecutionControlError(
      'Script tool result is not JSON-serializable',
      { cause: error, toolName }
    );
  }
  const over = nestedPayloadOverCap(payload);
  if (over !== undefined) throw new ToolFeedbackError(over, over);
  return payload;
}

/**
 * The direct-caller shape of a tool error: both messages within the tool's
 * budget, together with the envelope they are stored under, measured from the
 * composer that applies it so the two cannot drift.
 */
async function boundToolFeedbackError(
  error: ToolFeedbackError,
  ctx: ResultBound
): Promise<ToolFeedbackError> {
  const enveloped = {
    ...ctx,
    reservedBytes: Buffer.byteLength(toolResultErrorMessage('')),
  };
  const message = await boundModelResult(error.message, enveloped);
  const userMessage =
    error.userMessage === error.message
      ? message
      : await boundModelResult(error.userMessage, enveloped);
  return new ToolFeedbackError(
    message,
    userMessage,
    error.errorType,
    error.value,
    error.scriptFailure
  );
}

/** A result that is already content blocks, by the schema that defines them. */
export function isToolResultBlocks(
  result: unknown
): result is Exclude<ToolResultContent, string> {
  return (
    Array.isArray(result) &&
    result.length > 0 &&
    ToolResultContentSchema.safeParse(result).success
  );
}

/**
 * The row's view of what a tool produced, before bounding: what a direct call
 * stores and what a nested call's row shows. A formatter's result keeps its
 * declared JSON as the content with the model's text beside it; a data result
 * shows the text the tool gave for it; content blocks show as they are; a
 * plain text shows as it is; a structured value shows as its JSON.
 */
function directView(outcome: ProducedOutcome): DirectResultView {
  const { whole } = outcome;
  switch (outcome.shape) {
    case ProducedShape.Formatted:
      return { content: outcome.declared, modelText: outcome.text, whole };
    case ProducedShape.Data:
      return { content: outcome.text, whole };
    case ProducedShape.Blocks:
      // A Script's output is reserved in its run state before it is
      // published and recognised in the transcript block for block
      // (`isExpectedOuterToolResult`), so no block of it may be rewritten.
      return { content: outcome.blocks, whole };
    case ProducedShape.Text:
    case ProducedShape.Structured:
      // A structured value's row is bounded like a text result's; the JSON
      // kept whole for its readers is the direct call's row (`modelResult`),
      // which no nested call stores.
      return {
        content:
          outcome.shape === ProducedShape.Text
            ? outcome.text
            : jsonView(outcome.value),
        whole,
      };
    default:
      return assertNever(outcome);
  }
}

/**
 * The row a view is stored as, cut to the tool's budget: a formatted result
 * keeps its declared JSON whole with the model's text bounded beside it; any
 * other content crosses the seam as it is. A cut names `view.whole`, or the
 * artifact written for a view without one.
 */
export async function boundedRow(
  view: DirectResultView,
  bound: ResultBound
): Promise<ModelToolResult> {
  const ctx = { ...bound, whole: view.whole };
  if (view.modelText !== undefined) {
    return {
      content: view.content,
      modelContent: await boundModelResult(view.modelText, ctx),
    };
  }
  return { content: await boundResultContent(view.content, ctx) };
}

/**
 * A model text is a string that replaces what it travels beside, so blocks
 * (images, documents) have nowhere to carry guidance.
 */
function reportUncarriedReminders(toolId: string): void {
  logException(
    new MetaError(
      'A tool attached model-only reminders to a result that cannot carry them',
      { toolId }
    ),
    '[Tool] Model-only reminders dropped',
    { toolId }
  );
}

/**
 * The row as the model reads it. The stored content is what a transcript
 * shows, and a renderer reads it as the result alone (a Read's line count),
 * so the reminders a tool attached for the model follow it in the model's
 * text instead: after a formatted result's model text, or beside a text
 * content, which the model otherwise reads as stored. Content blocks carry
 * no reminders.
 */
function modelRow(
  row: ModelToolResult,
  outcome: ProducedOutcome
): ModelToolResult {
  const reminders = outcome.llmReminders ?? [];
  if (reminders.length === 0) return row;
  const modelText =
    row.modelContent ??
    (typeof row.content === 'string' ? row.content : undefined);
  if (modelText === undefined) {
    reportUncarriedReminders(outcome.bound.toolId);
    return row;
  }
  return { ...row, modelContent: withLlmReminders(modelText, reminders) };
}

/**
 * The stored `content` of a non-failed outcome: what a direct call records
 * and what `PostToolUse` hooks receive as `tool_response`. Structured JSON
 * and Formatted declared JSON stay whole; Text, Data, and Blocks are cut to
 * the tool's budget. A cut with no tool-provided `whole` pointer asks
 * `resolveWhole` for an existing copy (such as a Script log section), so
 * bounding writes no duplicate artifact.
 */
async function outcomeStoredContent(
  outcome: Exclude<ToolOutcome, { kind: ToolOutcomeKind.Failed }>,
  resolveWhole?: () => Promise<string | undefined>
): Promise<ToolResultContent> {
  if (outcome.kind === ToolOutcomeKind.Settled) {
    return settledContent(outcome.value);
  }
  if (outcome.shape === ProducedShape.Structured) {
    // The JSON stays whole in `content` for the readers that parse it
    // (ExitSpecMode's approval handling in useUiMessages, ProposeMission)
    // and for PostToolUse hooks inspecting structured responses.
    return jsonView(outcome.value);
  }
  const view = directView(outcome);
  if (view.modelText !== undefined) {
    return view.content;
  }
  return await boundResultContent(view.content, {
    ...outcome.bound,
    whole: view.whole ?? resolveWhole,
  });
}

/**
 * The model's shape of an outcome: a settled value as the content it is, or
 * its JSON; a failure as the error within the tool's budget; a structured
 * result kept whole for the readers that parse it, with the text the model
 * reads bounded beside it and the reminders after that; any other result as
 * its row, bounded from the direct view, with the reminders in the model's
 * text.
 */
export async function modelResult(
  outcome: ToolOutcome
): Promise<ModelToolResult> {
  if (outcome.kind === ToolOutcomeKind.Failed) {
    throw await boundToolFeedbackError(outcome.error, outcome.bound);
  }
  const content = await outcomeStoredContent(outcome);
  if (outcome.kind === ToolOutcomeKind.Settled) {
    return { content };
  }
  if (outcome.shape === ProducedShape.Structured) {
    const json =
      typeof content === 'string' ? content : jsonView(outcome.value);
    const modelContent = withLlmReminders(
      await boundModelResult(json, {
        ...outcome.bound,
        whole: outcome.whole,
      }),
      outcome.llmReminders ?? []
    );
    return modelContent === json
      ? { content: json }
      : { content: json, modelContent };
  }
  const view = directView(outcome);
  const row: ModelToolResult =
    view.modelText !== undefined
      ? {
          content,
          modelContent: await boundModelResult(view.modelText, {
            ...outcome.bound,
            whole: view.whole,
          }),
        }
      : { content };
  return modelRow(row, outcome);
}

/**
 * Canonical PostToolUse eligibility and lazy `tool_response` builder for a
 * completed outcome. Mirrors `modelResult`: `Failed` outcomes return
 * `undefined` (direct calls throw on them and skip PostToolUse); every other
 * outcome resolves lazily to the exact `content` that `modelResult(outcome)`
 * produces.
 */
export function postToolUseResponse(
  outcome: ToolOutcome,
  resolveWhole?: () => Promise<string | undefined>
): (() => Promise<ToolResultContent>) | undefined {
  if (outcome.kind === ToolOutcomeKind.Failed) return undefined;
  return () => outcomeStoredContent(outcome, resolveWhole);
}

/** The value a program receives: a formatter's text in place of the declared JSON, anything else as the tool gave it. */
function programValue(outcome: ProducedOutcome): unknown {
  switch (outcome.shape) {
    case ProducedShape.Formatted:
    case ProducedShape.Text:
      return outcome.text;
    case ProducedShape.Blocks:
      return outcome.blocks;
    case ProducedShape.Data:
    case ProducedShape.Structured:
      return outcome.value;
    default:
      return assertNever(outcome);
  }
}

/**
 * A program's shape of an outcome: a settled value as data with the content
 * it is as its row; a failure as the error the tool raised, or, when the
 * error carries a value, that value with the failure as its row; a produced
 * result as the value it receives, the view its row shows, and the tool's
 * reminders owed to the model beside the Script's output, since the program
 * reads the value as data. The value is encoded into the program's frame
 * first: a result over the cap is refused by its encode alone, before
 * anything shapes the row it will never have.
 */
export function programOutput(
  outcome: ToolOutcome,
  toolName: string
): ProgramToolResult {
  if (outcome.kind === ToolOutcomeKind.Failed) {
    const { error } = outcome;
    if (error.value === undefined) throw error;
    const payload = programPayload(error.value, toolName);
    return {
      value: error.value,
      direct: { content: error.userMessage, isError: true },
      payload,
    };
  }
  const value =
    outcome.kind === ToolOutcomeKind.Settled
      ? outcome.value
      : programValue(outcome);
  const payload = programPayload(value, toolName);
  if (outcome.kind === ToolOutcomeKind.Settled) {
    return { value, direct: { content: settledContent(value) }, payload };
  }
  const { llmReminders } = outcome;
  return {
    value,
    direct: directView(outcome),
    payload,
    ...(llmReminders?.length ? { llmReminders } : {}),
  };
}
