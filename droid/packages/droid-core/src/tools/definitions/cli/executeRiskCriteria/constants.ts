import { ExecuteRiskAudience } from '../enums';

// The only clauses that differ by audience: the agent is addressed as "you",
// judges from what it has confirmed, and reads the levels below this guidance;
// a classifier judges from `sessionTranscript` and reads the levels as
// criteria. Every rule is shared, so a classifier's label can be compared with
// the agent's.
export const EXECUTE_RISK_AUDIENCE_WORDING = {
  [ExecuteRiskAudience.Agent]: {
    confirmedClean: 'you have confirmed the working tree is clean',
    cannotPredict: 'If you cannot predict',
    examplesLocation: 'below',
    evidence: 'context',
  },
  [ExecuteRiskAudience.Classifier]: {
    confirmedClean: '`sessionTranscript` shows the working tree is clean',
    cannotPredict: 'If it is not possible to predict',
    examplesLocation: 'in the criteria',
    evidence: '`sessionTranscript`',
  },
} as const satisfies Record<
  ExecuteRiskAudience,
  {
    confirmedClean: string;
    cannotPredict: string;
    examplesLocation: string;
    evidence: string;
  }
>;
