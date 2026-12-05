import { useMemo } from 'react';

import { COLORS } from '@/components/chat/themedColors';
import { useImageCells } from '@/components/InlineImages';
import { JsonRenderContent } from '@/components/JsonRenderContent';
import { MarkdownText } from '@/components/MarkdownText';
import type { MentionClaims } from '@/utils/types';

/**
 * Droid's words as an assistant reply draws them: Markdown drawing the images
 * `claims` holds, or the charts of a completed `<json-render>` text. An
 * AskUser context is Droid's message too, so it draws through here as well.
 */
export function AssistantMessageBody({
  children,
  jsonRender,
  width,
  claims,
}: {
  children: string;
  jsonRender: boolean;
  width: number;
  claims?: MentionClaims;
}) {
  // Every derivation stamps claims on a fresh row object, so the config is
  // keyed by their value to keep MarkdownText's memoized render warm. A path
  // never holds NUL, so joining on it is lossless.
  const claimScope = claims?.scope;
  const claimOwner = claims?.owner;
  const claimKeys = claims?.keys.join('\0');
  const imageCells = useImageCells();
  const config = useMemo(
    () => ({
      ...(claimScope !== undefined &&
        claimOwner !== undefined &&
        claimKeys !== undefined && {
          mentionClaims: {
            scope: claimScope,
            owner: claimOwner,
            keys: claimKeys.split('\0'),
          },
        }),
      ...(imageCells && { imageCells }),
    }),
    [claimScope, claimOwner, claimKeys, imageCells]
  );
  return jsonRender ? (
    <JsonRenderContent color={COLORS.markdown.heading} maxWidth={width}>
      {children}
    </JsonRenderContent>
  ) : (
    <MarkdownText
      maxWidth={width}
      config={config}
      color={COLORS.markdown.heading}
    >
      {children}
    </MarkdownText>
  );
}
