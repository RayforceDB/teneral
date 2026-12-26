import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { entriesIn, roomOf, type Asked } from '../../body/room';

test('the room is read of the places that are there, with what lies in the temporary directory; of none, nothing is said', () => {
  const temp = mkdtempSync(join(tmpdir(), 'room-'));
  for (const name of ['a', 'b', '.c']) writeFileSync(join(temp, name), '');
  const room = roomOf([join(temp, 'not-there'), temp], temp)!;
  expect(room.total).toBeGreaterThan(0);
  expect(room.free).toBeGreaterThanOrEqual(0);
  expect(room.free).toBeLessThanOrEqual(room.total);
  expect(room).toMatchObject({ place: temp, temp, entries: 3 });
  expect(roomOf([temp], join(temp, 'not-there'))).not.toHaveProperty('entries');
  expect(roomOf([join(temp, 'not-there')], temp)).toBeNull();
  // Counted up to a limit and no further.
  expect(entriesIn(temp, 2)).toBe(2);
});

test('a large disk with plenty left does not hide a small one that is nearly full, whichever is named first', () => {
  const GB = 1024 ** 3;
  const disks: Record<string, ReturnType<Asked>> = {
    '/memory': { free: 60 * GB, total: 2048 * GB, disk: 1 }, '/work': { free: 2 * GB, total: 32 * GB, disk: 2 }, '/tmp-other': { free: 1.9 * GB, total: 2 * GB, disk: 3 }, '/small': { free: 1 * GB, total: 8 * GB, disk: 4 },
  };
  const ask: Asked = (place) => disks[place]!;
  for (const places of [['/memory', '/work'], ['/work', '/memory']]) expect(roomOf(places, '/tmp-other', ask)).toEqual({ place: '/work', free: 2 * GB, total: 32 * GB });
  // Of two that run out, the one with the fewest bytes left.
  expect(roomOf(['/work', '/small', '/memory'], '/tmp-other', ask)!.place).toBe('/small');
  // None runs out: the smallest share is shown.
  expect(roomOf(['/tmp-other', '/memory'], '/tmp-other', ask)).toEqual({ place: '/memory', free: 60 * GB, total: 2048 * GB });
});
