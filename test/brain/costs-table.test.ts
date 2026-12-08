import { expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JournalEvent } from '../../brain/journal';
import { journalPast, projections, storePast } from '../../brain/past';
import { openStore } from '../../brain/store';
import { answer } from '../../body/door';
import { library, ray } from './rayforce';

// What the requests cost and the generations lived in, asked of the database: the sums it makes and
// the table it keeps say what the journal read through says, also after the store is opened again
// from what it wrote, and as the journal grows.

const NOW = Date.parse('2027-01-15T12:00:00Z');
let n = 0;
const ev = (minutesAgo: number, gen: string, body: Record<string, unknown>): JournalEvent => ({ v: 1, id: `c${++n}`, ts: new Date(NOW - minutesAgo * 60_000).toISOString(), gen, ...body }) as JournalEvent;
const said = (minutesAgo: number, source: string, gen = 'g2'): JournalEvent => ev(minutesAgo, gen, { type: 'stimulus', source, text: 'x' });
const reply = (minutesAgo: number, usage: unknown, gen = 'g2'): JournalEvent => ev(minutesAgo, gen, { type: 'assistant', text: 'ok', toolCalls: [], ...(usage === undefined ? {} : { usage }) });
const note = (minutesAgo: number, kind: string, data: unknown, gen = 'g2'): JournalEvent => ev(minutesAgo, gen, { type: 'note', kind, data });

function life(): JournalEvent[] {
  return [
    ev(4000, 'g1', { type: 'generation.started', commit: 'g1' }), ev(3999, 'g1', { type: 'generation.ready', commit: 'g1' }),
    said(3000, 'terminal', 'g1'), reply(2999, { input: 1000, output: 10 }, 'g1'),
    ev(2000, 'g1', { type: 'generation.promoted', commit: 'g2', previous: 'g1' }), ev(1999, 'g2', { type: 'generation.started', commit: 'g2' }), ev(1998, 'g2', { type: 'generation.ready', commit: 'g2' }),
    said(120, "agent:it's \"quoted\" (and) {odd}"), reply(119, { input: 2000, output: 20, cached: 500 }),
    said(30, 'terminal'), reply(29, { input: 4000, output: 40, cached: 4000 }), reply(28, { input: 4000, output: 5, cached: 9999 }),
    reply(27, undefined), reply(26, 'much'), reply(25, { input: 'many', output: -1 }),
    note(20, 'memory.episode.v1', { usage: { input: 700, output: 70 } }), note(19, 'memory.reflection.v1', { usage: { input: 300, output: 30, cached: 100 } }),
    note(18, 'body.subagent.v1', { name: 'w', state: 'ended', usage: { input: 5000, output: 600, cached: 2600, requests: 4 } }),
    note(17, 'chat.glance.v1', { usage: { input: 90, output: 3 } }),
    ev(10, 'g2', { type: 'generation.rolledback', commit: 'g3', to: 'g2', reason: 'it would not start' }),
  ];
}

test.skipIf(!library)('the database sums what the requests cost, and keeps the generations lived in, as the journal read through has them', () => {
  const all = life();
  const dir = mkdtempSync(join(tmpdir(), 'teneral-test-costs-'));
  const journal = join(dir, 'journal.jsonl');
  const line = (e: JournalEvent): string => `${JSON.stringify(e)}\n`;
  writeFileSync(journal, all.slice(0, 9).map(line).join(''));
  const read = journalPast(journal);
  let past = storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false);
  const same = (): void => {
    for (const generation of ['g2', 'g1', "no 'such\" gen", null]) expect(past.costs(NOW, generation)).toEqual(read.costs(NOW, generation));
    expect(past.lived()).toEqual(read.lived());
  };
  same();
  for (const e of all.slice(9)) { appendFileSync(journal, line(e)); same(); }
  // Numbers that are none, as a line written by hand may hold them: no table fails to be made of them, and they count for nothing.
  for (const raw of [
    `{"v":1,"id":"odd1","ts":"${new Date(NOW - 60_000).toISOString()}","gen":"g2","type":"assistant","text":"ok","toolCalls":[],"usage":{"input":1e999,"output":1.5}}`,
    `{"v":1,"id":"odd2","ts":"${new Date(NOW - 50_000).toISOString()}","gen":"g2","type":"note","kind":"budget.sent.v1","data":{"input":1e999,"cached":1e999,"windowTokens":-1e999}}`,
    `{"v":1,"id":"odd3","ts":"${new Date(NOW - 40_000).toISOString()}","gen":"g2","type":"stimulus","source":"clock","text":"Clock tick."}`,
    `{"v":1,"id":"odd4","ts":"${new Date(NOW - 30_000).toISOString()}","gen":"g2","type":"assistant","text":"ok","toolCalls":[],"usage":{"input":1e999,"output":7}}`,
  ]) { appendFileSync(journal, `${raw}\n`); same(); }
  expect(past.ownSpent(0)).toBe(read.ownSpent(0));
  // The table of how it works is made of the same lines: it is made, and is not what stops.
  expect(() => past.worked()).not.toThrow();
  // Opened again from what it wrote.
  past.persist();
  past = storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false);
  same();
  const costs = past.costs(NOW, 'g2');
  expect(Object.fromEntries(costs.spans.map((s) => [s.name, s.spent.requests]))).toEqual({ 'the last hour': 12, 'the last 24 hours': 13, 'this generation': 13, 'this whole life': 14 });
  expect(costs.sources.map((s) => s.name)).toEqual(['terminal', 'subagents', "agent:it's \"quoted\" (and) {odd}", 'remembering', 'looking ahead', 'glancing', 'clock']);
  expect(past.lived()).toEqual([
    { commit: 'g1', readyAt: all[1]!.ts, replies: 1 }, { commit: 'g2', readyAt: all[6]!.ts, replies: 8 }, { commit: 'g3', readyAt: null, replies: 0 },
  ]);
}, 120_000);

test('a journal read through gives the same costs and generations with no database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-test-costs-'));
  const journal = join(dir, 'journal.jsonl');
  writeFileSync(journal, life().map((e) => `${JSON.stringify(e)}\n`).join(''));
  const past = journalPast(journal);
  const span = Object.fromEntries(past.costs(NOW, 'g2').spans.map((s) => [s.name, s.spent]));
  expect(span['the last hour']).toEqual({ requests: 10, input: 14_090, cached: 10_700, output: 748 });
  expect(span['this whole life']).toEqual({ requests: 12, input: 17_090, cached: 11_200, output: 778 });
  expect(past.lived().map((g) => [g.commit, g.replies])).toEqual([['g1', 1], ['g2', 6], ['g3', 0]]);
});

test.skipIf(library === null)('what was taken back is told alike by the database and by the journal read through: the latest thing said, and what lies around an event', () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-test-back-')), 'journal.jsonl');
  const kept = said(50, 'terminal'), wrong = said(40, 'terminal'), after = reply(39, undefined);
  const all = [kept, reply(49, undefined), wrong, after, note(38, 'memory.back.v1', { to: wrong.id })];
  writeFileSync(journal, all.map((e) => `${JSON.stringify(e)}\n`).join(''));
  const past = storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false);
  const read = journalPast(journal);
  // The latest thing said is the one taken back: it is still where the journal was last spoken into.
  expect(read.asked()).toBe(past.asked());
  expect(read.asked()).not.toBeNull();
  // Asked for by name it is shown, with only what still stands around it.
  for (const [id, before, behind] of [[wrong.id, 2, 2], [wrong.id, 0, 0], [kept.id, 1, 3], ['nothing-by-that-id', 1, 1]] as const) {
    expect(read.around(id, before, behind)).toEqual(past.around(id, before, behind));
  }
  expect(read.around(wrong.id, 2, 2)?.events.map((e) => e.id)).toContain(wrong.id);
  expect(read.around(wrong.id, 2, 2)?.events.map((e) => e.id)).not.toContain(after.id);
});

test.skipIf(library === null)('what lies before a client\'s window is told alike by the database and by the journal read through', () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-test-before-')), 'journal.jsonl');
  const all = life();
  writeFileSync(journal, all.map((e) => `${JSON.stringify(e)}\n`).join(''));
  const past = storePast(journal, ray(), openStore(ray(), journal, undefined, projections(), () => NOW), false);
  const read = journalPast(journal);
  const living = { gen: 'g2', budget: () => 100_000 };
  for (const until of [all[8]!.ts, all.at(-1)!.ts, all[0]!.ts, '2000-01-01T00:00:00Z']) {
    const args = { until, kinds: ['memory.episode.v1', 'body.subagent.v1'], sources: ['terminal'] };
    expect(answer(past, 'before', args, living)).toEqual(answer(read, 'before', args, living));
  }
  const whole = answer(read, 'before', { until: all.at(-1)!.ts, kinds: ['memory.episode.v1'] }, living) as { generations: JournalEvent[]; notes: JournalEvent[]; stimuli: JournalEvent[]; spoke: boolean };
  expect(whole.generations.map((e) => e.type)).toEqual(['generation.started', 'generation.ready', 'generation.promoted', 'generation.started', 'generation.ready', 'generation.rolledback']);
  expect(whole.notes.length).toBeGreaterThan(0);
  expect(whole.stimuli).toEqual([]);
  expect(whole.spoke).toBe(true);
  expect((answer(read, 'before', { until: all[1]!.ts }, living) as { spoke: boolean }).spoke).toBe(false);
});

for (const backend of ['journal', 'store'] as const) test.skipIf(backend === 'store' && !library)(`${backend}: source usage distinguishes arrivals, measured requests and missing usage`, () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-source-usage-')), 'journal.jsonl');
  const events = [said(5, 'work'), reply(4, { input: 100, cached: 40, output: 1 }), reply(3, undefined), reply(2, { input: 80, cached: 60, output: 2 }), said(1, 'clock')];
  writeFileSync(journal, events.map(e => JSON.stringify(e) + '\n').join(''));
  const past = backend === 'journal' ? journalPast(journal) : storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false);
  try {
    expect(past.by).toBe(backend);
    const { sources } = past.costs(NOW, 'g2');
    const work = sources.find(s => s.name === 'work');
    expect(work?.spent).toEqual({ requests: 2, input: 180, cached: 100, output: 3 });
    expect(work).toMatchObject({ stimuli: 1, missingUsage: 1 });
    expect(sources.find(s => s.name === 'clock')).toMatchObject({ stimuli: 1, missingUsage: 0, spent: { requests: 0, input: 0, cached: 0, output: 0 } });
  } finally { past.close(); }
});
