/** What the recorder answers a dry run's calls with. The oracle runs a program once, under Taint. */
export enum DryRunValuation {
  /** A tracked unknown, so everything it reaches is marked. */
  Taint = 'taint',
  /** The real bindings, with the instrumentation in place; the harness's equivalence check. */
  Real = 'real',
}

/**
 * Which side of a wrapper a source edit writes. At one offset a closing edit
 * precedes any opening one.
 */
export enum SourceEditKind {
  Start = 'start',
  End = 'end',
}
