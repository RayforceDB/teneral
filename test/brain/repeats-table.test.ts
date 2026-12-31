import { expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JournalEvent } from '../../brain/journal';
import { MEASURES, freshOf, measure, workedOf, type Measure, type Repeated, type Source } from '../../brain/measures';
import { journalPast, projections, storePast } from '../../brain/past';
import { openStore } from '../../brain/store';
import { knownProjection } from '../../brain/known-table';
import { repeatsFrom, repeatsOf, repeatsProjection, sayings, type Repeat } from '../../brain/repeats-table';
import { SELF_KIND, WORKING_KIND } from '../../brain/working';
import { library, ray } from './rayforce';

const HOUR = 3_600_000, DAY = 24 * HOUR, T0 = Date.parse('2026-12-20T08:00:00.000Z');
let n = 0;
const note = (at: number, kind: string, data: unknown): JournalEvent => ({ v: 1, id: `r${++n}`, ts: new Date(at).toISOString(), gen: 'g', type: 'note', kind, data }) as JournalEvent;
const meant = (id: string, at = T0 - HOUR): JournalEvent => ({ ...note(at, 'memory.intention.v1', { text: `Carry out ${id}`, origin: 'own' }), id }) as JournalEvent;
const done = (at: number, intention: string): JournalEvent => note(at, 'memory.intention.done.v1', { intention, how: 'sent' });
const memory = (at: number, text: string): JournalEvent => note(at, 'memory.episode.v1', { from: 'a', to: 'b', text });
const work = (at: number, intention: string, next: string, evidence = ''): JournalEvent => note(at, 'memory.work.v1', { intention, work: { status: 'waiting', next, evidence, attempts: 0, resumeAt: 0 } });

/** Four days: a state said once and said again, in other words, by several commitments and memories, among work that goes on. */
function life(): JournalEvent[] {
  const out: JournalEvent[] = ['p0', 'p1', 'p2', 'p3', 'w0', 'w1', 'w2', 'w3', 'w4'].map((id) => meant(id));
  for (let h = 0; h < 96; h += 3) {
    const at = T0 + h * HOUR;
    const words = ['alpha', 'birch', 'cedar', 'delta', 'ember', 'fjord', 'grove', 'heath'];
    // Words that go with anything are common in a life: here they are too.
    out.push(work(at + 30_000, `v${h}`, ['stays', 'remains', 'still', 'preserve'].map((w, i) => `${words[(h + i) % 8]} ${words[(h / 3 + 2 * i) % 8]}ry ${w} open`).join('; '), ['stays', 'remains', 'still', 'preserve'].map((w, i) => `${words[(h + 2 * i + 1) % 8]}s ${w} ${words[(h / 3 + i) % 8]}ish`).join('; ')));
    out.push(work(at, `w${h % 5}`, `Look at the ${words[h % 7]} branch; read ${words[(h + 3) % 8]} once more`, `Checks of ${words[h % 8]} passed`));
    if (h >= 24) out.push(work(at + 60_000, `p${h % 4}`, `Offer ${words[h % 6]} later. ${h % 2 ? 'Publication stays off' : 'Preserve publication off'}.`, 'publication off; publication off'));
    if (h % 12 === 0 && h >= 24) out.push(memory(at + 120_000, `I finished ${words[h % 5]}. Publication remains off.`));
    if (h === 60) out.push(done(at + 180_000, 'p0'));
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
  expect(found[0]).toMatchObject({ first: first.id, since: Date.parse(first.ts), works: 4, open: 3 });
  // The one that was closed is written on and stays closed; a note that says it twice is one note.
  expect(found[0]!.notes).toBe(events.filter((e) => JSON.stringify(e).includes('ublication')).length);
  // Not yet for most of a day, and no longer in the last: nothing to tell.
  expect(repeatsOf(events, T0 + 40 * HOUR).some((r) => /publication/i.test(r.text))).toBe(false);
  expect(repeatsOf(events, at + 2 * DAY)).toEqual([]);
});

test('what a look ahead put behind a step is not said again by it', () => {
  const events = Array.from({ length: 8 }, (_, i) => work(T0 + i * 6 * HOUR, `w${i}`, `Go on with part ${i} (It stood waiting for: the harbour gate is shut)`));
  expect(repeatsOf(events, T0 + 48 * HOUR)).toEqual([]);
});

const tablesOf = (events: JournalEvent[], from = 0, made = [repeatsProjection(), knownProjection()]) => {
  events.forEach((e, i) => { if (i >= from) for (const p of made) p.step(e, i); });
  for (const p of made) for (const [name, columns] of Object.entries(p.tables())) ray().bind(`mem_${p.name}_${name}`, columns);
  return made;
};
/** What both readings say of a journal at a moment, held to be the same where there is a database. */
const both = (events: JournalEvent[], at: number): Repeat[] => {
  const plain = repeatsOf(events, at);
  if (library) { tablesOf(events); expect(repeatsFrom(ray(), at)).toEqual(plain); }
  return plain;
};

test.skipIf(!library)('the database finds the same as the plain reading, also from tables read back, and as the days go', () => {
  const events = life();
  for (const at of [T0, T0 + 50 * HOUR, T0 + 70 * HOUR, T0 + 96 * HOUR, T0 + 100 * DAY]) both(events, at);
  tablesOf(events);
  expect(repeatsFrom(ray(), T0 + 96 * HOUR).length).toBeGreaterThan(0);
  const again = [repeatsProjection(), knownProjection()];
  for (const [p, names] of [[again[0]!, ['lines', 'words', 'works', 'gone']], [again[1]!, ['facts', 'intentions', 'gone', 'puts']]] as const) p.restore(Object.fromEntries(names.map((t) => [t, ray().table(`mem_${p.name}_${t}`)])));
  const more = [...events, work(T0 + 97 * HOUR, 'p1', 'Publication still off')];
  tablesOf(more, events.length, again);
  expect(repeatsFrom(ray(), T0 + 98 * HOUR)).toEqual(repeatsOf(more, T0 + 98 * HOUR));
});

test('what was withdrawn or forgotten is not told, not counted, and not the first of anything', () => {
  const said = Array.from({ length: 5 }, (_, i) => memory(T0 + i * 6 * HOUR, 'The harbour gate is shut.'));
  const at = T0 + 26 * HOUR, take = (...ids: string[]): JournalEvent => note(at - HOUR, 'memory.withdraw.v1', { ids });
  expect(both(said, at)).toMatchObject([{ notes: 5, first: said[0]!.id }]);
  expect(both([...said, take(...said.map((e) => e.id))], at)).toEqual([]);
  // One of them, the first: four are left, and it began with the second. Two of them: too few to tell.
  expect(both([...said, take(said[0]!.id)], at)).toMatchObject([{ notes: 4, first: said[1]!.id, since: Date.parse(said[1]!.ts) }]);
  expect(both([...said, take(said[2]!.id, said[3]!.id)], at)).toEqual([]);
  // A commitment with all that was written in it, and what is written in it after.
  const held = Array.from({ length: 5 }, (_, i) => work(T0 + i * 6 * HOUR, 'k1', 'The harbour gate is shut'));
  for (const kind of ['memory.withdraw.v1', 'memory.forget.v1']) expect(both([meant('k1'), ...held.slice(0, 4), note(T0 + 20 * HOUR, kind, { ids: ['k1'] }), held[4]!], at)).toEqual([]);
});

test('a late word in a closed commitment counts as said and does not open it', () => {
  const at = T0 + 25 * HOUR, told = (h: number): JournalEvent => work(at - h * HOUR, 'k2', 'The harbour gate is shut');
  const [a, b, c, late] = [told(24), told(18), told(12), told(0.02)];
  expect(both([meant('k2'), a!, b!, c!, late!], at)).toMatchObject([{ notes: 4, works: 1, open: 1 }]);
  expect(both([meant('k2'), a!, b!, c!, done(at - 6 * HOUR, 'k2'), late!], at)).toMatchObject([{ notes: 4, works: 1, open: 0 }]);
});

test('first and last go by the order of the journal, each with its own time, whatever the clock said', () => {
  const at = T0 + 25 * HOUR, told = (minutes: number): JournalEvent => work(at - minutes * 60_000, 'k3', 'The harbour gate is shut');
  // From the first written to the last it is a minute short of the time, though the earliest clock is a minute further back.
  expect(both([meant('k3'), ...[1080, 1081, 500, 1].map(told)], at)).toEqual([]);
  const enough = [1081, 1090, 500, 1].map(told);
  expect(both([meant('k3'), ...enough], at)).toMatchObject([{ first: enough[0]!.id, since: Date.parse(enough[0]!.ts) }]);
  // The last written is what says whether it is said still.
  expect(both([meant('k3'), ...[3000, 2000, 1, 1500].map(told)], at)).toEqual([]);
});

test.skipIf(!library)('a word that stands in everything said does not bring each thing to every other', () => {
  const letters = (i: number): string => [...String(i).padStart(4, '0')].map((d) => 'bcdfghjklm'[Number(d)]).join('');
  const events = Array.from({ length: 6000 }, (_, i) => work(T0 + (i % 1500) * 60_000, 'k4', `harbour ${letters(i % 3000)}; harbour ${letters((i + 1500) % 3000)}`));
  tablesOf(events);
  const began = performance.now();
  expect(repeatsFrom(ray(), T0 + 26 * HOUR)).toEqual(repeatsOf(events, T0 + 26 * HOUR));
  expect(ray().table('(select {from: rpt_p n: (count seed)})').columns.n![0]).toBe(3000n);
  expect(performance.now() - began).toBeLessThan(20_000);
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
  // Withdrawn after it was written to disk: asked at once, and from a store opened anew.
  const first = later.find((r) => /publication/i.test(r.text))!.first;
  appendFileSync(journal, `${JSON.stringify(note(at + 90_000, 'memory.withdraw.v1', { ids: [first, 'p1'] }))}\n`);
  const without = journalPast(journal).repeats(at + HOUR);
  expect(without.some((r) => r.first === first)).toBe(false);
  expect(stored.repeats(at + HOUR)).toEqual(without);
  expect(storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false).repeats(at + HOUR)).toEqual(without);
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
  // Within the day nothing is counted at all.
  const never = { ...source(at + HOUR, [counted, looked], []), repeats: (): Repeat[] => { throw new Error('counted'); } };
  expect(m.count(never)).toEqual({ all: 1, due: [] });
  expect(m.count(source(at + DAY, [counted, looked], [old, fresh]))!.due).toEqual([fresh]);
  expect(m.count(source(at + 2 * DAY + 2000, [counted, looked], [old]))!.due).toEqual([old]);
  expect(m.count(source(at, [], []))).toBeNull();
  // When it speaks it is news, though it stood at the last look too; when it does not, nothing is told.
  const told = measure(source(at + DAY, [counted, looked], [old, fresh]), [m] as never).told;
  expect(freshOf(told, { repeated: 1 })).toEqual(['repeated']);
  expect(measure(source(at + HOUR, [counted, looked], [old]), [m] as never).told).toEqual({});
});

test('closed routine steps cannot fill every place ahead of repeated evidence and memories', () => {
  const ids = Array.from({ length: 41 }, (_, i) => `job${i}`);
  const events = [...ids, 'live', 'finished'].map(id => meant(id));
  for (let h = 0; h <= 24; h += 6) {
    const at = T0 + h * HOUR;
    for (const [i, id] of ids.entries()) {
      const tag = String.fromCharCode(97 + Math.floor(i / 26), 97 + i % 26);
      events.push(work(at, id, `Check the passenger list; check ${tag}route ${tag}entry`));
    }
    if (h === 0) continue;
    events.push(work(at, 'live', 'The ferry is unavailable'), memory(at, 'The lighthouse remains dark'),
      work(at, 'finished', 'Check again', 'The harbour gate is shut'));
  }
  events.push(...[...ids, 'finished'].map(id => done(T0 + 25 * HOUR, id)));
  const rows = both(events, T0 + 26 * HOUR);
  expect(rows.find(r => r.text === 'Check the passenger list')).toMatchObject({ works: 41, open: 0 });
  expect(rows.find(r => r.text === 'The ferry is unavailable')).toMatchObject({ works: 1, open: 1 });
  expect(rows.map(r => r.text)).toEqual(expect.arrayContaining(['The lighthouse remains dark', 'The harbour gate is shut']));
});
