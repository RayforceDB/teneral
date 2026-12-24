import { expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GATHERED_KIND, GATHERING_KIND, GATHER_MS, alongWith, dueEvents, gathered, together, waitingEvents } from '../../body/gather';
import { kitCore } from '../../body/kit-core';
import { recordStimulus } from '../../body/sensors';
import { appendEvent, readEvents, type JournalEvent } from '../../brain/journal';
import { journalPast, type Past } from '../../brain/past';

test('an ending is told at once when nothing more runs, and otherwise once it has waited for the rest', () => {
  expect(gathered(1_000, 1_000, false)).toBe(true);
  expect(gathered(1_000, 1_000, true)).toBe(false);
  expect(gathered(1_000, 1_000 + GATHER_MS - 1, true)).toBe(false);
  expect(gathered(1_000, 1_000 + GATHER_MS, true)).toBe(true);
});

test('what ended is told as one wake, each part as it would have been told alone', () => {
  expect(together([null, null])).toBeNull();
  expect(together([null, { source: 'work', text: 'a' }])).toEqual({ source: 'work', text: 'a' });
  expect(together([{ source: 'work', text: 'a' }, { source: 'work', text: 'b' }])).toEqual({ source: 'work', text: 'a\n\nb' });
});

test('what kits tell of the agent\'s own work waits for more of it, one source at a time, and is told once', () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-gather-')), 'journal.jsonl');
  const put = (source: string, text: string): JournalEvent => appendEvent(journal, 'g', { type: 'note', kind: GATHERING_KIND, data: { source, about: 'https://example.org/1', text } });
  const first = put('agent:toy', 'one');
  put('agent:other', 'elsewhere');
  const third = put('agent:toy', 'two');
  const at = Date.parse(first.ts);
  // Asked of a past opened anew, as after a restart: what waits is in the journal.
  const waiting = waitingEvents(journalPast(journal));
  expect(waiting.map((one) => one.text)).toEqual(['one', 'elsewhere', 'two']);
  expect(dueEvents(waiting, at + GATHER_MS - 1)).toBeNull();
  const due = dueEvents(waiting, at + GATHER_MS)!;
  expect(due).toEqual({ source: 'agent:toy', text: 'two', gathered: { before: [{ source: 'agent:toy', text: 'one' }], of: [first.id, third.id] } });
  // Not written yet, by a process killed here or a write that failed: all of it still waits, and is due.
  expect(() => recordStimulus(join(journal, 'no-such'), 'g', due)).toThrow();
  expect(dueEvents(waitingEvents(journalPast(journal)), at + GATHER_MS)).toEqual(due);
  recordStimulus(journal, 'g', due);
  expect(readEvents(journal).slice(-3).map((e) => (e.type === 'stimulus' ? e.text : e.type === 'note' ? e.kind : e.type))).toEqual(['one', 'two', GATHERED_KIND]);
  expect(waitingEvents(journalPast(journal)).map((one) => one.text)).toEqual(['elsewhere']);
  expect(waitingEvents(journalPast(journal), 'agent:toy')).toEqual([]);
});

test('a kit\'s word to the agent is told at once and takes with it what was gathered; the kit is told all of it was delivered', () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-gather-')), 'journal.jsonl');
  const past = (): Past => journalPast(journal);
  let broken = false;
  const told = (): string[] => readEvents(journal).flatMap((e) => (e.type === 'stimulus' ? [`${e.source} ${e.text}`] : []));
  const line = kitCore('toy', {
    api: 2, id: 'me', emit: () => (s) => { if (broken) throw new Error('the disk is full'); recordStimulus(journal, 'g', s); }, owners: () => ({ is: () => false, claim: () => false, any: () => false }), who: () => '', peer: () => () => false, mode: () => 'ambient', heard: () => () => {},
    delivered: () => [], concerns: (address) => address.endsWith('/1'), gathering: (source) => waitingEvents(past(), source), entered: () => '', keepImage: async () => '', imageMaxBytes: 0, say: () => {}, gen: 'g', species: () => null, worker: () => () => {},
    notes: { put: (kind, data) => { appendEvent(journal, 'g', { type: 'note', kind, data }); }, all: (kind) => past().notes([kind]) },
  }).core.line();
  line.emit('mine', { about: 'https://example.org/1' });
  line.emit('not mine', { about: 'https://example.org/2' });
  line.emit('mine again', { about: 'https://example.org/1' });
  expect(told()).toEqual([]);
  expect(line.delivered().map((one) => one.text).sort()).toEqual(['mine', 'mine again', 'not mine']);
  broken = true;
  expect(() => line.emit('a question for you')).toThrow('the disk is full');
  expect(waitingEvents(past())).toHaveLength(2);
  broken = false;
  line.emit('a question for you');
  line.emit('another');
  // Each is a stimulus of its own: a kit knows what it told by how the text begins.
  expect(told()).toEqual(['agent:toy mine', 'agent:toy mine again', 'agent:toy a question for you', 'agent:toy another']);
  expect(waitingEvents(past())).toEqual([]);
});

test('what wakes the agent for its own work takes with it all that kits told of that work, each under its own source', () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-gather-')), 'journal.jsonl');
  const put = (source: string, text: string): JournalEvent => appendEvent(journal, 'g', { type: 'note', kind: GATHERING_KIND, data: { source, about: 'https://example.org/1', text } });
  put('agent:toy', 'one');
  put('agent:other', 'elsewhere');
  const waiting = waitingEvents(journalPast(journal));
  // Nothing of its own to tell: the events wait for their time.
  expect(alongWith(null, waiting)).toBeNull();
  expect(alongWith({ source: 'work', text: 'a job ended' }, [])).toEqual({ source: 'work', text: 'a job ended' });
  recordStimulus(journal, 'g', alongWith({ source: 'work', text: 'a job ended' }, waiting)!);
  expect(readEvents(journal).slice(-4).map((e) => (e.type === 'stimulus' ? `${e.source} ${e.text}` : e.type === 'note' ? e.kind : e.type))).toEqual(['agent:toy one', 'agent:other elsewhere', 'work a job ended', GATHERED_KIND]);
  expect(waitingEvents(journalPast(journal))).toEqual([]);
});
