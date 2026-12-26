import { expect, test } from 'bun:test';
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JournalEvent } from '../../brain/journal';
import { LEAST, WHO_ASKED_KIND, soulWritten, whoNow } from '../../brain/self';

// The question who it is now, brought by what the agent lived through since it last wrote of itself.

const T = Date.parse('2026-12-01T00:00:00.000Z'), HOUR = 3_600_000;
let n = 0;
const note = (kind: string, hour: number, data: unknown = {}): JournalEvent => ({ type: 'note', kind, data, v: 1, id: `s${++n}`, ts: new Date(T + hour * HOUR).toISOString(), gen: 'g' }) as JournalEvent;
const lived = (from: number, count: number) => Array.from({ length: count }, (_, i) => note('memory.episode.v1', from + i, { title: `day ${from + i}` }));

test('the question comes once enough was lived since the soul was written, with what that was', () => {
  expect(whoNow(lived(1, LEAST - 1), T)).toBeNull();
  const asks = whoNow(lived(1, LEAST), T)!;
  expect(asks.lived).toBe(LEAST);
  // From the whole of that time, not its last hours.
  expect(asks.text).toContain('- day 1\n');
  expect(asks.text).toContain('- day 36\n');
  expect(asks.text.match(/^- /gm)).toHaveLength(8);
});

test('no calendar brings it: a quiet life is not asked however long it lasts', () => {
  expect(whoNow(lived(1, 5), T)).toBeNull();
  expect(whoNow([...lived(1, 5), note('memory.episode.v1', 24 * 365)], T)).toBeNull();
});

test('a longer life takes more to change: a fifth of what was lived before', () => {
  const old = lived(-1000, 1000);
  expect(whoNow([...old, ...lived(1, 199)], T)).toBeNull();
  expect(whoNow([...old, ...lived(1, 200)], T)?.lived).toBe(1200);
});

test('writing the soul, or having been asked, begins it anew', () => {
  const events = lived(1, 60);
  expect(whoNow(events, T + 50 * HOUR)).toBeNull();
  expect(whoNow([...events, note(WHO_ASKED_KIND, 61)], T)).toBeNull();
  expect(whoNow([...events, note(WHO_ASKED_KIND, 61), ...lived(62, LEAST)], T)).not.toBeNull();
});

test('without a SOUL.md there is nothing to compare: the agent is not born yet', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-self-'));
  expect(soulWritten(dir)).toBeNull();
  expect(whoNow(lived(1, 100), null)).toBeNull();
  writeFileSync(join(dir, 'SOUL.md'), 'I am Pip.');
  utimesSync(join(dir, 'SOUL.md'), T / 1000, T / 1000);
  expect(soulWritten(dir)).toBe(T);
});
