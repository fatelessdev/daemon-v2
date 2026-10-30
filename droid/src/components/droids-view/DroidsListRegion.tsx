import { Box, Text } from 'ink';

import { COLORS } from '@/components/chat/themedColors';
import { DroidsList } from '@/components/droids-view/DroidsList';
import { Spinner } from '@/components/Spinner';

import type { ComponentProps } from 'react';

type DroidsListRegionProps = ComponentProps<typeof DroidsList> & {
  /** Said when nothing is listed and nothing is loading. */
  emptyText: string;
  /** Set while droids load; drawn under the list with a spinner. */
  loadingText: string | undefined;
};

/** The rows between a droid list's title and its controls; they yield first. */
export function DroidsListRegion({
  emptyText,
  loadingText,
  ...listProps
}: DroidsListRegionProps) {
  const { items } = listProps;
  return (
    <Box
      flexGrow={1}
      flexShrink={1}
      flexBasis={0}
      minHeight={0}
      flexDirection="column"
      overflow="hidden"
    >
      {items.length === 0 ? (
        loadingText !== undefined ? null : (
          <Text color={COLORS.text.muted} wrap="truncate-end">
            {emptyText}
          </Text>
        )
      ) : (
        <DroidsList {...listProps} />
      )}
      {loadingText !== undefined ? (
        <Box marginTop={items.length > 0 ? 1 : 0} flexShrink={0}>
          <Text color={COLORS.text.muted} wrap="truncate-end">
            {'  '}
            <Spinner /> {loadingText}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}
