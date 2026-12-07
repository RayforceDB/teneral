import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shares } from '../../body/adaptive-budget';
import { episodes, GAP_MS } from '../../brain/episodes';
import { EPISODE_KIND } from '../../brain/remembered';
import { frameFrom } from '../../brain/frame';
import { sizeOf } from '../../brain/logbook';
import { assembleLive, frameOf, narrow } from '../../brain/memory';
import { journalPast } from '../../brain/past';
import { toResponsesInput } from '../../brain/provider';
import type { JournalEvent, EventBody } from '../../brain/journal';

// No model or cache: measure the bytes of the Responses input items themselves.
test('growing one live exchange leaves a long common input prefix between pressure cuts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prefix-'));
  try {
    const path = join(dir, 'synthetic.jsonl');
    const events: JournalEvent[] = [];
    let time = Date.UTC(2025, 0, 1);
    function add(body: EventBody, gap = 1) {
      time += gap;
      events.push({ ...body, v: 1, id: `e${events.length}`, gen: 'g', ts: new Date(time).toISOString() } as JournalEvent);
    }
    for (let i = 0; i < 160; i++) {
      add({ type: 'stimulus', source: 'terminal', text: `episode ${i}: ` + 'x'.repeat(1600) }, GAP_MS + 1);
      add({ type: 'assistant', text: 'done', toolCalls: [] });
    }
    for (const e of episodes(events).filter(e => e.closed)) add({ type: 'note', kind: EPISODE_KIND, data: { from: e.first, to: e.last, start: e.start, end: e.end, title: `record ${e.first}`, text: 'remembered '.repeat(30), outcome: 'done' } });
    add({ type: 'stimulus', source: 'terminal', text: 'Continue the synthetic exchange.' }, GAP_MS + 1);
    writeFileSync(path, events.map(e => JSON.stringify(e)).join('\n') + '\n');
    const past = journalPast(path), budget = 200_000, system = 'fixed', view = shares(budget);
    let prev: Buffer = Buffer.alloc(0);
    const prefixes: number[] = [];
    const spare: number[] = [];
    for (let i = 0; i < 24; i++) {
      const id = `c${i}`;
      add({ type: 'assistant', text: '', toolCalls: [{ id, name: 'lookup', args: {} }] });
      add({ type: 'tool.result', callId: id, ok: true, output: 'y'.repeat(1750) });
      appendFileSync(path, events.slice(-2).map(e => JSON.stringify(e)).join('\n') + '\n');
      const frame = frameFrom(past, budget - system.length, view);
      expect(frame.first).toBeGreaterThan(0);
      const messages = assembleLive(frame, system, budget, undefined, view);
      expect(messages).toContainEqual({ role: 'user', content: 'Continue the synthetic exchange.' });
      expect(messages.at(-1)).toEqual({ role: 'tool', tool_call_id: id, content: 'y'.repeat(1750) });
      const left = budget - messages.reduce((sum, m) => sum + sizeOf(m), 0);
      expect(left).toBeGreaterThanOrEqual(0);
      // Stability must not come from discarding most of the available history.
      expect(left).toBeLessThan(budget / 5);
      spare.push(left);
      const narrowed = narrow(frameOf(events), budget - system.length, view, false);
      expect(assembleLive(narrowed, system, budget, undefined, view)).toEqual(messages);
      const bytes = Buffer.from(JSON.stringify(toResponsesInput(messages).input));
      let j = 0;
      while (j < prev.length && j < bytes.length && prev[j] === bytes[j]) j++;
      if (i) prefixes.push(j);
      prev = bytes;
    }
    // Cross a real cut, and leave room for several more results after it.
    const cut = prefixes.findIndex(n => n < 100_000);
    expect(cut).toBeGreaterThanOrEqual(0);
    expect(spare[cut + 1]!).toBeGreaterThan(10_000);
    expect(prefixes.filter(n => n > 100_000).length).toBeGreaterThanOrEqual(21);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
