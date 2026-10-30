import { Box, Text } from 'ink';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import { JsonRenderContent } from '@/components/JsonRenderContent';
import { MarkdownText } from '@/components/MarkdownText';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { isExitSpecModeProposalInput } from '@/utils/transcriptLiveness';

/**
 * Shared rule-bordered body for approval proposals (ExitSpecMode specs and
 * ProposeMission missions). The body renders exactly once — pinned into the
 * Static transcript while the approval is pending — and the matching live
 * confirmation card (SpecModeConfirmation / MissionProposalConfirmation)
 * renders only its menu. See CLI-1441.
 *
 * All model-provided text is sanitized with `stripSgr` before rendering:
 * this is the only copy of the content the user approves, so concealed or
 * spoofed spans (e.g. `\x1b[8m`) must not survive into the transcript.
 */
interface ProposalDisplayProps {
  variant: 'spec' | 'mission';
  toolInput: Record<string, unknown>;
  contentWidth?: number;
}

export function ProposalDisplay({
  variant,
  toolInput,
  contentWidth,
}: ProposalDisplayProps) {
  const { t } = useTranslation('common');

  if (variant === 'spec') {
    if (!isExitSpecModeProposalInput('ExitSpecMode', toolInput)) {
      return null;
    }

    return (
      <Box flexDirection="column" width="100%">
        <Box
          borderBottom
          borderTop
          borderRight={false}
          borderLeft={false}
          borderStyle="round"
          borderColor={COLORS.spec}
          paddingY={1}
          width={contentWidth}
          flexDirection="column"
        >
          <JsonRenderContent maxWidth={contentWidth}>
            {sanitizeTerminalDisplayText(String(toolInput.plan), {
              stripSgr: true,
            })}
          </JsonRenderContent>
        </Box>
      </Box>
    );
  }

  if (typeof toolInput.proposal !== 'string' || !toolInput.proposal) {
    return null;
  }

  const title =
    typeof toolInput.title === 'string'
      ? sanitizeTerminalDisplayText(toolInput.title, { stripSgr: true })
      : undefined;
  const proposal = sanitizeTerminalDisplayText(toolInput.proposal, {
    stripSgr: true,
  });

  // The frame must use a definite width, never a percentage: this component
  // is pinned through Ink's <Static>, whose node is absolutely positioned and
  // shrink-wraps its content. A percentage width then resolves against the
  // width the content itself produces, and Yoga collapses the subtree —
  // rows overlap and overwrite each other in the output buffer, corrupting
  // the body whenever the unit commits without a wider sibling (CLI-1753).
  return (
    <Box flexDirection="column" marginTop={1}>
      <Box paddingX={1} flexDirection="column">
        <Text bold color={COLORS.agi}>
          {t('toolDisplay.proposeMissionDisplay.heading')}
        </Text>
        {title && <Text color={COLORS.text.muted}>{title}</Text>}
      </Box>

      <Box
        borderBottom
        borderTop
        borderRight={false}
        borderLeft={false}
        borderStyle="round"
        borderColor={COLORS.agi}
        padding={1}
        width={contentWidth}
      >
        <MarkdownText maxWidth={contentWidth ? contentWidth - 4 : undefined}>
          {proposal}
        </MarkdownText>
      </Box>
    </Box>
  );
}
