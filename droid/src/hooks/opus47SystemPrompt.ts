export function noUnnecessaryCommentsSpec(): string {
  return `Comments: add one only when the reason behind the code is not obvious from the code itself - a hidden constraint, a subtle invariant, a workaround for a specific bug, or behavior that would surprise a future reader. Do not narrate what code does, and do not reference the current task, PR, or caller in a comment; that context lives outside the code and goes stale.`;
}
