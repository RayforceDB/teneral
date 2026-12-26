import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { roomOf } from '../../body/room';

test('the room is read of the places that are there, with what lies in the temporary directory; of none, nothing is said', () => {
  const temp = mkdtempSync(join(tmpdir(), 'room-'));
  for (const name of ['a', 'b', '.c']) writeFileSync(join(temp, name), '');
  const room = roomOf([join(temp, 'not-there'), temp], temp)!;
  expect(room.total).toBeGreaterThan(0);
  expect(room.free).toBeGreaterThanOrEqual(0);
  expect(room.free).toBeLessThanOrEqual(room.total);
  expect(room).toMatchObject({ temp, entries: 3 });
  expect(roomOf([temp], join(temp, 'not-there'))!.entries).toBe(0);
  expect(roomOf([join(temp, 'not-there')], temp)).toBeNull();
});
