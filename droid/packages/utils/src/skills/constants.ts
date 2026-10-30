/**
 * Locale-independent marker embedded in skill-creation session titles.
 * Detection code (success metrics, session labelling) checks for this constant
 * instead of a translated prefix so it works regardless of UI language and
 * regardless of which client (CLI, desktop, web) started the session.
 */
export const SKILL_CREATION_TITLE_MARKER = '[skill-creation]';
