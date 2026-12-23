import { expect, test } from 'bun:test';
import type { JournalEvent } from '../../brain/journal';
import { DONE_KIND, FACT_KIND, FORGET_KIND, INTENTION_KIND, WORK_KIND, known as knownIn } from '../../brain/known';
import { LESSON_ACCEPT_KIND, LESSON_RETIRE_KIND } from '../../brain/lessons';
import type { Layout } from '../../brain/logbook';
import type { ChatMessage } from '../../brain/provider';
import { healthNote, type Health } from '../../brain/health';
import { WITHDRAW_KIND } from '../../brain/owned';
import { HELD_LINE, ROOM_AFTER, knownFirst, steady, untold, type Now, type Steady } from '../../brain/steady';

let n = 0;
const ev = (body: Record<string, unknown>): JournalEvent => ({ v: 1, id: `s${String(++n).padStart(7, '0')}`, ts: '2026-12-22T10:00:00.000Z', gen: 'g1', ...body }) as unknown as JournalEvent;
const call = ev({ type: 'tool.intent', callId: 'c1', name: 'work', args: {} });
const result = ev({ type: 'tool.result', callId: 'c1', ok: true, output: 'Work waiting: I1' });
const note = (kind: string, data: Record<string, unknown> = {}): JournalEvent => ev({ type: 'note', kind, data });
const kinds = (events: JournalEvent[]): string[] => untold(events).map((e) => e.kind);

test('a change is told when a call of the agent made it, and not when it was made beside the conversation', () => {
  expect(kinds([])).toEqual([]);
  expect(kinds([call, note(WORK_KIND), result])).toEqual([]);
  expect(kinds([note('kit.quiet.v1'), note('memory.reminded.v1')])).toEqual([]);
  // Set down while the agent rested, or after its call was over.
  expect(kinds([note(WORK_KIND)])).toEqual([WORK_KIND]);
  expect(kinds([call, result, note(FACT_KIND)])).toEqual([FACT_KIND]);
});

test('what the body sets down of itself while a call runs is not told: only the tool that writes such a note tells it', () => {
  const build = ev({ type: 'tool.intent', callId: 'c2', name: 'bash', args: {} });
  const built = ev({ type: 'tool.result', callId: 'c2', ok: true, output: 'build ok' });
  // A question for the owner, asked by a timer in the middle of a long build (body/participants.ts).
  expect(kinds([build, note(INTENTION_KIND), built])).toEqual([INTENTION_KIND]);
  expect(kinds([call, note(FACT_KIND), result])).toEqual([FACT_KIND]);
  for (const [name, kind] of [['intend', INTENTION_KIND], ['done', DONE_KIND], ['know', FACT_KIND], ['forget', FORGET_KIND], ['lesson', LESSON_ACCEPT_KIND]] as const) {
    expect(kinds([build, ev({ type: 'tool.intent', callId: 'c3', name, args: {} }), note(kind), built])).toEqual([]);
  }
});

const system: ChatMessage = { role: 'system', content: 'S' };
const memory: ChatMessage = { role: 'user', content: '[memory] 2026-12-20 to 2026-12-21, from event e-old. What do you remember of it?', place: 'memory' };
const known = (content: string): ChatMessage => ({ role: 'user', content, place: 'known' });
const hello: ChatMessage = { role: 'user', content: 'hello' };
const used: ChatMessage[] = [
  { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'work', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 'c1', content: 'Work waiting: I1' },
];
const LAID = { whole: 1 } as unknown as Layout;
/** One request: what the assembly gives now, and what the journal gained since the request before. */
interface Step { messages: ChatMessage[]; gained?: JournalEvent[]; day?: string; key?: string; most?: number; held?: JournalEvent[]; outdated?: Now['outdated'] }
/** The requests as a wire that puts what is known first sends them, and with which layout each was built. */
function lived(s: Steady = steady()): { send: (step: Step) => ChatMessage[]; built: (Layout | undefined)[] } {
  const built: (Layout | undefined)[] = [];
  let at = 0;
  return {
    built,
    send: ({ messages, gained = [], day = '2026-12-22', key = 'k', most = 1_000_000, held = [], outdated = () => new Map() }) => {
      const from = at;
      at += gained.length;
      return knownFirst(s.next((layout) => { built.push(layout); return { messages, layout: LAID }; }, { key, day, most, at, since: (seq) => (expect(seq).toBe(from), gained), known: () => knownIn(held), outdated }));
    },
  };
}
const texts = (messages: ChatMessage[]) => messages.map((m) => m.content);
const starts = (later: ChatMessage[], first: ChatMessage[]): void => expect(JSON.stringify(later.slice(0, first.length))).toBe(JSON.stringify(first));

test('while the conversation only grows, the request is laid out as it was, and what is known stays as it was sent', () => {
  const { send, built } = lived();
  const first = send({ messages: [system, memory, hello, known('one')] });
  const second = send({ messages: [system, memory, hello, ...used, known('two')], gained: [call, note(WORK_KIND, { intention: 'x' }), result] });
  expect(texts(first)).toEqual(['S', memory.content, `one\n${HELD_LINE}`, 'hello']);
  // The whole first request is the start of the second: that is what a prompt cache reuses.
  starts(second, first);
  expect(second).toHaveLength(first.length + 2);
  expect(built).toEqual([undefined, LAID]);
});

test('a wire that keeps what is known last is given it as it stands now, and nothing said twice', () => {
  const s = steady();
  const now: Now = { key: 'k', day: 'd', most: 1e6, at: 0, since: () => [note(WORK_KIND, { intention: 'x' })], known: () => knownIn([]), outdated: () => new Map() };
  s.next(() => ({ messages: [system, hello, known('one')], layout: LAID }), now);
  const sent = s.next(() => ({ messages: [system, hello, ...used, known('two')], layout: LAID }), now);
  expect(texts(sent.filter((m) => m.place !== 'change'))).toEqual(['S', 'hello', null, 'Work waiting: I1', 'two']);
});

test('work that changed at rest is told in a line where the conversation has come to, and the line stays there', () => {
  const plan = note(INTENTION_KIND, { text: 'water the plants' });
  const other = note(INTENTION_KIND, { text: 'sweep the floor' });
  const due = note(WORK_KIND, { intention: plan.id, work: { status: 'queued', next: 'fill the can', attempts: 0 } });
  const mark = knownIn([plan]).intentions[0]!.mark, swept = knownIn([other]).intentions[0]!.mark;
  const { send, built } = lived();
  const first = send({ messages: [system, memory, hello, known('one')] });
  const now = `[memory] What you mean to do, each with its mark:\n${mark} [queued; next: fill the can] water the plants\n  evidence: dry soil\n${swept} sweep the floor`;
  const second = send({ messages: [system, memory, hello, ...used, known(now)], gained: [call, result, due], held: [plan, other, due] });
  starts(second, first);
  const line = second.at(-1)!;
  expect(line.role).toBe('user');
  expect(line.content).toContain(`${mark} [queued; next: fill the can] water the plants\n  evidence: dry soil`);
  // Only what changed is told, not everything there is.
  expect(line.content).not.toContain('sweep the floor');
  // Closed at rest: told too, with how. The line before stays where it was.
  const done = note(DONE_KIND, { intention: plan.id, how: 'it rained' });
  const third = send({ messages: [system, memory, hello, ...used, hello, known(`${swept} sweep the floor`)], gained: [done], held: [plan, other, due, done] });
  starts(third, second);
  expect(third.at(-1)!.content).toContain(`${mark} is closed: it rained`);
  expect(built).toEqual([undefined, LAID, LAID]);
});

test('a memory shown as holding that a later one made outdated is said to be so, once', () => {
  const { send } = lived();
  const first = send({ messages: [system, memory, hello, known('one')] });
  const outdated: Now['outdated'] = () => new Map([['e-old', { why: 'the port moved', since: '2026-12-22T09:00:00.000Z' }], ['e-not-shown', { why: 'other', since: '2026-12-22T09:00:00.000Z' }]]);
  const second = send({ messages: [system, memory, hello, ...used, known('one')], gained: [note('memory.outdated.v1')], outdated });
  starts(second, first);
  expect(second.at(-1)!.content).toContain('from event e-old');
  expect(second.at(-1)!.content).toContain('the port moved');
  expect(second.at(-1)!.content).not.toContain('e-not-shown');
  const third = send({ messages: [system, memory, hello, ...used, hello, known('one')], gained: [note('memory.outdated.v1')], outdated });
  expect(third).toHaveLength(second.length + 1);
  starts(third, second);
});

test('memories formed at rest change nothing already sent', () => {
  const { send, built } = lived();
  const first = send({ messages: [system, memory, hello, known('one')] });
  const second = send({ messages: [system, memory, hello, hello, known('one')], gained: [note('memory.episode.v1'), note('memory.merge.v1'), note('memory.entity.v1')] });
  starts(second, first);
  expect(second).toHaveLength(first.length + 1);
  expect(built).toEqual([undefined, LAID]);
});

const grown = [system, memory, hello, ...used, known('two')];
for (const [name, step] of [
  ['a word of the owner kept at rest', { messages: grown, gained: [note(FACT_KIND)] }],
  ['something forgotten at rest', { messages: grown, gained: [note(FORGET_KIND)] }],
  ['a lesson that changed at rest', { messages: grown, gained: [note(LESSON_ACCEPT_KIND)] }],
  ['a lesson retired by the agent', { messages: grown, gained: [ev({ type: 'tool.intent', callId: 'c1', name: 'lesson', args: {} }), note(LESSON_RETIRE_KIND), result] }],
  ['a memory withdrawn, whoever did it', { messages: grown, gained: [call, note(WITHDRAW_KIND), result] }],
  ['another day', { messages: grown, day: '2026-12-23' }],
  ['another system prompt, other tools or another budget', { messages: grown, key: 'other' }],
  ['a conversation cut or changed before its end', { messages: [system, { ...memory, content: 'a wider memory' }, hello, ...used, known('two')] }],
  ['a request grown past what it may', { messages: grown, most: 20 }],
] as [string, Step][]) test(`everything is laid out anew at once after ${name}`, () => {
  const { send, built } = lived();
  send({ messages: [system, memory, hello, known('one')] });
  const sent = send(step);
  expect(texts(sent)).toContain(`two\n${HELD_LINE}`);
  expect(built.at(-1)).toBeUndefined();
  // And from there on it is held again.
  starts(send({ ...step, messages: [...step.messages.slice(0, -1), hello, known('three')], gained: [], most: 1_000_000 }), sent);
});

test('a line that stood only at the end of the last request may go without everything being laid out anew', () => {
  const { send, built } = lived();
  send({ messages: [system, memory, hello, { role: 'user', content: '[context] Something arrived' }, known('one')] });
  send({ messages: [system, memory, hello, ...used, known('two')] });
  expect(built).toEqual([undefined, LAID]);
});

test('what is let go is laid out anew at the next request', () => {
  const s = steady();
  const { send, built } = lived(s);
  send({ messages: [system, memory, hello, known('one')] });
  expect(s.layout()).toBe(LAID);
  s.drop();
  expect(s.layout()).toBeUndefined();
  expect(texts(send({ messages: grown }))).toContain(`two\n${HELD_LINE}`);
  expect(built).toEqual([undefined, undefined]);
});

const lessonLine = (mark: string): string => `${mark} [accepted; v1; expires 2027-03-01] a topic: do it so. Evidence: e1.`;

test('a lesson chosen for what was just said is shown, though the conversation only grew', () => {
  const { send } = lived();
  send({ messages: [system, memory, hello, known(`one\n${lessonLine('Laaaaaaa1')}\n${lessonLine('Laaaaaaa2')}`)] });
  // One that is no longer chosen costs nothing where it stands.
  const fewer = send({ messages: [system, memory, hello, ...used, known(`two\n${lessonLine('Laaaaaaa2')}`)] });
  expect(fewer[2]!.content).toContain('Laaaaaaa1');
  const other = send({ messages: [system, memory, hello, ...used, hello, known(`three\n${lessonLine('Laaaaaaa3')}`)] });
  expect(other[2]!.content).toBe(`three\n${lessonLine('Laaaaaaa3')}\n${HELD_LINE}`);
});

test('the agent is told when its memory falls ill or is well again, and not of every number in between', () => {
  const { send } = lived();
  const ill = (hours: number): string => `\n${healthNote({ state: 'behind', reasons: [`the oldest has waited ${hours} hours`] } as unknown as Health, '[memory]')}`;
  const shown = (content: string): string => send({ messages: [system, memory, hello, known(content)] })[2]!.content!;
  expect(shown('one')).toStartWith('one');
  expect(shown(`two${ill(3)}`)).toStartWith('two');
  expect(shown(`three${ill(4)}`)).toStartWith('two');
  expect(shown('four')).toStartWith('four');
});

test('what is known counts for its longer text, whichever a wire sends', () => {
  const { send, built } = lived();
  send({ messages: [system, memory, hello, known('one')] });
  send({ messages: [system, memory, hello, ...used, known('w'.repeat(900))], most: 1_000 });
  // The held text is short, the text as it stands now is not: together with the rest it is past what a request may hold.
  expect(built.at(-1)).toBeUndefined();
});

test('laid out anew, a request leaves itself room to go on from: the conversation shown is made shorter until it does', () => {
  const s = steady();
  const asked: (number | undefined)[] = [];
  const now: Now = { key: 'k', day: 'd', most: 1_000, at: 0, since: () => [], known: () => knownIn([]), outdated: () => new Map() };
  // The conversation takes as many characters as it is given, beside 200 of memories.
  const build = (layout?: Layout, tail = 900) => { if (layout === undefined) asked.push(tail); return { messages: [system, { ...memory, content: 'm'.repeat(200) }, { role: 'user', content: 'x'.repeat(layout?.tailChars ?? tail) } as ChatMessage], layout: layout ?? { ...LAID, tailChars: tail } }; };
  const first = s.next(build, now);
  const size = first.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
  expect(size).toBeLessThanOrEqual(1_000 * ROOM_AFTER);
  expect(size).toBeGreaterThan(1_000 * ROOM_AFTER - 50);
  expect(asked.length).toBe(2);
  // Held as it was then laid out.
  expect(s.layout()!.tailChars).toBe(asked[1]);
  starts(s.next(build, now), first);
  expect(asked.length).toBe(2);
});

test('what has no memory yet, and so cannot be told shorter, is cut to leave that room; what cannot be cut is sent as it is', () => {
  const now: Now = { key: 'k', day: 'd', most: 1_000, at: 0, since: () => [], known: () => knownIn([]), outdated: () => new Map() };
  for (const cuts of [true, false]) {
    const s = steady();
    const asked: [number | undefined, number | undefined][] = [];
    const sent = s.next((_layout, tail, cutTo) => {
      asked.push([tail, cutTo]);
      const cut = cuts && cutTo !== undefined;
      return { messages: [system, { role: 'user', content: 'x'.repeat(cut ? cutTo - 1 : 950) }], layout: { ...LAID, tailChars: tail ?? 900, ...(cut ? { cut: { place: 3, nth: 0 } } : {}) } };
    }, now);
    expect(sent.at(-1)!.content).toHaveLength(cuts ? 1_000 * ROOM_AFTER - 1 : 950);
    // Told shorter once: it came out the same, so that is not tried again.
    expect(asked[1]![0]).toBeLessThan(900);
    expect(asked[2]![1]).toBe(1_000 * ROOM_AFTER);
    expect(asked.length).toBe(cuts ? 3 : 4);
  }
});
