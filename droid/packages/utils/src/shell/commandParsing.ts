/**
 * Command parsing utilities for extracting command roots and normalizing commands
 */

import { dequoteShellWord } from './normalizeExecutableToken';

// A shell word that is taken literally: no expansion, substitution, escape, or
// operator can hide inside it. Quoted and bare segments concatenate
// (`--cron="0 * * * *"`); a bare segment is one character so the repetition
// cannot backtrack exponentially on a word that fails to match.
const LITERAL_SHELL_WORD = String.raw`(?:"[^"$\x60\\]*"|'[^']*'|[^\s"'$\x60\\;&|<>()])+`;
const SHELL_ASSIGNMENT = String.raw`[A-Za-z_]\w*=(?:${LITERAL_SHELL_WORD})?`;

/**
 * A literal path to an executable named `name`: bare, or quoted when the
 * path holds spaces, with POSIX or Windows separators.
 */
function literalExecutable(name: string): string {
  return String.raw`(?:"(?:[^"$\x60]*[/\\])?${name}"|'(?:[^']*[/\\])?${name}'|(?:[^\s"'$\x60;&|<>()]*[/\\])?${name})`;
}

/** Environment assignments and an `env` prefix, words separated by `blank`. */
function environmentPrefix(blank: string): string {
  return (
    String.raw`(?:${SHELL_ASSIGNMENT}${blank}+)*` +
    String.raw`(?:env(?:${blank}+(?:-u${blank}+[A-Za-z_]\w*|-i|${SHELL_ASSIGNMENT}))*${blank}+)?`
  );
}

// Words are separated by blanks only: a newline would start a second command.
const SIMPLE_DROID_INVOCATION = new RegExp(
  String.raw`^\s*${environmentPrefix(String.raw`[ \t]`)}` +
    String.raw`${literalExecutable(String.raw`droid(?:\.exe)?`)}((?:[ \t]+${LITERAL_SHELL_WORD})*)\s*$`
);
const LITERAL_SHELL_WORDS = new RegExp(LITERAL_SHELL_WORD, 'g');

/**
 * The dequoted arguments of a command that only runs the `droid` executable
 * with literal words: no pipe, list, redirect, substitution, or continuation.
 * Undefined for anything else, including the droid-dev and droid-local
 * wrappers, which run a checkout of their own choosing.
 */
export function getSimpleDroidCliWords(command: string): string[] | undefined {
  const args = SIMPLE_DROID_INVOCATION.exec(command)?.[1];
  if (args === undefined) return undefined;
  return (args.match(LITERAL_SHELL_WORDS) ?? []).map(dequoteShellWord);
}

/**
 * Strip shell wrapper from command (e.g., bash -c "command")
 */
export function stripShellWrapper(command: unknown): string {
  if (typeof command !== 'string') {
    return '';
  }
  // Match:
  //   <shell> /c <cmd>         (Windows cmd wrapper)
  //   <shell> -c  <cmd>        (standard POSIX wrapper)
  //   <shell> -lc <cmd>        (login + command)
  //   <shell> -xic <cmd>       (multiple short flags ending with 'c')
  // Essentially: any dash-flag group that ends with 'c'
  const pattern = /^\s*(?:sh|bash|zsh|cmd(?:\.exe)?)\s+(?:\/c|-[A-Za-z]*c)\s+/;
  const match = command.match(pattern);
  if (match) {
    let newCommand = command.substring(match[0].length).trim();
    if (
      (newCommand.startsWith('"') && newCommand.endsWith('"')) ||
      (newCommand.startsWith("'") && newCommand.endsWith("'"))
    ) {
      newCommand = newCommand.substring(1, newCommand.length - 1);
    }
    return newCommand;
  }
  return command.trim();
}
