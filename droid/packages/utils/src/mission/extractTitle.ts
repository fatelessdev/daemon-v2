export function extractMissionTitleFromMarkdown(
  missionMd: string | null | undefined
): string | null {
  const titleMatch = missionMd?.match(/^#\s+(.+)$/m);
  return titleMatch?.[1]?.trim() ?? null;
}
