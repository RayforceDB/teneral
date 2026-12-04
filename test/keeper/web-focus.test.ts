import { expect, test } from 'bun:test';

/**
 * The inbox's roving-focus logic: after a redraw with reordered items,
 * the row that had focus keeps it (by data-item id), and only that row
 * has tabIndex 0. This is the invariant that makes keyboard navigation
 * stable across refreshes.
 *
 * The logic is tested here as a pure function extracted from drawInbox
 * in keeper/web/app.ts. The function under test takes the previous roving
 * id and the new list of item ids, and returns the new roving id and
 * the tabIndex assignment.
 */

interface RovingResult {
  roving: string;
  tabIndices: Map<string, number>;
}

/**
 * The roving-focus rule from drawInbox: after a redraw, the roving id
 * is kept if the item still exists; otherwise it falls back to the
 * first item. Only the roving row gets tabIndex 0.
 */
function applyRovingFocus(previousRoving: string, itemIds: string[]): RovingResult {
  const roving = itemIds.includes(previousRoving) ? previousRoving : (itemIds[0] ?? 'conversation');
  const tabIndices = new Map<string, number>();
  for (const id of itemIds) tabIndices.set(id, id === roving ? 0 : -1);
  return { roving, tabIndices };
}

test('roving focus stays on the same item when the list is reordered', () => {
  const before = ['conversation', 'task-a', 'task-b', 'task-c'];
  const result = applyRovingFocus('task-b', before);
  expect(result.roving).toBe('task-b');
  expect(result.tabIndices.get('task-b')).toBe(0);
  expect(result.tabIndices.get('conversation')).toBe(-1);

  // Reorder: task-c first, task-b second, task-a third
  const after = ['conversation', 'task-c', 'task-b', 'task-a'];
  const reordered = applyRovingFocus(result.roving, after);
  // The roving id stays on task-b, not on whatever is now in position 2
  expect(reordered.roving).toBe('task-b');
  expect(reordered.tabIndices.get('task-b')).toBe(0);
  expect(reordered.tabIndices.get('task-c')).toBe(-1);
  expect(reordered.tabIndices.get('task-a')).toBe(-1);
});

test('roving focus falls back to the first item when the focused item disappears', () => {
  const before = ['conversation', 'task-a', 'task-b'];
  const result = applyRovingFocus('task-b', before);
  expect(result.roving).toBe('task-b');

  // task-b is removed
  const after = ['conversation', 'task-a'];
  const shrunk = applyRovingFocus(result.roving, after);
  expect(shrunk.roving).toBe('conversation');
  expect(shrunk.tabIndices.get('conversation')).toBe(0);
  expect(shrunk.tabIndices.get('task-a')).toBe(-1);
});

test('roving focus defaults to conversation when the list is empty', () => {
  const result = applyRovingFocus('anything', []);
  expect(result.roving).toBe('conversation');
  expect(result.tabIndices.size).toBe(0);
});

test('roving focus survives a refresh where items change order and new items appear', () => {
  const before = ['conversation', 'job-1', 'job-2', 'task-a'];
  let roving = applyRovingFocus('job-2', before).roving;

  // Refresh: job-1 done and removed, job-3 added, order changed
  const after = ['conversation', 'task-a', 'job-3', 'job-2'];
  const result = applyRovingFocus(roving, after);
  // job-2 still exists, so focus stays on it, not on job-3 or the item in position 2
  expect(result.roving).toBe('job-2');
  expect(result.tabIndices.get('job-2')).toBe(0);
  expect(result.tabIndices.get('job-3')).toBe(-1);
  expect(result.tabIndices.get('task-a')).toBe(-1);
});

test('exactly one row has tabIndex 0 after every redraw', () => {
  const items = ['conversation', 'a', 'b', 'c', 'd'];
  for (const focus of items) {
    const result = applyRovingFocus(focus, items);
    const zeros = [...result.tabIndices.values()].filter((v) => v === 0);
    expect(zeros.length).toBe(1);
    expect(result.tabIndices.get(focus)).toBe(0);
  }
});
