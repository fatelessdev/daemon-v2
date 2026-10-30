import {
  ToolComponent,
  ToolComponentProps,
} from '@/components/tools/registry/types';

function derivePlanTitle(plan: string): string | undefined {
  const firstLine = plan.split(/\r?\n/).find((line) => line.trim().length > 0);
  if (!firstLine) {
    return undefined;
  }

  const title = firstLine
    .trim()
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*]\s+/, '')
    .replace(/^(?:plan|specification|spec)\s*:\s*/i, '')
    .replace(/^\*\*(.+)\*\*$/, '$1')
    .replace(/^__(.+)__$/, '$1')
    .replace(/^`(.+)`$/, '$1')
    .trim();

  return title.length > 0 ? title : undefined;
}

function getPlanTitle(input: Record<string, unknown>): string | undefined {
  if (typeof input.title === 'string' && input.title.trim().length > 0) {
    return input.title.trim();
  }

  // Streaming fallback: before the real `title` arrives, chunk-processing
  // surfaces a synthetic header hint under `titleHint` so the header can
  // render a label without freezing the hint as the proposal's title.
  if (
    typeof input.titleHint === 'string' &&
    input.titleHint.trim().length > 0
  ) {
    return input.titleHint.trim();
  }

  if (typeof input.plan === 'string') {
    return derivePlanTitle(input.plan);
  }

  return undefined;
}

// eslint-disable-next-line factory/constants-file-organization
export const ExitSpecModeTool: ToolComponent = {
  getHeaderLabel(input: Record<string, unknown>): string {
    const title = getPlanTitle(input);
    return title ? `"${title}"` : '';
  },

  renderPreview() {
    return null; // Special handling is done in UnifiedToolDisplay
  },

  renderResult({
    input: _input,
    result: _result,
    isError: _isError,
  }: ToolComponentProps) {
    return null; // Special handling is done via the ProposalDisplay component
  },

  getSummaryLine(
    _input: Record<string, unknown>,
    _result: string,
    _isError: boolean
  ): string {
    return 'Specification proposal';
  },
};
