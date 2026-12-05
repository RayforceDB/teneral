import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SELF_KIND, reflectQuestion, standingText, turnsDue } from '../../brain/agenda';
import type { JournalEvent } from '../../brain/journal';
import { known } from '../../brain/known';
import type { Lesson } from '../../brain/lessons';
import { journalPast, projections, storePast, type Past } from '../../brain/past';
import { openStore } from '../../brain/store';
import { WORKING_DAYS, WORKING_KIND, aloneText, countedOf, wokeOf, wokeText, workersOf, workingBadge, workingText } from '../../brain/working';
import { library, ray } from './rayforce';

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-27T12:00:00.000Z');
let n = 0;
const call = (name: string, daysAgo: number): JournalEvent => ({ v: 1, id: `w${++n}`, ts: new Date(NOW - daysAgo * DAY + n).toISOString(), gen: 'g1', type: 'tool.intent', callId: `c${n}`, name, args: {} }) as JournalEvent;

function life(): string {
  const events = [
    // Before the days looked back over: not counted.
    call('lesson', 40), call('bash', 40),
    call('bash', 20), call('read', 20), call('bash', 3), call('recall', 1), call('bash', 0),
    { v: 1, id: 'said', ts: new Date(NOW).toISOString(), gen: 'g1', type: 'stimulus', source: 'terminal', text: 'bash is not a call' } as JournalEvent,
  ].sort((a, b) => a.ts.localeCompare(b.ts));
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-working-')), 'journal.jsonl');
  writeFileSync(journal, events.map((one) => `${JSON.stringify(one)}\n`).join(''));
  return journal;
}

const served = (journal: string): Past => storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false);

for (const [how, open] of [['read through', (journal: string) => journalPast(journal)], ['asked of the database', served]] as const) {
  test.skipIf(how === 'asked of the database' && library === null)(`how often each tool was called in the days looked back over is counted, ${how}`, { timeout: 20_000 }, () => {
    const past = open(life());
    const counted = past.called(NOW - WORKING_DAYS * DAY).sort((a, b) => a.name.localeCompare(b.name));
    expect(counted).toEqual([{ name: 'bash', n: 3 }, { name: 'read', n: 1 }, { name: 'recall', n: 1 }]);
    expect(past.called(NOW - 2 * DAY).map((c) => `${c.name} ${c.n}`).sort()).toEqual(['bash 1', 'recall 1']);
    expect(past.called(NOW + 2 * DAY)).toEqual([]);
    past.close();
  });
}

test('the agent is told which of its tools it never calls and what has come of its lessons, and nothing while there is too little to count', () => {
  const tools = ['bash', 'read', 'recall', 'lesson', 'script'];
  const lesson = (accepted: boolean): Lesson => ({ accepted: accepted ? {} : undefined }) as unknown as Lesson;
  // A few calls say nothing of any one tool; the lessons are said all the same.
  expect(workingText({ calls: [{ name: 'bash', n: 12 }], tools, lessons: [] })).toBe('you hold no lesson');
  const busy = [{ name: 'bash', n: 300 }, { name: 'read', n: 40 }, { name: 'recall', n: 9 }, { name: 'gone-tool', n: 4 }];
  expect(workingText({ calls: busy, tools, lessons: [] })).toBe('in the last 30 days you called your tools 353 times and never called `lesson`, `script`; you hold no lesson');
  expect(workingText({ calls: [...busy, { name: 'lesson', n: 2 }, { name: 'script', n: 1 }], tools, lessons: [lesson(true), lesson(false), lesson(false)] })).toBe('of your lessons 1 is kept and 2 wait to be');
  // An agent that has no tool for lessons is told nothing of them.
  expect(workingText({ calls: [{ name: 'bash', n: 300 }], tools: ['bash'], lessons: [] })).toBe('');
  const many = Array.from({ length: 15 }, (_, i) => `tool-${String(i).padStart(2, '0')}`);
  expect(workingText({ calls: [{ name: 'bash', n: 300 }], tools: ['bash', ...many], lessons: [] })).toContain('`tool-11` and 3 more');

  // The count is noted as it was shown, and the owner's status line says the last of it in a few words.
  const note = (data: object): JournalEvent => ({ v: 1, id: `k${++n}`, ts: new Date(NOW).toISOString(), gen: 'g1', type: 'note', kind: WORKING_KIND, data }) as JournalEvent;
  expect(countedOf({ calls: busy, tools, lessons: [lesson(true), lesson(false)] })).toEqual({ days: 30, total: 353, never: ['lesson', 'script'], kept: 1, waiting: 1 });
  expect(countedOf({ calls: [{ name: 'bash', n: 12 }], tools: ['bash'], lessons: [] })).toEqual({ days: 30, total: 12 });
  expect(workingBadge([])).toBe('');
  expect(workingBadge([note(countedOf({ calls: busy, tools, lessons: [] }))])).toBe('2 tools unused · no lessons');
  expect(workingBadge([note({ days: 30, total: 900, never: ['x'], kept: 0, waiting: 0 }), note(countedOf({ calls: [...busy, { name: 'lesson', n: 2 }], tools, lessons: [lesson(true), lesson(false), lesson(false)] }))])).toBe('1 tool unused · lessons 1 kept, 2 waiting');
  expect(workingBadge([note({ days: 30, total: 900, never: [], kept: 3, waiting: 0 })])).toBe('lessons 3 kept');

  // The look ahead is asked with it, and without it is asked as it was.
  const held = known([]);
  expect(reflectQuestion(held, '', NOW)).not.toContain('How you work');
  const asked = reflectQuestion(held, '', NOW, 'You hold no lesson.');
  expect(asked).toContain('How you work, counted from your journal: You hold no lesson. Each of these asks something of you');
  expect(asked).toContain('mending it is work of your own');
});

test('the look ahead turns to the agent itself once a day and outward once a week, by when it last did', () => {
  const note = (what: string, ts: string): JournalEvent => ({ type: 'note', kind: SELF_KIND, data: { what }, v: 1, id: `${what}-${ts}`, ts, gen: 'g1' }) as JournalEvent;
  const at = Date.parse('2026-12-10T12:00:00.000Z');
  // Never asked: both are due.
  expect(turnsDue([], at)).toEqual({ review: true, outward: true });
  expect(turnsDue([note('review', '2026-12-10T02:00:00.000Z'), note('outward', '2026-12-05T12:00:00.000Z')], at)).toEqual({ review: false, outward: false });
  expect(turnsDue([note('review', '2026-12-09T11:00:00.000Z'), note('outward', '2026-12-03T11:00:00.000Z')], at)).toEqual({ review: true, outward: true });
  const held = known([]);
  const plain = reflectQuestion(held, '', at);
  expect(plain).not.toContain('begins with yourself');
  expect(plain).not.toContain('look outward');
  const both = reflectQuestion(held, '', at, '', { review: true, outward: true });
  // A thing that measures badly is changed on the measure, and leaving it is what needs the reason.
  expect(both).toContain('leaving it as it is needs a reason');
  expect(both).toContain('Where you have no measure of one of these, that is the first finding.');
  // What is learned elsewhere is taken for what it does here, and its source is no reason given in public.
  expect(both).toContain('names where an idea came from as its reason');
});


test('an agent that did nearly all of its work alone is told so and asked for two decisions; one that gave work away is not', () => {
  const tools = ['bash', 'subagent'];
  const at = Date.parse('2026-12-03T12:00:00Z');
  const note = (name: string, ts: string, more: object = {}) => ({ id: name + ts, v: 1 as const, seq: 0, gen: 'g', ts, type: 'note' as const, kind: 'body.subagent.v1', data: { name, state: 'running', ...more } });
  const notes = [
    note('old', '2026-11-01T00:00:00Z'),
    note('a', '2026-12-02T10:00:00Z'), note('a', '2026-12-02T11:00:00Z'),
    note('r', '2026-12-02T12:00:00Z', { reader: true }), note('c', '2026-12-03T09:00:00Z', { who: 'codex' }),
    { ...note('e', '2026-12-03T09:00:00Z'), data: { name: 'e', state: 'ended' } },
  ];
  // Each is counted once by its name, and only within the days looked back over.
  const k = workersOf(notes as never, at - 7 * 86_400_000, 1500);
  expect(k).toEqual({ calls: 1500, started: 3, readers: 1, other: 1 });
  const said = aloneText({ calls: [], tools, lessons: [], workers: k });
  expect(said).toStartWith('in the last 7 days you made 1500 tool calls yourself and started 3 workers (1 only to read, 1 of another kind). ');
  expect(said).toContain('did not depend on each other');
  expect(said).toContain('stood on your word alone');
  expect(aloneText({ calls: [], tools, lessons: [], workers: { ...k, started: 0 } })).toContain('started no worker');
  // Enough given away, too little done to judge by, or no tool for workers: nothing is said.
  expect(aloneText({ calls: [], tools, lessons: [], workers: { ...k, started: 5 } })).toBe('');
  expect(aloneText({ calls: [], tools, lessons: [], workers: { ...k, calls: 200 } })).toBe('');
  expect(aloneText({ calls: [], tools: ['bash'], lessons: [], workers: k })).toBe('');
  // It follows what is said of tools and lessons, and is in the note the count leaves.
  expect(workingText({ calls: [{ name: 'bash', n: 12 }], tools: ['bash', 'subagent', 'lesson'], lessons: [], workers: k })).toStartWith('you hold no lesson. In the last 7 days you made 1500');
  expect(countedOf({ calls: [{ name: 'bash', n: 12 }], tools, lessons: [], workers: k }).workers).toEqual(k);
});

test('what woke the agent in a day is counted by what it was, with what each cost, and a decision is asked for what stands out', () => {
  let n = 0;
  const at = Date.parse('2026-12-03T12:00:00Z');
  const ev = (more: object) => ({ id: `e${n++}`, v: 1 as const, seq: n, gen: 'g', ts: new Date(at - 3_600_000 + n * 1000).toISOString(), ...more });
  const woke = (source: string, text: string, replies: [string, number, number][]) => [ev({ type: 'stimulus', source, text }), ...replies.map(([words, calls, input]) => ev({ type: 'assistant', text: words, toolCalls: Array.from({ length: calls }, () => ({ id: 'c', name: 'bash', args: {} })), usage: { input, output: 1, cached: 0 } }))];
  const events = [
    // Before the day looked at: not counted.
    { ...ev({ type: 'stimulus', source: 'agent:github', text: 'old' }), ts: '2026-12-01T00:00:00.000Z' },
    ...Array.from({ length: 30 }, () => woke('work', 'Resume I1, the previously recorded task.', [['', 2, 60_000], ['Done a step.', 0, 40_000]])).flat(),
    ...Array.from({ length: 12 }, (_, i) => woke('agent:github', 'GitHub pull request 1', [[i < 5 ? '[teneral: no reply]' : 'Looked.', i < 5 ? 0 : 1, 10_000]])).flat(),
    ...woke('work', 'The background job suite has ended.', [['', 1, 20_000]]),
    ...woke('terminal', 'How is it going?', [['Well.', 0, 30_000]]),
  ];
  const counted = wokeOf(events as never, at - 86_400_000);
  expect(counted.map((w) => [w.what, w.turns, w.quiet])).toEqual([['your own work coming due', 30, 0], ['github', 12, 5], ['your owner', 1, 0], ['a job of yours ending', 1, 0]]);
  expect(counted[0]!.input).toBe(3_000_000);
  const said = wokeText(counted);
  expect(said).toStartWith('in the last day you were woken 44 times: your own work coming due 30 times (95% of the tokens), github 12 times (4% of the tokens)');
  // Five of twelve ended in nothing: asked whether that should wake it at all.
  expect(said).toContain('Of the 12 wakes by github, 5 ended with nothing said and nothing done: decide whether');
  // One kind that is not the owner took most of what was read: asked what a wake of it buys.
  expect(said).toContain('Your own work coming due took 95% of everything you read');
  // Too few wakes to judge by: nothing is said.
  expect(wokeText(counted.map((w) => ({ ...w, turns: 3 })))).toBe('');
  expect(workingText({ calls: [], tools: ['bash'], lessons: [], woke: counted })).toStartWith('in the last day you were woken 44 times');
  expect(countedOf({ calls: [], tools: ['bash'], lessons: [], woke: counted }).woke).toEqual(counted);
});

test('on the day the look turns to the agent itself it is told where it stands with its species, and each count asks a decision', () => {
  const held = known([]);
  const none = standingText({ name: 'origin/main', behind: 0, own: 0 });
  expect(none).toBe('');
  const both = standingText({ name: 'origin/main', behind: 3, own: 1 });
  expect(both).toContain('origin/main holds 3 commits you have not taken. Take the species now');
  expect(both).toContain('1 file of your body, brain and heart holds changes of your own that origin/main does not have');
  expect(both).toContain('one that would serve any individual you offer');
  const at = Date.parse('2026-06-01T12:00:00.000Z');
  expect(reflectQuestion(held, '', at, '', { review: true, outward: false }, both)).toContain(`Where you stand with your species: ${both}`);
  // Not on a look that does not turn to the agent itself, and not when there is nothing to say.
  expect(reflectQuestion(held, '', at, '', { review: false, outward: false }, both)).not.toContain('Where you stand with your species');
  expect(reflectQuestion(held, '', at, '', { review: true, outward: false }, none)).not.toContain('Where you stand with your species');
});
