import { expect, test } from 'bun:test';
import { withoutMarks } from '../../brain/quiet';

test('a reply is shown to its owner without the marks at the ends of its lines, and with those in its sentences', () => {
  expect(withoutMarks('I still need your word for the repair. I7346330d I6f40c325\n\nNext I am reducing the cost of notifications. R20261217'))
    .toBe('I still need your word for the repair.\n\nNext I am reducing the cost of notifications.');
  expect(withoutMarks('Done.\n\nI7346330d\nR20261217')).toBe('Done.');
  expect(withoutMarks('Done. (R20261217)')).toBe('Done.');
  // What the agent says of a thing by its mark, a commit and a number are its words.
  for (const kept of ['The task I7346330d waits for review, and so does the other.', 'See commit abcdef12 and PR #2996.', 'Merged at 38efbba4a.', 'Ready by R20261217T10 or so']) expect(withoutMarks(kept)).toBe(kept);
});
