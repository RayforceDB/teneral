import { expect, test, describe } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { usesProjection, usedFrom } from '../../brain/uses-table';
import { openStore } from '../../brain/store';
import { library, ray } from './rayforce';
import type { JournalEvent } from '../../brain/journal';

let n = 0;
const ev = (body: Record<string, unknown>): JournalEvent =>
  ({ v: 1, id: `u${++n}`, ts: new Date(Date.parse('2026-04-01T00:00:00.000Z') + n * 3_600_000).toISOString(), gen: 'g1', ...body }) as JournalEvent;

function writeJournal(path: string, events: JournalEvent[]) {
  writeFileSync(path, events.map(e => JSON.stringify(e)).join('\n') + '\n');
}

describe('uses-table', () => {
  test('usedFrom returns an empty map when the store has no projections', () => {
    if (!library) return;
    const dir = mkdtempSync(join(tmpdir(), 'uses-test-'));
    try {
      const journal = join(dir, 'journal.jsonl');
      writeJournal(journal, [ev({ type: 'stimulus', source: 'terminal', text: 'hello' })]);
      const r = ray();
      const store = openStore(r, journal, dir, []);
      store.sync();
      store.settle();
      const result = usedFrom(r);
      expect(result.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('usedFrom counts opens when projections are bound', () => {
    if (!library) return;
    const dir = mkdtempSync(join(tmpdir(), 'uses-test-'));
    try {
      const journal = join(dir, 'journal.jsonl');
      writeJournal(journal, [
        ev({ type: 'stimulus', source: 'terminal', text: 'hello' }),
        ev({ type: 'tool.intent', name: 'open', args: { event: 'abc-123' } }),
        ev({ type: 'tool.intent', name: 'open', args: { event: 'abc-123' } }),
        ev({ type: 'tool.intent', name: 'open', args: { event: 'def-456' } }),
      ]);
      const r = ray();
      const proj = usesProjection();
      const store = openStore(r, journal, dir, [proj]);
      store.sync();
      store.settle();
      const result = usedFrom(r);
      expect(result.get('abc-123')).toBe(2);
      expect(result.get('def-456')).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
