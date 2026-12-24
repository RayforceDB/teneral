import { expect, test } from 'bun:test';
import { openCommunity } from '../../body/community';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GAP_MS } from '../../brain/episodes';
import type { EventBody, JournalEvent } from '../../brain/journal';
import { journalPast, openPast, shown, timeline, when, type Past } from '../../brain/past';
import { documentOf, postings, queryTerms, recall, scanIndex, words } from '../../brain/recall';
import { EPISODE_KIND, MERGE_KIND } from '../../brain/remembered';
import { FACT_KIND } from '../../brain/known';
import { WITHDRAW_KIND } from '../../brain/owned';
import { TOOLS, type ToolContext } from '../../body/tools';
import { library } from './rayforce';

let n = 0;
let clock = Date.parse('2026-11-11T08:00:00.000Z');
const ev = (body: EventBody, afterMs = 60_000): JournalEvent => {
  clock += afterMs;
  return { v: 1, id: `r${++n}`, ts: new Date(clock).toISOString(), gen: 'g1', ...body } as JournalEvent;
};
const LONG = GAP_MS + 1000;
const said = (text: string, afterMs?: number, source = 'terminal') => ev({ type: 'stimulus', source, text }, afterMs);
const replied = (text: string) => ev({ type: 'assistant', text, toolCalls: [] });
function journalOf(events: JournalEvent[]): string {
  const path = join(mkdtempSync(join(tmpdir(), 'teneral-recall-')), 'journal.jsonl');
  writeFileSync(path, events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  return path;
}

/** A small life: mail set up on one day, a deploy that failed on the next, and a memory of the first. */
function life() {
  clock = Date.parse('2026-11-11T08:00:00.000Z');
  const mail = [
    said('Настрой, пожалуйста, почту. Адрес для отчётов: reports@example.org'),
    replied('Почта настроена, тестовое письмо дошло. Я проверила почту дважды и ещё раз проверила почту, почта работает, почта в порядке.'),
  ];
  const deploy = [
    said('deploy the billing service to staging', LONG),
    ev({ type: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'bash', args: { command: 'kubectl apply -f billing.yaml' } }] }),
    ev({ type: 'tool.intent', callId: 'c1', name: 'bash', args: { command: 'kubectl apply -f billing.yaml' } }),
    ev({ type: 'tool.result', callId: 'c1', ok: false, output: 'error: quota exceeded in namespace staging' }),
    replied('The deploy failed: the staging namespace is over its quota.'),
  ];
  const memory = ev({ type: 'note', kind: EPISODE_KIND, data: { from: mail[0]!.id, to: mail[1]!.id, start: mail[0]!.ts, end: mail[1]!.ts, title: 'Почта для отчётов', text: 'Владелец попросил настроить почту и назвал адрес reports@example.org. Я настроила.', outcome: 'done' } });
  const now = [said('what next?', LONG)];
  const events = [...mail, ...deploy, memory, ...now];
  return { mail, deploy, memory, events, journal: journalOf(events) };
}

test('words are runs of letters and digits of any script, lower-cased', () => {
  expect(words('Привет, Mica! Deploy v2 → «Почту» настроить; ok')).toEqual(['привет', 'mica', 'deploy', 'v2', 'почту', 'настроить', 'ok']);
  expect(words('a ! ?')).toEqual([]);
});

test('a long word is also looked for by its beginning, so forms of one word find each other', () => {
  expect(queryTerms('почта почту Почтовый')).toEqual(['почта', 'почт~', 'почту', 'почтовый']);
  expect(queryTerms('mail')).toEqual(['mail']);
});

test('a term weighs more the more often it is in its document, less in a long document, and a beginning weighs half', () => {
  const short = Object.fromEntries(postings('billing billing quota').map((p) => [p.term, p.w]));
  expect(short.billing!).toBeGreaterThan(short.quota!);
  expect(short['bill~']!).toBeCloseTo(short.billing! / 2, 10);
  const long = Object.fromEntries(postings(`billing ${'filler words here '.repeat(100)}`).map((p) => [p.term, p.w]));
  expect(long.billing!).toBeLessThan(short.quota!);
});

test('an event is a document when it says something, of a kind by who said it', () => {
  const { mail, deploy, memory } = life();
  expect(documentOf(mail[0]!)).toMatchObject({ kind: 'owner' });
  expect(documentOf(said('ping', 0, 'agent:zulip'))).toMatchObject({ kind: 'heard', text: 'ping' });
  expect(documentOf(mail[1]!)).toMatchObject({ kind: 'reply' });
  expect(documentOf(deploy[2]!)).toEqual({ kind: 'did', text: '{"command":"kubectl apply -f billing.yaml"}' });
  expect(documentOf(deploy[3]!)).toMatchObject({ kind: 'tool' });
  expect(documentOf(memory)).toEqual({ kind: 'memory', text: 'Почта для отчётов\nВладелец попросил настроить почту и назвал адрес reports@example.org. Я настроила.' });
  // A call with no text, a record of the stem, and a stretch in which nothing happened say nothing.
  expect(documentOf(deploy[1]!)).toBeNull();
  expect(documentOf(ev({ type: 'generation.ready', commit: 'c' }))).toBeNull();
  expect(documentOf(ev({ type: 'note', kind: EPISODE_KIND, data: { title: 'A quiet stretch', text: 'Nothing.', outcome: 'quiet' } }))).toBeNull();
});

/** Every way of asking the past that can be tested here: always the journal read through, and the store when there is a library. */
const ways: [string, (journal: string) => Past][] = [['the journal read through', journalPast]];
// One runtime a process: the store's way shares the one the other tests use, through openPast's own opening when none is open yet.
if (library !== null) ways.push(['the store', (journal) => openPastShared(journal)]);
function openPastShared(journal: string): Past {
  // brain/past.ts opens a runtime of its own; the tests have one already, so the store is opened over that and asked through the same code.
  const { ray } = require('./rayforce') as typeof import('./rayforce');
  const { openStore } = require('../../brain/store') as typeof import('../../brain/store');
  const { storePast } = require('../../brain/past') as typeof import('../../brain/past');
  const { usesProjection } = require('../../brain/uses-table') as typeof import('../../brain/uses-table');
  // With the one table made from the events that a find reads, what was opened before: without it this file would pass
  // only after another had left that table bound in the runtime they share.
  return storePast(journal, ray(), openStore(ray(), journal, undefined, [usesProjection()]), false);
}

for (const [name, open] of ways) {
  test(`${name}: with the same words in both, what the owner said comes before what the agent said, and a memory before either`, () => {
    const { mail, deploy, memory, journal } = life();
    const past = open(journal);
    // Both hold "deploy" and "staging" once; the owner's sentence is the one that counts for more.
    expect(past.find('deploy staging', { kinds: ['owner', 'reply'] }).map((f) => [f.event.id, f.kind])).toEqual([[deploy[0]!.id, 'owner'], [deploy[4]!.id, 'reply']]);
    // The memory of the stretch is found, and lends its weight to what was said in it: both messages of the stretch come before the memory of them.
    const found = past.find('почта');
    expect(found.at(-1)!.event.id).toBe(memory.id);
    expect(found.map((f) => f.event.id).sort()).toEqual([mail[0]!.id, mail[1]!.id, memory.id].sort());
  });

  test(`${name}: another form of the word finds it too`, () => {
    const { mail, journal } = life();
    expect(open(journal).find('почтовый ящик', { kinds: ['owner'] }).map((f) => f.event.id)).toEqual([mail[0]!.id]);
  });

  test(`${name}: the rare word decides, and a search can be narrowed to a kind`, () => {
    const { deploy, journal } = life();
    const past = open(journal);
    expect(past.find('quota staging')[0]!.event.id).toBe(deploy[3]!.id);
    expect(past.find('billing', { kinds: ['did'] }).map((f) => f.event.id)).toEqual([deploy[2]!.id]);
    expect(past.find('billing', { limit: 1 })).toHaveLength(1);
    expect(past.find('nothing-like-this-anywhere')).toEqual([]);
    expect(past.find('!!!')).toEqual([]);
  });
}

for (const [name, open] of ways) test(`${name}: a memory is among the finds though many calls and outputs share more words with the question`, () => {
  clock = Date.parse('2026-11-11T08:00:00.000Z');
  const start = said('take the billing deploy');
  const end = replied('Staging is over its quota.');
  const memory = ev({ type: 'note', kind: EPISODE_KIND, data: { from: start.id, to: end.id, start: start.ts, end: end.ts, title: 'Staging ran out of room', text: `The billing service could not start: the namespace was over its quota. ${'I looked at every pod, volume and limit there before I saw it. '.repeat(12)}`, outcome: 'done' } });
  const noise = Array.from({ length: 12 }, (_, i) => ev({ type: 'tool.result', callId: `n${i}`, ok: true, output: 'billing deploy failed check: why billing deploy failed, billing deploy failed again' }));
  const past = open(journalOf([start, end, memory, ...noise]));
  const plain = past.find('why billing deploy failed', { kinds: ['tool'], limit: 5 }).map((hit) => hit.event.id);
  const found = past.find('why billing deploy failed', { limit: 5 });
  // Every find keeps its place, and the memory comes after them.
  expect(found.map((hit) => hit.event.id)).toEqual([...plain, memory.id]);
  // One that is among the finds already is not told twice, and a search for one thing has the memory beside it too.
  expect(past.find('why billing deploy failed quota namespace', { limit: 20 }).filter((hit) => hit.event.id === memory.id)).toHaveLength(1);
  expect(past.find('why billing deploy failed', { limit: 1 }).map((hit) => hit.event.id)).toEqual([plain[0]!, memory.id]);
  // A search narrowed to a kind stays narrowed.
  expect(past.find('why billing deploy failed', { kinds: ['tool'], limit: 5 }).every((hit) => hit.kind === 'tool')).toBe(true);
  past.close();
});

test('the database and the journal read through give the same answers in the same order', () => {
  if (library === null) return;
  const { journal } = life();
  const [a, b] = [journalPast(journal), openPastShared(journal)];
  for (const question of ['почта', 'quota staging billing', 'deploy', 'адрес для отчётов', 'what next']) {
    expect(b.find(question).map((f) => [f.event.id, f.score.toFixed(9)])).toEqual(a.find(question).map((f) => [f.event.id, f.score.toFixed(9)]));
  }
});

test('a question put in other words than its answer finds it through the memory of its stretch', () => {
  clock = Date.parse('2026-11-11T08:00:00.000Z');
  // Twenty stretches about servers; in one the owner names the machine that holds the backups, in words the question will not use.
  const stretches = Array.from({ length: 20 }, (_, i) => [
    said(i === 7 ? 'put the backups on helsinki-3, that box has the big disks' : `the server number ${i} needs a restart tonight, backups are fine`, LONG),
    replied(i === 7 ? 'Done, it is on helsinki-3.' : `restarted server ${i}`),
  ]);
  const memories = stretches.map((st, i) => ev({ type: 'note', kind: EPISODE_KIND, data: {
    from: st[0]!.id, to: st[1]!.id, start: st[0]!.ts, end: st[1]!.ts, outcome: 'done',
    title: i === 7 ? 'Where the backups live' : `Restart of server ${i}`,
    text: i === 7 ? 'My owner chose the machine that stores the backups: helsinki-3, because of its large disks.' : `I restarted server ${i} as asked.`,
  } }));
  const past = journalPast(journalOf([...stretches.flat(), ...memories, said('ok', LONG)]));
  const found = past.find('which machine stores our backups', { limit: 5 });
  // By its own words the owner's sentence is one of twenty that say "backups"; it comes right after the memory of its stretch, because that stretch was recognised.
  expect(found.slice(0, 2).map((f) => f.event.id)).toEqual([memories[7]!.id, stretches[7]![0]!.id]);
  // Narrowed to what was said, the memory is not shown and still lends its weight.
  expect(past.find('which machine stores our backups', { kinds: ['owner'], limit: 1 })[0]!.event.id).toBe(stretches[7]![0]!.id);
});

for (const [name, open] of ways) test(`${name}: replaced and withdrawn derivatives are not current recall evidence, but their originals remain readable`, () => {
  const source = said('The original report destination was old-quartz@example.org.');
  const old = ev({ type: 'note', kind: FACT_KIND, data: { text: 'Reports go to old-quartz@example.org', source: 'owner', episode: source.id } });
  const now = ev({ type: 'note', kind: FACT_KIND, data: { text: 'Reports go to new-quartz@example.org', source: 'owner', episode: source.id, replaces: [old.id] } });
  const forgotten = ev({ type: 'note', kind: FACT_KIND, data: { text: 'The obsolete token is obsolete-obsidian', source: 'seen', episode: source.id } });
  const withdraw = ev({ type: 'note', kind: WITHDRAW_KIND, data: { ids: [forgotten.id] } });
  const past = open(journalOf([source, old, now, forgotten, withdraw, said('later conversation', LONG)]));
  const original = past.find('old-quartz').map((hit) => hit.event.id);
  expect(original).toContain(source.id);
  expect(original).not.toContain(old.id);
  expect(past.find('new-quartz').map((hit) => hit.event.id)).toContain(now.id);
  expect(past.find('obsidian').map((hit) => hit.event.id)).not.toContain(forgotten.id);
  expect(past.around(old.id, 0, 0)?.events.map((event) => event.id)).toEqual([old.id]);
  expect(past.around(forgotten.id, 0, 0)?.events.map((event) => event.id)).toEqual([forgotten.id]);
});

for (const [name, open] of ways) test(`${name}: a withdrawn episode memory can be replaced by a fresh one without the old note lending weight`, () => {
  const owner = said('The delivery address changed.');
  const reply = replied('Noted the delivery correction.');
  const data = { from: owner.id, to: reply.id, start: owner.ts, end: reply.ts, outcome: 'done', title: 'Delivery correction' };
  const old = ev({ type: 'note', kind: EPISODE_KIND, data: { ...data, text: 'The velvet routing destination is recorded.' } });
  const withdraw = ev({ type: 'note', kind: WITHDRAW_KIND, data: { ids: [old.id] } });
  const fresh = ev({ type: 'note', kind: EPISODE_KIND, data: { ...data, text: 'The owner corrected the destination.' } });
  const past = open(journalOf([owner, reply, old, withdraw, fresh, said('later conversation', LONG)]));
  expect(past.find('velvet routing').map((hit) => hit.event.id)).toEqual([]);
  expect(past.around(old.id, 0, 0)?.events.map((event) => event.id)).toEqual([old.id]);
});

for (const [name, open] of ways) test(`${name}: a withdrawn wider memory neither ranks nor lends weight to its stretch`, () => {
  const owner = said('Where should the quartz reports be delivered?');
  const reply = replied('Deliver quartz reports to archive@example.org.');
  const memoryData = {
    from: owner.id, to: reply.id, start: owner.ts, end: reply.ts, outcome: 'done', title: 'Quartz delivery',
    text: 'The velvet routing decision is recorded here.', level: 2,
  };
  const old = ev({ type: 'note', kind: MERGE_KIND, data: memoryData });
  const withdraw = ev({ type: 'note', kind: WITHDRAW_KIND, data: { ids: [old.id] } });
  const past = open(journalOf([owner, reply, old, withdraw]));
  const found = past.find('velvet routing');
  expect(found.map((hit) => hit.event.id)).not.toContain(old.id);
  // The original events have no matching words; the withdrawn memory must not boost this stretch.
  expect(found.map((hit) => hit.event.id)).toEqual([]);
  expect(past.around(old.id, 0, 0)?.events.map((event) => event.id)).toEqual([old.id]);
});

for (const [name, open] of ways) test(`${name}: a recognized episode recovers a low-ranked closing answer`, () => {
  clock = Date.parse('2026-11-11T08:00:00.000Z');
  const complaint = 'Why do duplicate replies appear after reports?';
  const stretches = Array.from({ length: 100 }, (_, i) => [
    said(complaint, LONG),
    replied(i === 7 ? 'I am investigating duplicate replies after reports.' : `server ${i} still has a messaging problem`),
    replied(i === 7 ? 'Fixed: the scheduler owns continuation, so duplicate replies after reports stop.' : `server ${i} is still broken`),
  ]);
  const memories = stretches.map((st, i) => ev({ type: 'note', kind: EPISODE_KIND, data: {
    from: st[0]!.id, to: st[2]!.id, start: st[0]!.ts, end: st[2]!.ts, outcome: 'done',
    title: i === 7 ? 'Removing duplicate replies after reports' : `Server ${i} messaging`,
    text: i === 7 ? 'The extra continuation caused the repeated messages. The completed repair leaves continuation to the scheduler.' : `Server ${i} remains unresolved.`,
  } }));
  const events = [...stretches.flat(), ...memories, said('ok', LONG)];
  const lines = events.map((event, i) => ({ event, off: i }));
  const raw = recall(scanIndex(() => lines), complaint, { limit: events.length });
  // One hundred equally good owner messages outrank the reply; the old pool of 80 never saw it.
  expect(raw.findIndex((hit) => hit.doc === events.indexOf(stretches[7]![2]!))).toBeGreaterThanOrEqual(80);
  const journal = journalOf(events);
  const found = open(journal).find(complaint, { limit: 1000 }).map((hit) => hit.event.id);
  const closing = found.indexOf(stretches[7]![2]!.id);
  const original = found.indexOf(stretches[7]![0]!.id);
  const progress = found.indexOf(stretches[7]![1]!.id);
  // The answer was below the old global pool and must now be in the requested top five.
  expect(found.slice(0, 5)).toContain(stretches[7]![2]!.id);
  expect(closing).toBeGreaterThanOrEqual(0);
  expect(original).toBeGreaterThanOrEqual(0);
  expect(progress).toBeGreaterThanOrEqual(0);
  // The original complaint may still lead; the outcome must lead the work-in-progress reply.
  expect(closing).toBeLessThan(progress);
});

test('an index over lines reads them again only when there are more', () => {
  let calls = 0;
  const { events } = life();
  const lines = events.map((event, i) => ({ event, off: i * 100 }));
  const index = scanIndex(() => { calls += 1; return lines; });
  recall(index, 'почта');
  recall(index, 'quota');
  expect(calls).toBeGreaterThan(0);
  expect(index.documents()).toBe(8);
});

test('the events around one are given in order, with where it stands among them', () => {
  const { deploy, journal, events } = life();
  const past = journalPast(journal);
  const around = past.around(deploy[3]!.id, 2, 1)!;
  expect(around.events.map((e) => e.id)).toEqual([deploy[1]!.id, deploy[2]!.id, deploy[3]!.id, deploy[4]!.id]);
  expect(around.at).toBe(2);
  expect(past.around(events[0]!.id, 5, 0)).toEqual({ events: [events[0]!], at: 0 });
  expect(past.around('no-such-id', 1, 1)).toBeNull();
});

test('without a library, or with one that is not there, the past is asked of the journal', () => {
  const { journal } = life();
  const said: string[] = [];
  expect(openPast(journal, null).by).toBe('journal');
  expect(openPast(journal, '/no/such/librayforce.so', (line) => said.push(line)).by).toBe('journal');
  expect(said).toEqual([]);
});

test('an event is shown with its time, who it was, its id, and its text cut to size', () => {
  const { mail, deploy, memory } = life();
  expect(shown(mail[0]!, 100)).toBe(`[${when(mail[0]!.ts)}] your owner (event ${mail[0]!.id}):\nНастрой, пожалуйста, почту. Адрес для отчётов: reports@example.org`);
  expect(shown(deploy[1]!, 100)).toBe(`[${when(deploy[1]!.ts)}] you (and called bash) (event ${deploy[1]!.id})`);
  expect(shown(deploy[3]!, 100)).toStartWith(`[${when(deploy[3]!.ts)}] the tool failed (event `);
  // A memory points at the stretch it is of, which is what `open` is to be asked for.
  expect(shown(memory, 100)).toStartWith(`[${when(memory.ts)}] your memory (of the stretch that begins at event ${mail[0]!.id}):`);
  expect(shown(said('x'.repeat(5000)), 200).length).toBeLessThan(400);
});

test('the timeline lists episodes in order with what is remembered of each, and can be cut to a stretch of time', () => {
  const { mail, deploy, journal } = life();
  const all = timeline(journalPast(journal));
  expect(all.map((t) => [t.episode.first, t.title, t.outcome, t.episode.closed])).toEqual([
    [mail[0]!.id, 'Почта для отчётов', 'done', true],
    [deploy[0]!.id, null, null, true],
    [all[2]!.episode.first, null, null, false],
  ]);
  expect(timeline(journalPast(journal), deploy[0]!.ts, deploy[4]!.ts).map((t) => t.episode.first)).toEqual([deploy[0]!.id]);
  expect(() => timeline(journalPast(journal), 'last tuesday')).toThrow('must be times');
});

const tool = (name: string) => TOOLS.find((t) => t.spec.name === name)!;
const context = (journal: string): ToolContext => ({ workspace: '/tmp', journal, past: journalPast(journal), gen: 'g', mutationCommit: null, community: openCommunity(null, []), toolNames: ['bash'], id: 'me', inbox: '/tmp/none', peers: '/tmp/none.json', soul: '/tmp' });

test('the recall tool gives what it found as events with their ids, and says so when it found nothing', async () => {
  const { mail, memory, journal } = life();
  const ctx = context(journal);
  const out = await tool('recall').run({ query: 'адрес для отчётов' }, ctx);
  expect(out).toContain(`your owner (event ${mail[0]!.id})`);
  expect(out).toContain('reports@example.org');
  expect(await tool('recall').run({ query: 'почта', in: 'memories', limit: '5' }, ctx)).toStartWith(`[${when(memory.ts)}] your memory`);
  expect(await tool('recall').run({ query: 'zzzzqqqq' }, ctx)).toContain('Nothing in your journal holds these words');
  await expect(tool('recall').run({ query: 'x', in: 'dreams' }, ctx)).rejects.toThrow('in must be one of');
  await expect(tool('recall').run({ query: 'x', limit: 'many' }, ctx)).rejects.toThrow('whole number');
});

test('the recall tool asked for only two finds gives both and a memory after them', async () => {
  clock = Date.parse('2026-11-11T08:00:00.000Z');
  const start = said('take the billing deploy');
  const end = replied('Staging is over its quota.');
  const memory = ev({ type: 'note', kind: EPISODE_KIND, data: { from: start.id, to: end.id, start: start.ts, end: end.ts, title: 'Staging ran out of room', text: `The billing service could not start: the namespace was over its quota. ${'I looked at every pod, volume and limit there before I saw it. '.repeat(12)}`, outcome: 'done' } });
  const noise = Array.from({ length: 12 }, (_, i) => ev({ type: 'tool.result', callId: `n${i}`, ok: true, output: 'billing deploy failed check: why billing deploy failed, billing deploy failed again' }));
  const journal = journalOf([start, end, memory, ...noise, said('hello')]);
  const out = await tool('recall').run({ query: 'why billing deploy failed', limit: '2' }, context(journal));
  expect(out).toContain('Staging ran out of room');
  expect(out.match(/^\[2026/gm)).toHaveLength(3);
  expect(out.match(/why billing deploy failed, billing/g)).toHaveLength(2);
});

for (const [limit, extra] of [[1, 5], [8, 5]] as const) {
  test(`excluding the current question keeps ${limit} ranked finds and ${extra} extra memories`, async () => {
    const query = 'quartz lantern';
    const earlier = Array.from({ length: 10 }, () => said(query));
    const facts = earlier.slice(0, 5).map((source, i) => ev({ type: 'note', kind: FACT_KIND, data: {
      text: `Quartz ${i} ${'a long description of the stone '.repeat(12)}`, source: 'owner', episode: source.id,
    } }));
    const ctx = context(journalOf([...earlier, ...facts, said(query)]));
    const ranked = earlier.reverse().slice(0, limit);
    const render = (events: JournalEvent[]) => events.map((e) => shown(e, 700)).join('\n\n');
    expect(await tool('recall').run({ query, limit: String(limit) }, ctx)).toBe(render([...ranked, ...facts.reverse().slice(0, extra)]));
    expect(await tool('recall').run({ query, limit: String(limit), in: 'told' }, ctx)).toBe(render(ranked));
  });
}

test('what the agent is answering right now is not given back to it as a find', async () => {
  const { journal } = life();
  // "what next?" is the latest thing said; it holds the very words asked for.
  expect(journalPast(journal).find('what next').map((f) => f.kind)).toEqual(['owner']);
  expect(await tool('recall').run({ query: 'what next' }, context(journal))).toContain('Nothing in your journal holds these words');
});

test('the open tool shows the journal word for word around an event and marks the one asked for', async () => {
  const { deploy, journal } = life();
  const out = await tool('open').run({ event: deploy[3]!.id, before: '1', after: '1' }, context(journal));
  const parts = out.split('\n\n');
  expect(parts).toHaveLength(3);
  expect(parts[1]).toStartWith(`>> [${when(deploy[3]!.ts)}] the tool failed`);
  expect(parts[1]).toContain('quota exceeded');
  expect(parts[0]).toContain('you called bash');
  await expect(tool('open').run({ event: 'nope' }, context(journal))).rejects.toThrow('no event in your journal has the id nope');
});

test('the timeline tool lists episodes a line each', async () => {
  const { mail, deploy, journal } = life();
  const lines = (await tool('timeline').run({}, context(journal))).split('\n');
  expect(lines[0]).toBe(`${when(mail[0]!.ts)} to ${when(mail[1]!.ts)}  done: Почта для отчётов  (event ${mail[0]!.id})`);
  expect(lines[1]).toMatch(new RegExp(`not remembered yet, \\d+ characters  \\(event ${deploy[0]!.id}\\)$`));
  expect(lines[2]).toContain('going on now');
  expect(await tool('timeline').run({ from: '2030-01-01' }, context(journal))).toBe('No episode of yours falls in that time.');
});

test('a search does not find itself or an earlier search: only what was written of what happened', () => {
  const at = (i: number) => new Date(Date.UTC(2026, 11, 1, 8, i)).toISOString();
  const line = (i: number, body: object): string => JSON.stringify({ v: 1, id: `s${i}`, ts: at(i), gen: 'g', ...body });
  const call = (i: number, name: string, args: object): string => line(i, { type: 'tool.intent', callId: `c${i}`, name, args, idempotent: true });
  const path = join(mkdtempSync(join(tmpdir(), 'teneral-looks-')), 'journal.jsonl');
  writeFileSync(path, `${[
    line(1, { type: 'stimulus', source: 'terminal', text: 'the zebra crossing on Elm street is to be painted, says the council after a long meeting about roads' }),
    call(2, 'bash', { command: 'paint --zebra crossing' }),
    call(3, 'recall', { query: 'zebra crossing' }),
    call(4, 'events', { has: ['zebra', 'crossing'] }),
    call(5, 'recall', { query: 'zebra crossing', limit: '2' }),
  ].join('\n')}\n`);
  for (const past of [journalPast(path), ...(library === null ? [] : [openPast(path, library)])]) {
    // With two places, both go to what happened, and the call of another tool stays findable.
    expect(past.find('zebra crossing', { limit: 2 }).map((hit) => hit.event.id).sort()).toEqual(['s1', 's2']);
    expect(past.find('zebra crossing', { limit: 5, kinds: ['did', 'tool'] }).map((hit) => hit.event.id)).toEqual(['s2']);
    past.close();
  }
});

test('however many searches went before, an answer outside the stretch a memory lends to is still found', () => {
  const line = (i: number, body: object): string => JSON.stringify({ v: 1, id: `m${i}`, ts: new Date(Date.UTC(2026, 11, 1, 8, 0, i)).toISOString(), gen: 'g', ...body });
  const searches = Array.from({ length: 120 }, (_, i) => line(10 + i, { type: 'tool.intent', callId: `c${i}`, name: 'recall', args: { query: 'zebra crossing' }, idempotent: true }));
  const path = join(mkdtempSync(join(tmpdir(), 'teneral-many-looks-')), 'journal.jsonl');
  writeFileSync(path, `${[
    line(1, { type: 'stimulus', source: 'terminal', text: 'mend the fence by the zebra crossing' }),
    line(2, { type: 'assistant', text: 'The fence is mended.', toolCalls: [] }),
    line(3, { type: 'assistant', text: `The zebra crossing was painted on Monday. ${'The council wrote at length about roads and lamps. '.repeat(20)}`, toolCalls: [] }),
    ...searches,
    line(200, { type: 'note', kind: EPISODE_KIND, data: { from: 'm1', to: 'm2', start: '2026-12-01T08:00:01.000Z', end: '2026-12-01T08:00:02.000Z', title: 'Fence by the zebra crossing', text: 'I mended the fence by the zebra crossing.', outcome: 'done' } }),
  ].join('\n')}\n`);
  for (const past of [journalPast(path), ...(library === null ? [] : [openPast(path, library)])]) {
    const ids = past.find('zebra crossing', { limit: 5 }).map((hit) => hit.event.id);
    expect(ids).toContain('m200');
    expect(ids).toContain('m3');
    past.close();
  }
});
