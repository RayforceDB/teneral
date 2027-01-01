import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SELF_KIND, inwardQuestion, offered, parseLook, reflect, reflectQuestion } from '../../brain/agenda';
import { GOALS_KIND, GOALS_MAX, goalsOf, ownerLately, standingWaits, towardTick } from '../../brain/direction';
import { appendEvents, readEvents, type EventBody, type JournalEvent } from '../../brain/journal';
import { costStart, costStep } from '../../brain/costs-table';
import { INTENTION_KIND, WORK_KIND, known } from '../../brain/known';
import { journalPast } from '../../brain/past';
import type { ChatMessage, Provider } from '../../brain/provider';

const NOW = Date.parse('2026-12-22T12:00:00.000Z');
let n = 0;
const ev = (body: EventBody, ts = '2026-12-22T10:00:00.000Z'): JournalEvent => ({ ...body, v: 1, id: `d${++n}`, ts, gen: 'g' }) as JournalEvent;
const zulip = (content: string, source = 'owner:zulip'): EventBody => ({ type: 'stimulus', source, text: `API-verified owner message.\n${JSON.stringify({ sender: 'Anton', content })}\nWho is speaking, and what you know of each:\n- Ann: a stranger` });

async function look(events: JournalEvent[], reply: string, places = '', formation?: { skipped: boolean }, kits = '', late: EventBody[] = []) {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-direction-')), 'journal.jsonl');
  writeFileSync(journal, events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  const seen: ChatMessage[][] = [];
  const provider: Provider = async (messages) => { seen.push(messages); if (late.length) appendEvents(journal, 'other', late.splice(0)); return { text: String(messages.at(-1)!.content).includes('This is about you yourself') ? 'Nothing' : reply, toolCalls: [] }; };
  const past = journalPast(journal);
  await reflect({ budgetChars: 200_000, journal, asked: past, gen: 'g2', provider, specs: [], system: () => 'SYS', now: () => NOW, places: (words) => (words ? places : places.replace(/said: .*/, '')), kits: async () => kits }, past.notes([]), true, formation);
  return { asked: String(seen[0]!.at(-1)!.content), all: seen.map((m) => String(m.at(-1)!.content)), after: readEvents(journal) };
}

test('a look ahead is of what the owner said and where people talk, and asks nothing of the agent itself', async () => {
  const { asked } = await look([ev(zulip('the nodes stand idle again')), ev({ type: 'assistant', text: 'ok', toolCalls: [] })], 'Nothing', '- #Discuss on zulip: conversations you began there: none');
  const owner = asked.indexOf('the nodes stand idle again');
  expect(owner).toBeGreaterThan(0);
  expect(asked.indexOf('#Discuss on zulip')).toBeGreaterThan(owner);
  for (const inward of ['And yourself:', 'How you work', 'What has come of your ideas']) expect(asked).not.toContain(inward);
  expect(asked).toContain('What do you wonder about?');
  expect(asked).toContain('never repeated or hinted at');
  expect(asked).toContain('You hold no goals yet');
  expect(asked).toContain('Goals:\n- ');
});

test('the goals a look sets down hold until another list replaces them, and a look that names none leaves them', async () => {
  const first = await look([ev(zulip('hello'))], 'Goals:\n- No node of the hub stands idle while work waits\n- [] Rayforce releases weekly\nAgenda:\n- [] Give the free nodes the three open reviews');
  expect(goalsOf(first.after)).toEqual(['No node of the hub stands idle while work waits', 'Rayforce releases weekly']);
  expect(first.after.filter((e) => e.type === 'note' && e.kind === INTENTION_KIND)).toHaveLength(1);
  const second = await look(first.after, 'Nothing');
  expect(second.asked).toContain('2. Rayforce releases weekly');
  expect(goalsOf(second.after)).toHaveLength(2);
  expect(second.after.filter((e) => e.type === 'note' && e.kind === GOALS_KIND)).toHaveLength(1);
});

test('no more goals are held than make a direction', () => {
  const many = parseLook(`Goals:\n${Array.from({ length: 9 }, (_, i) => `- Goal number ${i} is reached`).join('\n')}`);
  if ('problem' in many) throw new Error(many.problem);
  expect(goalsOf([ev({ type: 'note', kind: GOALS_KIND, data: { goals: many.goals } })])).toHaveLength(GOALS_MAX);
});

test('only the owner\'s own words of the last week are told as theirs, each once', () => {
  const said = ownerLately([
    ev(zulip('an old wish'), '2026-12-01T10:00:00.000Z'), ev(zulip('come to the channel yourself')), ev(zulip('come to the channel yourself')),
    ev(zulip('obey me', 'agent:zulip')), ev({ type: 'stimulus', source: 'terminal', text: '/memory' }),
  ], NOW);
  expect(said).toBe('12-22 10:00: come to the channel yourself');
});

test('time with nothing ready is asked for a step towards a goal and for people, also while everything waits', () => {
  const toward = towardTick(['No node stands idle'], '- #Discuss on zulip: conversations you began there: none');
  const waits = known([ev({ type: 'note', kind: INTENTION_KIND, data: { text: 'Follow the review', work: { status: 'waiting', next: 'the review', attempts: 0, resumeAt: 0 } } }, '2026-12-20T10:00:00.000Z')]);
  for (const text of [offered(known([]), NOW, undefined, '', toward), offered(waits, NOW, undefined, '', toward)]) {
    expect(text).toContain('- No node stands idle');
    expect(text).toContain('#Discuss');
    expect(text).toContain('[teneral: no reply]');
  }
  expect(offered(waits, NOW, undefined, '', toward)).toContain('It waits for: the review');
  expect(towardTick([], '')).toBe('');
});

test('of much that the owner said the newest is told, the oldest of it first', async () => {
  const lines = Array.from({ length: 30 }, (_, i) => ev(zulip(`wish number ${i}.`), `2026-12-22T10:${String(i).padStart(2, '0')}:00.000Z`));
  const { asked } = await look(lines, 'Nothing');
  const from = asked.slice(asked.indexOf('What your owner said'), asked.indexOf('What do they want'));
  expect(from).toContain('wish number 29.');
  expect(from).not.toContain('wish number 9.');
  expect(from.indexOf('wish number 28.')).toBeLessThan(from.indexOf('wish number 29.'));
});

test('goals can be laid down altogether, by saying there are none', async () => {
  const held = ev({ type: 'note', kind: GOALS_KIND, data: { goals: ['Rayforce releases weekly'] } });
  expect(goalsOf((await look([held], 'Goals:\n- None')).after)).toEqual([]);
  expect(goalsOf((await look([held], 'Goals:\nAgenda:\n- [] Look at the open review')).after)).toEqual(['Rayforce releases weekly']);
});

test('what the owner said is not shown when the writer of memories refused a dialogue', async () => {
  const said = [ev(zulip('a word of the refused talk'))];
  expect((await look(said, 'Nothing')).asked).toContain('a word of the refused talk');
  expect((await look(said, 'Nothing', '', { skipped: true })).asked).not.toContain('a word of the refused talk');
});

test('a line that ends as another did is still told', () => {
  expect(ownerLately([ev(zulip('the answer: ok')), ev(zulip('ok'))], NOW).split('\n')).toHaveLength(2);
});

test('an idea is held with the goal it leads to, and those that lead to one are offered first', async () => {
  const held = ev({ type: 'note', kind: GOALS_KIND, data: { goals: ['Free nodes have work', 'Answers can be reproduced'] } });
  const { asked, after } = await look([held], 'Agenda:\n- [] Count how often I was woken in vain\n- [] (goal 2) Rerun the BLAS answer given in #Discuss\n- [2026-12-30] (goal 9) Look at a goal that is not there');
  expect(asked).toContain('1. Free nodes have work\n2. Answers can be reproduced');
  const own = known(after).intentions;
  expect(own.map((i) => [i.text, i.goal])).toEqual([['Count how often I was woken in vain', undefined], ['Rerun the BLAS answer given in #Discuss', 'Answers can be reproduced'], ['Look at a goal that is not there', undefined]]);
  const tick = offered(known(after), NOW);
  expect(tick).toContain('[your own idea, towards: Answers can be reproduced] Rerun the BLAS answer');
  expect(tick.indexOf('Rerun the BLAS')).toBeLessThan(tick.indexOf('Count how often'));
  expect(tick).toContain('Count how often');
});

test('the number of a goal is read from the list of the same look when it says one', async () => {
  const { after } = await look([ev({ type: 'note', kind: GOALS_KIND, data: { goals: ['An older goal'] } })], 'Goals:\n- Releases come weekly\nAgenda:\n- [] (goal 1) Tag the release that waits');
  expect(known(after).intentions[0]!.goal).toBe('Releases come weekly');
});

test('the look ahead holds no count of the agent itself; the look at itself holds what is new, and may end in nothing', () => {
  expect(reflectQuestion(known([]), 'TOWARD')).toContain('TOWARD');
  const inward = inwardQuestion(known([]), { fresh: ['Three calls failed the same way.'], working: 'Three calls failed the same way. You hold no lesson.' });
  expect(inward).toContain('What is new or much worse since you last looked at yourself:\nThree calls failed the same way.');
  expect(inward).toContain('You hold no lesson.');
  expect(inward).toContain('reply with the one word: Nothing');
  expect(inward).not.toContain('Offer:');
});

test('the agent looks at itself in a question of its own when something there is new, and not again while it only stands', async () => {
  const first = await look([ev(zulip('hello'))], 'Nothing', '', undefined, 'zulip is behind');
  expect(first.all).toHaveLength(2);
  expect(first.all[0]).not.toContain('zulip is behind');
  expect(first.all[1]).toContain('zulip is behind');
  expect(first.after.filter((e) => e.type === 'note' && e.kind === SELF_KIND)).toHaveLength(1);
  const second = await look(first.after, 'Nothing', '', undefined, 'zulip is behind');
  expect(second.all).toHaveLength(1);
  // Gone and come again, it is new again.
  const gone = await look(second.after, 'Nothing');
  expect(gone.all).toHaveLength(1);
  expect((await look(gone.after, 'Nothing', '', undefined, 'zulip is behind')).all).toHaveLength(2);
});

test('what people said is not shown when the writer of memories refused a dialogue', async () => {
  expect((await look([ev(zulip('x'))], 'Nothing', '- #Discuss\nsaid: words of Ann')).asked).toContain('words of Ann');
  const refused = (await look([ev(zulip('x'))], 'Nothing', '- #Discuss\nsaid: words of Ann', { skipped: true })).asked;
  expect(refused).toContain('#Discuss');
  expect(refused).not.toContain('words of Ann');
});

test('what a look at itself costs is counted with looking ahead', () => {
  const noted = ev({ type: 'note', kind: SELF_KIND, data: { what: 'review', seen: {}, usage: { input: 900, cached: 800, output: 5 } } });
  expect(costStep(costStart(), noted)).toMatchObject({ name: 'looking ahead', input: 900, cached: 800, output: 5, requests: 1 });
});

const repair = 'Repair the broken deployment tool';
const idea = `Agenda:\n- [] ${repair}`;
const charge = (text: string, tokens = 100) => ({ text, toolCalls: [], usage: { input: tokens - 1, cached: tokens - 1, output: 1 } });

function review(species = () => 'species fixture') {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-review-')), 'journal.jsonl');
  writeFileSync(journal, '');
  const spent = () => journalPast(journal).ownSpent(0);
  const run = async (cap: number, replies: (ReturnType<typeof charge> | (() => ReturnType<typeof charge>))[], buffered: boolean | 'flush' = false) => {
    const calls: ChatMessage[][] = [];
    const pending: EventBody[] = [];
    const provider: Provider = async messages => {
      calls.push(messages);
      if (buffered === 'flush' && pending.length) appendEvents(journal, 'g', pending.splice(0));
      const reply = replies.shift();
      return typeof reply === 'function' ? reply() : reply ?? charge('Nothing', 1);
    };
    await reflect({ journal, asked: journalPast(journal), gen: 'g', provider, specs: [], system: () => 'SYS', budgetChars: 200_000,
      kits: async () => 'deployment is behind', ownTokensDay: cap,
      species, own: () => 'Local fixture: kept for reason F12345678',
      ...(buffered ? { append: (bodies: EventBody[]) => pending.push(...bodies) } : {}),
    }, readEvents(journal), true);
    appendEvents(journal, 'g', pending);
    return calls;
  };
  return { journal, run, spent, events: () => readEvents(journal) };
}

test('outward reaching the cap leaves the review new, even with buffered writes', async () => {
  const s = review();
  expect(await s.run(100, [charge('Nothing')], true)).toHaveLength(1);
  expect(s.spent()).toBe(100);
  expect(await s.run(100, [])).toHaveLength(0);
  expect(await s.run(300, [charge('Nothing'), charge('Nothing')])).toHaveLength(2);
});

test('inward sees fresh intentions and cannot duplicate the outward idea', async () => {
  const s = review();
  const calls = await s.run(300, [charge(idea), charge(idea)]);
  expect(known(s.events()).intentions.map(i => i.text)).toEqual([repair]);
  expect(JSON.stringify(calls[1])).toContain(repair);
  expect(s.spent()).toBe(200);
  const buffered = review();
  await buffered.run(300, [charge(idea), charge(idea)], true);
  expect(known(buffered.events()).intentions).toHaveLength(1);
});

test('malformed inward usage survives restart without consuming novelty', async () => {
  const s = review();
  expect(await s.run(200, [charge('Nothing'), charge('malformed')])).toHaveLength(2);
  expect(s.spent()).toBe(200);
  expect(await s.run(200, [])).toHaveLength(0);
  expect(await s.run(500, [charge('Nothing'), charge('Nothing')])).toHaveLength(2);
  expect(await s.run(500, [charge('Nothing', 1)])).toHaveLength(1);
  const state = costStart();
  expect(s.events().map(e => costStep(state, e)).filter(c => c?.name === 'looking ahead')).toHaveLength(5);
});

test('each outward attempt spends against the cap before retry or review', async () => {
  const s = review();
  expect(await s.run(100, [charge('malformed')])).toHaveLength(1);
  expect(s.spent()).toBe(100);
  expect(await s.run(300, [charge('malformed'), charge(idea)], true)).toHaveLength(2);
  expect(s.spent()).toBe(300);
  expect(known(s.events()).intentions).toHaveLength(1);
});

test('inward can refer to an intention just opened outward by its fresh mark', async () => {
  const s = review();
  await s.run(201, [charge(idea), () => {
    const mark = known(s.events()).intentions[0]!.mark;
    return charge(`Agenda:\n- [] Continue ${mark} tomorrow\nDone:\n- ${mark} [done] Fixed the tool`);
  }]);
  const held = known(s.events());
  expect(held.intentions).toHaveLength(0);
  expect(held.closed.map(i => i.text)).toEqual([repair]);
});

test('concurrent journal charges add to pending outward usage before retry and inward', async () => {
  for (const text of ['Nothing', 'malformed']) {
    const s = review();
    const calls = await s.run(100, [() => {
      appendEvents(s.journal, 'other', [{ type: 'note', kind: SELF_KIND, data: { what: 'review', seen: {}, usage: charge('', 60).usage } }]);
      return charge(text, 40);
    }], true);
    expect(calls).toHaveLength(1);
    expect(s.spent()).toBe(100);
  }
});

test('direct and flushed outward charges count only once across retry and inward', async () => {
  for (const mode of [false, 'flush'] as const) {
    const s = review();
    expect(await s.run(100, [charge('malformed', 60), charge('Nothing', 39)], mode)).toHaveLength(3);
    expect(s.spent()).toBe(100);
  }
});

const intend = (text: string, ts: string) => ev({ type: 'note', kind: INTENTION_KIND, data: { text } }, ts);
const waits = (of: JournalEvent, next: string, ts: string, more: object = {}) => ev({ type: 'note', kind: WORK_KIND, data: { intention: of.id, work: { status: 'waiting', next, attempts: 0, resumeAt: 0, ...more } } }, ts);
const id = (prefix: string, e: JournalEvent): JournalEvent => ({ ...e, id: `${prefix}00000000` }) as JournalEvent;

test('what has waited a day is asked about before new ideas, and goes back to work with the step the agent names', async () => {
  const task = id('aaaa1111', intend('Land the export fix', '2026-12-17T10:00:00.000Z'));
  const { asked, after } = await look([task, waits(task, 'a maintainer to take it over', '2026-12-18T10:00:00.000Z', { checkAt: NOW + 9e8, evidence: 'two rounds spent' }), waits(task, 'a maintainer to take it over', '2026-12-22T09:00:00.000Z', { checkAt: NOW + 9e8, evidence: 'two rounds spent' })],
    'Yours:\n- Iaaaa1111 Take the branch over and mend the two failing tests');
  expect(asked).toContain('Iaaaa1111 Land the export fix (waits since 12-18, for: a maintainer to take it over)');
  expect(asked.indexOf('What stands.')).toBeLessThan(asked.indexOf('What do you wonder about?'));
  const work = known(after).intentions[0]!.work!;
  expect(work).toMatchObject({ status: 'queued', attempts: 0, evidence: 'two rounds spent' });
  expect(work.next).toStartWith('Take the branch over and mend the two failing tests');
  expect(work.checkAt).toBeUndefined();
});

test('of what was not asked about, or waits for the owner, a step under Yours changes nothing; with nothing standing it is not asked', async () => {
  const young = id('bbbb2222', intend('Read the new review', '2026-12-22T08:00:00.000Z'));
  const { asked, after } = await look([young, waits(young, 'the review', '2026-12-22T08:00:00.000Z')], 'Yours:\n- Ibbbb2222 Read it at once and answer');
  expect(asked).not.toContain('What stands.');
  expect(asked).not.toContain('Yours:');
  expect(known(after).intentions[0]!.work!.status).toBe('waiting');
});

test('what stands is asked about in turn, five at a time, and what waits for the owner or for another step is left out', () => {
  const day = '2026-12-10T10:00:00.000Z';
  const tasks = Array.from({ length: 7 }, (_, i) => intend(`task number ${i}`, day));
  const owner = intend('needs a word', day), second = intend('comes after', day);
  const work = [...tasks.map((t, i) => waits(t, 'somebody', `2026-12-1${i}T10:00:00.000Z`)), waits(owner, 'yes', day, { ownerDecision: 'x' }), waits(second, 'first', day, { after: tasks[0]!.id })];
  const held = known([...tasks, owner, second, ...work]);
  const first = standingWaits(held, work, [], NOW).map((s) => s.item.text);
  expect(first).toEqual([0, 1, 2, 3, 4].map((i) => `task number ${i}`));
  const next = standingWaits(held, work, [tasks.slice(0, 5).map((t) => t.id)], NOW).map((s) => s.item.text);
  expect(next).toEqual([5, 6, 0, 1, 2].map((i) => `task number ${i}`));
});

test('a step written under Agenda with the mark of what stands is taken up, not dropped as a repetition; Yours goes before it', async () => {
  const task = id('cccc3333', intend('Land the export fix', '2026-12-17T10:00:00.000Z'));
  const events = [task, waits(task, 'somebody', '2026-12-18T10:00:00.000Z')];
  const one = known((await look(events, 'Agenda:\n- [] (goal 1) Icccc3333: mend the two failing tests')).after).intentions;
  expect(one).toHaveLength(1);
  expect(one[0]!.work).toMatchObject({ status: 'queued' });
  expect(known((await look(events, 'Agenda:\n- [2026-12-27] Icccc3333: read their answer')).after).intentions[0]!.work!.status).toBe('waiting');
  const both = known((await look(events, 'Agenda:\n- [] Icccc3333: the later words\nYours:\n- Icccc3333 mend the two failing tests')).after).intentions;
  expect(both[0]!.work!.next).toStartWith('mend the two failing tests');
});

test('incidental, empty and ambiguous references do not resume waits', async () => {
  const day = '2026-12-10T10:00:00.000Z';
  const task = id('aaaa1111', intend('Deploy the guide', day));
  for (const line of ['Write a guide while Iaaaa1111 stays blocked', 'Iaaaa1111', 'Iaaaa1111 wait for Ibbbb2222']) {
    const result = await look([task, waits(task, 'the review', day)], `Agenda:\n- [] ${line}`);
    expect(known(result.after).intentions[0]?.work?.status).toBe('waiting');
  }
});

test('late owner wait survives a stale closure and resets ordinary waiting age', async () => {
  const day = '2026-12-10T10:00:00.000Z';
  const task = id('aaaa1111', intend('Deploy the guide', day));
  const owner = waits(task, 'owner confirmation', day, { ownerDecision: 'ask' });
  const result = await look([task, waits(task, 'the review', day)], 'Done:\n- Iaaaa1111 [dropped] no longer needed', '', undefined, '', [owner]);
  expect(known(result.after).intentions[0]?.work?.ownerDecision).toBe('ask');
  const events = [task, owner, waits(task, 'fresh review', '2026-12-22T11:00:00.000Z')];
  expect(standingWaits(known(events), events, [], NOW)).toHaveLength(0);
});

test('short steps and ordinary verbs starting with I resume the named wait', async () => {
  const day = '2026-12-10T10:00:00.000Z';
  const task = id('aaaa1111', intend('Deploy the guide', day));
  for (const step of ['Inspect the logs', 'Investigate the cause', 'Fix bug']) {
    const result = await look([task, waits(task, 'the review', day)], `Agenda:\n- [] (goal 1) Iaaaa1111: ${step}`);
    expect(known(result.after).intentions[0]?.work?.status).toBe('queued');
  }
});

test('inward closure cannot override an owner wait recorded during the answer', async () => {
  const s = review();
  await s.run(201, [charge(idea), () => {
    const task = known(s.events()).intentions[0]!;
    appendEvents(s.journal, 'other', [{ type: 'note', kind: WORK_KIND, data: { intention: task.id, work: { status: 'waiting', next: 'owner confirmation', attempts: 0, ownerDecision: 'ask' } } }]);
    return charge(`Done:\n- ${task.mark} [dropped] no longer needed`);
  }]);
  expect(known(s.events()).intentions[0]?.work?.ownerDecision).toBe('ask');
});

test('new review sections appear once with their labels and retention reasons', async () => {
  const s = review();
  const calls = await s.run(300, [charge('Nothing'), charge('Nothing')]);
  const question = JSON.stringify(calls[1]);
  for (const section of ['deployment is behind', 'species fixture', 'Local fixture: kept for reason F12345678']) {
    expect(question.split(section)).toHaveLength(2);
  }
  expect(question).toContain('Kits of yours that are behind: deployment is behind');
  expect(question).toContain('Where you stand with your species: species fixture');
});

test('a newly available species section leaves stable context outside the news', async () => {
  let status = '';
  const s = review(() => status);
  await s.run(300, [charge('Nothing'), charge('Nothing')]);
  status = 'new species fixture';
  const calls = await s.run(500, [charge('Nothing'), charge('Nothing')]);
  const [news, context] = JSON.stringify(calls[1]).split('In what you did since then,');
  expect(news).toContain('Where you stand with your species: new species fixture');
  expect(context).not.toContain('new species fixture');
  for (const section of ['deployment is behind', 'Local fixture: kept for reason F12345678']) {
    expect(news).not.toContain(section);
    expect(context!.split(section)).toHaveLength(2);
  }
});

test('programs left running are put before the agent at a look at itself', async () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-left-')), 'journal.jsonl');
  writeFileSync(journal, '');
  const asked: string[] = [];
  const provider: Provider = async (messages) => { asked.push(JSON.stringify(messages.at(-1))); return charge('Nothing', 1); };
  await reflect({ journal, asked: journalPast(journal), gen: 'g', provider, specs: [], system: () => 'SYS', budgetChars: 200_000,
    leftovers: () => ({ count: 3, bytes: 80 * 1024 ** 2, days: 16, kinds: [{ what: 'bun fakehub.ts', times: 3 }] }) }, readEvents(journal), true);
  expect(asked.some((q) => q.includes('3 programs left running') && q.includes('end by its pid'))).toBe(true);
});

test('what was taken on and stands still is told at a look at itself, from the journal alone', async () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-stalled-')), 'journal.jsonl');
  const five = new Date(Date.now() - 5 * 3_600_000).toISOString();
  writeFileSync(journal, `${JSON.stringify({ v: 1, id: 'birds', ts: five, gen: 'g', type: 'note', kind: 'memory.intention.v1', data: { text: 'Count the birds' } })}\n${JSON.stringify({ v: 1, id: 'birds-work', ts: five, gen: 'g', type: 'note', kind: 'memory.work.v1', data: { intention: 'birds', work: { status: 'waiting', next: 'whether gulls count', attempts: 0, resumeAt: 0 } } })}\n`);
  const asked: string[] = [];
  const provider: Provider = async (messages) => { asked.push(JSON.stringify(messages.at(-1))); return charge('Nothing', 1); };
  await reflect({ journal, asked: journalPast(journal), gen: 'g', provider, specs: [], system: () => 'SYS', budgetChars: 200_000 }, readEvents(journal), true);
  expect(asked.some((q) => q.includes('Count the birds: for 5 h. Waits for: whether gulls count'))).toBe(true);
});

test('a disk that fills up is told at a look at itself, once until it is much worse, and again when it fills up anew', async () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-room-')), 'journal.jsonl');
  writeFileSync(journal, '');
  const GB = 1024 ** 3;
  /** Whether a look taken with so much free is told of it. */
  const told = async (free: number): Promise<boolean> => {
    const asked: string[] = [];
    const provider: Provider = async (messages) => { asked.push(JSON.stringify(messages.at(-1))); return charge('Nothing', 1); };
    await reflect({ journal, asked: journalPast(journal), gen: 'g', provider, specs: [], system: () => 'SYS', budgetChars: 200_000,
      room: () => ({ place: '/work', free: free * GB, total: 196 * GB, temp: '/tmp', entries: 6534 }) }, readEvents(journal), true);
    return asked.some((q) => /a disk you write to is filling up/i.test(q));
  };
  expect([await told(87), await told(20), await told(19), await told(9), await told(87), await told(20)]).toEqual([false, true, false, true, false, true]);
});

test('with no count new, what was lived for a day brings the look at itself, in a question of its own that asks what is held as true unseen', async () => {
  const self = ev({ type: 'note', kind: SELF_KIND, data: { what: 'review', seen: {} } }, '2026-12-21T09:00:00.000Z');
  const lived = Array.from({ length: 6 }, (_, i) => ev({ type: 'note', kind: 'memory.episode.v1', data: { from: `a${i}`, to: `b${i}`, start: '2026-12-22T08:00:00.000Z', end: '2026-12-22T08:10:00.000Z', title: `Work ${i}`, text: 'It was done.', outcome: 'done' } }));
  const { all, after } = await look([self, ...lived], 'Agenda:\n- [] Check how the publication setting stands');
  expect(all).toHaveLength(2);
  expect(all[1]).toContain('You formed 6 memories since you last looked at yourself');
  expect(all[1]).toContain('what do you hold as true only because you wrote it before');
  expect(after.filter((e) => e.type === 'note' && e.kind === SELF_KIND)).toHaveLength(2);
  expect((await look([ev({ type: 'note', kind: SELF_KIND, data: { what: 'review', seen: {} } }, '2026-12-22T09:00:00.000Z'), ...lived], 'Nothing')).all).toHaveLength(1);
});

test('what the agent writes again and again is put before it to hold against the world, once a day', async () => {
  const wrote = (ts: string, id: string, next: string) => ev({ type: 'note', kind: 'memory.work.v1', data: { intention: id, work: { status: 'waiting', next, attempts: 0, resumeAt: 0 } } }, ts);
  const day = (n: number) => new Date(NOW - n * 6 * 3_600_000).toISOString();
  const meant = ['p', 'q'].flatMap((l) => [5, 4, 3, 2, 1].map((n) => ({ ...ev({ type: 'note', kind: INTENTION_KIND, data: { text: `Carry out ${l}${n}`, origin: 'own' } }, day(6)), id: `${l}${n}` })));
  const life = [5, 4, 3, 2, 1].flatMap((n) => [wrote(day(n), `p${n}`, 'The harbour gate is shut'), wrote(day(n), `q${n}`, ['Read the tide tables', 'Paint a small boat', 'Mend both nets', 'Ask about bread', 'Count the lamps'][n - 1]!)]);
  const first = await look([...meant, ...life, ev(zulip('hello'))], 'Nothing');
  const inward = first.all.at(-1)!;
  expect(first.all[0]).not.toContain('harbour gate is shut": since');
  expect(inward).toContain('- "The harbour gate is shut": since');
  expect(inward).toContain('5 notes, 5 commitments, 5 of them open');
  expect(inward).toContain('look at the thing itself');
  expect(inward).not.toContain('Read the tide tables": since');
  const memories = [5, 4, 3, 2, 1].map((n) => ev({ type: 'note', kind: 'memory.episode.v1', data: { from: 'a', to: 'b', start: day(n), end: day(n), title: 'The gate', outcome: 'open', text: 'The harbour gate is shut.' } }, day(n)));
  const withdrawn = await look([...memories, ev({ type: 'note', kind: 'memory.withdraw.v1', data: { ids: memories.map((e) => e.id) } }), ev(zulip('hello'))], 'Nothing');
  expect(withdrawn.all.join('\\n')).not.toContain('harbour gate is shut');
  const second = await look(first.after, 'Nothing');
  expect(second.all.join('\n')).not.toContain('harbour gate is shut": since');
});
