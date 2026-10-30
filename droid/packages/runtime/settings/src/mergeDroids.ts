import type { CustomDroidSettings } from '@factory/common/settings';

function sanitizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, '-')
    .replace(/--+/g, '-');
}

export function mergeDroids(
  higher: CustomDroidSettings | undefined,
  lower: CustomDroidSettings | undefined
): CustomDroidSettings | undefined {
  if (!higher && !lower) return undefined;
  if (!higher) return lower;
  if (!lower) return higher;

  const higherDroids = higher.customDroids ?? [];
  const lowerDroids = lower.customDroids ?? [];

  const mergedDroids = [...higherDroids];
  const existingNames = new Set(
    higherDroids.map((d) => sanitizeName(d.metadata.name))
  );

  for (const droid of lowerDroids) {
    const name = sanitizeName(droid.metadata.name);
    if (!existingNames.has(name)) {
      mergedDroids.push(droid);
      existingNames.add(name);
    }
  }

  return {
    customDroids: mergedDroids,
  };
}
