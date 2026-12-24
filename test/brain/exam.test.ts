import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BRIEF, EXAM_KIND, TOP, byMemory, bySubstring, cloze, examine, lastResult, leadsIn, questionsOf, report, sit, sitPortion, sittingOf, unaided } from '../../brain/exam';
import type { EventBody, JournalEvent } from '../../brain/journal';
import { MEMORIES_BESIDE, journalPast } from '../../brain/past';
import { heldOut } from '../../brain/recall';

let n = 0;
const ev = (body: EventBody): JournalEvent => ({ v: 1, id: `x${++n}`, ts: new Date(Date.UTC(2026, 10, 11, 8, n)).toISOString(), gen: 'g', ...body }) as JournalEvent;
const said = (text: string) => ev({ type: 'stimulus', source: 'terminal', text });
const replied = (text: string) => ev({ type: 'assistant', text, toolCalls: [] });
function journalOf(events: JournalEvent[]): string {
  const path = join(mkdtempSync(join(tmpdir(), 'teneral-exam-')), 'journal.jsonl');
  writeFileSync(path, events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  return path;
}

test('a question is passed when an answering event is among the first finds, and nearness says how high it stood', () => {
  const find = (question: string): string[] => (question === 'first' ? ['a', 'b'] : question === 'second' ? ['b', 'a'] : ['c']);
  const score = examine(find, [
    { question: 'first', events: ['a'] }, { question: 'second', events: ['a'] }, { question: 'none', events: ['a'] }, { question: 'either', events: ['z', 'c'] },
  ]);
  expect(score).toEqual({ questions: 4, passed: 3, nearness: (1 + 1 / 2 + 0 + 1) / 4 });
  expect(examine(find, [])).toEqual({ questions: 0, passed: 0, nearness: 0 });
});

test('a find leads to the answer when it is the answer, the memory of its stretch, or a fact learned there; a wider memory and another stretch do not', () => {
  const a = said('speak to me directly, like a close friend'), b = replied('I will.'), c = said('the port is 8080'), d = replied('noted');
  const note = (kind: string, data: Record<string, unknown>) => ev({ type: 'note', kind, data });
  const first = note('memory.episode.v1', { from: a.id, to: b.id, title: 't', text: 'x', outcome: 'done' });
  const second = note('memory.episode.v1', { from: c.id, to: d.id, title: 't', text: 'x', outcome: 'done' });
  const wide = note('memory.merge.v1', { from: a.id, to: d.id, title: 't', text: 'x' });
  const fact = note('memory.fact.v1', { text: 'directly', source: 'owner', episode: a.id });
  const other = note('memory.fact.v1', { text: 'port', source: 'owner', episode: c.id });
  const late = note('memory.fact.v1', { text: 'said I will', source: 'seen', episode: b.id });
  const passes = leadsIn([a, b, c, d, first, second, wide, fact, other, late]);
  const q = (id: string) => ({ question: 'q', events: [id] });
  expect([a, first, fact].map((e) => passes(e.id, q(a.id)))).toEqual([true, true, true]);
  expect([b, second, wide, other, late].map((e) => passes(e.id, q(a.id)))).toEqual([false, false, false, false, false]);
  // Learned at the beginning of the stretch when no one message was named: the stretch is where it leads.
  expect(passes(fact.id, q(b.id))).toBe(true);
  expect(passes(late.id, q(b.id))).toBe(true);
});

test('the exam says apart how the memory finds when no question of its own helps it', () => {
  const target = said('zebra quota rises on monday');
  const key = ev({ type: 'note', kind: EXAM_KIND, data: { question: 'when does the striped allowance grow', events: [target.id] } });
  const keyed = heldOut(key.id) ? { ...key, id: `${key.id}k` } : key;
  const events = [target, replied('ok'), keyed];
  const past = journalPast(journalOf(events));
  expect(byMemory(past)('when does the striped allowance grow', 5)).toContain(target.id);
  expect(unaided(past)('when does the striped allowance grow', 5)).not.toContain(target.id);
  const result = sit(past, events);
  expect(result.led).toEqual({ questions: 1, passed: 0, nearness: 0 });
  expect(lastResult([ev({ type: 'note', kind: 'memory.exam.result.v1', data: { ...result } })])?.led).toEqual(result.led!);
});

test('a finder is asked for no more than the exam looks at', () => {
  const limits: number[] = [];
  examine((_, limit) => { limits.push(limit); return []; }, [{ question: 'q', events: ['a'] }]);
  expect(limits).toEqual([TOP]);
});

test('the plain finder counts the question\'s words as they stand, and knows no other form of a word', () => {
  const mail = said('Настрой почту для отчётов');
  const other = said('deploy the billing service');
  const find = bySubstring([mail, replied('ok'), other]);
  expect(find('billing deploy', 5)).toEqual([other.id]);
  expect(find('почту', 5)).toEqual([mail.id]);
  // "почта" is not in the text as it stands; recall finds it by the word's beginning, this does not.
  expect(find('почта', 5)).toEqual([]);
  expect(byMemory(journalPast(journalOf([mail, other])))('почта', 5)).toEqual([mail.id]);
});

test('questions are read from notes in the journal and from a file of lines, and what is not a question is passed over', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'teneral-exam-')), 'q.jsonl');
  writeFileSync(file, '{"question":"from the file","events":["e9"]}\nnot json\n{"question":"","events":["e1"]}\n{"question":"no events","events":[]}\n');
  const events = [
    ev({ type: 'note', kind: EXAM_KIND, data: { question: 'from a note', events: ['e1', 'e2'] } }),
    ev({ type: 'note', kind: EXAM_KIND, data: { question: 7, events: ['e1'] } }),
    ev({ type: 'note', kind: 'other.v1', data: { question: 'not an exam', events: ['e1'] } }),
  ];
  expect(questionsOf(events, file)).toEqual([{ question: 'from a note', events: ['e1', 'e2'] }, { question: 'from the file', events: ['e9'] }]);
  expect(questionsOf(events, '/no/such/file')).toHaveLength(1);
});

test('a journal nobody wrote questions for is asked about what its owner said, by the rarest words of each', () => {
  const common = Array.from({ length: 5 }, () => replied('the service is fine and the report is ready'));
  const asked = said('the billing service needs a quota increase before friday');
  const short = said('ok thanks');
  const questions = cloze([...common, asked, short]);
  expect(questions).toHaveLength(1);
  expect(questions[0]!.events).toEqual([asked.id]);
  // Words that are in every reply are not what the question is made of.
  expect(questions[0]!.question.split(' ')).toHaveLength(3);
  expect(questions[0]!.question).not.toContain('service');
  expect(cloze([said('one two three four five six seven'), said('eight nine ten eleven twelve thirteen')], 1)).toHaveLength(1);
});

test('on a life told in more than one form of its words, recall passes what the plain finder fails', () => {
  const events = [
    said('Адрес почты для еженедельных отчётов: reports@example.org'), replied('Записала адрес.'),
    said('Сервер биллинга переехал в новый кластер, старый выключим в пятницу'), replied('Поняла, переезд сервера учту.'),
  ];
  const questions = [{ question: 'почтой отчётам', events: [events[0]!.id] }, { question: 'кластере серверу биллингом', events: [events[2]!.id] }];
  const memory = examine(byMemory(journalPast(journalOf(events))), questions);
  const plain = examine(bySubstring(events), questions);
  expect(memory.passed).toBe(2);
  expect(plain.passed).toBe(0);
  const lines = report(memory, plain, 'journal', false);
  expect(lines[0]).toBe('2 questions. Passed: an answering event among the first 5 finds or the memories shown beside them.');
  expect(lines[2]).toMatch(/^recall \(asked of the journal\) +2 of 2 +100% +1\.000$/);
  expect(lines[3]).toMatch(/^the words as they stand +0 of 2 +0% +0\.000$/);
});

test('a list longer than a search gives is not counted past what a search gives', () => {
  const asked = [{ question: 'where is it', events: ['answer'] }];
  const at = (place: number) => examine(() => [...Array.from({ length: place - 1 }, (_, i) => `other-${i}`), 'answer'], asked).passed;
  expect(at(TOP + MEMORIES_BESIDE)).toBe(1);
  expect(at(TOP + MEMORIES_BESIDE + 1)).toBe(0);
});

test('a search as short as an agent makes it is still shown the best memories, and one narrowed is not', () => {
  const events: JournalEvent[] = [];
  const memories: string[] = [];
  for (let i = 0; i < 8; i++) {
    const a = said(`the falcon grant number ${i} was talked over`), b = replied('noted');
    const memory = ev({ type: 'note', kind: 'memory.episode.v1', data: { from: a.id, to: b.id, start: a.ts, end: b.ts, title: `Grant ${i}`, text: `The falcon grant ${i} waits for a signature.`, outcome: 'done' } });
    events.push(a, b, memory);
    memories.push(memory.id);
  }
  // What happened repeats the words more often than any memory does, and takes every place of its own.
  for (let i = 0; i < 12; i++) events.push(said(`falcon grant falcon grant falcon grant ${i}`));
  const past = journalPast(journalOf(events));
  for (const limit of [1, 2, 3, 5]) {
    const ids = past.find('falcon grant', { limit }).map((hit) => hit.event.id);
    expect(ids).toHaveLength(limit + MEMORIES_BESIDE);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.slice(limit).every((id) => memories.includes(id))).toBe(true);
  }
  expect(past.find('falcon grant', { limit: 2, kinds: ['owner'] })).toHaveLength(2);
});

test('memories the finds hold already are not shown twice, and do not lessen those beside them', () => {
  const events: JournalEvent[] = [];
  for (let i = 0; i < 8; i++) {
    const a = said(`matter ${i}`), b = replied('noted');
    events.push(a, b, ev({ type: 'note', kind: 'memory.episode.v1', data: { from: a.id, to: b.id, start: a.ts, end: b.ts, title: `Heron ${i}`, text: `The heron nest ${i}.`, outcome: 'done' } }));
  }
  const ids = journalPast(journalOf(events)).find('heron nest', { limit: 2 }).map((hit) => hit.event.id);
  expect(ids).toHaveLength(2 + MEMORIES_BESIDE);
  expect(new Set(ids).size).toBe(ids.length);
});

test('the exam says apart what a short search leads to, and looks no further than one shows', () => {
  const asked = [{ question: 'where is it', events: ['answer'] }];
  const at = (place: number) => examine(() => [...Array.from({ length: place - 1 }, (_, i) => `other-${i}`), 'answer'], asked, undefined, BRIEF).passed;
  expect(at(BRIEF + MEMORIES_BESIDE)).toBe(1);
  expect(at(BRIEF + MEMORIES_BESIDE + 1)).toBe(0);
  const target = said('zebra quota rises on monday');
  const events = [target, replied('ok'), ev({ type: 'note', kind: EXAM_KIND, data: { question: 'zebra quota', events: [target.id] } })];
  const result = sit(journalPast(journalOf(events)), events);
  expect(result.brief).toEqual({ questions: 1, passed: 1, nearness: 1 });
  expect(lastResult([ev({ type: 'note', kind: 'memory.exam.result.v1', data: { ...result } })])?.brief).toEqual(result.brief!);
  const row = report(result.recall, result.plain, 'journal', false, { held: result.held!, keys: result.recall, led: result.led!, brief: result.brief! }).at(-1);
  expect(row).toMatch(/^the same, asked for 2 +1 of 1 +100% +1\.000$/);
});

test('the exam is sat a little at a time, and comes to what it comes to when sat at once', () => {
  const targets = Array.from({ length: 4 }, (_, i) => said(`zebra${i} quota${i} rises on monday`));
  const events = [...targets, ...targets.map((t, i) => ev({ type: 'note', kind: EXAM_KIND, data: { question: `zebra${i} quota${i}`, events: [t.id] } }))];
  const whole = sit(journalPast(journalOf(events)), events);
  const past = journalPast(journalOf(events));
  const asked: string[] = [];
  const find = past.find.bind(past);
  past.find = (question, options) => { asked.push(`${question} ${options?.limit} ${options?.keys} ${options?.kinds}`); return find(question, options); };
  const sitting = sittingOf(past, events);
  // The clock moves on by 60 ms whenever it is read: a portion of 100 ms ends after two steps.
  let clock = 0;
  const portion = () => sitPortion(sitting, 100, () => (clock += 60));
  let before = 0, portions = 0, result = portion();
  for (; result === null; result = portion()) {
    expect(asked.length - before).toBeLessThanOrEqual(3);
    before = asked.length;
    portions += 1;
  }
  expect(portions).toBeGreaterThan(5);
  expect(result).toEqual(whole);
  // No search is made twice over: the questions held out were asked with all the others.
  expect(new Set(asked).size).toBe(asked.length);
});
