import { expect } from 'bun:test';
import type { JournalEvent } from '../../brain/journal';
import { waitsOf } from '../../brain/measures';
import { workedProjection } from '../../brain/worked-table';

export function checkWaits(events: JournalEvent[], expected: number[], checkpoint?: number, measureSize: boolean | ((state: string) => void) = false) {
  let p = workedProjection();
  events.forEach((e, i) => {
    p.step(e, i + 1);
    if (i !== checkpoint) return;
    if (typeof measureSize === "function") measureSize(String(p.tables().state!.data!.data[0]));
    else if (measureSize) {
      const state = String(p.tables().state!.data!.data[0]);
      const open = JSON.parse(state).open;
      expect(open.tail.length).toBeLessThanOrEqual(64);
      expect(Buffer.byteLength(state)).toBeLessThan(6144);
      expect(Buffer.byteLength(JSON.stringify(open))).toBeLessThan(6144);
    }
    const tables = Object.fromEntries(Object.entries(p.tables()).map(([name, cols]) => [name, {
      names: Object.keys(cols), rows: Object.values(cols)[0]!.data.length,
      columns: Object.fromEntries(Object.entries(cols).map(([k, c]) => [k, c.data.slice()])),
    }]));
    p = workedProjection();
    p.restore!(tables);
  });
  const delay = p.tables().waits!.delay!;
  if (delay.type !== 'i64') throw new Error('expected integer delays');
  expect(Array.from(delay.data, Number)).toEqual(expected);
  const times = expected.filter(n => n >= 0).sort((a, b) => a - b);
  expect(waitsOf(events, 0)).toEqual({ answered: times.length, unknown: expected.filter(n => n === -3).length, median: times[Math.floor((times.length-1)/2)] ?? 0, p90: times[Math.floor(times.length*0.9)] ?? 0, lines: expected.length, conditionalUpdates: 0, wordless: expected.filter(n => n === -1).length, longest: Math.max(0, ...expected) });
}
