import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readEvents, type EventBody, type JournalEvent } from '../../brain/journal';
import { LESSON_ACCEPT_KIND, LESSON_KIND, LESSON_MERGE_KIND, lessonText, lessons } from '../../brain/lessons';
import { LESSONS_AGAIN, LOOKED_KIND, parseMerges } from '../../brain/lesson-merge';
import { journalPast, projections, storePast } from '../../brain/past';
import { openStore } from '../../brain/store';
import { library, ray } from './rayforce';
import type { ChatMessage, Provider } from '../../brain/provider';
import { sleep } from '../../brain/sleep';

afterEach(() => { delete process.env.TENERAL_LESSONS; });

let n = 0;
const start = Date.now() - 86_400_000;
const ev = (body: EventBody, minutes: number): JournalEvent => ({ ...body, id: `${String(++n).padStart(8, '0')}-e`, v: 1, ts: new Date(start + minutes * 60_000).toISOString(), gen: 'g1' }) as JournalEvent;

/** A journal whose agent keeps `count` lessons, and in which nothing waits to be remembered. */
function kept(count: number, patch: (i: number) => Record<string, unknown> = () => ({})): { events: JournalEvent[]; marks: string[] } {
  const first = ev({ type: 'stimulus', source: 'terminal', text: 'begin' }, 0);
  const made = Array.from({ length: count }, (_, i) => ev({ type: 'note', kind: LESSON_KIND, data: { text: `Lesson number ${i}, which says what to do.`, topic: `topic ${i}`, conversation: first.id, evidence: [first.id], version: 1, ...patch(i) } }, 1));
  const later = ev({ type: 'stimulus', source: 'terminal', text: 'keep them' }, 601);
  const events = [first, ...made, ev({ type: 'assistant', text: 'noted', toolCalls: [] }, 2),
    ev({ type: 'note', kind: 'memory.episode.v1', data: { from: first.id, to: '', start: first.ts, end: first.ts, title: 'Lessons', text: 'I learned much.', outcome: 'done' } }, 3), later,
    ...made.map((m) => ev({ type: 'note', kind: LESSON_ACCEPT_KIND, data: { lesson: m.id, basedOn: 1 } }, 602))];
  const last = events.findIndex((e) => e.type === 'assistant');
  (events[last + 1] as unknown as { data: { to: string } }).data.to = events[last]!.id;
  return { events, marks: made.map((m) => `L${m.id.slice(0, 8)}`) };
}
function setup(events: JournalEvent[], replies: string[]) {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-lesson-merge-')), 'journal.jsonl');
  writeFileSync(journal, events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  const seen: ChatMessage[][] = [];
  const provider: Provider = async (messages) => { seen.push(messages); const text = replies.shift(); if (text === undefined) throw new Error('the script ran out of replies'); return { text, toolCalls: [] }; };
  const held = () => lessons(readEvents(journal), Date.now() + 1000);
  return { journal, seen, held, deps: { budgetChars: 200_000, journal, asked: journalPast(journal), gen: 'g2', provider, specs: [], system: () => 'SYS' } };
}
const notes = (journal: string, kind: string) => readEvents(journal).filter((e) => e.type === 'note' && e.kind === kind);

test('kept lessons that say the same are made into one, which counts them and stands in their place', async () => {
  const { events, marks } = kept(LESSONS_AGAIN);
  const s = setup(events, [`- ${marks[1]}, ${marks[4]}, ${marks[7]} => speaking to Anton: I will lead with what it means for them and what I do next.`]);
  expect(await sleep(s.deps)).toBe('sorted');
  for (const mark of marks) expect(String(s.seen[0]!.at(-1)!.content)).toContain(mark);
  expect(s.held()).toHaveLength(LESSONS_AGAIN - 2);
  const one = s.held().find((l) => l.topic === 'speaking to Anton')!;
  expect(one).toMatchObject({ text: 'I will lead with what it means for them and what I do next.', taught: 3 });
  expect(one.accepted).toBeDefined();
  const shown = lessonText(readEvents(s.journal))!;
  expect(shown).toContain('taught 3 times');
  expect(shown).not.toContain('Lesson number 4,');
  // What they were made from stays in the journal.
  expect(notes(s.journal, LESSON_KIND)).toHaveLength(LESSONS_AGAIN);
});

test('they are looked over once, and again only when enough new ones are kept', async () => {
  const few = setup(kept(LESSONS_AGAIN - 1).events, []);
  await sleep(few.deps).catch(() => {});
  expect(JSON.stringify(few.seen)).not.toContain('These are lessons you keep');
  // One made of others is nothing new to look at.
  const made = kept(LESSONS_AGAIN + 1).events;
  const two = made.filter((e) => e.type === 'note' && e.kind === LESSON_KIND).slice(0, 2).map((e) => e.id);
  const merged = setup([...made, ev({ type: 'note', kind: LESSON_MERGE_KIND, data: { of: two, topic: 'one', text: 'One in place of two.' } }, 700)], []);
  expect(merged.held()).toHaveLength(LESSONS_AGAIN);
  await sleep(merged.deps).catch(() => {});
  expect(JSON.stringify(merged.seen)).not.toContain('These are lessons you keep');
  const s = setup(kept(LESSONS_AGAIN).events, ['None']);
  expect(await sleep(s.deps)).toBe('sorted');
  expect(s.held()).toHaveLength(LESSONS_AGAIN);
  await sleep({ ...s.deps, asked: journalPast(s.journal) }).catch(() => {});
  expect(notes(s.journal, LOOKED_KIND)).toHaveLength(1);
});

test('an answer out of form is asked for once more, and then the lessons are left as they are', async () => {
  const s = setup(kept(LESSONS_AGAIN).events, ['I would merge the first two.', 'Really.']);
  expect(await sleep(s.deps)).toBe('sorted');
  expect(s.seen).toHaveLength(2);
  expect(s.held()).toHaveLength(LESSONS_AGAIN);
  expect(notes(s.journal, LOOKED_KIND)).toHaveLength(1);
});

test('a lesson whose expected effect is still to be seen is not put into another, and with lessons off nothing is asked', async () => {
  const { events, marks } = kept(LESSONS_AGAIN + 1, (i) => (i === 0 ? { expected: 'Fewer questions come back.' } : {}));
  const s = setup(events, [`- ${marks[0]} ${marks[1]} => both: I will do the one thing that both of them say.`, 'None']);
  await sleep(s.deps);
  expect(String(s.seen[0]!.at(-1)!.content)).not.toContain(marks[0]!);
  expect(s.held()).toHaveLength(LESSONS_AGAIN + 1);
  process.env.TENERAL_LESSONS = '0';
  const off = setup(kept(LESSONS_AGAIN).events, []);
  await sleep(off.deps).catch(() => {});
  expect(JSON.stringify(off.seen)).not.toContain('These are lessons you keep');
});

test('a group names at least two lessons that were shown, and none stands in two groups', () => {
  const shown = new Set(['La1', 'La2', 'La3']);
  const good = 'topic: a lesson long enough to be one.';
  expect(parseMerges(`- La1 La2 => ${good}`, shown)).toEqual([{ marks: ['La1', 'La2'], topic: 'topic', text: 'a lesson long enough to be one.' }]);
  expect(parseMerges('None.', shown)).toEqual([]);
  for (const bad of [`- La1 => ${good}`, `- La1 La1 => ${good}`, `- La1 Lzz => ${good}`, `- La1 La2 => ${good}\n- La2 La3 => ${good}`, '- La1 La2 => topic: short', 'Sure:']) expect(parseMerges(bad, shown)).toHaveProperty('problem');
});

test('a wider lesson lasts as long as the longest of its own, and one made of a lesson no longer held is no lesson', () => {
  const { events } = kept(4);
  const ids = events.filter((e) => e.type === 'note' && e.kind === LESSON_KIND).map((e) => e.id);
  const until = lessons(events)[0]!.expiresAt;
  const merge = (of: string[], minutes: number) => ev({ type: 'note', kind: LESSON_MERGE_KIND, data: { of, topic: 'one', text: 'One in place of several.' } }, minutes);
  const once = [...events, merge(ids.slice(0, 2), 700)];
  expect(lessons(once).find((l) => l.topic === 'one')).toMatchObject({ expiresAt: until, taught: 2 });
  const again = [...once, merge([ids[0]!, ids[2]!, ids[3]!], 701)];
  expect(lessons(again).map((l) => l.topic).sort()).toEqual(['one', 'topic 2', 'topic 3']);
});

test.skipIf(!library)('the database holds the same lessons as the journal read through, merged ones among them', async () => {
  const { events, marks } = kept(LESSONS_AGAIN);
  const s = setup(events, [`- ${marks[0]} ${marks[2]} => one thing: I will do the one thing that both of them say.`]);
  await sleep(s.deps);
  expect(s.held()).toHaveLength(LESSONS_AGAIN - 1);
  const read = journalPast(s.journal).lessons();
  const stored = storePast(s.journal, ray(), openStore(ray(), s.journal, undefined, projections()), false).lessons();
  expect(stored).toEqual(read);
  expect(stored.held.some((l) => l.taught === 2)).toBe(true);
});
