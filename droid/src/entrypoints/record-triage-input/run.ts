import { SoftwareFactoryTriageInputReportSchema } from '@factory/common/api/software-factory';

import { getAuthHeaders } from '@/api/config';
import { fetchBackend } from '@/api/fetchBackend';
import { AUTOMATION_RUN_ENV_RUN_SESSION_ID } from '@/services/automations/constants';

interface RecordTriageInputOptions {
  automationId: string;
  messagesConsumed: string;
  occurredAt?: string;
}

const ENDPOINT = '/api/v1/software-factory/triage-inputs';

function writeStderr(message: string): void {
  process.stderr.write(`${message}\n`);
}

export async function run(options: RecordTriageInputOptions): Promise<void> {
  // The report is for the run this command runs in. Execute names that run
  // in the run variable while it exports one (a run's subagents get the
  // run's session there); without it the command's own session is the run.
  const runId =
    process.env[AUTOMATION_RUN_ENV_RUN_SESSION_ID] ||
    process.env.FACTORY_SESSION_ID;
  if (!runId) {
    writeStderr(
      'Error: not inside a session; a triage input report is for the run that sends it'
    );
    process.exitCode = 1;
    return;
  }

  const occurredAt =
    options.occurredAt !== undefined
      ? Number.parseInt(options.occurredAt, 10)
      : Date.now();

  const parsed = SoftwareFactoryTriageInputReportSchema.safeParse({
    automationId: options.automationId,
    runId,
    messagesConsumed: Number.parseInt(options.messagesConsumed, 10),
    occurredAt,
  });
  if (!parsed.success) {
    writeStderr('Error: invalid triage input report arguments');
    process.exitCode = 1;
    return;
  }

  // Built-in CLI auth: the report goes out with the credential this droid is
  // signed in with, which inside a run is the run's own.
  const headers = await getAuthHeaders();
  if (!headers.Authorization) {
    writeStderr('Error: not authenticated');
    process.exitCode = 1;
    return;
  }

  try {
    const response = await fetchBackend(ENDPOINT, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(parsed.data),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => 'unknown');
      writeStderr(
        `Error: triage input report failed (${response.status}): ${body}`
      );
      process.exitCode = 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeStderr(`Error: triage input report request failed: ${message}`);
    process.exitCode = 1;
  }
}
