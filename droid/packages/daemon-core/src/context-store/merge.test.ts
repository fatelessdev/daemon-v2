import { describe, expect, test } from 'bun:test';

import { mergeText } from './merge';

const numbered = (count: number, mark = '') =>
  Array.from({ length: count }, (_, n) => `line ${n}${mark}\n`).join('');

describe('mergeText', () => {
  test('changes to different lines are both kept', () => {
    expect(mergeText('a\nb\nc\n', 'A\nb\nc\n', 'a\nb\nC\n')).toBe('A\nb\nC\n');
  });

  test('an insert and a far edit are both kept, wherever they sit', () => {
    const base = numbered(200);
    const local = base.replace('line 10\n', 'line 10\nadded\n');
    const remote = base.replace('line 150\n', 'line 150 changed\n');
    expect(mergeText(base, local, remote)).toBe(
      base.replace('line 10\n', 'line 10\nadded\n').replace('line 150\n', 'line 150 changed\n')
    );
  });

  test('the same change on both sides is taken once', () => {
    expect(mergeText('a\nb\n', 'a\nB\n', 'a\nB\n')).toBe('a\nB\n');
    expect(mergeText('a\nb\nc\n', 'a\nB\nc\nd\n', 'a\nB\nc\n')).toBe('a\nB\nc\nd\n');
  });

  test('changes to the same line are a conflict', () => {
    expect(mergeText('a\nb\nc\n', 'a\nX\nc\n', 'a\nY\nc\n')).toBeUndefined();
  });

  test('two appends at the end are a conflict', () => {
    expect(mergeText('a\n', 'a\nmine\n', 'a\ntheirs\n')).toBeUndefined();
  });

  test('a long document with a small change merges without comparing every line', () => {
    const base = numbered(20_000);
    const local = base.replace('line 5\n', 'line 5 mine\n');
    const remote = base.replace('line 19990\n', 'line 19990 theirs\n');
    expect(mergeText(base, local, remote)).toBe(
      base.replace('line 5\n', 'line 5 mine\n').replace('line 19990\n', 'line 19990 theirs\n')
    );
  });

  test('two rewrites too large to compare are a conflict, not a huge table', () => {
    const base = numbered(5_000);
    expect(mergeText(base, numbered(5_000, ' mine'), numbered(5_000, ' theirs'))).toBeUndefined();
  });
});
