import { expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JournalEvent } from '../../brain/journal';
import { ROUND_LIMIT_REPLY } from '../../brain/quiet';
import { workedOf, type Worked } from '../../brain/measures';
import { journalPast, projections, storePast, type Past } from '../../brain/past';
import { openStore } from '../../brain/store';
import { library, ray } from './rayforce';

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
    say('terminal', 'Where is it?');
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
    say('owner:zulip', 'Still there?'); reply(ROUND_LIMIT_REPLY, 10_000);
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
  say('terminal', 'One more thing');
  return out;
}
function i9(day: number): string { return String(day * 7 + 3); }

const round = (w: Worked, since: number): unknown => ({ woke: w.woke(since), failures: w.failures(since), changes: w.changes(since), requests: w.requests(since), waits: w.waits(since), asked: w.asked(since) });

test('how the agent worked, made from its events: what woke it, what failed again, what was refused, how full a request is, how long the owner waits, whom it asks', () => {
  const events = life();
  const end = Date.parse(events.at(-1)!.ts);
  const w = workedOf(events);
  const day = w.woke(end - DAY);
  expect(day.find((x) => x.what === 'the clock')).toMatchObject({ turns: 3, quiet: 3 });
  expect(day.find((x) => x.what === 'your owner')!.turns).toBe(5);
  expect(w.failures(end - DAY).again).toEqual([{ tool: 'bash', said: 'bash: line #: python3: command not found', times: 5 }]);
  expect(w.changes(end - 7 * DAY).refused.map((r) => r.gate).sort()).toEqual(['species', 'tests-body']);
  expect(w.waits(end - 7 * DAY)).toMatchObject({ wordless: 14, unknown: 0 });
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

test.skipIf(library === null)('persisted quiet intervals stay distinct from zero, one and several positive-input notes', () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'worked-units-')), 'journal.jsonl');
  const open = () => storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false);
  const events = [ev(T0, { type: 'stimulus', source: 'agent:github', text: 'notification' })];
  writeFileSync(journal, JSON.stringify(events[0]) + '\n');
  let past = open();
  for (const [i, input] of [undefined, 0, 100, 25].entries()) {
    const note = ev(T0 + i + 1, { type: 'note', kind: 'budget.sent.v1', data: { input } });
    events.push(note);
    appendFileSync(journal, JSON.stringify(note) + '\n');
    past.persist();
    past = open();
    expect(past.worked().woke(0)).toEqual([{ what: 'github', turns: 1, quiet: 1, input: 0 }]);
    expect(past.worked().requests(0)).toEqual(workedOf(events).requests(0));
  }
  for (const worked of [workedOf(events), past.worked()]) {
    expect(worked.requests(T0 + 4)).toMatchObject({ n: 1, totalInput: 25 });
    expect(worked.requests(T0 + 5)).toBeNull();
  }
});
