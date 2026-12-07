import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answer, doorAt, eventOf, openDoor } from '../../body/door';
import type { JournalEvent } from '../../brain/journal';
import { journalPast } from '../../brain/past';
import { NoBody, askBody } from '../../keeper/door';

const LIVING = { gen: 'g', budget: () => 200_000 };

let n = 0;
const ev = (ts: string, body: Record<string, unknown>): JournalEvent => ({ v: 1, id: `d${++n}`, ts, gen: 'g', ...body }) as JournalEvent;

function life(): { journal: string; all: JournalEvent[] } {
  const first = ev('2026-11-13T09:00:00.000Z', { type: 'stimulus', source: 'terminal', text: 'Where does the journal lie?' });
  const all = [
    first,
    ev('2026-11-13T09:00:05.000Z', { type: 'tool.intent', callId: 'c1', name: 'bash', args: { command: 'ls memory' } }),
    ev('2026-11-13T09:00:06.000Z', { type: 'tool.result', callId: 'c1', ok: true, output: 'journal.jsonl' }),
    ev('2026-11-13T09:00:09.000Z', { type: 'assistant', text: 'It lies in memory/journal.jsonl.', toolCalls: [] }),
    ev('2026-11-13T09:01:00.000Z', { type: 'note', kind: 'memory.fact.v1', data: { text: 'The journal lies in memory/journal.jsonl', source: 'seen', episode: first.id } }),
    ev('2026-11-13T09:02:00.000Z', { type: 'note', kind: 'memory.intention.v1', data: { text: 'Give the past a lookup by fields', origin: 'own' } }),
    ev('2026-11-13T09:03:00.000Z', { type: 'note', kind: 'memory.episode.v1', data: { from: first.id, to: 'd4', start: first.ts, end: '2026-11-13T09:00:09.000Z', title: 'Where the journal lies', text: 'The owner asked where the journal lies, and it lies in memory/journal.jsonl.', outcome: 'done' } }),
  ];
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-door-')), 'journal.jsonl');
  writeFileSync(journal, all.map((e) => `${JSON.stringify(e)}\n`).join(''));
  return { journal, all };
}

test('the body answers its owner\'s tools about its past with what the agent itself is told: the stretches and what is remembered of them, one stretch word for word, what is known, and events by fields', () => {
  const { journal, all } = life();
  const past = journalPast(journal);
  const episodes = answer(past, 'episodes', {}, LIVING) as { total: number; remembered: number; list: { first: string; events: number; memory?: { title: string; text: string; outcome: string } }[] };
  expect(episodes.total).toBeGreaterThan(0);
  const told = episodes.list.find((e) => e.first === all[0]!.id)!;
  expect(told.memory).toMatchObject({ title: 'Where the journal lies', outcome: 'done' });
  expect(told.memory!.text).toContain('memory/journal.jsonl');
  // One stretch, word for word, each event as what it is.
  const one = answer(past, 'episode', { first: all[0]!.id }, LIVING) as { events: { type: string; text: string; name?: string }[] };
  expect(one.events.slice(0, 4).map((e) => e.type)).toEqual(['stimulus', 'tool.intent', 'tool.result', 'assistant']);
  expect(one.events[1]).toMatchObject({ name: 'bash', text: '{"command":"ls memory"}' });
  expect(() => answer(past, 'episode', { first: 'no such' }, LIVING)).toThrow(/no episode begins/);
  // What is known and meant.
  const known = answer(past, 'known', {}, LIVING) as { facts: { text: string; mark: string; episode: string }[]; intentions: { text: string; mark: string }[]; counts: Record<string, number> };
  expect(known.facts[0]).toMatchObject({ text: 'The journal lies in memory/journal.jsonl', episode: all[0]!.id });
  expect(known.facts[0]!.mark).toMatch(/^F/);
  expect(known.intentions[0]!.text).toBe('Give the past a lookup by fields');
  expect(known.counts).toEqual({ facts: 1, intentions: 1, closed: 0 });
  // Around one event, by fields, and counted.
  expect((answer(past, 'around', { id: all[3]!.id, before: 1, after: 1 }, LIVING) as { events: { id: string }[] }).events.map((e) => e.id)).toEqual([all[2]!.id, all[3]!.id, all[4]!.id]);
  expect((answer(past, 'chosen', { q: { type: 'tool.intent', sources: ['bash'] } }, LIVING) as { list: { id: string }[] }).list.map((e) => e.id)).toEqual([all[1]!.id]);
  expect((answer(past, 'tallied', { q: {}, by: 'type' }, LIVING) as { rows: { key: string; n: number }[] }).rows[0]).toEqual({ key: 'note', n: 3 });
  expect((answer(past, 'find', { question: 'where does the journal lie' }, LIVING) as { list: { id: string }[] }).list.length).toBeGreaterThan(0);
  expect(answer(past, 'stands', {}, LIVING)).toMatchObject({ by: 'journal', events: all.length });
  // What is long is cut, and what is not asked here is said.
  expect((eventOf(ev('2026-11-13T10:00:00.000Z', { type: 'stimulus', source: 'terminal', text: 'x'.repeat(20_000) })).text as string).length).toBe(8_001);
  expect(() => answer(past, 'forget', {}, LIVING)).toThrow(/the body is not asked that/);
  expect(() => answer(past, 'find', { question: '' }, LIVING)).toThrow(/find needs a question/);
});

test('the door is a socket beside the journal: a tool asks one thing and is answered, a question the body will not answer says why, and with no body there is nobody to ask', async () => {
  const { journal, all } = life();
  await expect(askBody(journal, 'stands')).rejects.toBeInstanceOf(NoBody);
  const door = openDoor(journal, journalPast(journal), LIVING);
  try {
    expect(existsSync(doorAt(journal))).toBe(true);
    expect(await askBody(journal, 'stands')).toMatchObject({ by: 'journal', events: all.length });
    const asked = await Promise.all([askBody<{ list: unknown[] }>(journal, 'chosen', { q: { type: 'note' } }), askBody<{ counts: { facts: number } }>(journal, 'known')]);
    expect(asked[0].list).toHaveLength(3);
    expect(asked[1].counts.facts).toBe(1);
    await expect(askBody(journal, 'forget')).rejects.toThrow(/the body is not asked that/);
  } finally {
    door.close();
  }
  expect(existsSync(doorAt(journal))).toBe(false);
  await expect(askBody(journal, 'stands')).rejects.toBeInstanceOf(NoBody);
});

test('an answer of megabytes, in letters of several bytes, arrives whole and as it was written', async () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-test-door-')), 'journal.jsonl');
  const said = 'ж…'.repeat(4_000);
  writeFileSync(journal, Array.from({ length: 300 }, (_, i) => `${JSON.stringify(ev(new Date(Date.parse('2026-11-13T10:00:00.000Z') + i * 1000).toISOString(), { type: 'stimulus', source: 'terminal', text: `${i} ${said}` }))}\n`).join(''));
  const door = openDoor(journal, journalPast(journal), LIVING);
  try {
    const { list } = await askBody<{ list: { text: string }[] }>(journal, 'chosen', { q: { type: 'stimulus' }, limit: 300, oldest: true });
    expect(list).toHaveLength(300);
    // More than any socket takes at once: 300 texts of 8,000 characters, most of them three bytes each.
    expect(list.reduce((sum, e) => sum + Buffer.byteLength(e.text), 0)).toBeGreaterThan(5_000_000);
    list.forEach((e, i) => expect(e.text).toBe(`${`${i} ${said}`.slice(0, 8_000)}…`));
  } finally {
    door.close();
  }
}, 30_000);
