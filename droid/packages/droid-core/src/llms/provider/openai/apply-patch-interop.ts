import { TOOL_LLM_ID_APPLY_PATCH } from '@factory/droid-sdk-core/protocol/tools';

const OPENAI_APPLY_PATCH_MULTI_FILE_DESCRIPTION =
  'The `apply_patch` tool can be used to create, edit, delete, or move files; a single patch may span multiple files. This is a FREEFORM tool, so do not wrap the patch in JSON.';

// "file_op" (not "hunk") for top-level operations: the long tool
// instructions reserve "hunk" for @@ change sections, and the model reads
// both surfaces.
const OPENAI_APPLY_PATCH_MULTI_FILE_GRAMMAR = `start: begin_patch file_op+ end_patch
begin_patch: "*** Begin Patch" LF
end_patch: "*** End Patch" LF?

file_op: add_file_op | delete_file_op | update_file_op
add_file_op: "*** Add File: " filename LF add_line+
delete_file_op: "*** Delete File: " filename LF
update_file_op: "*** Update File: " filename LF change_move? change?

filename: /(.+)/
add_line: "+" /(.*)/ LF -> line

change_move: "*** Move to: " filename LF
change: (change_context | change_line)+ eof_line?
change_context: ("@@" | "@@ " /(.+)/) LF
change_line: ("+" | "-" | " ") /(.*)/ LF
eof_line: "*** End of File" LF

%import common.LF
`;

export function isApplyPatchToolName(name: string): boolean {
  return name === TOOL_LLM_ID_APPLY_PATCH;
}

export function normalizeApplyPatchToolName(name: string): string {
  return isApplyPatchToolName(name) ? TOOL_LLM_ID_APPLY_PATCH : name;
}

export function getApplyPatchInputFromParameters(
  parameters: Record<string, unknown>
): string {
  const input = parameters.input;
  return typeof input === 'string' ? input : '';
}

export function getOpenAIApplyPatchCustomToolDescription(): string {
  return OPENAI_APPLY_PATCH_MULTI_FILE_DESCRIPTION;
}

export function getOpenAIApplyPatchCustomToolFormat(): {
  type: 'grammar';
  syntax: 'lark';
  definition: string;
} {
  return {
    type: 'grammar',
    syntax: 'lark',
    definition: OPENAI_APPLY_PATCH_MULTI_FILE_GRAMMAR,
  };
}
