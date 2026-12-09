import { expect, test } from 'bun:test';
import { GATHER_MS, gathered, together } from '../../body/gather';

test('an ending is told at once when nothing more runs, and otherwise once it has waited for the rest', () => {
  expect(gathered(1_000, 1_000, false)).toBe(true);
  expect(gathered(1_000, 1_000, true)).toBe(false);
  expect(gathered(1_000, 1_000 + GATHER_MS - 1, true)).toBe(false);
  expect(gathered(1_000, 1_000 + GATHER_MS, true)).toBe(true);
});

test('what ended is told as one wake, each part as it would have been told alone', () => {
  expect(together([null, null])).toBeNull();
  expect(together([null, { source: 'work', text: 'a' }])).toEqual({ source: 'work', text: 'a' });
  expect(together([{ source: 'work', text: 'a' }, { source: 'work', text: 'b' }])).toEqual({ source: 'work', text: 'a\n\nb' });
});
