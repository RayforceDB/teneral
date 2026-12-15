import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SELF_KIND, offered, ownText, reflectQuestion, standingText } from '../../brain/agenda';
import type { JournalEvent } from '../../brain/journal';
import { ownerLines } from '../../brain/measures';
import { known } from '../../brain/known';
import { journalPast, projections, storePast, type Past } from '../../brain/past';
import { openStore } from '../../brain/store';
import { WORKING_DAYS, WORKING_KIND, aloneText, neverCalled, wakeOf, wokeOf, wokeText, workersOf, workingBadge } from '../../brain/working';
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

test('which of its tools the agent never calls is counted once there are calls enough, and the owner\'s status line says the last count in a few words', () => {
  const tools = ['bash', 'read', 'recall', 'lesson', 'script'];
  // A few calls say nothing of any one tool.
  expect(neverCalled([{ name: 'bash', n: 12 }], tools)).toBeNull();
  const busy = [{ name: 'bash', n: 300 }, { name: 'read', n: 40 }, { name: 'recall', n: 9 }, { name: 'gone-tool', n: 4 }];
  expect(neverCalled(busy, tools)).toEqual({ total: 353, never: ['lesson', 'script'] });
  expect(neverCalled([...busy, { name: 'lesson', n: 2 }, { name: 'script', n: 0 }], tools)).toEqual({ total: 355, never: ['script'] });

  // The count is noted by each measure's id, and the status line reads the last note.
  const note = (data: object): JournalEvent => ({ v: 1, id: `k${++n}`, ts: new Date(NOW).toISOString(), gen: 'g1', type: 'note', kind: WORKING_KIND, data }) as JournalEvent;
  expect(workingBadge([])).toBe('');
  expect(workingBadge([note({ tools: neverCalled(busy, tools), lessons: { kept: 0, waiting: 0 } })])).toBe('2 tools unused · no lessons');
  expect(workingBadge([note({ tools: { total: 900, never: ['x', 'y'] } }), note({ tools: { total: 900, never: ['x'] }, lessons: { kept: 1, waiting: 2 } })])).toBe('1 tool unused · lessons 1 kept, 2 waiting');
  expect(workingBadge([note({ tools: { total: 900, never: [] }, lessons: { kept: 3, waiting: 0 } })])).toBe('lessons 3 kept');
  // An agent with no tool for lessons, or too few calls to judge by: nothing of that is said.
  expect(workingBadge([note({ spend: { tokens: 1 } })])).toBe('');

  // The look ahead is asked with it, and without it is asked as it was.
  const held = known([]);
  expect(reflectQuestion(held, '', NOW)).not.toContain('How you work');
  const asked = reflectQuestion(held, '', NOW, 'You hold no lesson.');
  expect(asked).toContain('How you work, counted from your journal: You hold no lesson.');
  expect(asked).toContain('mending it is work of your own');
});

test('the look ahead asks about the agent itself every time, and turns to it before all else when a measure is bad', () => {
  const held = known([]);
  const plain = reflectQuestion(held);
  // With no measure bad the look still asks it of what it has just lived, and owes nothing: neither clamped to a bad number nor owed to the day.
  expect(plain).toContain('where did how you are made stand in your way, or could serve you better?');
  expect(plain).toContain('where nothing did, leave it out');
  expect(plain).not.toContain('begins with yourself');
  const review = reflectQuestion(held, '', NOW, '', { review: true });
  expect(review).toContain('This look begins with yourself, before your other ideas');
  expect(review).toContain('others have met it before you: while you mend it, look how they solve it');
  expect(review).not.toContain('where nothing did, leave it out');
  // A thing that measures badly is changed on the measure, and leaving it is what needs the reason.
  expect(review).toContain('leaving it as it is needs a reason');
  // Nothing in it weighs cost or says that nothing is owed.
  for (const q of [plain, review]) expect(q).not.toMatch(/\b(cost|budget|owe)\b/);
});

test('an agent that did nearly all of its work alone is told so and asked for two decisions; one that gave work away is not', () => {
  const tools = ['bash', 'subagent'];
  const at = Date.parse('2026-12-03T12:00:00Z');
  const note = (name: string, ts: string, more: object = {}) => ({ id: name + ts, v: 1 as const, seq: 0, gen: 'g', ts, type: 'note' as const, kind: 'body.subagent.v1', data: { name, state: 'running', ...more } });
  const notes = [
    note('old', '2026-11-01T00:00:00Z'),
    note('a', '2026-12-02T10:00:00Z'), note('a', '2026-12-02T11:00:00Z'),
    note('r', '2026-12-02T12:00:00Z'), note('c', '2026-12-03T09:00:00Z', { who: 'codex' }),
    { ...note('e', '2026-12-03T09:00:00Z'), data: { name: 'e', state: 'ended' } },
  ];
  // Each is counted once by its name, and only within the days looked back over.
  const k = workersOf(notes as never, at - 7 * 86_400_000, 1500);
  expect(k).toEqual({ calls: 1500, started: 3, other: 1 });
  const said = aloneText(k, tools);
  expect(said).toStartWith('in the last 7 days you made 1500 tool calls yourself and started 3 workers (1 of another kind). ');
  expect(said).toContain('did not depend on each other');
  expect(said).toContain('offered to the species that nobody else reviewed');
  expect(aloneText({ ...k, started: 0 }, tools)).toContain('started no worker');
  // Enough given away, too little done to judge by, or no tool for workers: nothing is said.
  expect(aloneText({ ...k, started: 5 }, tools)).toBe('');
  expect(aloneText({ ...k, calls: 200 }, tools)).toBe('');
  expect(aloneText(k, ['bash'])).toBe('');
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
  // A quiet ending calls for inspection, not suppression.
  expect(said).toContain('Of the 12 wakes by github, 5 ended with a quiet reply and no tool calls. Inspect what was offered');
  // One kind that is not the owner took most of what was read: asked what a wake of it buys.
  expect(said).toContain('Your own work coming due took 95% of everything you read');
  // Too few wakes to judge by: nothing is said.
  expect(wokeText(counted.map((w) => ({ ...w, turns: 3 })))).toBe('');
});

test('on the day the look turns to the agent itself it is told what its species holds that it has not taken', () => {
  const held = known([]);
  const none = standingText({ name: 'origin/main', behind: 0 });
  expect(none).toBe('');
  const both = standingText({ name: 'origin/main', behind: 3 });
  expect(both).toBe('origin/main holds 3 commits you have not taken. Take the species now, with `update`, or say what holds it up and put that on your agenda.');
  const at = Date.parse('2026-06-01T12:00:00.000Z');
  expect(reflectQuestion(held, '', at, '', { review: true }, both)).toContain(`Where you stand with your species: ${both}`);
  // Not on a look that does not turn to the agent itself, and not when there is nothing to say.
  expect(reflectQuestion(held, '', at, '', { review: false }, both)).not.toContain('Where you stand with your species');
  expect(reflectQuestion(held, '', at, '', { review: true }, none)).not.toContain('Where you stand with your species');
  // The same day, and the same way, it is told which of its kits are behind what is published.
  expect(reflectQuestion(held, '', at, '', { review: true }, none, 'zulip (…).')).toContain('Kits of yours that are behind: zulip (…).');
  expect(reflectQuestion(held, '', at, '', { review: false }, none, 'zulip (…).')).not.toContain('Kits of yours');
  expect(reflectQuestion(held, '', at, '', { review: true }, none, '')).not.toContain('Kits of yours');
});

test('clock readiness comes from the offered agenda; a missing reply is not a quiet ending', () => {
  const held = known([]);
  const empty = offered(held, NOW);
  held.intentions.push({ id: 'one', mark: 'Ione', text: 'Read the note', origin: 'own', at: new Date(NOW).toISOString(), waits: false, put: false, puts: 0 });
  const ready = offered(held, NOW);
  held.intentions[0]!.work = { status: 'waiting', next: 'Check the note', attempts: 0, resumeAt: 0, checkAt: NOW };
  const followUp = offered(held, NOW);
  const tick = (text: string) => ({ type: 'stimulus', source: 'clock', text });
  const reply = { type: 'assistant', text: '[teneral: no reply]' };
  const events = [tick(empty), reply, tick(ready), reply, tick(ready), tick('older format'), reply, tick(followUp), reply];
  const rows = wokeOf(events.map(e => ({ ...e, ts: new Date(NOW).toISOString() })) as JournalEvent[], NOW);
  expect(rows.map(r => [r.what, r.turns, r.quiet])).toEqual([
    ['the clock (no ready agenda items)', 2, 2], ['the clock (ready items offered)', 2, 1], ['the clock (readiness unknown)', 1, 1],
  ]);
  expect(ownerLines({ woke: rows })[0]!.text).toContain('the clock (ready items offered) 2 (0%, 1 quiet)');
});

test('every look names the changes of its own that have lain a day or more without being offered, the longest first', () => {
  const now = Date.parse('2026-06-10T12:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  const own = [
    { path: 'body/fresh.ts', at: now - day + 1000, subject: 'Still being worked on' },
    { path: 'body/work.ts', at: now - 3 * day - 5000, subject: 'Deliver owed results before other work' },
    { path: 'brain/prompt.md', at: now - day, subject: 'x'.repeat(200) },
  ];
  const said = ownText('origin/main', own, now);
  expect(said.split('\n')).toEqual([
    'Changes of your own that origin/main does not have, each untouched for a day or more:',
    'body/work.ts, 3 days, last changed by "Deliver owed results before other work"',
    `brain/prompt.md, 1 day, last changed by "${'x'.repeat(79)}…"`,
    expect.stringContaining('one that would serve any individual you offer, and put the offer on your agenda'),
  ]);
  // A file changed within the day is still being worked on: alone, it is nothing to say.
  expect(ownText('origin/main', own.slice(0, 1), now)).toBe('');
  expect(ownText('origin/main', [], now)).toBe('');
  // More than a look can hold: the ones that waited longest, and how many there are.
  const many = Array.from({ length: 11 }, (_, i) => ({ path: `body/f${i}.ts`, at: now - (i + 2) * day, subject: `change ${i}` }));
  const cut = ownText('origin/main', many, now).split('\n');
  expect(cut[0]).toBe('Changes of your own that origin/main does not have, each untouched for a day or more (8 of 11, the longest first):');
  expect(cut).toHaveLength(10);
  expect(cut[1]).toBe('body/f10.ts, 12 days, last changed by "change 10"');
  // It is said at a look that does not turn to the agent itself, too.
  expect(reflectQuestion(known([]), '', now, '', { review: false }, '', '', said)).toContain(said);
  expect(reflectQuestion(known([]), '', now, '', { review: true }, '', '', said)).toContain(said);
});

test('quoted clock fragments and generic endings do not establish readiness', () => {
  for (const text of [
    'Quote: Otherwise this is time of your own. Your agenda, in the order to take it:\nIabc Example',
    'Quote: Nothing is on your agenda. This is time of your own.',
    'Unknown task. If nothing has changed, answer exactly [teneral: no reply].',
  ]) expect(wakeOf('clock', text)).toBe('the clock (readiness unknown)');
});
