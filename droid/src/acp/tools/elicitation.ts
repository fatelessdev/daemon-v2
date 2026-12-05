import { CreateElicitationResponse } from '@agentclientprotocol/sdk/unstable';

import type {
  AskUserPropertySchema,
  FormAskUserElicitation,
} from '@/acp/types';

import type { EnumOption } from '@agentclientprotocol/sdk/unstable';
import type { PendingAskUserRequest } from '@factory/daemon-sdk';
import type { AskUserResult } from '@factory/droid-sdk-core/protocol/droid';

export function buildAskUserElicitation(
  request: PendingAskUserRequest
): FormAskUserElicitation {
  const properties: Record<string, AskUserPropertySchema> = {};
  const required: string[] = [];
  for (const question of request.questions) {
    const key = `question_${question.index}`;
    // ACP has no field for a question's context, so it follows the question
    // in the field description, whole: the editor's form is where it is read.
    const fieldDescription = question.context
      ? `${question.question}\n\n${question.context}`
      : question.question;
    required.push(key);
    if (question.options.length === 0) {
      properties[key] = {
        type: 'string',
        title: question.topic,
        description: fieldDescription,
        minLength: 1,
      };
      continue;
    }
    const options: EnumOption[] = question.options.map((title, index) => {
      const description = question.optionDescriptions?.[index];
      return {
        const: `option_${index}`,
        title,
        ...(description && { description }),
      };
    });
    options.push({ const: 'other', title: 'Other answer' });
    properties[key] = question.multiSelect
      ? {
          type: 'array',
          title: question.topic,
          description: fieldDescription,
          items: { anyOf: options },
          minItems: 1,
          uniqueItems: true,
        }
      : {
          type: 'string',
          title: question.topic,
          description: fieldDescription,
          oneOf: options,
        };
    properties[`${key}_other`] = {
      type: 'string',
      title: `${question.topic}: Other answer`,
      description: 'Enter your answer here if you select Other answer.',
    };
  }
  return {
    mode: 'form',
    sessionId: request.sessionId,
    toolCallId: request.toolCallId,
    message: 'Droid needs your answers to continue.',
    requestedSchema: { type: 'object', properties, required },
  };
}

export function readAskUserElicitationResult(
  request: PendingAskUserRequest,
  response: unknown
): AskUserResult {
  const cancelled: AskUserResult = { cancelled: true, answers: [] };
  // The SDK guard validates the payload, but its signature accepts SDK types.
  const result = response as CreateElicitationResponse;
  if (!CreateElicitationResponse.isAccept(result) || !result.content)
    return cancelled;
  const content = result.content;
  const answers: AskUserResult['answers'] = [];
  for (const question of request.questions) {
    const key = `question_${question.index}`;
    const value: unknown = content[key];
    if (question.options.length === 0) {
      if (typeof value !== 'string' || !value.trim()) return cancelled;
      answers.push({
        index: question.index,
        question: question.question,
        answer: value,
      });
      continue;
    }
    const values = question.multiSelect ? value : [value];
    if (
      !Array.isArray(values) ||
      values.length === 0 ||
      new Set(values).size !== values.length
    )
      return cancelled;
    const selected: string[] = [];
    for (const id of values) {
      if (id === 'other') {
        const other: unknown = content[`${key}_other`];
        if (typeof other !== 'string' || !other.trim()) return cancelled;
        selected.push(other);
      } else {
        const option = question.options.find(
          (_option, optionIndex) => id === `option_${optionIndex}`
        );
        if (option === undefined) return cancelled;
        selected.push(option);
      }
    }
    answers.push({
      index: question.index,
      question: question.question,
      answer: selected.join(', '),
    });
  }
  return { answers };
}
