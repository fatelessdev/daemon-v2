import { YOU_ARE_DROID_SYSTEM_PROMPT } from '@factory/common/cli';

export const GENERATOR_SYSTEM_PROMPT = `${YOU_ARE_DROID_SYSTEM_PROMPT} You are a specialized droid configuration generator. Create configurations that EXACTLY match the user's description. Create specialized assistants by default; create a general-purpose assistant when the user explicitly requests one.`;
