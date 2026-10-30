import { getI18n } from '@/i18n';

export function pickRandomPlaceholder(): string {
  const i18n = getI18n();
  const prompts: string[] = [];
  let index = 0;
  while (i18n.exists(`common:placeholders.prompt${index}`)) {
    prompts.push(i18n.t(`common:placeholders.prompt${index}`));
    index += 1;
  }
  if (prompts.length === 0) return '';
  return prompts[Math.floor(Math.random() * prompts.length)] ?? '';
}
