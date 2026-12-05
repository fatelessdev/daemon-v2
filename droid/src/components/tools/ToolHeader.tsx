import { Text, Box } from 'ink';
import { useMemo } from 'react';

import { COLORS } from '@/components/chat/themedColors';
import type { ToolHeaderBadge } from '@/components/tools/registry/types';
import { useAnimationTick } from '@/utils/animationClock';
import {
  ANIMATION_CLOCK_INTERVAL_MS,
  TOOL_NAMESPACE_ARROW,
} from '@/utils/constants';
import { displayWidth, splitGraphemes } from '@/utils/displayWidth';
import { useIsFastMode } from '@/utils/isFastMode';
import {
  getDisplayNameForTool,
  getNamespacedToolName,
} from '@/utils/tool-display';
import type { HeaderLabelPart } from '@/utils/types';

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return `#${clamp(r).toString(16).padStart(2, '0')}${clamp(g).toString(16).padStart(2, '0')}${clamp(b).toString(16).padStart(2, '0')}`;
}

function lerpColor(
  base: [number, number, number],
  target: [number, number, number],
  t: number
): string {
  return rgbToHex(
    base[0] + (target[0] - base[0]) * t,
    base[1] + (target[1] - base[1]) * t,
    base[2] + (target[2] - base[2]) * t
  );
}

/** Sweep period at the base clock. */
const SHIMMER_CYCLE_MS = 1000;

function useShimmer(text: string, baseColor: string) {
  const tick = useAnimationTick(ANIMATION_CLOCK_INTERVAL_MS);
  const fast = useIsFastMode();

  const base = useMemo(() => hexToRgb(baseColor), [baseColor]);
  const highlight: [number, number, number] = [230, 230, 230];
  // Each grapheme gets its own color, so an emoji's code units stay together.
  const graphemes = useMemo(() => splitGraphemes(text), [text]);
  const len = graphemes.length;
  const shimmerWidth = Math.max(3, Math.floor(len * 0.6));

  const chars = useMemo(() => {
    const cycleMs = fast ? SHIMMER_CYCLE_MS / 2 : SHIMMER_CYCLE_MS;
    const phase = (tick % cycleMs) / cycleMs;
    const totalSpan = len + shimmerWidth;
    const center = phase * totalSpan - shimmerWidth / 2;

    return graphemes.map((char, i) => {
      const dist = Math.abs(i - center);
      const t =
        dist < shimmerWidth / 2
          ? Math.cos((dist / (shimmerWidth / 2)) * (Math.PI / 2)) * 0.7
          : 0;
      return { char, color: lerpColor(base, highlight, t) };
    });
  }, [graphemes, tick, base, len, shimmerWidth, fast]);

  return chars;
}

interface PendingNameProps {
  text: string;
  baseColor: string;
}

/** Mount only while the tool is pending; the shimmer rides the shared clock. */
export function ShimmerText({ text, baseColor }: PendingNameProps) {
  const shimmerChars = useShimmer(text, baseColor);
  return shimmerChars.map(({ char, color }, i) => (
    <Text key={i} color={color}>
      {char}
    </Text>
  ));
}

export function ToolHeaderName({
  text,
  isPending,
  color = COLORS.toolName,
}: {
  text: string;
  isPending: boolean;
  color?: string;
}) {
  return isPending ? (
    <Text bold>
      <ShimmerText text={text} baseColor={COLORS.text.muted} />
    </Text>
  ) : (
    <Text color={color} bold>
      {text}
    </Text>
  );
}

/** Columns between the name and the header parts or label beside it. */
const HEADER_PARTS_GAP = 1;

function getToolHeaderName(toolName: string, badge?: ToolHeaderBadge): string {
  return badge?.text ?? getDisplayNameForTool(toolName);
}

/**
 * The columns a header's parts may fill on a header row `contentWidth` wide:
 * the row less the name ToolHeader draws beside them and the gap after it.
 */
export function getToolHeaderPartsWidth(
  contentWidth: number,
  toolName: string,
  badge?: ToolHeaderBadge
): number {
  return Math.max(
    0,
    contentWidth -
      displayWidth(getToolHeaderName(toolName, badge)) -
      HEADER_PARTS_GAP
  );
}

interface ToolHeaderProps {
  toolName: string;
  headerLabel?: string;
  headerParts?: HeaderLabelPart[];
  overflowText?: string;
  badge?: ToolHeaderBadge;
  isPending?: boolean;
  /** Available width (columns) for the header row */
  contentWidth: number;
  nameColor?: string;
  paramColor?: string;
  pendingBaseColor?: string;
  /** Only the input, under a row that already names the tool. */
  hideName?: boolean;
}

export function ToolHeader({
  toolName,
  headerLabel,
  headerParts,
  overflowText,
  badge,
  isPending = true,
  contentWidth,
  nameColor,
  paramColor,
  pendingBaseColor,
  hideName = false,
}: ToolHeaderProps) {
  const displayName = useMemo(
    () => getToolHeaderName(toolName, badge),
    [toolName, badge]
  );

  const TOOL_NAME_COLOR = nameColor ?? COLORS.toolName;
  const TOOL_COLOR = paramColor ?? COLORS.toolParam;

  const renderHeader = () => {
    // If headerParts provided, render with mixed styling
    if (headerParts && headerParts.length > 0) {
      const normalParts = headerParts.filter((p) => !p.rightAligned);
      return (
        <Box
          marginLeft={hideName ? 0 : HEADER_PARTS_GAP}
          flexShrink={1}
          flexDirection="row"
        >
          {normalParts.map((part, index) => (
            <Text
              key={index}
              wrap="wrap"
              color={
                part.highlighted
                  ? undefined
                  : (part.color ??
                    (part.muted ? COLORS.text.muted : TOOL_COLOR))
              }
            >
              {part.text}
              {index < normalParts.length - 1 ? ', ' : ''}
            </Text>
          ))}
        </Box>
      );
    }

    // Fall back to simple string label
    if (headerLabel && headerLabel.length > 0) {
      return (
        <Box
          marginLeft={hideName ? 0 : HEADER_PARTS_GAP}
          flexShrink={1}
          flexDirection="row"
        >
          <Text wrap="wrap" color={TOOL_COLOR}>
            {headerLabel}
          </Text>
        </Box>
      );
    }

    return null;
  };

  // A namespaced name keeps its namespace still while pending, so only the
  // capability shimmers. A badge replaces the name, so it has no parts.
  const namespaced = useMemo(
    () => (badge ? null : getNamespacedToolName(toolName)),
    [toolName, badge]
  );

  const pendingName = (
    <ShimmerText
      text={namespaced ? namespaced.capability : displayName}
      baseColor={pendingBaseColor ?? COLORS.text.muted}
    />
  );

  const rightAlignedParts = headerParts?.filter((p) => p.rightAligned);
  const hasRightAligned = rightAlignedParts && rightAlignedParts.length > 0;

  return (
    <Box flexDirection="row" width={contentWidth} overflowX="hidden">
      <Box flexShrink={1} flexDirection="row">
        <Box flexShrink={0} display={hideName ? 'none' : 'flex'}>
          {isPending ? (
            <Text bold>
              {namespaced && (
                <Text color={TOOL_NAME_COLOR}>
                  {namespaced.namespace} {TOOL_NAMESPACE_ARROW}{' '}
                </Text>
              )}
              {pendingName}
            </Text>
          ) : (
            <Text color={TOOL_NAME_COLOR} wrap="wrap" bold>
              {displayName}
            </Text>
          )}
        </Box>
        {renderHeader()}
        {overflowText && (
          <Box marginLeft={3} flexShrink={0}>
            <Text color={COLORS.text.muted}>{overflowText}</Text>
          </Box>
        )}
      </Box>
      {hasRightAligned && (
        <>
          <Box flexGrow={1} />
          <Box flexShrink={0}>
            {rightAlignedParts.map((p, i) => (
              <Text
                key={i}
                color={p.color ?? COLORS.text.muted}
                wrap="truncate-end"
              >
                {i > 0 ? ' ' : ''}
                {p.text}{' '}
              </Text>
            ))}
          </Box>
        </>
      )}
    </Box>
  );
}
