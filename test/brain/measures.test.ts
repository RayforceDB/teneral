import { expect, test } from 'bun:test';
import { chosenOf, talliedOf } from '../../brain/past';
import { MEASURES, voiceOf, workedOf, askedOf, changesOf, failuresOf, measure, ownerLines, requestsOf, waitsOf, type Measure, type Source } from '../../brain/measures';
import type { JournalEvent } from '../../brain/journal';

const at = Date.parse('2026-12-03T12:00:00Z');
let n = 0;
/** An event of the hour before the look, in the order written. */
const ev = (more: object, ago = 3_600_000): JournalEvent => ({ id: `e${n++}`, v: 1, gen: 'g', ts: new Date(at - ago + n * 1000).toISOString(), ...more }) as unknown as JournalEvent;
const call = (name: string, ok: boolean, output: string): JournalEvent[] => { const callId = `c${n}`; return [ev({ type: 'tool.intent', callId, name, args: {} }), ev({ type: 'tool.result', callId, ok, output })]; };
const source = (recent: JournalEvent[], more: Partial<Source> = {}): Source => ({ at, events: (q) => chosenOf(recent, q, false, Infinity), tallied: (q, by) => talliedOf(recent, q, by), worked: workedOf(recent), tools: ['bash', 'subagent', 'lesson', 'script'], lessons: [], called: () => [{ name: 'bash', n: 400 }], notes: () => [], ...more });

test('every measure says how it is counted, what the agent is told and asked, and what the owner is shown', () => {
  const ids = (MEASURES as unknown as Measure[]).map((m) => m.id);
  expect(new Set(ids).size).toBe(ids.length);
  // A journal in which each of them has something to say.
  const recent: JournalEvent[] = [
    ...Array.from({ length: 45 }, () => [ev({ type: 'stimulus', source: 'agent:github', text: 'GitHub pull request 1' }), ev({ type: 'assistant', text: '[teneral: no reply]', toolCalls: [], usage: { input: 50_000, output: 1, cached: 10_000 } })]).flat(),
    ...Array.from({ length: 6 }, () => call('bash', true, 'exit 127\nbash: line 1: python3: command not found')).flat(),
    ...Array.from({ length: 4 }, () => [ev({ type: 'mutation.requested', commit: 'a' }), ev({ type: 'mutation.rejected', commit: 'a', gate: 'tests-body', output: 'x' })]).flat(),
    ...Array.from({ length: 60 }, () => ev({ type: 'note', kind: 'budget.sent.v1', data: { input: 80_000, cached: 30_000, windowTokens: 272_000 } })),
    ...Array.from({ length: 4 }, (_, i) => ev({ type: 'tool.intent', callId: `j${i}`, name: 'bash', args: { command: 'jq -c . "$TENERAL_JOURNAL" | tail -3' } })),
    // Said to people: one in their words, one with its insides in it.
    ev({ type: 'tool.intent', callId: 'v1', name: 'chat_reply', args: { message: 'zulip:1', content: 'Готово, теперь отвечаю сама.' } }),
    ev({ type: 'tool.intent', callId: 'v2', name: 'chat_reply', args: { message: 'zulip:2', content: 'Принято: я на поколении 94e4965, species 425aee6 (#242).' } }),
    ...Array.from({ length: 6 }, (_, i) => [ev({ type: 'stimulus', source: 'terminal', text: 'Where is it?' }), ev({ type: 'note', kind: 'brain.shown.v1', data: { through: `e${n - 1}` } }), ev({ type: 'assistant', text: i < 3 ? '[teneral: no reply]' : 'Here.', toolCalls: [] })]).flat(),
  ];
  const src = source(recent, { spend: { tokens: 200, cap: 250 } });
  for (const m of MEASURES as unknown as Measure[]) {
    expect(m.what.length).toBeGreaterThan(8);
    const value = m.count(src);
    // Each can be counted from this journal, speaks to the agent of it, asks a decision, and has a line for the owner.
    expect([m.id, value === null]).toEqual([m.id, false]);
    const told = m.agent(value, src);
    expect([m.id, told.length > 40]).toEqual([m.id, true]);
    expect([m.id, /\b(decide|record|mend|name|say which|let the rest go)\b/i.test(told)]).toEqual([m.id, true]);
    expect([m.id, m.owner(value).length > 0]).toEqual([m.id, true]);
  }
  // What the agent is told and what the owner is shown are of the same counts.
  const all = measure(src);
  expect(Object.keys(all.counted).sort()).toEqual([...ids].sort());
  expect(ownerLines(all.counted).map((l) => l.id)).toEqual(ids);
  expect(all.text).toContain('python3: command not found');
  expect(all.text.endsWith('.')).toBe(true);
  // A note of an older shape, or of none, shows nothing and breaks nothing.
  expect(ownerLines({ days: 30, total: 12 })).toEqual([]);
  expect(ownerLines(null)).toEqual([]);
});

test('spend is recorded for the owner; only the last quarter of a cap asks for a decision', () => {
  for (const [tokens, cap, asks] of [
    [123, null, false], [1, 101, false], [75, 101, false], [76, 101, true],
    [75, 100, true], [100, 100, true], [101, 100, true], [0, 0, true],
  ] as const) {
    const all = measure(source([], { spend: { tokens, cap } }));
    const line = `own work in the last 24h: ${tokens} tokens; daily cap: ${cap ?? 'unset'}`;
    expect(ownerLines(all.counted).find(m => m.id === 'spend')?.text).toBe(line);
    expect(all.text.toLowerCase().includes(line)).toBe(asks);
    expect(all.text.includes('Decide which of your own work should wait')).toBe(asks);
  }
});

test('a measure that cannot be counted is left out, and the others are not lost for it', () => {
  const broken: Measure<number> = { id: 'broken', what: 'something that throws', count: () => { throw new Error('no'); }, agent: () => 'x', owner: () => 'x' };
  const quiet: Measure<number> = { id: 'quiet', what: 'something with nothing to decide', count: () => 3, agent: () => '', owner: (v) => `${v}` };
  const all = measure(source([]), [broken, quiet] as never);
  expect(all).toEqual({ counted: { quiet: 3 }, text: '' });
});

test('a failure that comes again is told by what it said; a command that ran and failed is not one', () => {
  const events = [
    ...Array.from({ length: 5 }, (_, i) => call('bash', true, `exit 127\nbash: line ${i}: python3: command not found`)).flat(),
    ...Array.from({ length: 4 }, (_, i) => call('work', false, `error: no open commitment has the mark I${i}abc1234`)).flat(),
    ...call('bash', true, 'exit 1\n3 tests failed'), ...call('read', false, 'error: no such file'),
    ...call('bash', true, 'exit 0\nfine'),
  ];
  const f = failuresOf(events, at - 86_400_000);
  expect(f).toMatchObject({ calls: 12, failed: 10 });
  expect(f.again.map((a) => [a.tool, a.times])).toEqual([['bash', 5], ['work', 4]]);
  expect(f.again[0]!.said).toBe('bash: line #: python3: command not found');
});

test('mutations, requests and what the owner waited for are counted from the events that say them', () => {
  const events = [
    ev({ type: 'mutation.requested', commit: 'a' }), ev({ type: 'mutation.rejected', commit: 'a', gate: 'approval', output: '' }),
    ev({ type: 'mutation.requested', commit: 'b' }), ev({ type: 'mutation.rejected', commit: 'b', gate: 'smoke', output: '' }),
    ev({ type: 'generation.promoted', commit: 'c' }), ev({ type: 'offer.published', commit: 'd', url: 'https://x' }),
  ];
  // An old journal's refusal for want of the owner's approval was no fault of a check.
  expect(changesOf(events, 0)).toEqual({ asked: 2, installed: 1, back: 0, offered: 1, refused: [{ gate: 'smoke', times: 1 }] });
  expect(requestsOf([ev({ type: 'note', kind: 'budget.sent.v1', data: { input: 100, cached: 60, windowTokens: 1000 } }), ev({ type: 'note', kind: 'budget.sent.v1', data: { input: 300, cached: 60, windowTokens: 1000 } })], 0)).toEqual({ n: 2, input: 100, window: 1000, cached: 0.3 });
  expect(requestsOf([], 0)).toBeNull();
  const t0 = at - 1_000_000;
  const timed = (more: object, plus: number): JournalEvent => ({ ...ev(more), ts: new Date(t0 + plus).toISOString() });
  const w = waitsOf([
    timed({ type: 'stimulus', source: 'terminal', text: 'One?' }, 0), timed({ type: 'assistant', text: '', toolCalls: [{ id: 'c', name: 'bash', args: {} }] }, 5_000), timed({ type: 'assistant', text: 'Yes.', toolCalls: [] }, 60_000),
    timed({ type: 'stimulus', source: 'terminal', text: '/memory' }, 70_000),
    timed({ type: 'stimulus', source: 'owner:zulip', text: 'Two?' }, 80_000), timed({ type: 'assistant', text: '[round limit reached; waiting for the next stimulus]', toolCalls: [] }, 90_000),
    // Something else arriving does not answer the owner and does not end their wait: the words that come do.
    timed({ type: 'stimulus', source: 'terminal', text: 'Three?' }, 100_000), timed({ type: 'stimulus', source: 'agent:github', text: 'x' }, 101_000), timed({ type: 'assistant', text: 'Three.', toolCalls: [] }, 130_000),
  ], 0)!;
  expect(w).toEqual({ lines: 3, answered: 0, median: 0, p90: 0, longest: 0, wordless: 0, unknown: 3 });
});

test('the questions it puts are counted by whom they are for, and an agent that asks nobody but its owner is told so', () => {
  const ask = (to?: string): JournalEvent => ev({ type: 'note', kind: 'memory.intention.v1', data: { text: 'How do you keep a merge honest?', origin: 'ask', ...(to === undefined ? {} : { to }) } });
  const a = ask('Wren, in the channel'), b = ask('a person I met'), mine = ask();
  const events = [a, b, mine, ev({ type: 'note', kind: 'memory.intention.v1', data: { text: 'Mend it.', origin: 'own' } }),
    ev({ type: 'note', kind: 'memory.intention.done.v1', data: { intention: a.id, how: 'They count by item.' } }),
    ev({ type: 'note', kind: 'memory.intention.done.v1', data: { intention: mine.id, how: 'Yes.' } })];
  expect(askedOf([...events, ev({ type: 'stimulus', source: 'agent:zulip', text: 'hello' }), ev({ type: 'stimulus', source: 'terminal', text: 'hi' })], 0)).toEqual({ others: 2, answered: 1, owner: 1, met: 1 });
  const m = (MEASURES as unknown as Measure[]).find((x) => x.id === 'asked')!;
  // It asks others: nothing to decide. It asks only its owner, or nobody: asked whom it could ask.
  expect(m.agent({ others: 2, answered: 1, owner: 1, met: 4 }, { tools: [] })).toBe('');
  // It has heard from nobody but its owner: there is nobody to ask, and nothing is said.
  expect(m.agent({ others: 0, answered: 0, owner: 3, met: 0 }, { tools: [] })).toBe('');
  expect(m.agent({ others: 0, answered: 0, owner: 3, met: 2 }, { tools: [] })).toContain('you asked your owner 3 things and nobody else anything');
  expect(m.agent({ others: 0, answered: 0, owner: 0, met: 2 }, { tools: [] })).toContain('you asked nobody anything');
  expect(m.owner({ others: 2, answered: 1, owner: 1, met: 4 })).toBe('2 to others (1 answered), 1 to you, in 7 days');
});

test('what it says to people is counted for its insides, and it is asked to say one again in their words', () => {
  const said = (content: string, i: number) => ev({ type: 'tool.intent', callId: `s${i}`, name: 'chat_send', args: { service: 'zulip', user: '1', content } });
  const plain = ['Готово, посмотри когда будет минутка.', 'Нашла, вот ссылка на договор.', 'Как прошла встреча?'];
  const inside = ['Обновилась до 2296939, менялся brain/prompt.md.', 'Мутация прошла гейты.'];
  const v = voiceOf(source([...plain, ...inside].map(said)), at - 86_400_000);
  expect(v).toMatchObject({ said: 5, insides: 2 });
  expect(v.example).toContain('2296939');
  const m = (MEASURES as unknown as Measure[]).find((x) => x.id === 'voice')!;
  expect(m.agent(v, source([]))).toContain('Say it again here as you would to that person');
  expect(m.owner(v)).toBe('2 of 5 messages to people in a day spoke of its insides');
  expect(m.agent({ said: 3, insides: 0, example: '' }, source([]))).toBe('');
});
