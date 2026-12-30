import { expect, test } from 'bun:test';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { EventBody, JournalEvent } from '../../brain/journal';
import { WITHDRAW_KIND } from '../../brain/owned';
import { journalPast, projections, storePast } from '../../brain/past';
import { openStore, scan, storeDir } from '../../brain/store';
import { firstOf, firstStates, lastOf, lastStates, type StateRow } from '../../brain/states-table';
import { usedFrom, usesProjection } from '../../brain/uses-table';
import { modelDir, modelMark, openVectors, REST_MS, vectorsDir, VECTORS_VERSION, type Held } from '../../brain/vectors';
import { RayError } from '../../brain/ray';
import { library, ray } from './rayforce';

// What a body that was killed in the middle of writing leaves behind, and what a store must still
// answer when a journal is large: each of these was a way to lose or to double something for good.

const real = test.skipIf(library === null);

let n = 0;
const ev = (ts: string, body: EventBody): JournalEvent => ({ v: 1, id: `sc${++n}`, ts, gen: 'g1', ...body }) as JournalEvent;
const said = (ts: string, text: string, source = 'terminal') => ev(ts, { type: 'stimulus', source, text });
const replied = (ts: string, text: string) => ev(ts, { type: 'assistant', text, toolCalls: [] });
const line = (e: unknown): string => `${JSON.stringify(e)}\n`;
function journalOf(events: JournalEvent[]): string {
  const path = join(mkdtempSync(join(tmpdir(), 'teneral-store-crash-')), 'memory', 'journal.jsonl');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, events.map(line).join(''));
  return path;
}
const DAY = '2026-11-13';
const at = (second: number): string => `${DAY}T10:00:${String(second).padStart(2, '0')}.000Z`;
const dayDir = (journal: string): string => join(storeDir(journal), DAY.replaceAll('-', '.'));
const finds = (journal: string, question: string, by: 'store' | 'journal'): string[] => {
  const past = by === 'store' ? storePast(journal, ray(), openStore(ray(), journal, undefined, [usesProjection()]), false) : journalPast(journal);
  return past.find(question, { limit: 10, words: true }).map((hit) => hit.event.id);
};

test('a journal is read a portion at a time, every whole line once, however long a line is', () => {
  const events = [said(at(1), 'short'), said(at(2), 'x'.repeat(5000)), said(at(3), 'привет'), replied(at(4), 'y'.repeat(300))];
  const path = journalOf(events);
  appendFileSync(path, '{"type":"stim');   // a last line still being written
  const whole = scan(path, 0);
  for (const most of [1, 7, 100, 4096, 6000, 1_000_000]) {
    const ids: string[] = [];
    let cursor = 0, calls = 0;
    for (;;) {
      const { lines, end } = scan(path, cursor, most);
      ids.push(...lines.map((l) => l.event.id));
      for (const l of lines) expect(JSON.parse(readFileSync(path).toString('utf8', l.off, l.next)).id).toBe(l.event.id);
      calls += 1;
      if (end <= cursor) break;
      cursor = end;
    }
    expect(ids).toEqual(events.map((e) => e.id));
    expect(cursor).toBe(whole.end);
    // A small portion is many calls, none of them the whole file.
    if (most < 100) expect(calls).toBeGreaterThanOrEqual(3);
  }
});

real('a body killed between a day\'s terms and its events leaves nothing lost and nothing twice', () => {
  const first = [said(at(1), 'alpha bravo'), replied(at(2), 'charlie delta')];
  const path = journalOf(first);
  openStore(ray(), path).persist();
  // As it lay before the second writing: the events of that moment, kept aside.
  const before = join(dirname(path), 'events-before');
  cpSync(join(dayDir(path), 'events'), before, { recursive: true });
  const later = [said(at(3), 'the zeppelin password is quokka'), replied(at(4), 'noted the zeppelin')];
  appendFileSync(path, later.map(line).join(''));
  const store = openStore(ray(), path);
  store.persist();
  // Killed after the terms were written and before the events: the terms name events the table does not have.
  rmSync(join(dayDir(path), 'events'), { recursive: true });
  cpSync(before, join(dayDir(path), 'events'), { recursive: true });

  const again = openStore(ray(), path);
  expect(again.rebuilt).toBeNull();
  expect(again.count()).toBe(4);
  // Found, by the store as by the journal, and each term of each event there once.
  expect(finds(path, 'zeppelin quokka', 'store')).toEqual(finds(path, 'zeppelin quokka', 'journal'));
  expect(finds(path, 'zeppelin quokka', 'store')).toEqual([later[0]!.id, later[1]!.id]);
  const terms = again.ask('(select {from: terms where: (>= date 2000.01.01) term: term doc: doc})');
  const pairs = (terms.columns.term as string[]).map((term, i) => `${term} ${(terms.columns.doc as BigInt64Array)[i]}`);
  expect(new Set(pairs).size).toBe(pairs.length);
  again.persist();
  expect(openStore(ray(), path).count()).toBe(4);
}, 30_000);

real('a day that has terms and no events at all is the same: it is laid out again', () => {
  const path = journalOf([said(at(1), 'alpha bravo')]);
  openStore(ray(), path).persist();
  appendFileSync(path, line(said('2026-11-14T09:00:00.000Z', 'a marmot on the next day')));
  const store = openStore(ray(), path);
  store.persist();
  rmSync(join(storeDir(path), '2026.11.14', 'events'), { recursive: true });
  const again = openStore(ray(), path);
  expect(again.rebuilt).toBeNull();
  expect(again.count()).toBe(2);
  expect(finds(path, 'marmot', 'store')).toEqual(finds(path, 'marmot', 'journal'));
  expect(finds(path, 'marmot', 'store').length).toBe(1);
}, 30_000);

real('what is made from the events is never given an event twice, also when its tables were written and its mark was not', () => {
  const opened = (id: string): JournalEvent => ev(at(++n % 50), { type: 'tool.intent', callId: `c${n}`, name: 'open', args: { event: id } } as EventBody);
  const path = journalOf([said(at(1), 'alpha bravo'), opened('e1')]);
  const uses = usesProjection();
  openStore(ray(), path, undefined, [uses]).persist();
  const mark = join(storeDir(path), '.derived', uses.name, 'mark');
  const before = join(dirname(path), 'mark-before');
  cpSync(mark, before, { recursive: true });
  appendFileSync(path, [opened('e2'), opened('e2')].map(line).join(''));
  const store = openStore(ray(), path, undefined, [usesProjection()]);
  store.persist();
  // While the tables are being written there is no mark: a body killed then finds none, and makes the tables again.
  expect(existsSync(mark)).toBe(true);
  // The worst a killed body of before this could leave: new tables beside the older mark. Now it cannot, and a store
  // found so is still not read wrongly for long: the mark is removed before any table is written.
  rmSync(mark, { recursive: true });
  const none = openStore(ray(), path, undefined, [usesProjection()]);
  none.settle();
  expect([...usedFrom(ray())].sort()).toEqual([['e1', 1], ['e2', 2]]);
  none.persist();
  expect(existsSync(mark)).toBe(true);
}, 30_000);

real('the mark of what is made from the events goes before its tables are written, and comes back after', () => {
  const opened = (id: string): JournalEvent => ev(at(7), { type: 'tool.intent', callId: `k${++n}`, name: 'open', args: { event: id } } as EventBody);
  const path = journalOf([said(at(1), 'alpha bravo'), opened('e1')]);
  const seen: boolean[] = [];
  const mark = join(storeDir(path), '.derived', 'uses', 'mark');
  // The same database, watched: was the mark there when a table of the projection was written?
  const watched = new Proxy(ray(), {
    get(target, key) {
      if (key !== 'run') return Reflect.get(target, key) as unknown;
      return (source: string, asking?: { slow?: boolean }) => {
        if (source.includes('.db.splayed.set') && source.includes('.derived/uses/opened')) seen.push(existsSync(mark));
        return target.run(source, asking);
      };
    },
  });
  const store = openStore(watched, path, undefined, [usesProjection()]);
  appendFileSync(path, line(opened('e2')));
  store.sync();
  store.persist();
  expect(seen.length).toBeGreaterThanOrEqual(2);
  // The first writing had no mark yet; the second found the first one's mark removed.
  expect(seen.every((there) => !there)).toBe(true);
  expect(existsSync(mark)).toBe(true);
}, 30_000);

real('a question whose words are in very many documents is answered by the store as by the journal', () => {
  // More rows of terms than a part of them could stand for: twelve words that are nearly everywhere, and one that is in one document.
  const common = Array.from({ length: 12 }, (_, i) => `${String.fromCharCode(97 + i).repeat(4)}word`);
  let seed = 7;
  const rnd = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const events: JournalEvent[] = [];
  for (let i = 0; i < 8000; i++) {
    const filler = Array.from({ length: Math.floor(rnd() * 20) }, (_, k) => `f${i}q${k}`);
    const text = [...common.filter((_, k) => rnd() < 0.5 + 0.04 * k), ...filler, i === 1234 ? 'needle' : ''].join(' ');
    events.push(said(new Date(Date.UTC(2026, 10, 1) + i * 1000).toISOString(), text));
  }
  const path = journalOf(events);
  const store = openStore(ray(), path, undefined, [usesProjection()]);
  const question = `${common.join(' ')} needle`;
  const rows = store.index.matches([...new Set([...common, 'needle'])]).length;
  expect(rows).toBeGreaterThan(50_000);
  const byStore = storePast(path, ray(), store, false).find(question, { limit: 10, words: true }).map((hit) => `${hit.event.id} ${hit.score}`);
  const byJournal = journalPast(path).find(question, { limit: 10, words: true }).map((hit) => `${hit.event.id} ${hit.score}`);
  // The same ten, in the same order, with the same scores to the last digit; and the one document with the rare word first.
  expect(byStore).toEqual(byJournal);
  expect(byStore[0]!.split(' ')[0]).toBe(events[1234]!.id);
}, 120_000);

real('the rows of a question\'s terms are fetched once for as long as nothing new is laid out', () => {
  const path = journalOf([said(at(1), 'alpha bravo'), replied(at(2), 'alpha charlie')]);
  const store = openStore(ray(), path);
  const first = store.index.matches(['alpha']);
  expect(first.length).toBe(2);
  expect(store.index.matches(['alpha'])).toBe(first);
  expect(store.index.matches(['bravo'])).not.toBe(first);
  appendFileSync(path, line(said(at(3), 'alpha delta')));
  store.sync();
  expect(store.index.matches(['alpha']).length).toBe(3);
});

real('an event that claims a day long after today is laid out with the day of the one before, and what follows keeps its own day', () => {
  const events = [said('2026-11-13T10:00:00.000Z', 'today'), said('2031-01-01T00:00:00.000Z', 'a clock a few years ahead'), said('2026-11-14T09:00:00.000Z', 'the next day')];
  const path = journalOf(events);
  const store = openStore(ray(), path, undefined, [], () => Date.parse('2026-11-14T12:00:00.000Z'));
  expect(store.count()).toBe(3);
  const perDay = store.ask('(select {from: events by: date n: (count id)})');
  expect(perDay.columns.n).toEqual(BigInt64Array.from([2n, 1n]));
  expect(readdirSync(storeDir(path)).filter((name) => /^\d/.test(name)).sort()).toEqual(['2026.11.13', '2026.11.14']);
});

real('notes are asked for by any kind a journal may hold, and a kind is never read as anything but a name', () => {
  const note = (kind: string): JournalEvent => ev(at(9), { type: 'note', kind, data: {} });
  const events = [note('body.job_state-v1'), note('memory.fact.v1'), note('a'), said(at(10), 'not a note')];
  const path = journalOf(events);
  const store = openStore(ray(), path);
  expect(store.noted(['body.job_state-v1']).map((e) => e.id)).toEqual([events[0]!.id]);
  expect(store.notedCount(['body.job_state-v1', 'a'])).toBe(2);
  expect(store.notedAt(['memory.fact.v1']).map((one) => one.seq)).toEqual([1]);
  // What would end a statement or name something else is only a kind nothing has.
  expect(store.noted(["x) (exit 1", '(.sys.exec "true")'])).toEqual([]);
  expect(store.count()).toBe(4);
});

real('how a thing stands is the last note about it, whole, also when that note leaves a word empty', () => {
  const rows = [
    { seq: 1, key: 'job1', state: 'running', gen: 'g1' }, { seq: 2, key: 'job1', state: 'done', gen: '' },
    { seq: 3, key: 'job2', state: 'running', gen: 'g2' }, { seq: 4, key: 'job2', state: '', gen: 'g3' }, { seq: 4, key: 'job1', state: 'x', gen: 'g9' },
    { seq: 5, key: 'job3', state: '', gen: '' }, { seq: 6, key: 'job3', state: 'late', gen: 'g4' }, { seq: 7, key: 'job4', state: 'done', gen: '' },
  ];
  ray().bind('mem_states_states', {
    seq: { type: 'i64', data: BigInt64Array.from(rows, (r) => BigInt(r.seq)) }, kind: { type: 'sym', data: rows.map(() => 'job') }, key: { type: 'str', data: rows.map((r) => r.key) },
    state: { type: 'sym', data: rows.map((r) => r.state) }, gen: { type: 'sym', data: rows.map((r) => r.gen) }, data: { type: 'str', data: rows.map((r) => JSON.stringify(r)) },
  });
  const slim = (found: StateRow[]): string[] => found.map((r) => `${r.key}:${r.state}/${r.gen}@${r.seq}`);
  const held = rows.map((r) => ({ ...r, event: r as unknown as JournalEvent }));
  expect(slim(lastStates(ray(), 'job'))).toEqual(slim(lastOf(held)));
  expect(slim(lastStates(ray(), 'job'))).toEqual(['job1:x/g9@4', 'job2:/g3@4', 'job3:late/g4@6', 'job4:done/@7']);
  // A key last said by no generation is not one a generation still has: the word of the note before is not borrowed.
  expect(slim(lastStates(ray(), 'job', { gen: 'g1' }))).toEqual([]);
  expect(slim(lastStates(ray(), 'job', { state: 'done' }))).toEqual(['job4:done/@7']);
  expect(slim(lastStates(ray(), 'job', { state: 'done' }))).toEqual(slim(lastOf(held, { state: 'done' })));
  expect(slim(firstStates(ray(), 'job', ['job1', 'job3']))).toEqual(slim(firstOf(held, ['job1', 'job3'])));
  expect(slim(firstStates(ray(), 'job', ['job3']))).toEqual(['job3:/@5']);
  expect(lastStates(ray(), 'nothing')).toEqual([]);
});

// The vectors, with a database that is only a record of what it was asked: what is kept and when it is made again needs no model.
function recorded(o: { fail?: (source: string) => Error | null; rows?: () => number; last?: () => number } = {}): { ray: never; ran: string[] } {
  const ran: string[] = [];
  const table = (source: string) => {
    ran.push(source);
    const problem = o.fail?.(source) ?? null;
    if (problem !== null) throw problem;
    if (source.includes('(count doc)')) return { names: [], rows: 1, columns: { n: BigInt64Array.from([BigInt(o.rows?.() ?? 0)]), last: BigInt64Array.from([BigInt(o.last?.() ?? 0)]), day: Int32Array.from([9800]) } };
    return { names: [], rows: 0, columns: {} };
  };
  return { ran, ray: { run: (source: string) => { table(source); }, table, query: table, bind() {} } as never };
}
function modelled(): string {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-vectors-kept-')), 'memory', 'journal.jsonl');
  mkdirSync(dirname(journal), { recursive: true });
  writeFileSync(journal, '');
  cpSync(join(import.meta.dir, 'embed-tiny'), modelDir(journal), { recursive: true });
  return journal;
}
const dayOf = (journal: string): string => join(vectorsDir(journal), '2026.11.13');
const one: Held = { off: 0, day: 9800, event: { v: 1, id: 'h1', ts: '', gen: 'g', type: 'stimulus', source: 'terminal', text: 'hello world' } as JournalEvent };

test('vectors that cannot be read are removed and made again, not left for good', () => {
  const journal = modelled();
  mkdirSync(dayOf(journal), { recursive: true });
  const logs: string[] = [];
  let broken = true;
  const db = recorded({ fail: (source) => (broken && source.includes('.db.parted.get') ? new RayError('corrupt', 'a column is cut short') : null) });
  const vectors = openVectors(db.ray, journal, (off) => (off < 0 ? [one] : []), (l) => logs.push(l));
  expect(vectors).not.toBeNull();
  expect(logs).toEqual(['[memory] the vectors are made again from the journal: what is on disk could not be read (rayforce: corrupt: a column is cut short)']);
  expect(existsSync(dayOf(journal))).toBe(false);
  // And they are: the first portion is embedded as into an empty directory.
  broken = false;
  expect(vectors!.step()).toBe(1);
  expect(vectors!.covered()).toBe(1);
  expect(db.ran.some((source) => source.includes('.emb.encode') && source.includes('.db.splayed.set'))).toBe(true);
});

test('vectors of another journal, or made by another model, are made again; those found without a mark are kept', () => {
  // They reach past what the journal is laid out to: another journal's.
  const past = modelled();
  mkdirSync(dayOf(past), { recursive: true });
  const logs: string[] = [];
  expect(openVectors(recorded({ rows: () => 3, last: () => 5000 }).ray, past, () => [], (l) => logs.push(l), undefined, undefined, () => 4000)!.covered()).toBe(0);
  expect(logs[0]).toContain('they reach byte 5000 of a journal that is laid out up to 4000');
  expect(existsSync(dayOf(past))).toBe(false);

  // From before the mark was kept: taken as this model's, and marked.
  const kept = modelled();
  mkdirSync(dayOf(kept), { recursive: true });
  const quiet: string[] = [];
  expect(openVectors(recorded({ rows: () => 3, last: () => 100 }).ray, kept, () => [], (l) => quiet.push(l), undefined, undefined, () => 4000)!.covered()).toBe(3);
  expect(quiet).toEqual([]);
  expect(readFileSync(join(vectorsDir(kept), '.model'), 'utf8').trim()).toBe(modelMark(modelDir(kept)));

  // The model is replaced by another: what the first made means nothing beside what the second will.
  writeFileSync(join(modelDir(kept), 'config.json'), `${readFileSync(join(modelDir(kept), 'config.json'), 'utf8')} `);
  expect(openVectors(recorded({ rows: () => 3, last: () => 100 }).ray, kept, () => [], (l) => quiet.push(l), undefined, undefined, () => 4000)!.covered()).toBe(0);
  expect(quiet).toEqual(['[memory] the vectors are made again from the journal: the model beside the journal is another than the one they were made with']);
  expect(existsSync(dayOf(kept))).toBe(false);

  // The store was found to be of another journal: so are they.
  const other = modelled();
  mkdirSync(dayOf(other), { recursive: true });
  expect(openVectors(recorded({ rows: () => 3, last: () => 100 }).ray, other, () => [], () => {}, undefined, undefined, () => 4000, undefined, 'it reaches byte 9 of a journal that has 4')!.covered()).toBe(0);
});

test('a statement that failed leaves the vectors alone for a while, not for the body\'s life; a database that is gone is not hidden', () => {
  const journal = modelled();
  mkdirSync(dayOf(journal), { recursive: true });
  const logs: string[] = [];
  let now = 1_000_000;
  let fault: Error | null = new RayError('domain', 'no such thing');
  const db = recorded({ rows: () => 2, last: () => 10, fail: (source) => (source.includes('nearest:') ? fault : null) });
  const vectors = openVectors(db.ray, journal, () => [], (l) => logs.push(l), undefined, undefined, () => 4000, () => now)!;
  expect(vectors.near('hello', 3)).toEqual([]);
  expect(logs).toEqual(['[memory] vectors are left alone for 10 minutes: a question could not be asked: rayforce: domain: no such thing']);
  // Not asked while it rests, asked again after, and well again then.
  const asked = db.ran.length;
  expect(vectors.near('hello', 3)).toEqual([]);
  expect(db.ran.length).toBe(asked);
  fault = null;
  now += REST_MS + 1;
  vectors.near('hello', 3);
  expect(db.ran.length).toBe(asked + 1);
  // Gone is another matter: the one who asked is told, and reads the journal through from then on.
  fault = new RayError('io', 'connection closed');
  expect(() => vectors.near('hello', 3)).toThrow('connection closed');
});

test('the vectors of other versions beside a journal are removed when this one is opened', () => {
  const journal = modelled();
  const memory = dirname(journal);
  for (const name of [`vectors-v${VECTORS_VERSION + 1}`, 'vectors-v0', 'vectors-values']) mkdirSync(join(memory, name));
  openVectors(recorded().ray, journal, () => []);
  expect(readdirSync(memory).filter((name) => name.startsWith('vectors')).sort()).toEqual(['vectors-values']);
});

real('ranked by the database, the finds are those of the journal read through: past any number of the agent\'s own searches, without a memory that no longer stands, and with what it once opened', () => {
  const events: JournalEvent[] = [];
  let n = 0;
  const put = (body: Record<string, unknown>): JournalEvent => { const e = { v: 1, id: `k${++n}`, ts: new Date(Date.UTC(2026, 10, 1) + n * 1000).toISOString(), gen: 'g', ...body } as JournalEvent; events.push(e); return e; };
  const remember = (title: string): string => {
    const from = put({ type: 'stimulus', source: 'terminal', text: `about ${title}` }), to = put({ type: 'assistant', text: 'noted', toolCalls: [] });
    return put({ type: 'note', kind: 'memory.episode.v1', data: { from: from.id, to: to.id, start: from.ts, end: to.ts, title, text: `The parted average of ${title}.`, outcome: 'done' } }).id;
  };
  const gone = remember('symbols long ago');
  remember('symbols');
  put({ type: 'note', kind: WITHDRAW_KIND, data: { ids: [gone] } });
  // More searches than are looked through, each holding every word of the question.
  for (let i = 0; i < 300; i++) put({ type: 'tool.intent', callId: `c${i}`, name: 'recall', args: { question: 'parted average symbols' } });
  // A crowd that answers better than the one that was opened.
  for (let i = 0; i < 200; i++) put({ type: 'stimulus', source: 'terminal', text: `parted average symbols ${i % 7}` });
  const old = put({ type: 'stimulus', source: 'terminal', text: 'a long line that says parted only once among many other words of no matter at all' });
  for (let i = 0; i < 3; i++) put({ type: 'tool.intent', callId: `o${i}`, name: 'open', args: { event: old.id } });
  put({ type: 'tool.intent', callId: 'o9', name: 'open', args: { event: 'no such event' } });
  const path = journalOf(events), store = openStore(ray(), path, undefined, projections());
  const [byStore, byJournal] = [storePast(path, ray(), store, false), journalPast(path)];
  const told = (past: typeof byJournal, question: string, options: object): unknown => past.find(question, { words: true, ...options }).map((hit) => [hit.event.id, hit.score, hit.cover, hit.terms]);
  const check = (): void => {
    for (const question of ['parted average symbols', 'parted', 'symbols long ago', 'nothing of the kind']) for (const options of [{}, { limit: 3 }, { limit: 250 }, { kinds: ['memory'] }, { kinds: ['owner'], limit: 5 }, { keys: false }]) {
      expect(told(byStore, question, options)).toEqual(told(byJournal, question, options));
    }
  };
  check();
  expect(JSON.stringify(told(byStore, 'symbols long ago', { kinds: ['memory'] }))).not.toContain(gone);
  // What is written later is found: nothing laid out for the question before is taken for it, and an event that was not there is looked for again.
  appendFileSync(path, line({ v: 1, id: 'no such event', ts: '2026-11-03T00:00:00.000Z', gen: 'g', type: 'stimulus', source: 'terminal', text: 'parted average symbols at last' } as JournalEvent));
  check();
});

real('the agent\'s own searches inside a recalled stretch take no place from what answers outside it, and those that all but tie are weighed here', () => {
  let n = 0;
  const events: JournalEvent[] = [];
  const put = (body: Record<string, unknown>): JournalEvent => { const e = { v: 1, id: `k${n}`, ts: new Date(Date.UTC(2026, 10, 1) + n++ * 1000).toISOString(), gen: 'g', ...body } as JournalEvent; events.push(e); return e; };
  const both = (question: string, limit: number): unknown[] => {
    const path = journalOf(events), store = openStore(ray(), path, undefined, projections());
    return [storePast(path, ray(), store, false), journalPast(path)].map((past) => past.find(question, { words: true, limit }).map((hit) => [hit.event.id, hit.score]));
  };
  const from = put({ type: 'stimulus', source: 'terminal', text: 'symbols' });
  for (let i = 0; i < 120; i++) put({ type: 'tool.intent', callId: `c${i}`, name: 'recall', args: { query: 'symbols' } });
  const to = put({ type: 'assistant', text: 'closed', toolCalls: [] });
  put({ type: 'note', kind: 'memory.episode.v1', data: { from: from.id, to: to.id, start: from.ts, end: to.ts, title: 'symbols', text: 'About symbols.', outcome: 'done' } });
  const outside = put({ type: 'assistant', text: 'symbols', toolCalls: [] });
  const [store, journal] = both('symbols', 5);
  expect(store).toEqual(journal);
  expect(JSON.stringify(store)).toContain(`"${outside.id}"`);
  // The same words so many times over or the other way round: the sums differ in their last digit at most, and by the order they are made in.
  events.length = 0; n = 0;
  const words = ['ax', 'by', 'cz', 'do', 'ee', 'ff'];
  for (let i = 0; i < 500; i++) put({ type: 'stimulus', source: 'terminal', text: words.flatMap((w, k) => Array(i < 250 ? k + 1 : 6 - k).fill(w)).join(' ') });
  const [byStore, byJournal] = both(words.join(' '), 1);
  expect(byStore).toEqual(byJournal);
});
