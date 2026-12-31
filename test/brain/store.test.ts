import { expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, rmSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventBody, JournalEvent } from '../../brain/journal';
import { toRayNs } from '../../brain/ray';
import { CURRENT_NOTES, currentMemoryIds } from '../../brain/recall';
import { STORE_VERSION, StoreTorn, dropOtherStores, openStore, scan, storeDir, type Projection } from '../../brain/store';
import { gone } from '../../brain/past';
import { library, ray } from './rayforce';

const real = test.skipIf(library === null);

let n = 0;
const ev = (ts: string, body: EventBody): JournalEvent => ({ v: 1, id: `st${++n}`, ts, gen: 'g1', ...body }) as JournalEvent;
const said = (ts: string, text: string, source = 'terminal') => ev(ts, { type: 'stimulus', source, text });
const replied = (ts: string, text: string) => ev(ts, { type: 'assistant', text, toolCalls: [] });
const line = (e: unknown): string => `${JSON.stringify(e)}\n`;
/** A journal on disk holding `events`, in a directory of its own. */
function journalOf(events: JournalEvent[]): string {
  const path = join(mkdtempSync(join(tmpdir(), 'teneral-store-')), 'journal.jsonl');
  writeFileSync(path, events.map(line).join(''));
  return path;
}
const twoDays = () => [
  said('2026-11-13T10:00:00.000Z', 'привет'), replied('2026-11-13T10:00:05.000Z', 'здравствуй'),
  said('2026-11-14T09:00:00.000Z', 'tick', 'clock'), replied('2026-11-14T09:00:02.500Z', 'nothing to do'),
];

test('the store of a journal lies beside it, in a directory named by the version of its layout', () => {
  expect(storeDir('/a/memory/journal.jsonl')).toBe(`/a/memory/store-v${STORE_VERSION}`);
});

test('the stores of other layouts beside a journal are removed, and nothing else there is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-store-'));
  try {
    const journal = join(dir, 'journal.jsonl');
    writeFileSync(journal, '');
    const mine = `store-v${STORE_VERSION}`;
    for (const name of ['store-v1', `store-v${STORE_VERSION + 1}`, mine, 'store-values', 'images']) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, 'kept'), 'x');
    }
    dropOtherStores(journal);
    expect(readdirSync(dir).sort()).toEqual(['images', 'journal.jsonl', mine, 'store-values'].sort());
    expect(existsSync(join(dir, mine, 'kept'))).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a journal is read as lines with their places in the file', () => {
  const events = twoDays();
  const path = journalOf(events);
  const bytes = readFileSync(path);
  const { lines, end } = scan(path, 0);
  expect(lines.map((l) => l.event.id)).toEqual(events.map((e) => e.id));
  expect(end).toBe(bytes.length);
  // Each place is exactly its line: cut out of the file, it parses as that event, also with letters of more than one byte.
  for (const l of lines) expect(JSON.parse(bytes.toString('utf8', l.off, l.next)).id).toBe(l.event.id);
  expect(lines[0]!.off).toBe(0);
  expect(lines[1]!.off).toBe(lines[0]!.next);
});

test('reading goes on from where it stopped, and a last line still being written is left for the next time', () => {
  const [a, b, c] = twoDays();
  const path = journalOf([a!]);
  const first = scan(path, 0);
  appendFileSync(path, line(b) + JSON.stringify(c).slice(0, 20));
  const second = scan(path, first.end);
  expect(second.lines.map((l) => l.event.id)).toEqual([b!.id]);
  appendFileSync(path, `${JSON.stringify(c).slice(20)}\n`);
  expect(scan(path, second.end).lines.map((l) => l.event.id)).toEqual([c!.id]);
  expect(scan(path, 10_000_000).lines).toEqual([]);
  expect(scan(join(tmpdir(), 'teneral-no-such-journal'), 0)).toEqual({ lines: [], end: 0 });
});

test('a line that is no event is passed over, and what follows it is read', () => {
  const [a, b] = twoDays();
  const path = journalOf([]);
  writeFileSync(path, `${line(a)}{"torn": \n\n"just text"\n{"type":"x"}\n${line(b)}`);
  expect(scan(path, 0).lines.map((l) => l.event.id)).toEqual([a!.id, b!.id]);
});

real('a store is built from the journal: a row an event, a partition a day', () => {
  const events = twoDays();
  const path = journalOf(events);
  const store = openStore(ray(), path);
  expect(store.rebuilt).toBeNull();
  expect(store.count()).toBe(4);
  expect(store.mark()).toBe(readFileSync(path).length);
  expect(readdirSync(storeDir(path)).filter((name) => /^\d/.test(name)).sort()).toEqual(['2026.11.13', '2026.11.14']);

  const all = store.ask('(select {from: events where: (>= date 2000.01.01) id: id ts: ts type: type source: source chars: chars})');
  expect(all.columns.id).toEqual(events.map((e) => e.id));
  expect(all.columns.type).toEqual(['stimulus', 'assistant', 'stimulus', 'assistant']);
  expect(all.columns.source).toEqual(['terminal', '', 'clock', '']);
  expect([...(all.columns.ts as BigInt64Array)]).toEqual(events.map((e) => toRayNs(e.ts)));
  expect(all.columns.chars).toEqual(BigInt64Array.from([6n, 10n, 4n, 13n]));
});

real('a store that fails in the middle of a portion is torn: it says so, takes nothing more in, and the past opens another', () => {
  const events = twoDays();
  const path = journalOf(events.slice(0, 2));
  let fails = false;
  const counting: Projection = {
    name: 'counting', version: 1, reset() {}, restore() {}, tables: () => ({}),
    step() { if (fails) throw new Error('the projection cannot take this'); return false; },
  };
  const store = openStore(ray(), path, undefined, [counting]);
  expect(store.count()).toBe(2);
  fails = true;
  appendFileSync(path, events.slice(2).map(line).join(''));
  let thrown: unknown;
  try { store.sync(); } catch (err) { thrown = err; }
  expect(thrown).toBeInstanceOf(StoreTorn);
  expect((thrown as Error).message).toContain('the projection cannot take this');
  // To whoever holds it that is a database gone: it is closed and another is opened from what was written.
  expect(gone(thrown)).toBe(true);
  // Once torn, always: a later call does not go on with rows numbered as if the portion had not been.
  fails = false;
  expect(() => store.sync()).toThrow(StoreTorn);
});

real('a row says where its line lies, so the event can be read from the journal without reading the rest', () => {
  const events = twoDays();
  const path = journalOf(events);
  const store = openStore(ray(), path);
  const t = store.ask(`(select {from: events where: (== id "${events[1]!.id}") off: off next: next})`);
  const [off, next] = [Number((t.columns.off as BigInt64Array)[0]), Number((t.columns.next as BigInt64Array)[0])];
  expect(JSON.parse(readFileSync(path).toString('utf8', off, next)).text).toBe('здравствуй');
});

real('what the journal gains is laid out by sync, and a store opened again goes on from where the table ends', () => {
  const events = twoDays();
  const path = journalOf(events.slice(0, 2));
  const store = openStore(ray(), path);
  expect(store.sync()).toBe(0);
  appendFileSync(path, line(events[2]));
  expect(store.sync()).toBe(1);
  expect(store.count()).toBe(3);
  store.persist();

  appendFileSync(path, line(events[3]));
  const again = openStore(ray(), path);
  expect(again.rebuilt).toBeNull();
  expect(again.count()).toBe(4);
  expect(again.ask('(select {from: events by: date n: (count id)})').columns.n).toEqual(BigInt64Array.from([2n, 2n]));
});

real('rows that were not written out are made again from their lines: nothing is lost, nothing is there twice', () => {
  const events = twoDays();
  const path = journalOf(events.slice(0, 3));
  const store = openStore(ray(), path);
  appendFileSync(path, line(events[3]));
  store.sync();
  // No persist: as after a crash. The row is in no file.
  const again = openStore(ray(), path);
  expect(again.count()).toBe(4);
  expect(again.ask('(select {from: events where: (>= date 2000.01.01) id: id})').columns.id).toEqual(events.map((e) => e.id));
});

real('a store that reaches past its journal is thrown away and built again', () => {
  const events = twoDays();
  const path = journalOf(events);
  openStore(ray(), path);
  writeFileSync(path, events.slice(0, 1).map(line).join(''));
  const again = openStore(ray(), path);
  expect(again.rebuilt).toContain('reaches byte');
  expect(again.count()).toBe(1);
  // Over a second where an agent runs, and more while its machine is busy: the usual five seconds were not always enough.
}, 30_000);

real('a store that cannot be read is thrown away and built again', () => {
  const events = twoDays();
  const path = journalOf(events);
  openStore(ray(), path);
  writeFileSync(join(storeDir(path), '2026.11.13', 'events', '.current'), 'not a generation\n');
  const again = openStore(ray(), path);
  expect(again.rebuilt).toContain('could not be read');
  expect(again.count()).toBe(4);
  // Over a second where an agent runs, and more while its machine is busy: the usual five seconds were not always enough.
}, 30_000);

real('an event that claims an earlier time than the one before it is laid out with that one\'s day', () => {
  const events = [
    said('2026-11-14T09:00:00.000Z', 'now'), replied('2026-11-13T23:59:59.000Z', 'a clock that went back'),
    replied('not a time', 'no clock at all'), said('2026-11-15T00:00:01.000Z', 'next day'),
  ];
  const path = journalOf(events);
  const store = openStore(ray(), path);
  expect(store.count()).toBe(4);
  expect(store.ask('(select {from: events by: date n: (count id)})').columns.n).toEqual(BigInt64Array.from([3n, 1n]));
});

real('a journal with nothing in it gives a store with nothing in it, which fills when the journal does', () => {
  const path = journalOf([]);
  const store = openStore(ray(), path);
  expect(store.count()).toBe(0);
  expect(store.ask('(select {from: events by: date n: (count id)})').rows).toBe(0);
  appendFileSync(path, line(said('2026-11-14T09:00:00.000Z', 'first')));
  expect(store.sync()).toBe(1);
  expect(store.ask('(select {from: events where: (>= date 2000.01.01) id: id})').rows).toBe(1);
});

real('a long journal is laid out in portions, and is all there', () => {
  const events = Array.from({ length: 12_000 }, (_, i) => said(new Date(Date.parse('2026-11-10T00:00:00Z') + i * 30_000).toISOString(), `m${i}`));
  const path = journalOf(events);
  const store = openStore(ray(), path);
  expect(store.count()).toBe(12_000);
  const perDay = store.ask('(select {from: events by: date n: (count id)})');
  expect([...(perDay.columns.n as BigInt64Array)].reduce((a, b) => a + b, 0n)).toBe(12_000n);
  expect(perDay.rows).toBe(5);
});

real('a store cannot lie at a path that a statement would read as something else', () => {
  expect(() => openStore(ray(), journalOf([]), '/tmp/a"b')).toThrow('cannot lie at a path');
});

real('an event is whole in its row: it is read from the table, with the journal\'s file gone, one by its place or a stretch in order', () => {
  const events = [
    said('2026-11-13T09:00:00.000Z', 'a "quoted" line\nwith a break, a back\\slash and 😀'),
    ev('2026-11-13T09:00:01.000Z', { type: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'bash', args: { command: 'ls -la' } }] }),
    ev('2026-11-13T09:00:02.000Z', { type: 'tool.result', callId: 'c1', ok: true, output: 'x'.repeat(30_000) }),
    replied('2026-11-14T10:00:00.000Z', 'done'),
  ];
  const path = journalOf(events);
  const lines = scan(path, 0).lines;
  const store = openStore(ray(), path);
  // Nothing below can come from the file.
  rmSync(path);
  for (const [i, at] of lines.entries()) expect(store.read(at.off)).toEqual(events[i]!);
  // A byte where no line begins, and one past the end, hold no event.
  expect(store.read(lines[1]!.off + 1)).toBeNull();
  expect(store.read(lines.at(-1)!.next)).toBeNull();
  expect(store.read(-1)).toBeNull();
  expect(store.read(Number.NaN)).toBeNull();
  // A stretch is from a byte up to another, across the day's boundary, in the journal's order.
  expect(store.stretch(0, lines.at(-1)!.next)).toEqual(events);
  expect(store.stretch(lines[1]!.off, lines[3]!.off)).toEqual(events.slice(1, 3));
  expect(store.stretch(lines[2]!.off, lines[2]!.next)).toEqual([events[2]!]);
  expect(store.stretch(lines[3]!.next, lines[3]!.next + 100)).toEqual([]);
  expect(store.stretch(50, 50)).toEqual([]);
});

/** A journal in which facts were replaced, forgotten and withdrawn, a memory was withdrawn and formed again, and much was said in between. */
function knownAndForgotten(): JournalEvent[] {
  const note = (ts: string, kind: string, data: Record<string, unknown>) => ev(ts, { type: 'note', kind, data });
  const t = (minute: number): string => `2026-11-13T10:${String(minute).padStart(2, '0')}:00.000Z`;
  const a = said(t(0), 'where is the office?'), b = replied(t(1), 'In Lisbon.');
  const m1 = note(t(2), 'memory.episode.v1', { from: a.id, to: b.id, start: a.ts, end: b.ts, title: 'The office', text: 'The office is in Lisbon.', outcome: 'done' });
  const f1 = note(t(3), 'memory.fact.v1', { text: 'The office is in Lisbon.', source: 'owner', episode: a.id });
  const f2 = note(t(4), 'memory.fact.v1', { text: 'The office is in Porto now.', source: 'owner', episode: a.id, replaces: [f1.id] });
  const f3 = note(t(5), 'memory.fact.v1', { text: 'The door code is 4711.', source: 'seen', episode: a.id });
  const f4 = note(t(6), 'memory.fact.v1', { text: 'The lift is out of order.', source: 'seen', episode: a.id });
  const m2 = note(t(9), 'memory.episode.v1', { from: a.id, to: b.id, start: a.ts, end: b.ts, title: 'The office, again', text: 'The office was in Lisbon then.', outcome: 'done' });
  return [a, b, m1, f1, said(t(3), 'we moved'), replied(t(3), 'Noted.'), f2, f3, f4,
    note(t(7), 'memory.forget.v1', { ids: [f3.id] }), note(t(8), 'memory.withdraw.v1', { ids: [f4.id, m1.id] }), m2, said(t(10), 'thanks')];
}

test('which memories and facts stand is the same from the notes alone as from the whole journal', () => {
  const events = knownAndForgotten();
  const kinds: readonly string[] = CURRENT_NOTES;
  const all = currentMemoryIds(events);
  expect(currentMemoryIds(events.filter((e) => e.type === 'note' && kinds.includes(e.kind)))).toEqual(all);
  // The fact that replaced another and the memory formed again stand; nothing replaced, forgotten or withdrawn does.
  expect(all.size).toBe(2);
});

real('the store reads what stands from its own table, and again only when a note of that kind was written', () => {
  const events = knownAndForgotten();
  const journal = journalOf(events);
  const store = openStore(ray(), journal);
  const lines = scan(journal, 0).lines;
  const standing = currentMemoryIds(events);
  expect(store.index.current!()).toEqual(new Set(lines.filter((l) => standing.has(l.event.id)).map((l) => l.off)));
  const before = store.index.current!();
  appendFileSync(journal, line(said('2026-11-13T11:00:00.000Z', 'and one thing more')));
  store.sync();
  // Something said changes nothing about what stands: the same answer, not read again.
  expect(store.index.current!()).toBe(before);
  const fact = ev('2026-11-13T11:01:00.000Z', { type: 'note', kind: 'memory.fact.v1', data: { text: 'The kitchen is on the second floor.', source: 'seen', episode: events[0]!.id } });
  appendFileSync(journal, line(fact));
  store.sync();
  expect(store.index.current!().size).toBe(before.size + 1);
});

real('a stretch of the past is read to its end and no further', () => {
  const journal = journalOf(Array.from({ length: 3500 }, (_, i) => said(new Date(Date.UTC(2026, 10, 13) + i * 1000).toISOString(), `line ${i}`)));
  try {
    const inner = ray();
    let read = 0;
    const store = openStore({ ...inner, table: (source, asking) => { const t = inner.table(source, asking); read += t.rows; return t; } }, journal);
    const texts = (from: number, to?: number): string[] => store.standingFrom(from, to).map((e) => (e.type === 'stimulus' ? e.text : ''));
    const lines = (from: number, to: number): string[] => Array.from({ length: Math.max(0, to - from) }, (_, i) => `line ${from + i}`);
    for (const [from, to] of [[10, 13], [990, 1010], [0, 1000], [5, 5], [7, 3], [3490, 9000]] as const) {
      read = 0;
      expect(texts(from, to)).toEqual(lines(from, Math.min(to, 3500)));
      expect(read).toBe(Math.max(0, Math.min(to, 3500) - from));
    }
    expect(texts(3000)).toEqual(lines(3000, 3500));
  } finally { rmSync(join(journal, '..'), { recursive: true, force: true }); }
});
