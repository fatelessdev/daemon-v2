import { createContext } from 'react';

/**
 * True under a surface that draws the main chat's prompt components in its
 * own frame and keeps Tab and Alt/Option+W to itself, and Ctrl+O unless a
 * confirmation's diffs take it. Under it a prompt's key handler runs after
 * the surface's, and its help line leaves out the keys the surface keeps and
 * the main chat's approval details.
 */
export const PromptHostContext = createContext(false);
