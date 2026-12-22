import { expect, test } from 'bun:test';
import type { JournalEvent } from '../../brain/journal';
import { DONE_KIND, FACT_KIND, FORGET_KIND, INTENTION_KIND } from '../../brain/known';
import { LESSON_ACCEPT_KIND } from '../../brain/lessons';
import type { ChatMessage } from '../../brain/provider';
import { healthNote, type Health } from '../../brain/health';
import { HELD_LINE, changesTold, steadyKnown, type KnownAsOf } from '../../brain/steady';

let n = 0;
const ev = (body: Record<string, unknown>): JournalEvent => ({ v: 1, id: `s${++n}`, ts: '2026-12-22T10:00:00.000Z', gen: 'g1', ...body }) as unknown as JournalEvent;
const call = ev({ type: 'tool.intent', callId: 'c1', name: 'work', args: {} });
const result = ev({ type: 'tool.result', callId: 'c1', ok: true, output: 'Work waiting: I1' });
const note = (kind: string): JournalEvent => ev({ type: 'note', kind, data: {} });

test('a change is told when a call of the agent made it, and not when it was made beside the conversation', () => {
  expect(changesTold([])).toBe(true);
  expect(changesTold([call, note('memory.work.v1'), result])).toBe(true);
  expect(changesTold([note('kit.quiet.v1'), note('memory.reminded.v1')])).toBe(true);
  // Set down while the agent rested, or after its call was over.
  expect(changesTold([note('memory.work.v1')])).toBe(false);
  expect(changesTold([call, result, note('memory.fact.v1')])).toBe(false);
  // Forming memories is no call's doing, whatever runs meanwhile.
  expect(changesTold([call, note('memory.episode.v1'), result])).toBe(false);
});

test('what the body sets down of itself while a call runs is not told: only the tool that writes such a note tells it', () => {
  const build = ev({ type: 'tool.intent', callId: 'c2', name: 'bash', args: {} });
  const built = ev({ type: 'tool.result', callId: 'c2', ok: true, output: 'build ok' });
  // A question for the owner, asked by a timer in the middle of a long build (body/participants.ts).
  expect(changesTold([build, note(INTENTION_KIND), built])).toBe(false);
  expect(changesTold([call, note('memory.fact.v1'), result])).toBe(false);
  for (const [name, kind] of [['intend', INTENTION_KIND], ['done', DONE_KIND], ['know', FACT_KIND], ['forget', FORGET_KIND], ['lesson', LESSON_ACCEPT_KIND]] as const) {
    expect(changesTold([build, ev({ type: 'tool.intent', callId: 'c3', name, args: {} }), note(kind), built])).toBe(true);
  }
});

const system: ChatMessage = { role: 'system', content: 'S' };
const memory: ChatMessage = { role: 'user', content: 'an old memory', place: 'memory' };
const known = (content: string): ChatMessage => ({ role: 'user', content, place: 'known' });
const hello: ChatMessage = { role: 'user', content: 'hello' };
const used: ChatMessage[] = [
  { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'work', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 'c1', content: 'Work waiting: I1' },
];
const asOf = (at: number, told = true, day = '2026-12-22'): KnownAsOf => ({ at, day, told: () => told });
const texts = (messages: ChatMessage[]) => messages.map((m) => m.content);

test('what is known stays as it was sent while the conversation only grows and tells the change', () => {
  const place = steadyKnown();
  const first = place([system, memory, hello, known('one')], asOf(10));
  const second = place([system, memory, hello, ...used, known('two')], asOf(14));
  expect(texts(first)).toEqual(['S', 'an old memory', `one\n${HELD_LINE}`, 'hello']);
  // The whole first request is the start of the second: that is what a prompt cache reuses.
  expect(JSON.stringify(second.slice(0, first.length))).toBe(JSON.stringify(first));
  expect(second).toHaveLength(first.length + 2);
});

test('what is known is asked for since the request it was sent with, not since the last one', () => {
  const place = steadyKnown();
  const from: number[] = [];
  const watch = (at: number): KnownAsOf => ({ at, day: '2026-12-22', told: (since) => { from.push(since); return true; } });
  place([system, hello, known('one')], watch(10));
  place([system, hello, ...used, known('two')], watch(14));
  place([system, hello, ...used, hello, known('three')], watch(20));
  expect(from).toEqual([10, 10]);
});

for (const [name, second, when] of [
  ['a change the conversation does not tell', [system, memory, hello, ...used, known('two')], asOf(14, false)],
  ['another day', [system, memory, hello, ...used, known('two')], asOf(14, true, '2026-12-23')],
  ['other memories before the conversation', [system, { ...memory, content: 'a wider memory' }, hello, ...used, known('two')], asOf(14)],
  ['a conversation cut or shortened', [system, memory, ...used, known('two')], asOf(14)],
] as [string, ChatMessage[], KnownAsOf][]) test(`what is known is sent anew after ${name}`, () => {
  const place = steadyKnown();
  place([system, memory, hello, known('one')], asOf(10));
  expect(texts(place(second, when))).toContain(`two\n${HELD_LINE}`);
});

test('a request beside the conversation shows what is known now and leaves what is held alone', () => {
  const place = steadyKnown();
  const first = place([system, memory, hello, known('one')], asOf(10));
  expect(texts(place([system, known('now'), { role: 'user', content: 'what will you remember?' }]))).toEqual(['S', 'now', 'what will you remember?']);
  const after = place([system, memory, hello, ...used, known('two')], asOf(14));
  expect(JSON.stringify(after.slice(0, first.length))).toBe(JSON.stringify(first));
});

test('a turn that knows nothing, a worker\'s beside the conversation, does not let go of what is held', () => {
  const place = steadyKnown();
  const first = place([system, memory, hello, known('one')], asOf(10));
  expect(texts(place([system, { role: 'user', content: 'a task' }], asOf(3)))).toEqual(['S', 'a task']);
  const after = place([system, memory, hello, ...used, known('two')], asOf(14));
  expect(JSON.stringify(after.slice(0, first.length))).toBe(JSON.stringify(first));
});

const lessonLine = (mark: string): string => `${mark} [accepted; v1; expires 2027-03-01] a topic: do it so. Evidence: e1.`;

test('a lesson chosen for what was just said is shown, though the conversation only grew', () => {
  const place = steadyKnown();
  place([system, memory, hello, known(`one\n${lessonLine('Laaaaaaa1')}\n${lessonLine('Laaaaaaa2')}`)], asOf(10));
  // One that is no longer chosen costs nothing where it stands.
  const fewer = place([system, memory, hello, ...used, known(`two\n${lessonLine('Laaaaaaa2')}`)], asOf(14));
  expect(fewer[2]!.content).toContain('Laaaaaaa1');
  const other = place([system, memory, hello, ...used, hello, known(`three\n${lessonLine('Laaaaaaa3')}`)], asOf(16));
  expect(other[2]!.content).toBe(`three\n${lessonLine('Laaaaaaa3')}\n${HELD_LINE}`);
});

test('the agent is told when its memory falls ill or is well again, and not of every number in between', () => {
  const place = steadyKnown();
  const ill = (hours: number): string => `\n${healthNote({ state: 'behind', reasons: [`the oldest has waited ${hours} hours`] } as unknown as Health, '[memory]')}`;
  const shown = (content: string): string => place([system, memory, hello, known(content)], asOf(10))[2]!.content!;
  expect(shown('one')).toStartWith('one');
  expect(shown(`two${ill(3)}`)).toStartWith('two');
  expect(shown(`three${ill(4)}`)).toStartWith('two');
  expect(shown('four')).toStartWith('four');
});
