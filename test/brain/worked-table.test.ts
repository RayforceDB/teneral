import { expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JournalEvent } from '../../brain/journal';
import { ROUND_LIMIT_REPLY } from '../../brain/quiet';
import { MEASURES, type Measure, workedOf, type Worked } from '../../brain/measures';
import { journalPast, projections, storePast, type Past } from '../../brain/past';
import { openStore } from '../../brain/store';
import { library, ray } from './rayforce';

const updateRequest = 'Take the species update with `update`, then ask to mutate. No report is needed: tell me only if something of your own could not be kept, or if it changes something I will notice, in a line and in plain words.';
const T0 = Date.parse('2026-11-10T08:00:00.000Z');
const MIN = 60_000, DAY = 86_400_000;
let n = 0;
const ev = (at: number, body: Record<string, unknown>): JournalEvent => ({ v: 1, id: `w${++n}`, ts: new Date(at).toISOString(), gen: 'g', ...body }) as JournalEvent;

/** Nine days of working: turns woken by five kinds of thing, calls that fail the same way and otherwise, requests, the owner's lines answered late and not at all, refusals, questions. */
function life(): JournalEvent[] {
  const out: JournalEvent[] = [];
  let at = T0;
  const say = (source: string, text: string): JournalEvent => { const e = ev(at += MIN, { type: 'stimulus', source, text }); out.push(e); return e; };
  const reply = (text: string, input: number, calls: string[] = []): void => { note('brain.shown.v1', { through: out.at(-1)!.id }); out.push(ev(at += 5_000, { type: 'assistant', text, toolCalls: calls.map((name, i) => ({ id: `k${n}-${i}`, name, args: {} })), usage: { input, output: 10, cached: Math.floor(input / 2) } })); };
  const call = (name: string, ok: boolean, output: string): void => {
    const callId = `c${++n}`;
    out.push(ev(at += 1_000, { type: 'tool.intent', callId, name, args: {} }));
    out.push(ev(at += 1_000, { type: 'tool.result', callId, ok, output }));
  };
  const note = (kind: string, data: unknown): JournalEvent => { const e = ev(at += 500, { type: 'note', kind, data }); out.push(e); return e; };
  for (let day = 0; day < 9; day++) {
    at = T0 + day * DAY;
    // The owner asks; the first word comes after a call.
    say('terminal', day % 2 ? updateRequest : 'Where is it?');
    say("owner:zulip", "Zulip stream 11\nAPI-verified owner messages in a channel. Nobody addressed you with a mention: this is talk in a channel you are a member of, shown once it paused.");
    note('budget.sent.v1', { input: 80_000 + day * 1000, cached: 30_000, windowTokens: 272_000 });
    reply('', 50_000, ['bash']);
    call('bash', true, 'exit 127\nbash: line 1: python3: command not found');
    call('bash', true, 'exit 0\nok');
    reply('Here.', 51_000);
    // A command to the keeper is no line to answer; a chat reply is requested but there is no delivery.
    say('terminal', '/usage');
    say('owner:zulip', 'And this?');
    reply('', 20_000, ['chat_reply']);
    // Wakes that end in nothing, and one that says so because its rounds ran out.
    for (let i = 0; i < 3; i++) { say('clock', 'Clock tick'); reply('[teneral: no reply]', 40_000); }
    say('work', 'The background job x has ended.'); reply('', 30_000, ['read']); call('read', false, `no such file /tmp/run-${day}${i9(day)}/out.log at 0x7ffdeadbeef`); reply('[teneral: no reply]', 31_000);
    say('agent:github', 'GitHub pull request 7'); reply('[teneral: no reply]', 45_000);
    say('terminal', updateRequest); reply(ROUND_LIMIT_REPLY, 10_000);
    // What it asked to become, and what it asked of others.
    out.push(ev(at += MIN, { type: 'mutation.requested', commit: 'a'.repeat(40), motive: 'm' }));
    out.push(ev(at += MIN, { type: 'mutation.rejected', commit: 'a'.repeat(40), gate: day % 2 === 0 ? 'tests-body' : 'species', output: 'x' }));
    if (day === 3) out.push(ev(at += MIN, { type: 'mutation.rejected', commit: 'a'.repeat(40), gate: 'approval', output: 'waited' }));
    if (day % 3 === 0) out.push(ev(at += MIN, { type: 'generation.promoted', commit: 'b'.repeat(40), previous: 'a'.repeat(40) }));
    const asked = note('memory.intention.v1', { text: 'Ask Skein how it merges', origin: 'ask', to: 'Skein (zulip:9)' });
    note('memory.intention.v1', { text: 'Ask the owner', origin: 'ask' });
    if (day % 2 === 0) note('memory.intention.done.v1', { intention: asked.id, how: 'answered' });
    for (let i = 0; i < 4; i++) call('bash', true, 'exit 127\nbash: line 1: python3: command not found');
  }
  // The last line of the owner's is still waiting when the journal ends.
  at = T0 + 8 * DAY + 20 * 3_600_000;
  say('terminal', updateRequest);
  return out;
}
function i9(day: number): string { return String(day * 7 + 3); }

const round = (w: Worked, since: number): unknown => ({ woke: w.woke(since), failures: w.failures(since), changes: w.changes(since), requests: w.requests(since), waits: w.waits(since), asked: w.asked(since), brought: w.brought(since) });

test('how the agent worked, made from its events: what woke it, what failed again, what was refused, how full a request is, how long the owner waits, whom it asks', () => {
  const events = life();
  const end = Date.parse(events.at(-1)!.ts);
  const w = workedOf(events);
  const day = w.woke(end - DAY);
  expect(day.find((x) => x.what === 'the clock')).toMatchObject({ turns: 3, quiet: 3 });
  expect(day.find((x) => x.what === 'your owner')!.turns).toBe(6); // Includes ambient talk; the waits below do not.
  expect(w.failures(end - DAY).again).toEqual([{ tool: 'bash', said: 'bash: line #: python3: command not found', times: 5 }]);
  expect(w.changes(end - 7 * DAY).refused.map((r) => r.gate).sort()).toEqual(['species', 'tests-body']);
  expect(w.waits(end - 7 * DAY)).toMatchObject({ wordless: 14, conditionalUpdates: 7, unknown: 0 });
  expect(w.asked(end - 7 * DAY)).toMatchObject({ others: 7, owner: 7 });
});

test.skipIf(library === null)('the database keeps how the agent worked in tables, and each measure asked of them is what the events give: over a day and a week, after a restart, and as the journal grows', { timeout: 60_000 }, () => {
  const events = life();
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-worked-')), 'journal.jsonl');
  const head = events.slice(0, Math.floor(events.length * 0.6));
  writeFileSync(journal, head.map((e) => `${JSON.stringify(e)}\n`).join(''));
  const open = (): Past => storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false);
  let past = open();
  const check = (upTo: JournalEvent[]): void => {
    const end = Date.parse(upTo.at(-1)!.ts);
    expect(past.silentLines(end - 7 * DAY).map(e => e.id)).toEqual(journalPast(journal).silentLines(end - 7 * DAY).map(e => e.id));
    for (const since of [end - DAY, end - 7 * DAY, end - 3 * 3_600_000, end + 1]) expect(round(past.worked(), since)).toEqual(round(journalPast(journal).worked(), since) as never);
  };
  check(head);
  // The journal grows while the store is open: what was open, a turn, a call, a line of the owner's, is closed by what comes.
  const rest = events.slice(head.length);
  for (let i = 0; i < rest.length; i += 7) appendFileSync(journal, rest.slice(i, i + 7).map((e) => `${JSON.stringify(e)}\n`).join(''));
  check(events);
  // And after a restart, from the tables as they were written.
  past.persist();
  past = open();
  check(events);
  const end = Date.parse(events.at(-1)!.ts);
  expect(past.worked().waits(end - DAY)).toMatchObject({ lines: 4 });
});

test('only wordless exact terminal update requests are annotated, without excusing silence', () => {
  const events: JournalEvent[] = [];
  const turn = (text: string, source = 'terminal', reply = '[teneral: no reply]') => {
    const line = ev(T0 + events.length, { type: 'stimulus', source, text });
    events.push(line, ev(T0 + events.length + 1, { type: 'note', kind: 'brain.shown.v1', data: { through: line.id } }),
      ev(T0 + events.length + 2, { type: 'assistant', text: reply, toolCalls: [] }));
  };
  turn(updateRequest);
  turn(updateRequest, 'owner:zulip');
  turn('No report is needed.');
  turn(updateRequest + ' ');
  turn(updateRequest, 'terminal', 'Done.');
  events.push(ev(T0 + events.length, { type: 'stimulus', source: 'terminal', text: updateRequest }));
  const w = workedOf(events);
  const v = w.waits(T0)!;
  expect(v).toMatchObject({ lines: 6, answered: 1, wordless: 4, conditionalUpdates: 1 });
  expect(w.waits(T0 + 1)).toMatchObject({ wordless: 3, conditionalUpdates: 0 });
  const m = (MEASURES as unknown as Measure[]).find(x => x.id === 'waits')!;
  for (const text of [m.owner(v), m.agent(v, { tools: [] })]) {
    expect(text).toContain('4 got no word');
    expect(text).toContain('of those, 1 matched');
    expect(text).toContain('whether those conditions applied is unknown');
  }
  expect(m.owner({ ...v, conditionalUpdates: undefined })).not.toContain('matched');
});

/** Memories brought back, on nine days: on even ones the agent opens one named by a line and searches all the same. */
function reminding(): JournalEvent[] {
  const out: JournalEvent[] = [];
  for (let day = 0; day < 9; day++) {
    let at = T0 + day * DAY;
    const put = (body: Record<string, unknown>): void => { out.push(ev(at += 1_000, body)); };
    const call = (name: string, args: unknown): void => put({ type: 'tool.intent', callId: `b${n}`, name, args });
    put({ type: 'stimulus', source: 'terminal', text: 'What did we decide about the parted average?' });
    put({ type: 'note', kind: 'memory.reminded.v1', data: { ids: ['m'], lines: ['l', 'k'], leads: [{ to: `whole${day}`, how: 'text' }, { to: `line${day}`, how: 'line' }, { to: `other${day}`, how: 'line' }], text: 'x' } });
    // From before what it led to was noted: not counted.
    put({ type: 'note', kind: 'memory.reminded.v1', data: { ids: ['old'], text: 'x' } });
    if (day % 2 === 0) { call('open', { event: `line${day}` }); call('open', { event: `line${day}` }); call('recall', { question: 'average' }); }
    // A search after the next thing said is no part of it; opening what was named is, whenever it is done.
    put({ type: 'stimulus', source: 'clock', text: 'Clock tick' });
    call('recall', { question: 'x' });
    if (day === 7) call('open', { event: 'whole7' });
  }
  return out;
}

test('what came of the memories brought back: how many were opened, and after how many reminders the past was searched all the same', () => {
  const events = reminding();
  const end = Date.parse(events.at(-1)!.ts);
  expect(workedOf(events).brought(end - 7 * DAY)).toEqual({ times: 7, searched: 4, whole: 7, wholeOpened: 1, lines: 14, linesOpened: 4 });
  expect(workedOf(events).brought(end + 1)).toBeNull();
});

test.skipIf(library === null)('the database counts the same of them, after a restart too, and an opening that comes later is set down on the earlier row', () => {
  const events = reminding();
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-brought-')), 'journal.jsonl');
  const open = (): Past => storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false);
  // Cut between a reminder and the opening of what it named.
  const cut = events.findLastIndex((e) => e.type === 'tool.intent' && e.name === 'open' && (e.args as { event: string }).event === 'line8');
  writeFileSync(journal, events.slice(0, cut).map((e) => `${JSON.stringify(e)}\n`).join(''));
  const end = Date.parse(events.at(-1)!.ts);
  const same = (past: Past): void => { for (const since of [end - DAY, end - 7 * DAY, end + 1]) expect(past.worked().brought(since)).toEqual(journalPast(journal).worked().brought(since)); };
  let past = open();
  same(past); past.persist(); past.close();
  past = open();
  same(past);
  appendFileSync(journal, events.slice(cut).map((e) => `${JSON.stringify(e)}\n`).join(''));
  past.sync();
  same(past);
  expect(past.worked().brought(end - DAY)).toMatchObject({ linesOpened: 1 });
  past.close();
});

test.skipIf(library === null)('silent lines select the last twenty wordless positions, even when a later answered line reuses an id', () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-silent-')), 'journal.jsonl');
  const events: JournalEvent[] = [];
  const turn = (line: JournalEvent, text: string) => {
    events.push(line, ev(T0 + events.length + 1, { type: 'note', kind: 'brain.shown.v1', data: { through: line.id } }),
      ev(T0 + events.length + 2, { type: 'assistant', text, toolCalls: [] }));
  };
  const silent = Array.from({ length: 22 }, (_, i) => {
    const line = ev(T0 + events.length, { type: 'stimulus', source: 'terminal', text: `Question ${i}` });
    turn(line, '[teneral: no reply]');
    return line;
  });
  turn(ev(T0 + events.length, { type: 'stimulus', source: 'terminal', id: silent[5]!.id, text: 'Answered' }), 'Yes.');
  writeFileSync(journal, events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  const stored = storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false);
  for (const past of [journalPast(journal), stored]) {
    expect(past.silentLines(T0)).toEqual(silent.slice(-20));
    expect(past.silentLines(Date.parse(silent[21]!.ts))).toEqual(silent.slice(-1));
    expect(past.silentLines(T0 + events.length)).toEqual([]);
  }
});
