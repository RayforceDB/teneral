import { expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JournalEvent } from '../../brain/journal';
import { MEASURES, freshOf, measure, workedOf, type Measure, type Repeated, type Source } from '../../brain/measures';
import { journalPast, projections, storePast } from '../../brain/past';
import { openStore } from '../../brain/store';
import { repeatsFrom, repeatsOf, repeatsProjection, sayings, type Repeat } from '../../brain/repeats-table';
import { SELF_KIND, WORKING_KIND } from '../../brain/working';
import { library, ray } from './rayforce';

const HOUR = 3_600_000, DAY = 24 * HOUR, T0 = Date.parse('2026-12-20T08:00:00.000Z');
let n = 0;
const note = (at: number, kind: string, data: unknown): JournalEvent => ({ v: 1, id: `r${++n}`, ts: new Date(at).toISOString(), gen: 'g', type: 'note', kind, data }) as JournalEvent;
const work = (at: number, intention: string, next: string, evidence = ''): JournalEvent => note(at, 'memory.work.v1', { intention, work: { status: 'waiting', next, evidence, attempts: 0, resumeAt: 0 } });

/** Four days: a state said once and said again, in other words, by several commitments and memories, among work that goes on. */
function life(): JournalEvent[] {
  const out: JournalEvent[] = [];
  for (let h = 0; h < 96; h += 3) {
    const at = T0 + h * HOUR;
    const words = ['alpha', 'birch', 'cedar', 'delta', 'ember', 'fjord', 'grove', 'heath'];
    // Words that go with anything are common in a life: here they are too.
    out.push(work(at + 30_000, `v${h}`, ['stays', 'remains', 'still', 'preserve'].map((w, i) => `${words[(h + i) % 8]} ${words[(h / 3 + 2 * i) % 8]}ry ${w} open`).join('; '), ['stays', 'remains', 'still', 'preserve'].map((w, i) => `${words[(h + 2 * i + 1) % 8]}s ${w} ${words[(h / 3 + i) % 8]}ish`).join('; ')));
    out.push(work(at, `w${h % 5}`, `Look at the ${words[h % 7]} branch; read ${words[(h + 3) % 8]} once more`, `Checks of ${words[h % 8]} passed`));
    if (h >= 24) out.push(work(at + 60_000, `p${h % 4}`, `Offer ${words[h % 6]} later. ${h % 2 ? 'Publication stays off' : 'Preserve publication off'}.`, 'publication off; publication off'));
    if (h % 12 === 0 && h >= 24) out.push(note(at + 120_000, 'memory.episode.v1', { from: 'a', to: 'b', text: `I finished ${words[h % 5]}. Publication remains off.` }));
    if (h === 60) out.push(note(at + 180_000, 'memory.intention.done.v1', { intention: 'p0', how: 'sent' }));
  }
  return out;
}

test('things said are taken from a text by their words, without what is of one case', () => {
  expect(sayings('Publication stays off. Await #12; publication STAYS off, see https://x.y/z\nНе публиковать при TENERAL_PUBLISH=off.').map((s) => s.text)).toEqual(['Publication stays off', 'Не публиковать при TENERAL_PUBLISH=off']);
  expect(sayings('ok. Done. yes')).toEqual([]);
});

test('a state said again in other words is one, with when it was first said, in how many notes, and by what still open', () => {
  const events = life(), at = T0 + 96 * HOUR;
  const found = repeatsOf(events, at).filter((r) => /publication/i.test(r.text));
  expect(found).toHaveLength(1);
  const first = events.find((e) => JSON.stringify(e).includes('ublication'))!;
  expect(found[0]).toMatchObject({ first: first.id, since: Date.parse(first.ts), works: 4 });
  // The one that was closed is written on, and so is open again; a note that says it twice is one note.
  expect(found[0]!.notes).toBe(events.filter((e) => JSON.stringify(e).includes('ublication')).length);
  // Not yet for most of a day, and no longer in the last: nothing to tell.
  expect(repeatsOf(events, T0 + 40 * HOUR).some((r) => /publication/i.test(r.text))).toBe(false);
  expect(repeatsOf(events, at + 2 * DAY)).toEqual([]);
});

test('what a look ahead put behind a step is not said again by it', () => {
  const events = Array.from({ length: 8 }, (_, i) => work(T0 + i * 6 * HOUR, `w${i}`, `Go on with part ${i} (It stood waiting for: the harbour gate is shut)`));
  expect(repeatsOf(events, T0 + 48 * HOUR)).toEqual([]);
});

test.skipIf(!library)('the database finds the same as the plain reading, also from tables read back, and as the days go', () => {
  const events = life();
  const made = repeatsProjection();
  events.forEach((e, i) => made.step(e, i));
  const bind = (p: ReturnType<typeof repeatsProjection>): void => { for (const [name, columns] of Object.entries(p.tables())) ray().bind(`mem_repeats_${name}`, columns); };
  for (const at of [T0, T0 + 50 * HOUR, T0 + 70 * HOUR, T0 + 96 * HOUR, T0 + 100 * DAY]) {
    bind(made);
    expect(repeatsFrom(ray(), at)).toEqual(repeatsOf(events, at));
  }
  expect(repeatsFrom(ray(), T0 + 96 * HOUR).length).toBeGreaterThan(0);
  const again = repeatsProjection();
  again.restore(Object.fromEntries(['lines', 'words', 'works'].map((t) => [t, ray().table(`mem_repeats_${t}`)])));
  const more = work(T0 + 97 * HOUR, 'p1', 'Publication still off');
  again.step(more, events.length);
  bind(again);
  expect(repeatsFrom(ray(), T0 + 98 * HOUR)).toEqual(repeatsOf([...events, more], T0 + 98 * HOUR));
});

test.skipIf(!library)('both kinds of past answer alike', () => {
  const dir = mkdtempSync(join(tmpdir(), 'repeats-'));
  const journal = join(dir, 'journal.jsonl');
  const events = life();
  writeFileSync(journal, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const at = T0 + 96 * HOUR;
  const plain = journalPast(journal).repeats(at);
  expect(plain.some((r) => /publication/i.test(r.text))).toBe(true);
  const stored = storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false);
  expect(stored.repeats(at)).toEqual(plain);
  // Asked of something else after a new note, then of this again; and from what was written to disk.
  appendFileSync(journal, `${JSON.stringify(work(at + 60_000, 'p2', 'Publication still off'))}\n`);
  stored.known();
  const later = journalPast(journal).repeats(at + HOUR);
  expect(later).not.toEqual(plain);
  expect(stored.repeats(at + HOUR)).toEqual(later);
  const store = openStore(ray(), journal, undefined, projections());
  store.persist();
  appendFileSync(journal, `${JSON.stringify(work(at + 120_000, 'p3', 'Publication stays off'))}\n`);
  expect(storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false).repeats(at + HOUR)).toEqual(journalPast(journal).repeats(at + HOUR));
});

test('it is asked of them once a day, of each again only when it has stood twice as long, and only a look carried through counts', () => {
  const m = (MEASURES as unknown as Measure<Repeated>[]).find((x) => x.id === 'repeated')!;
  const one = (text: string, since: number): Repeat => ({ text, was: text, notes: 5, works: 1, open: 1, since, first: `n-${text}` });
  const at = T0 + 10 * DAY;
  const source = (now: number, notes: JournalEvent[], repeats: Repeat[]): Source => ({ at: now, events: () => [], tallied: () => [], worked: workedOf([]), tools: [], lessons: [], called: () => [], notes: (kinds) => notes.filter((e) => e.type === 'note' && kinds.includes(e.kind)), repeats: () => repeats });
  const old = one('the gate is shut', at - 2 * DAY);
  const first = m.count(source(at, [], [old]))!;
  expect(first.due).toEqual([old]);
  expect(m.agent(first, { tools: [] })).toContain('- "the gate is shut": since 2026-12-28 08:00 UTC (`n-the gate is shut`), 5 notes, 1 commitments, 1 of them open');
  const counted = note(at, WORKING_KIND, { repeated: first });
  const looked = note(at + 1000, SELF_KIND, { what: 'review', seen: { repeated: 1 } });
  // A look that failed left no note of itself: it is due still.
  expect(m.count(source(at + HOUR, [counted], [old]))!.due).toEqual([old]);
  // The same day nothing, whatever is new; the next day what is new; two days on, the old one again.
  const fresh = one('the ferry is out', at - DAY);
  expect(m.count(source(at + HOUR, [counted, looked], [old, fresh]))).toEqual({ all: 2, due: [] });
  expect(m.count(source(at + DAY, [counted, looked], [old, fresh]))!.due).toEqual([fresh]);
  expect(m.count(source(at + 2 * DAY + 2000, [counted, looked], [old]))!.due).toEqual([old]);
  expect(m.count(source(at, [], []))).toBeNull();
  // When it speaks it is news, though it stood at the last look too; when it does not, nothing is told.
  const told = measure(source(at + DAY, [counted, looked], [old, fresh]), [m] as never).told;
  expect(freshOf(told, { repeated: 1 })).toEqual(['repeated']);
  expect(measure(source(at + HOUR, [counted, looked], [old]), [m] as never).told).toEqual({});
});
