import { MetaError } from '@factory/logging/errors';

import type { SourceEdit } from '@/repl/types';
import { SourceEditKind } from '@/repl/worker/enums';

import type { Node } from 'acorn';

/** Text edits over one source, applied together so every offset stays an offset in the original. */
export class SourceEdits {
  private readonly edits: SourceEdit[] = [];

  /** Open `node` with `open` and close it with `close`. */
  wrap(node: Node, open: string, close: string): void {
    const span = node.end - node.start;
    this.insert(node.start, open, span);
    this.insert(node.end, close, span, SourceEditKind.End);
  }

  insert(
    at: number,
    text: string,
    span: number,
    kind = SourceEditKind.Start
  ): void {
    this.edits.push({
      start: at,
      end: at,
      text,
      kind,
      span,
      seq: this.edits.length,
    });
  }

  /**
   * Replace a range. A replacement that opens or closes a wrapper around a
   * node names the node's span, so it orders like an insertion of that kind.
   */
  replace(
    start: number,
    end: number,
    text: string,
    order: { kind: SourceEdit['kind']; span: number } = {
      kind: SourceEditKind.Start,
      span: end - start,
    }
  ): void {
    this.edits.push({
      start,
      end,
      text,
      kind: order.kind,
      span: order.span,
      seq: this.edits.length,
    });
  }

  apply(source: string): string {
    const edits = [...this.edits].sort((a, b) => {
      if (a.start !== b.start) return a.start - b.start;
      if (a.kind !== b.kind) return a.kind === SourceEditKind.End ? -1 : 1;
      if (a.kind === SourceEditKind.End) {
        return a.span !== b.span ? a.span - b.span : a.seq - b.seq;
      }
      // Among openers at one offset the later-registered one is the outer:
      // acorn-walk reports children before their parents.
      return a.span !== b.span ? b.span - a.span : b.seq - a.seq;
    });
    const pieces: string[] = [];
    let cursor = 0;
    for (const { start, end, text } of edits) {
      if (start < cursor) {
        throw new MetaError('Script source edits overlap', { index: start });
      }
      pieces.push(source.slice(cursor, start), text);
      cursor = end;
    }
    pieces.push(source.slice(cursor));
    return pieces.join('');
  }
}
