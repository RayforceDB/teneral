import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHOSEN_KIND, LOOKED_THROUGH, findChosen, named, type Chooser } from '../../brain/choose';
import type { EventBody, JournalEvent } from '../../brain/journal';
import { MEMORIES_BESIDE, journalPast, type Past } from '../../brain/past';
import type { ChatMessage, Provider, Reply } from '../../brain/provider';

let n = 0;
const ev = (body: object): JournalEvent => ({ v: 1, id: `h${++n}`, ts: new Date(Date.UTC(2026, 10, 11, 8, n)).toISOString(), gen: 'g', ...body }) as JournalEvent;

/** A life of 30 stretches whose memories all share the question's word, and only the oldest names what became of it. */
function life(): { past: Past; memories: JournalEvent[] } {
  const events: JournalEvent[] = [], memories: JournalEvent[] = [];
  for (let i = 0; i < 30; i++) {
    const a = ev({ type: 'stimulus', source: 'terminal', text: `heron ${i}` }), b = ev({ type: 'assistant', text: 'noted', toolCalls: [] });
    const memory = ev({ type: 'note', kind: 'memory.episode.v1', data: { from: a.id, to: b.id, start: a.ts, end: b.ts, title: `Heron ${i}`, text: `The heron nest, visit ${i}.`, outcome: 'done', ...(i % 2 === 0 ? { matters: [`Matter of visit ${i}`] } : {}) } });
    events.push(a, b, memory);
    memories.push(memory);
  }
  const path = join(mkdtempSync(join(tmpdir(), 'teneral-choose-')), 'journal.jsonl');
  writeFileSync(path, events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  return { past: journalPast(path), memories };
}
function by(answer: string | (() => Promise<Reply>), ms?: number): { chooser: Chooser; asked: ChatMessage[][]; notes: EventBody[] } {
  const asked: ChatMessage[][] = [], notes: EventBody[] = [];
  const provider = (async (messages: ChatMessage[], _tools: unknown, options?: { signal?: AbortSignal }) => {
    asked.push(messages);
    if (typeof answer === 'string') return { text: answer, toolCalls: [], usage: { input: 10, output: 1 } } as unknown as Reply;
    return await Promise.race([answer(), new Promise<Reply>((_, no) => options?.signal?.addEventListener('abort', () => no(new Error('late'))))]);
  }) as Provider;
  return { chooser: { provider, note: (body) => { notes.push(body); }, ...(ms === undefined ? {} : { ms }) }, asked, notes };
}
const ids = (found: { event: JournalEvent }[]): string[] => found.map((one) => one.event.id);

test('beside the finds, which keep their places, come the memories the model names, and then the search\'s own', async () => {
  const { past } = life();
  const plain = past.find('heron nest', { limit: 2 }), pool = past.find('heron nest', { kinds: ['memory'], limit: LOOKED_THROUGH });
  const s = by('18, 12');
  const found = await findChosen(past, s.chooser, 'heron nest', { limit: 2 });
  expect(ids(found).slice(0, 2)).toEqual(ids(plain).slice(0, 2));
  expect(ids(found).slice(2, 4)).toEqual([pool[17]!.event.id, pool[11]!.event.id]);
  expect(found).toHaveLength(2 + MEMORIES_BESIDE);
  expect(new Set(ids(found)).size).toBe(found.length);
  expect(s.notes).toEqual([{ type: 'note', kind: CHOSEN_KIND, data: { from: LOOKED_THROUGH, chosen: [pool[17]!.event.id, pool[11]!.event.id], usage: { input: 10, output: 1 } } }] as unknown as EventBody[]);
  // A memory is judged by its title and matters; by its text where it names none.
  const shown = s.asked[0]!.at(-1)!.content as string;
  expect(shown).toContain('The question: heron nest');
  expect(shown).toMatch(/Heron 8\n- Matter of visit 8/);
  expect(shown).not.toContain('visit 8.');
  expect(shown).toContain('The heron nest, visit 29.');
});

test('where memories alone are asked for the chosen come first, no more than were asked for', async () => {
  const { past } = life();
  const pool = past.find('heron nest', { kinds: ['memory'], limit: LOOKED_THROUGH });
  expect(ids(await findChosen(past, by('20').chooser, 'heron nest', { kinds: ['memory'], limit: 3 }))).toEqual(ids([pool[19]!, pool[0]!, pool[1]!]));
});

test('a search for other things asks no model, and neither does one that found no more than it gives', async () => {
  const { past } = life();
  const s = by('1');
  expect(ids(await findChosen(past, s.chooser, 'heron', { kinds: ['owner', 'heard'], limit: 2 }))).toEqual(ids(past.find('heron', { kinds: ['owner', 'heard'], limit: 2 })));
  await findChosen(past, s.chooser, 'heron nest', { kinds: ['memory'], limit: 30 });
  await findChosen(past, s.chooser, 'visit 7 zzz', { kinds: ['memory'], limit: 30 });
  expect(s.asked).toHaveLength(0);
});

test('a model that fails, is late, answers out of form or names nothing leaves the search as it was', async () => {
  const { past } = life();
  const plain = ids(past.find('heron nest', { limit: 2 }));
  for (const s of [by(async () => { throw new Error('refused'); }), by(() => new Promise<Reply>(() => {}), 20), by('The best is memory 3.'), by('none'), by('99')]) {
    expect(ids(await findChosen(past, s.chooser, 'heron nest', { limit: 2 }))).toEqual(plain);
  }
  expect(ids(await findChosen(past, undefined, 'heron nest', { limit: 2 }))).toEqual(plain);
});

test('an answer is numbers alone', () => {
  expect(named('3, 1,3', 5)).toEqual([2, 0]);
  expect(named('[2], [4].', 5)).toEqual([1, 3]);
  expect(named('1,2,3,4,5,6,7', 9)).toHaveLength(MEMORIES_BESIDE);
  expect(named('0, 6', 5)).toEqual([]);
  expect(named('none', 5)).toEqual([]);
  expect(named('I think 3', 5)).toBeNull();
  expect(named('', 5)).toBeNull();
});

test('beside the finds the model is shown only memories they do not hold, so each it names is one more', async () => {
  const { past } = life();
  for (const limit of [8, 20]) {
    const plain = past.find('heron nest', { limit }), s = by('1,2,3,4,5');
    const found = await findChosen(past, s.chooser, 'heron nest', { limit });
    expect(found).toHaveLength(plain.length);
    const given = new Set(ids(plain).slice(0, limit));
    const left = past.find('heron nest', { kinds: ['memory'], limit: 60 }).filter((one) => !given.has(one.event.id));
    const chosen = (s.notes[0] as unknown as { data: { from: number; chosen: string[] } }).data;
    expect(chosen.from).toBe(Math.min(LOOKED_THROUGH, left.length));
    expect(chosen.chosen).toEqual(ids(left).slice(0, MEMORIES_BESIDE));
    expect(ids(found).slice(limit)).toEqual(chosen.chosen);
  }
});

test('a request that failed is noted as one, and an answer that names no place shown as having named none', async () => {
  const { past } = life();
  const failed = by(async () => { throw new Error('refused'); }), none = by('0, 21');
  await findChosen(past, failed.chooser, 'heron nest', { limit: 2 });
  await findChosen(past, none.chooser, 'heron nest', { limit: 2 });
  expect(failed.notes).toEqual([{ type: 'note', kind: CHOSEN_KIND, data: { from: LOOKED_THROUGH, chosen: [], failed: true } }] as unknown as EventBody[]);
  expect(none.notes).toEqual([{ type: 'note', kind: CHOSEN_KIND, data: { from: LOOKED_THROUGH, chosen: [], usage: { input: 10, output: 1 } } }] as unknown as EventBody[]);
});
