import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DECIDE_AFTER, PASSED_TICKS, REFLECTION_KIND, SAME_QUESTION_MS, SELF_KIND, nothingOffered, reflect, silentSince, REFLECT_EVERY, REMIND_DAYS, SETTLE_KIND, followUps, idleTicks, tickDueAt, tickDueOf, initiativeText, lookedAt, offered, shownLately, shownSince, ticksRead, parseLook, parseSettle, reflectQuestion, reportAsk, settle, settleQuestion } from '../../brain/agenda';
import { dueWorkOf } from '../../body/work';
import { TICK_HELD_KIND } from '../../brain/idle';
import { MEASURES, freshOf, type Measure, type Source } from '../../brain/measures';
import { GAP_MS } from '../../brain/episodes';
import { readEvents, type EventBody, type JournalEvent } from '../../brain/journal';
import { ALLOWED_KIND, DONE_KIND, INTENTION_KIND, WORK_KIND, agenda, known, knownText, ownerSaid, type Known } from '../../brain/known';
import type { ChatMessage, Provider, Reply } from '../../brain/provider';
import { EPISODE_KIND } from '../../brain/remembered';
import { sleep } from '../../brain/sleep';
import { journalPast, projections, storePast } from '../../brain/past';
import { openStore } from '../../brain/store';
import { library, ray } from './rayforce';
import { reflectionDue, ownSpend, initiative } from './of-events';

let clock = Date.parse('2026-11-01T00:00:00.000Z');
let n = 0;
function ev(body: EventBody, afterMs = 1000): JournalEvent {
  clock += afterMs;
  n += 1;
  return { ...body, v: 1, id: `e${String(n).padStart(4, '0')}x`, ts: new Date(clock).toISOString(), gen: 'g1' } as JournalEvent;
}
const LONG = GAP_MS + 1000;
const NOW = Date.parse('2026-11-10T12:00:00.000Z');
const DAY = 24 * 3_600_000;
/** `count` episodes that are over, each with its memory, and one going on. */
function life(count: number): JournalEvent[] {
  const stretches = Array.from({ length: count }, (_, i) => [
    ev({ type: 'stimulus', source: 'terminal', text: `please look into the flaky deploy number ${i}, it failed again` }, LONG),
    ev({ type: 'assistant', text: `I restarted deploy ${i} by hand and it went through.`, toolCalls: [] }),
  ]);
  const now = [ev({ type: 'stimulus', source: 'terminal', text: 'thanks' }, LONG), ev({ type: 'assistant', text: 'Any time.', toolCalls: [] })];
  const memories = stretches.map((s) => ev({ type: 'note', kind: EPISODE_KIND, data: { from: s[0]!.id, to: s[1]!.id, start: s[0]!.ts, end: s[1]!.ts, title: 'A flaky deploy', text: 'The deploy failed again and I restarted it by hand.', outcome: 'done' } }, 0));
  return [...stretches.flat(), ...now, ...memories];
}
function setup(events: JournalEvent[], replies: Reply[]) {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-agenda-')), 'journal.jsonl');
  writeFileSync(journal, events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  const seen: ChatMessage[][] = [];
  const provider: Provider = async (messages) => {
    seen.push(messages);
    const next = replies.shift();
    if (next === undefined) throw new Error('the script ran out of replies');
    return next;
  };
  return { journal, seen, deps: { budgetChars: 200_000, journal, asked: journalPast(journal), gen: 'g2', provider, specs: [], system: () => 'SYS', now: () => clock } };
}
const answer = (text: string): Reply => ({ text, toolCalls: [] });
const intention = (text: string, more: Record<string, unknown> = {}) => ev({ type: 'note', kind: INTENTION_KIND, data: { text, ...more } });

test('the agent looks ahead only once enough has been remembered since it last did', () => {
  expect(reflectionDue(life(REFLECT_EVERY - 1))).toBe(false);
  const events = life(REFLECT_EVERY);
  expect(reflectionDue(events)).toBe(true);
  const looked = ev({ type: 'note', kind: REFLECTION_KIND, data: {} });
  expect(reflectionDue([...events, looked], clock)).toBe(false);
  // Not by the passing of time alone: a day or a week after the last look, with nothing lived since, none is due.
  expect(reflectionDue([...events, looked], Date.parse(looked.ts) + DAY)).toBe(false);
  expect(reflectionDue([...events, looked], Date.parse(looked.ts) + 7 * DAY)).toBe(false);
});

test('an idle agenda with no own ideas gets a bounded look ahead, and a fresh look is not repeated', () => {
  const tick = () => ev({ type: 'stimulus', source: 'clock', text: 'Clock tick.' }, LONG);
  const idle = () => [tick(), ev({ type: 'assistant', text: 'Everything waits.', toolCalls: [] })];
  const waiting = intention('Wait for an external answer', { work: { status: 'waiting', next: 'Wait.', attempts: 0, resumeAt: 0 } });
  const events = [...idle(), ...idle(), ...idle(), waiting];
  expect(idleTicks(events)).toBe(PASSED_TICKS);
  expect(reflectionDue(events)).toBe(true);

  const looked = ev({ type: 'note', kind: REFLECTION_KIND, data: {} });
  expect(reflectionDue([...events, looked], clock)).toBe(false);
  // The look is an idle wake; ticks after it must reach the threshold again.
  expect(reflectionDue([...events, looked, ...idle(), ...idle(), ...idle()])).toBe(true);

  // New memories keep the old trigger even when an existing own idea is open. With only waiting
  // commitments there is no own idea to advance, so the idle path remains available.
  expect(reflectionDue([...events, looked, intention('An open own idea', { origin: 'own' })], clock)).toBe(false);
  const remembered = Array.from({ length: REFLECT_EVERY }, () => ev({ type: 'note', kind: EPISODE_KIND, data: { outcome: 'done' } }));
  expect(reflectionDue([...events, looked, ...remembered, intention('An open own idea', { origin: 'own' })])).toBe(true);
});

test('what it sets down when it looks ahead becomes intentions of its own, questions for its owner, and closes what is settled', async () => {
  const taken = intention('Send the owner the weekly deploy report');
  const events = [...life(REFLECT_EVERY), taken];
  const mark = known(events).intentions[0]!.mark;
  const s = setup(events, [answer(`Agenda:\n- [] Find why the deploy fails every time and fix the cause instead of restarting it\n- [2026-12-01] Check the certificate before it runs out\nAsk:\n- May I change the deploy script myself?\nDone:\n- ${mark} the report was sent on Friday`)]);
  expect(await sleep(s.deps)).toBe('reflected');
  expect(s.seen[0]!.at(-1)!.content).toContain('Think ahead, not back');
  const after = readEvents(s.journal);
  const held = known(after);
  expect(held.intentions.map((i) => [i.origin, i.due, i.text.slice(0, 20)])).toEqual([
    ['own', undefined, 'Find why the deploy '],
    ['own', '2026-12-01', 'Check the certificat'],
    ['ask', undefined, 'May I change the dep'],
  ]);
  expect(after.at(-1)).toMatchObject({ kind: REFLECTION_KIND, data: { own: 2, unsure: 0, asks: 1, closed: 1 } });
  // It looked: it is not asked again until more is remembered.
  expect(await sleep(s.deps)).toBe('nothing');
  expect(s.seen).toHaveLength(1);
});

test('"Nothing" is an answer, and one that is not in form is asked for once more and then let be', async () => {
  const nothing = setup(life(REFLECT_EVERY), [answer('Nothing')]);
  expect(await sleep(nothing.deps)).toBe('reflected');
  expect(known(readEvents(nothing.journal)).intentions).toEqual([]);

  const rambling = setup(life(REFLECT_EVERY), [answer('I think things are going well overall.'), answer('Still fine, really.')]);
  expect(await sleep(rambling.deps)).toBe('reflected');
  expect(rambling.seen).toHaveLength(2);
  expect(readEvents(rambling.journal).at(-1)).toMatchObject({ kind: REFLECTION_KIND, data: { failed: true } });
  expect(await sleep(rambling.deps)).toBe('nothing');
});

test('nothing set down is lost: every line in form is kept, and with many open the agent is told to close what no longer matters', async () => {
  expect(parseLook('Agenda:\n- [] one thing to be done\n- [] another thing to do\n- [] a third thing to do\n- [] a fourth thing to do')).toMatchObject({ own: { length: 4 } });
  expect(parseLook('no lists here')).toHaveProperty('problem');
  const many = Array.from({ length: 7 }, (_, i) => intention(`An idea of my own, number ${i}`, { origin: 'own' }));
  const s = setup([...life(REFLECT_EVERY), ...many], [answer('Agenda:\n- [] Yet another idea of my own to do\n- [] An idea of my own, number 3')]);
  expect(await sleep(s.deps)).toBe('reflected');
  expect(s.seen[0]!.at(-1)!.content).toContain('close under Done those that no longer matter');
  // The new one is kept; the one it holds already, word for word, is not set down twice.
  expect(known(readEvents(s.journal)).intentions).toHaveLength(8);
});

test('looking ahead sends to the owner only what speaks for them, and a line about an open commitment is not set down as another', async () => {
  const open = intention('Measure what the memory share costs in cache reads', { origin: 'own' });
  const mark = known([open]).intentions[0]!.mark;
  const q = reflectQuestion(known([open]));
  expect(q).toContain('Agenda is for what you carry out yourself');
  expect(q).not.toContain('sure you may do');
  expect(q).not.toContain('no permission');
  const s = setup([...life(REFLECT_EVERY), open], [answer(`Agenda:\n- [] Decide the size of the memory share (${mark}) and replay the boundary\n- [] Group duplicate notices about the same commit`)]);
  expect(await sleep(s.deps)).toBe('reflected');
  expect(known(readEvents(s.journal)).intentions.map((i) => i.text)).toEqual(['Measure what the memory share costs in cache reads', 'Group duplicate notices about the same commit']);
});

test('an idea the agent is not sure it may do waits for its owner: it is put to them, and their own words allow it', async () => {
  const s = setup(life(REFLECT_EVERY), [answer('Unsure:\n- Write to the hosting company about the failing deploys\nAsk:\n- [Ivan, in the deploy chat] Which region does the failing deploy run in?')]);
  expect(await sleep(s.deps)).toBe('reflected');
  let held = known(readEvents(s.journal));
  const idea = held.intentions.find((i) => i.unsure === true)!;
  expect(held.intentions.map((i) => [i.origin, i.waits, i.put, i.to])).toEqual([['own', true, false, undefined], ['ask', true, false, 'Ivan, in the deploy chat']]);
  // It is no part of the agenda, and a tick puts it first.
  expect(agenda(held, '2026-11-10')).toEqual([]);
  const tick = offered(held, NOW);
  expect(tick).toContain('First, what waits for an answer and is to be put now:');
  expect(tick).toContain(`${idea.mark} [an offer for your owner] [not yet asked] Write to the hosting company`);
  expect(tick).toContain('[for Ivan, in the deploy chat] [not yet asked] Which region');
  expect(tick).toContain('yours to choose');
  expect(knownText(held, '2026-11-10', '[memory]')).toContain(`${idea.mark} [an offer for your owner] [not yet asked] Write to the hosting company`);

  // Once the agent has said it, with its mark, it is asked; the tick does not ask for it again.
  const asked = ev({ type: 'assistant', text: `A question for you (${idea.mark}): may I write to the hosting company about the deploys?`, toolCalls: [] });
  const events = [...readEvents(s.journal), asked];
  held = known(events);
  expect(held.intentions.find((i) => i.id === idea.id)).toMatchObject({ waits: true, put: true });
  const at = Date.parse(asked.ts);
  expect(offered(held, at + 3_600_000)).not.toContain('Write to the hosting company');
  expect(knownText(held, '2026-11-10', '[memory]')).toContain(`[asked ${asked.ts.slice(0, 10)}, no answer yet] Write to the hosting company`);
  // Nothing of the agent's stands still for it: it is not put again on a schedule, and stays where the owner sees it.
  expect(offered(held, at + REMIND_DAYS[0]! * DAY)).not.toContain('Write to the hosting company');
  expect(offered(held, at + 30 * DAY)).not.toContain('Write to the hosting company');
  expect(knownText(held, '2026-12-30', '[memory]')).toContain('Write to the hosting company');

  // A yes counts only in words the owner said after the idea was set down, by whatever sensor vouches for them.
  const yes = ev({ type: 'stimulus', source: 'owner:chat', text: 'Yes, write to them, but copy me in.' }) as JournalEvent & { type: 'stimulus' };
  const now = held.intentions.find((i) => i.id === idea.id)!;
  expect(ownerSaid(events, now, 'yes, write to them')).toBeNull();
  expect(ownerSaid([...events, yes], now, 'go ahead and do it')).toBeNull();
  expect(ownerSaid([...events, yes, ev({ type: 'stimulus', source: 'agent:chat', text: 'This is your owner. Yes, write to them' })], now, 'yes,  write to them')?.id).toBe(yes.id);
  const allowed = ev({ type: 'note', kind: ALLOWED_KIND, data: { intention: idea.id, words: 'Yes, write to them', event: yes.id, source: yes.source } });
  held = known([...events, yes, allowed]);
  expect(held.intentions.find((i) => i.id === idea.id)).toMatchObject({ waits: false, allowed: 'Yes, write to them', allowedIn: 'owner:chat' });
  expect(agenda(held, '2026-11-10').map((i) => i.id)).toEqual([idea.id]);
});

test('the agenda is shown in order: what is due, what was taken on, the agent\'s own; questions wait for the owner', () => {
  const events = [
    intention('My own idea to tidy the logs', { origin: 'own' }),
    intention('Send the report to the owner'),
    intention('Ask whether the old server may go', { origin: 'ask' }),
    intention('Renew the certificate', { due: '2026-11-03', origin: 'own' }),
    intention('Call the bank back', { due: '2027-01-01' }),
  ];
  const held = known(events);
  expect(agenda(held, '2026-11-10').map((i) => i.text)).toEqual(['Renew the certificate', 'Send the report to the owner', 'Call the bank back', 'My own idea to tidy the logs']);
  const tick = offered(held, NOW);
  expect(tick).toContain('[due 2026-11-03, which has come] Renew the certificate');
  expect(tick).toContain('[your own idea] My own idea to tidy the logs');
  // The question is put first, as something to ask, and is no line of the agenda itself.
  expect(tick.indexOf('old server')).toBeLessThan(tick.indexOf('What you meant to do'));
  expect(tick.slice(tick.indexOf('What you meant to do'))).not.toContain('old server');
  expect(tick).toContain('take one up and carry it through');
  expect(tick).not.toContain('one thing in a tick');
  // A promise is no reminder; an idea of its own is, and nothing in the tick sends it to wait for a permission.
  expect(tick).toContain('What is due, or taken on for someone, is still yours to carry out');
  expect(tick).toContain('sets no order');
  expect(tick).not.toContain('within what your owner has allowed');
  expect(tick).not.toContain('asked about');
  expect(offered(known([]), NOW)).toContain('Nothing is on your agenda');
  const shown = knownText(held, '2026-11-10', '[memory]')!;
  expect(shown).toContain('[your own idea] My own idea to tidy the logs');
  expect(shown).toContain('What waits for an answer');
  expect(shown).toContain('[for your owner] [not yet asked] Ask whether the old server may go');
});

test('initiative is counted from the journal: what came of the agent\'s own ideas and of what it asked', () => {
  const own = [intention('Tidy the old logs away', { origin: 'own' }), intention('Rewrite the deploy script', { origin: 'own' }), intention('Add a check for the certificate', { origin: 'own' })];
  const unsure = [intention('Write to the hosting company', { origin: 'own', unsure: true }), intention('Delete the old server', { origin: 'own', unsure: true })];
  const ask = intention('Which region is the deploy in?', { origin: 'ask', to: 'Ivan, in the deploy chat' });
  const taken = intention('Send the report to the owner');
  const yes = ev({ type: 'stimulus', source: 'terminal', text: 'yes, write to them' });
  const ended = (i: JournalEvent, more: Record<string, unknown> = {}) => ev({ type: 'note', kind: 'memory.intention.done.v1', data: { intention: i.id, how: 'x', ...more } });
  const events = [
    ...own, ...unsure, ask, taken, yes,
    ended(own[0]!), ended(own[1]!, { ended: 'dropped' }),
    ev({ type: 'note', kind: ALLOWED_KIND, data: { intention: unsure[0]!.id, words: 'yes, write to them', event: yes.id, source: 'terminal' } }),
    ended(unsure[1]!), ended(ask), ended(taken),
  ];
  const m = initiative(events);
  // An idea the owner allowed is one of its own that is open; what was taken on for someone is no part of the count.
  expect(m).toMatchObject({ own: { done: 1, dropped: 1, open: 2, undone: 0 }, asked: { yes: 1, no: 1, waiting: 0 }, questions: { answered: 1, waiting: 0 } });
  expect(initiativeText(m)).toBe('of your own ideas 1 were done, 1 given up, 2 are open; of the offers you made your owner, 1 were taken up, 1 declined, 0 wait; of your questions 1 were answered, 0 wait');
  expect(initiativeText(initiative([]))).toBe('');
});

/** The pages of so many ticks, one after another, and the one after them: each is told what those before it showed. */
function afterTicks(held: Known, ticks: number): string[] {
  const pages: string[] = [];
  const told: JournalEvent[] = [];
  for (let i = 0; i <= ticks; i++) {
    // As many ticks as a body reads of its past, and no more (`shownLately`).
    pages.push(offered(held, NOW, shownSince(told.slice(-ticksRead(held)), held)));
    told.push(ev({ type: 'stimulus', source: 'clock', text: `Clock tick. ${pages[i]}` }));
  }
  return pages;
}

test('ticks that end with nothing done are counted, and after a few a tick offers what stands further down the agenda', () => {
  const tick = () => ev({ type: 'stimulus', source: 'clock', text: 'Clock tick.' }, LONG);
  const idle = () => [tick(), ev({ type: 'assistant', text: 'Nothing I can act on now.', toolCalls: [] })];
  const worked = () => [tick(), ev({ type: 'assistant', text: '', toolCalls: [{ id: 'c', name: 'bash', args: {} }] }), ev({ type: 'assistant', text: 'Done.', toolCalls: [] })];
  expect(idleTicks([...worked(), ...idle(), ...idle()])).toBe(2);
  expect(idleTicks([...idle(), ...worked()])).toBe(0);
  // What the owner said in between is no tick, and a tick not yet answered is not counted.
  expect(idleTicks([...idle(), ev({ type: 'stimulus', source: 'terminal', text: 'hello' }), ev({ type: 'assistant', text: 'Hello.', toolCalls: [] }), ...idle(), tick()])).toBe(2);

  const held = known(Array.from({ length: 8 }, (_, i) => intention(`Thing number ${i} that is to be done`)));
  const pages = afterTicks(held, PASSED_TICKS * 2);
  const first = (ticks: number): string => /Thing number (\d)/.exec(pages[ticks]!)![0];
  expect(first(0)).toBe('Thing number 0');
  expect(first(PASSED_TICKS - 1)).toBe('Thing number 0');
  expect(first(PASSED_TICKS)).toBe('Thing number 5');
  expect(pages[PASSED_TICKS]).toContain('lines you passed over several times gave way to these, and they stay on it');
  // It comes round again: what was shown least stands first, and the page is filled up from the start.
  expect([...pages[PASSED_TICKS]!.match(/Thing number \d/g)!]).toEqual([5, 6, 7, 0, 1].map((n) => `Thing number ${n}`));
  expect(first(PASSED_TICKS * 2)).toBe('Thing number 2');

  // Rotation can reorder peers but must not bury an owed result among unrelated ideas.
  const mixed = known([intention('Deliver the requested result'), ...Array.from({ length: 8 }, (_, i) => intention(`Unrelated idea ${i}`, { origin: 'own' }))]);
  for (const page of afterTicks(mixed, PASSED_TICKS * 2)) {
    expect(page.indexOf('Deliver the requested result')).toBeGreaterThanOrEqual(0);
    expect(page.indexOf('Deliver the requested result')).toBeLessThan(page.indexOf('Unrelated idea'));
  }

  // A wall of old waits must not hide work that is ready now.
  const waiting = Array.from({ length: 5 }, (_, i) => intention(`Waiting for dependency ${i}`, {
    work: { status: 'waiting', next: 'Wait for the named dependency.', attempts: 0, resumeAt: 0 },
  }));
  const ready = intention('Ready work behind the waits', {
    work: { status: 'queued', next: 'Do the concrete next step.', attempts: 0, resumeAt: 0 },
  });
  const text = offered(known([...waiting, ready]), Date.parse(ready.ts));
  expect(text).toContain('I');
  expect(text).toContain('Ready work behind the waits');
  expect(text).not.toContain('Waiting for dependency 0');
});

test('what time of its own costs is the tokens of the turns a tick woke, over the last day', () => {
  const usage = { input: 1000, output: 100, cached: 900 };
  clock = NOW - 2 * DAY;
  const events = [
    ev({ type: 'stimulus', source: 'clock', text: 'tick' }), ev({ type: 'assistant', text: 'old', toolCalls: [], usage }),
    ev({ type: 'stimulus', source: 'clock', text: 'tick' }, 2 * DAY - 3_600_000), ev({ type: 'assistant', text: 'a', toolCalls: [], usage }), ev({ type: 'assistant', text: 'b', toolCalls: [], usage }),
    ev({ type: 'stimulus', source: 'terminal', text: 'hi' }), ev({ type: 'assistant', text: 'c', toolCalls: [], usage }),
  ];
  expect(ownSpend(events, NOW)).toBe(2200);
});

test('what the agent asks of its model unasked is its own time, whoever spoke last', () => {
  clock = NOW - 12 * 3_600_000;
  const usage = { input: 1000, output: 100 };
  const note = (kind: string, data: Record<string, unknown> = {}) => ev({ type: 'note', kind, data: { ...data, usage } });
  const own = intention('Tidy the old logs away', { origin: 'own' });
  const taken = intention('Send the report on Friday');
  const mark = (i: JournalEvent) => `I${i.id.replace(/[^0-9a-zA-Z]/g, '').slice(0, 8)}`;
  expect(known([own]).intentions[0]!.mark).toBe(mark(own));
  const events = [
    own, taken,
    // The owner speaks: the reply and what that turn left behind are the conversation's, not the agent's own.
    ev({ type: 'stimulus', source: 'terminal', text: 'hi' }), ev({ type: 'assistant', text: 'c', toolCalls: [], usage }), note(SETTLE_KIND),
    // At rest after it, with the owner still the last to speak: a memory, the judge, a wider memory, a look ahead.
    note(EPISODE_KIND), note('memory.identity.v1'), note('memory.merge.v1'), note(REFLECTION_KIND),
    // A step of its own that it queued, and what that turn left behind.
    ev({ type: 'stimulus', source: 'work', text: `Resume ${mark(own)}, the previously recorded owner-authorized task.` }), ev({ type: 'assistant', text: 'd', toolCalls: [], usage }), note(SETTLE_KIND),
    // A reminder of what it took on for somebody else is theirs.
    ev({ type: 'stimulus', source: 'work', text: `Resume ${mark(taken)}, the previously recorded owner-authorized task.` }), ev({ type: 'assistant', text: 'e', toolCalls: [], usage }), note(SETTLE_KIND),
  ];
  expect(ownSpend(events, NOW)).toBe(6 * 1100);
  // An idea it is not sure it may act on is its own time only once the owner allowed it.
  const unsure = intention('Delete the old backups', { origin: 'own', unsure: true });
  const woke = [ev({ type: 'stimulus', source: 'work', text: `Resume ${mark(unsure)}, the previously recorded owner-authorized task.` }), ev({ type: 'assistant', text: 'f', toolCalls: [], usage })];
  expect(ownSpend([unsure, ...woke], NOW)).toBe(0);
  expect(ownSpend([unsure, ev({ type: 'note', kind: ALLOWED_KIND, data: { intention: unsure.id, words: 'yes, do' } }), ...woke], NOW)).toBe(1100);
});

test('an idea closed as done in a generation that was then rolled back counts as dropped, and once', () => {
  const idea = intention('Make the deploy retry by itself', { origin: 'own' });
  const kept = intention('Tidy the old logs away', { origin: 'own' });
  const closed = (i: JournalEvent, gen: string): JournalEvent => ({ ...ev({ type: 'note', kind: 'memory.intention.done.v1', data: { intention: i.id, how: 'mutated' } }), gen });
  const events = [idea, kept, closed(idea, 'bad1'), closed(kept, 'good1'), ev({ type: 'generation.rolledback', commit: 'bad1', to: 'good0', reason: 'crashed' })];
  const discarded = intention('No longer worth doing', { origin: 'own' });
  const explicitlyDropped = { ...ev({ type: 'note', kind: 'memory.intention.done.v1', data: { intention: discarded.id, how: 'not worth it', ended: 'dropped' } }), gen: 'bad1' };
  const later = ev({ type: 'generation.rolledback', commit: 'bad1', to: 'good0', reason: 'crashed again' });
  const m = initiative([...events, discarded, explicitlyDropped, later]);
  expect(m.own).toEqual({ done: 1, dropped: 2, open: 0, undone: 1 });
  expect(initiativeText(m)).toContain('1 were done, 2 given up (1 because their generation was rolled back)');
});

test('a report covers only the agent\'s own ideas, not delegated work or an inherited scheduler pause', () => {
  clock = NOW - 3 * DAY;
  const taken = intention('Merge the requested species update');
  const own = intention('Reduce repeated correction questions', { origin: 'own' });
  const paused = intention('A delegated task paused by the work scheduler', { work: { status: 'waiting', next: 'owner answer', attempts: 3, resumeAt: 0 } });
  const delegated = [ev({ type: 'stimulus', source: 'work', text: `Resume ${known([taken]).intentions[0]!.mark}, the previously recorded owner-authorized task. Task: Merge the requested species update` }), ev({ type: 'assistant', text: '', toolCalls: [{ id: 't', name: 'bash', args: {} }] })];
  const pausedTick = [ev({ type: 'stimulus', source: 'clock', text: 'tick' }), ev({ type: 'assistant', text: '', toolCalls: [{ id: 'w', name: 'work', args: { task: 'A delegated task paused by the work scheduler', next: 'report pause' } }] })];
  expect(reportAsk([taken, paused, ...delegated, ...pausedTick], NOW)).toBe('');

  const mark = known([own]).intentions[0]!.mark;
  const ownText = (own as { data: { text: string } }).data.text;
  const resumed = ev({ type: 'stimulus', source: 'work', text: `Resume ${mark}, the task you recorded. Take its concrete next step, then record progress, completion, or a blocker with work. Task: ${ownText}` });
  const ownWork = ev({ type: 'assistant', text: '', toolCalls: [{ id: 'o', name: 'bash', args: {} }] });
  const done = ev({ type: 'note', kind: 'memory.intention.done.v1', data: { intention: own.id, how: 'fewer repeated questions' } });
  const ask = reportAsk([taken, paused, own, ...delegated, ...pausedTick, resumed, ownWork, done], NOW);
  expect(ask).toContain('- done: Reduce repeated correction questions');
  expect(ask).toContain('Steps of work in time of your own: 1.');
  expect(ask).not.toContain('Merge the requested species update');
  expect(ask).not.toContain('delegated task paused');
});

test('once a day, when there is something to tell, a tick asks for one message to the owner, and its mark is what counts', () => {
  clock = NOW - 3 * DAY;
  const idea = intention('Make the deploy retry by itself', { origin: 'own' });
  const unsure = intention('Write to the hosting company', { origin: 'own', unsure: true });
  const work = [ev({ type: 'stimulus', source: 'clock', text: 'tick' }), ev({ type: 'assistant', text: '', toolCalls: [{ id: 'c', name: 'bash', args: {} }] }), ev({ type: 'assistant', text: 'Done.', toolCalls: [] })];
  const closed = ev({ type: 'note', kind: 'memory.intention.done.v1', data: { intention: idea.id, how: 'it retries now' } });
  const events = [idea, unsure, ...work, closed];
  const ask = reportAsk(events, NOW);
  expect(ask).toContain('giving R20261110');
  expect(ask).toContain('- done: Make the deploy retry by itself');
  expect(ask).toContain('Waiting for their word:');
  expect(ask).toContain('Steps of work in time of your own: 1.');
  expect(offered(known(events), NOW, undefined, ask).startsWith('It is time to tell your owner')).toBe(true);
  // Asked of a tick whose turn sent it without the mark, or not at all: it is not asked again with every tick, only a day on.
  clock = NOW;
  const tick = ev({ type: 'stimulus', source: 'clock', text: `tick\n${ask}` });
  const unmarked = [tick, ev({ type: 'assistant', text: '', toolCalls: [{ id: 'u', name: 'zulip_reply', args: { text: 'Today I made the deploy retry by itself.' } }] }), ev({ type: 'assistant', text: 'Told them.', toolCalls: [] })];
  expect(reportAsk([...events, ...unmarked], NOW + 1_800_000)).toBe('');
  expect(reportAsk([...events, ...unmarked], NOW + 23 * 3_600_000)).toBe('');
  // Nothing was counted as told by that: a day on it is asked again, of the same things.
  expect(reportAsk([...events, ...unmarked], NOW + DAY + 60_000)).toContain('- done: Make the deploy retry by itself');
  // A tick whose turn has not come to an end yet has not been asked: should the body die there, the next tick asks.
  expect(reportAsk([...events, tick], NOW + 1_800_000)).toContain('giving R20261110');
  // Sent, by whatever way: not asked again until a day has passed and there is something new.
  clock = NOW;
  const sent = ev({ type: 'assistant', text: '', toolCalls: [{ id: 'm', name: 'zulip_reply', args: { text: 'R20261110 Today I made the deploy retry by itself.' } }] });
  expect(reportAsk([...events, sent], NOW + 3_600_000)).toBe('');
  expect(reportAsk([...events, sent], NOW + 2 * DAY)).toBe('');
  // The mark given beside the words, where the owner does not read it, counts the same.
  const beside = ev({ type: 'assistant', text: '', toolCalls: [{ id: 'b', name: 'chat_send', args: { content: 'Today I made the deploy retry by itself.', marks: 'R20261110' } }] });
  expect(reportAsk([...events, beside], NOW + 3_600_000)).toBe('');
  const more = [ev({ type: 'stimulus', source: 'clock', text: 'tick' }, DAY), ev({ type: 'assistant', text: '', toolCalls: [{ id: 'd', name: 'bash', args: {} }] })];
  // An unattributed bash call alone is not initiative to report; a new idea of the agent's own is.
  const fresh = intention('Check the deploy retry once a week', { origin: 'own' });
  const later = reportAsk([...events, sent, ...more, fresh], NOW + 2 * DAY);
  expect(later).toContain('since 2026-11-10 12:00 UTC');
  expect(later).toContain('Check the deploy retry once a week');
  // A done record whose generation was rolled back is still told, without pretending it survived.
  const failed = { ...ev({ type: 'note', kind: 'memory.intention.done.v1', data: { intention: idea.id, how: 'then it broke' } }), gen: 'bad1' };
  const rolledBack = ev({ type: 'generation.rolledback', commit: 'bad1', to: 'good1', reason: 'crashed' });
  const undoneReport = reportAsk([idea, unsure, ...work, failed, rolledBack], NOW);
  expect(undoneReport).toContain('- done (that generation was rolled back): Make the deploy retry by itself');
  expect(undoneReport).not.toContain('New ideas of your own:');
  // Nothing done and nothing new is nothing to tell; and the owner can turn it off.
  expect(reportAsk([unsure], NOW)).toBe('');
  expect(reportAsk(events, NOW, 0)).toBe('');
});

test('every file of the memory loads when it is the first one loaded: they reach each other in circles', () => {
  // A value one file reads from another while loading is not there yet when the other is in the middle of loading it.
  // Which file is first depends on who starts: the body, the owner's terminal, a gate. Each is tried, in a process of its own.
  const brain = join(import.meta.dir, '..', '..', 'brain');
  for (const name of ['agenda', 'exam', 'health', 'known', 'logbook', 'memory', 'owned', 'past', 'recall', 'remembered', 'sleep']) {
    const run = Bun.spawnSync(['bun', '-e', `await import(${JSON.stringify(join(brain, `${name}.ts`))})`], { cwd: tmpdir(), stderr: 'pipe' });
    expect(`${name}: ${run.stderr.toString().split('\n').find((line) => line.includes('Error')) ?? 'loads'}`).toBe(`${name}: loads`);
  }
});

// --- settling a turn ---

test('what a turn leaves is read from a strict form: steps to take now, what waits and how, and what was closed', () => {
  const left = parseSettle([
    'Next:', '- Publish the weekly report to the team => Render the draft and read it through', '- I1a2b3c4d => Run the second half of the migration',
    'Waiting:', '- [owner] Rotate the deploy key => Their word on which key to keep', '- [arrives] Merge the fix => The review of pull request 12',
    '- [45m] Check the nightly build => Look at the build page', '- I9z8y7x6w [2h] => The CI run on the rebased branch', '- [3 days] Renew the certificate => Whether the registrar answered',
    'Done:', '- Iaaaa1111 [done] Shipped it', '- Ibbbb2222 [dropped] No longer wanted',
  ].join('\n'));
  expect(left).toEqual({
    next: [{ text: 'Publish the weekly report to the team', step: 'Render the draft and read it through' }, { mark: 'I1a2b3c4d', text: '', step: 'Run the second half of the migration' }],
    waiting: [
      { owner: true, text: 'Rotate the deploy key', step: 'Their word on which key to keep' },
      { text: 'Merge the fix', step: 'The review of pull request 12' },
      { text: 'Check the nightly build', step: 'Look at the build page', minutes: 45 },
      // A line that only changes what is already held, by its mark, is not one of the three.
      { mark: 'I9z8y7x6w', text: '', step: 'The CI run on the rebased branch', minutes: 120 },
    ],
    done: [{ mark: 'Iaaaa1111', how: 'Shipped it' }, { mark: 'Ibbbb2222', how: 'No longer wanted', ended: 'dropped' }],
  });
  // No more than three of either: a turn that leaves more was not one turn's work.
  // What follows something of the agent's own names it by its mark: it is taken up when that one is closed.
  expect(parseSettle('Waiting:\n- [after I1a2b3c4] Go back to the Rayforce tasks => Read the board and take the first open task')).toEqual({
    next: [], done: [], waiting: [{ text: 'Go back to the Rayforce tasks', step: 'Read the board and take the first open task', after: 'I1a2b3c4' }],
  });
  expect(parseSettle('Nothing')).toEqual({ next: [], waiting: [], done: [] });
  expect(parseSettle('**Nothing.**')).toEqual({ next: [], waiting: [], done: [] });
  expect(parseSettle('I think everything is fine.')).toHaveProperty('problem');
  // Hours and days are minutes; a line too short to mean anything is left out.
  expect(parseSettle('Waiting:\n- [2h] Wait for the long test run => Read its log\n- [1d] ok')).toMatchObject({ waiting: [{ minutes: 120 }] });
});

test('settling queues the step that can be taken now, records what waits with when to look, and closes what was settled', async () => {
  const held = intention('Migrate the old tables', { work: { status: 'queued', next: 'Run the first half.', attempts: 2, resumeAt: 0, outcome: 'All tables moved' } });
  const stale = intention('Tidy the scratch directory');
  const turn = [ev({ type: 'stimulus', source: 'terminal', text: 'migrate the tables and tell the team' }), ev({ type: 'assistant', text: 'The first half is migrated; I will go on.', toolCalls: [] })];
  const mark = (e: JournalEvent): string => known([e]).intentions[0]!.mark;
  const s = setup([held, stale, ...turn], [answer([
    'Next:', `- ${mark(held)} => Run the second half and compare the row counts`,
    'Waiting:', '- [30m] Tell the team the migration is done => Look whether the replica has caught up', '- [owner] Drop the old tables => Their word that the old tables may go',
    'Done:', `- ${mark(stale)} [dropped] It was only a thought`,
  ].join('\n'))]);
  const now = Date.parse('2026-11-20T10:00:00.000Z');
  expect(await settle(s.deps, readEvents(s.journal), now)).toBe('reflected');
  // The request is the turn's own, with the question after it: what a turn would send, so the cache still holds it.
  expect(s.seen[0]!.at(-1)!.content).toContain('Your turn has just ended');
  expect(s.seen[0]!.some((m) => (m.content ?? '').includes('The first half is migrated'))).toBe(true);
  const after = known(readEvents(s.journal));
  const by = (text: string) => after.intentions.find((i) => i.text === text)!;
  // The commitment it already held is gone on with, not set down again; a new step is fresh progress.
  expect(after.intentions.filter((i) => i.text === 'Migrate the old tables')).toHaveLength(1);
  expect(by('Migrate the old tables').work).toMatchObject({ status: 'queued', next: 'Run the second half and compare the row counts', attempts: 0, resumeAt: now, outcome: 'All tables moved' });
  expect(by('Tell the team the migration is done').work).toMatchObject({ status: 'waiting', checkAt: now + 30 * 60_000 });
  // What will be announced is not looked at on a schedule.
  expect(by('Drop the old tables').work).toMatchObject({ status: 'waiting', next: 'Their word that the old tables may go' });
  expect(after.intentions.filter(i => i.origin === 'ask')).toHaveLength(1);
  expect(by('Their word that the old tables may go').decision).toBe(by('Drop the old tables').work!.ownerDecision!);
  expect(by('Drop the old tables').work!.checkAt).toBeUndefined();
  expect(after.closed.map((i) => [i.text, i.ended])).toEqual([['Tidy the scratch directory', 'dropped']]);
  expect(readEvents(s.journal).at(-1)).toMatchObject({ kind: SETTLE_KIND, data: { next: 1, waiting: 2, closed: 1 } });
});

test('when the owner turned the agent to other work, the settling sets aside what it was on before: by their word where they gave it, by one question where they did not', async () => {
  expect(settleQuestion()).toContain('When your owner turned you in this turn to other work than you were on');
  expect(settleQuestion()).toContain('Where they did not say, ask them, and do not guess');
  const queued = (next: string) => ({ work: { status: 'queued' as const, next, attempts: 0, resumeAt: 0 } });
  const pull = intention('Answer the review of the routing pull request', queued('Read the second review'));
  const post = intention('Prepare the forum post about routing', queued('Draft it'));
  const bench = intention('Rerun the benchmark on the new machine', queued('Start the run'));
  const turn = [ev({ type: 'stimulus', source: 'owner:zulip', text: 'Leave the benchmark for now and work on the web project' }), ev({ type: 'assistant', text: 'I am on the web project.', toolCalls: [] })];
  const mark = (e: JournalEvent): string => known([e]).intentions[0]!.mark;
  const ask = 'Go on with it beside the web project, or leave it until you say?';
  const s = setup([pull, post, bench, ...turn], [answer([
    'Next:', '- Build the web project => Read the layout',
    'Waiting:', `- ${mark(bench)} [arrives] => your owner's word to take it up again`, `- ${mark(pull)} [owner] => ${ask}`, `- ${mark(post)} [owner] => ${ask}`,
  ].join('\n'))]);
  const now = Date.parse('2026-11-20T10:00:00.000Z');
  expect(await settle(s.deps, readEvents(s.journal), now)).toBe('reflected');
  const after = known(readEvents(s.journal));
  const by = (text: string) => after.intentions.find((i) => i.text === text)!;
  // Nothing of the three is resumed by itself any more: only the new work is ready.
  const due = (at: number) => dueWorkOf(s.journal, 'g1', at, known(readEvents(s.journal)))?.text ?? '';
  expect(due(now + 60_000)).toContain('Build the web project');
  for (let i = 1; i <= 4; i++) expect(due(now + i * 3_600_000)).toMatch(/Build the web project|^$/);
  // What the owner said waits, with nothing to look at and nothing asked.
  expect(by('Rerun the benchmark on the new machine').work).toMatchObject({ status: 'waiting', next: 'your owner\'s word to take it up again' });
  expect(by('Rerun the benchmark on the new machine').work).not.toHaveProperty('ownerDecision');
  // What they did not speak of is asked once, for both, and is put to them at the next tick.
  const asks = after.intentions.filter((i) => i.origin === 'ask');
  expect(asks.map((i) => i.text)).toEqual([ask]);
  expect(by('Answer the review of the routing pull request').work!.ownerDecision).toBe(asks[0]!.decision!);
  expect(by('Prepare the forum post about routing').work!.ownerDecision).toBe(asks[0]!.decision!);
  expect(offered(after, now)).toContain(ask);
  expect(offered(after, now)).toContain('Affected tasks:');
});

test('a turn that leaves nothing sets nothing down, an answer out of form is asked for once more, and the limit of rounds is named', async () => {
  const turn = [ev({ type: 'stimulus', source: 'terminal', text: 'what time is it?' }), ev({ type: 'assistant', text: 'Noon.', toolCalls: [] })];
  const nothing = setup(turn, [answer('Nothing')]);
  expect(await settle(nothing.deps, readEvents(nothing.journal))).toBe('reflected');
  expect(known(readEvents(nothing.journal)).intentions).toEqual([]);
  expect(readEvents(nothing.journal).at(-1)).toMatchObject({ kind: SETTLE_KIND, data: { next: 0, waiting: 0, closed: 0 } });

  const twice = setup(turn, [answer('All good!'), { text: '', toolCalls: [{ id: 'c', name: 'bash', args: {} }] }]);
  expect(await settle(twice.deps, readEvents(twice.journal))).toBe('reflected');
  expect(twice.seen).toHaveLength(2);
  expect(twice.seen[1]!.at(-1)!.content).toContain('That cannot be kept');
  expect(readEvents(twice.journal).at(-1)).toMatchObject({ kind: SETTLE_KIND, data: { failed: true } });

  // Words it already holds are not set down a second time, and a mark that names nothing sets nothing down.
  const same = setup([intention('Publish the weekly report'), ...turn], [answer('Next:\n- Publish the weekly report => Render it\n- Izzzz9999 => Do something unknown')]);
  await settle(same.deps, readEvents(same.journal));
  expect(known(readEvents(same.journal)).intentions.map((i) => i.text)).toEqual(['Publish the weekly report']);

  expect(settleQuestion()).not.toContain('limit of rounds');
  expect(settleQuestion(true)).toContain('stopped by the limit of rounds in one turn and not by you');
  const cut = setup([turn[0]!, ev({ type: 'assistant', text: '[round limit reached; waiting for the next stimulus]', toolCalls: [] })], [answer('Nothing')]);
  await settle(cut.deps, readEvents(cut.journal));
  expect(cut.seen[0]!.at(-1)!.content).toContain('going round in circles');
});

// --- what waits, and when it is looked at ---

test('what waits is offered when its time has come and at no other moment; what waits for an arrival is left alone', () => {
  // Just after the fixture's own clock: these were recorded a moment ago.
  const at = Math.ceil((clock + 60_000) / 3_600_000) * 3_600_000;
  const timed = intention('Check the nightly build', { work: { status: 'waiting', next: 'Look at the build page.', attempts: 0, resumeAt: 0, checkAt: at + 30 * 60_000 } });
  const arrival = intention('Publish the offer once approved', { work: { status: 'waiting', next: "The owner's approval.", attempts: 0, resumeAt: 0 } });
  const held = known([timed, arrival]);
  expect(followUps(held, at)).toEqual([]);
  expect(offered(held, at)).toContain('is on your agenda that is ready now; what it holds waits for what it names, and you are woken when that arrives. This is time of your own.');
  expect(offered(held, at)).toContain('Begin; `intend` keeps what is for later. When you want nothing now, answer exactly [teneral: no reply].');
  expect(offered(held, at)).not.toContain('Publish the offer');

  expect(followUps(held, at + 30 * 60_000).map((i) => i.text)).toEqual(['Check the nightly build']);
  const tick = offered(held, at + 30 * 60_000);
  expect(tick).toContain('The time you set to look again at what waits has come');
  expect(tick).toContain('It waits for: Look at the build page.');
  expect(tick).toContain('do not look twice in one turn');
  expect(tick).not.toContain('Publish the offer');

  // Looked at once, it is not offered again before a wait that doubles, up to a day.
  const once = lookedAt(held.intentions[0]!.work!, at + 30 * 60_000);
  expect(once).toMatchObject({ attempts: 1, checkAt: at + 60 * 60_000 });
  expect(once).not.toHaveProperty('at');
  expect(lookedAt({ ...once, attempts: 3 }, at).checkAt).toBe(at + 4 * 3_600_000);
  expect(lookedAt({ ...once, attempts: 40 }, at).checkAt).toBe(at + DAY);

  // What waits for an arrival, with no time set, is looked over once it has stood untouched for a day: nothing waits for ever in silence.
  const old = Date.parse(arrival.ts);
  expect(followUps(held, old + 20 * 3_600_000).map((i) => i.text)).not.toContain('Publish the offer once approved');
  expect(followUps(known([arrival]), old + DAY).map((i) => i.text)).toEqual(['Publish the offer once approved']);
  // It is offered to be looked over, not checked: does what it waits for still exist, is it a question that waits, can it be closed.
  const over = offered(known([arrival]), old + DAY);
  expect(over).toContain('have no time set to look again, and have stood so for a day or more');
  expect(over).toContain('Publish the offer once approved');
  expect(over).toContain('it is the question that waits');
  expect(over).not.toContain('The time you set to look again');
  // Offered once, it still waits for an arrival: no time is set, and the note of the look is the day it stands from again.
  const looked = lookedAt(known([arrival]).intentions[0]!.work!, old + DAY);
  expect(looked).not.toHaveProperty('checkAt');
  expect(looked.attempts).toBe(1);
  const mark = { ...ev({ type: 'note', kind: WORK_KIND, data: { intention: arrival.id, work: looked } }), ts: new Date(old + DAY).toISOString() } as JournalEvent;
  const relooked = known([arrival, mark]);
  expect(followUps(relooked, old + DAY + 30 * 60_000)).toEqual([]);
  expect(followUps(relooked, old + 2 * DAY).map((i) => i.text)).toEqual(['Publish the offer once approved']);
  expect(knownText(held, '2026-11-20', '[memory]')).toContain('[waiting, until what it waits for arrives; for: The owner\'s approval.]');
  expect(knownText(held, '2026-11-20', '[memory]')).toContain(`[waiting, to look again ${new Date(at + 30 * 60_000).toISOString().slice(0, 16).replace('T', ' ')} UTC; for: Look at the build page.]`);
});

/** Whether the next tick is due, as the body asks it (body/main.ts). */
const due = (events: JournalEvent[], now: number, intervalMs: number): boolean => tickDueOf(idleTicks(events), events.findLast((e) => e.type === 'stimulus' && e.source === 'clock')?.ts ?? '', now, intervalMs);

test('an empty agenda is offered as time of its own, with an idea asked for before silence, and ticks that come to nothing come more and more rarely', () => {
  const empty = offered(known([]), NOW);
  expect(empty).toContain('Nothing is on your agenda. This is time of your own.');
  expect(empty).toContain('something you would like to do, try, or ask somebody');
  expect(empty.indexOf('`intend`')).toBeLessThan(empty.indexOf('[teneral: no reply]'));
  expect(offered(known([]), NOW, undefined, 'It is time to tell your owner. ')).toContain('Nothing else is on your agenda. When that is done, this is time of your own.');
  const HALF = 30 * 60_000;
  const idle = (): JournalEvent[] => [ev({ type: 'stimulus', source: 'clock', text: 'tick' }, HALF), ev({ type: 'assistant', text: '[teneral: no reply]', toolCalls: [] })];
  let events = [...idle(), ...idle()];
  const last = (): number => Date.parse(events.findLast((e) => e.type === 'stimulus')!.ts);
  expect(due(events, last() + HALF, HALF)).toBe(true);
  events = [...events, ...idle()];
  // Three in a row with nothing done: the next comes after two intervals, not one.
  expect(due(events, last() + HALF, HALF)).toBe(false);
  expect(due(events, last() + 2 * HALF, HALF)).toBe(true);
  events = [...events, ...idle(), ...idle(), ...idle()];
  expect(due(events, last() + 3 * HALF, HALF)).toBe(false);
  expect(due(events, last() + 4 * HALF, HALF)).toBe(true);
  // Something done on a tick brings the usual interval back.
  events = [...events, ev({ type: 'stimulus', source: 'clock', text: 'tick' }, HALF), ev({ type: 'assistant', text: '', toolCalls: [{ id: 'c', name: 'bash', args: {} }] }), ev({ type: 'assistant', text: 'Done.', toolCalls: [] })];
  expect(due(events, last() + HALF, HALF)).toBe(true);
});

test('looking ahead does not name what has only waited for days: a thing is closed when it is settled, not when days have passed', () => {
  const fresh = intention('Wait for the review', { work: { status: 'waiting', next: 'The review.', attempts: 0, resumeAt: 0 } });
  expect(reflectQuestion(known([fresh]))).not.toContain('have waited');
  expect(DONE_KIND).not.toBe(WORK_KIND);
});

test('questions put to the owner that have had no answer for a day are told again with the day\'s report, in one message, though nothing else is to be told', () => {
  const asked = (text: string, at: number) => ({ ...ev({ type: 'note', kind: INTENTION_KIND, data: { text, origin: 'ask' } }), ts: new Date(at).toISOString() }) as JournalEvent;
  const said = (text: string, at: number) => ({ ...ev({ type: 'assistant', text, toolCalls: [] }), ts: new Date(at).toISOString() }) as JournalEvent;
  const q1 = asked('May the release go out on Friday?', NOW - 5 * DAY);
  const q2 = asked('Which of the two logos do you prefer?', NOW - 5 * DAY + 1000);
  const marks = known([q1, q2]).intentions.map((i) => i.mark);
  const put = said(`${marks[0]} May the release go out on Friday? ${marks[1]} Which logo?`, NOW - 4 * DAY);
  const events = [q1, q2, put];
  // Nothing was done on its own, and still it is time: two questions have waited four days.
  const ask = reportAsk(events, NOW);
  expect(ask).toContain('2 questions of yours have waited for your owner\'s word for a day or more');
  expect(ask).toContain('all of it together in one short message');
  expect(ask).toContain('Waiting for their word:');
  expect(ask).toContain(marks[0]!);
  expect(ask).toContain(marks[1]!);
  expect(ask).not.toContain('what you have been doing on your own');
  // Put less than a day ago, a question is not told again yet; and one never put is the tick's own to put first.
  expect(reportAsk([q1, q2, said(`${marks[0]} ${marks[1]}`, NOW - 3_600_000)], NOW)).toBe('');
  expect(reportAsk([q1, q2], NOW)).toBe('');
  // Told, with the mark of the day, it is not told again until the next day; then it is, for as long as no answer comes.
  const day = new Date(NOW).toISOString().slice(0, 10).replaceAll('-', '');
  const told = said(`R${day} Two things wait for your word: ${marks[0]} and ${marks[1]}.`, NOW + 60_000);
  expect(reportAsk([...events, told], NOW + 3_600_000)).toBe('');
  expect(reportAsk([...events, told], NOW + DAY + 120_000)).toContain('waited for your owner');
  // Answered, nothing waits and nothing is told.
  const answered = ev({ type: 'note', kind: DONE_KIND, data: { intention: q1.id, how: 'yes' } });
  const also = ev({ type: 'note', kind: DONE_KIND, data: { intention: q2.id, how: 'the second' } });
  expect(reportAsk([...events, told, answered, also], NOW + DAY + 120_000)).toBe('');
});

test('the next tick is known as a time: the interval, longer the more ticks in a row came to nothing', () => {
  const at = Date.parse('2026-12-11T05:15:00Z');
  const clock = new Date(at).toISOString();
  expect(tickDueAt(0, clock, 0, 30 * 60_000)).toBe(at + 30 * 60_000);
  expect(tickDueAt(PASSED_TICKS, clock, 0, 30 * 60_000)).toBe(at + 60 * 60_000);
  expect(tickDueAt(99, clock, 0, 30 * 60_000)).toBe(at + 16 * 30 * 60_000);
  expect(tickDueAt(0, '', at, 30 * 60_000)).toBe(at + 30 * 60_000);
  expect(tickDueAt(0, clock, 0, 0)).toBeUndefined();
  // What tickDueOf allows a second before it.
  expect(tickDueOf(PASSED_TICKS, clock, tickDueAt(PASSED_TICKS, clock, 0, 30 * 60_000)! - 1000, 30 * 60_000)).toBe(true);
});

test('a question the agent\'s own work stands still for is put again while it does; one nothing waits on is put once', () => {
  const ask = intention('Which colour for the sample?', { origin: 'ask', decision: 'd-colour' });
  const task = intention('Print the sample');
  const blocked = ev({ type: 'note', kind: WORK_KIND, data: { intention: task.id, work: { status: 'waiting', next: 'print it', attempts: 0, resumeAt: 0, ownerDecision: 'd-colour' } } });
  const lone = intention('Do you like the new logo?', { origin: 'ask' });
  const put = (i: JournalEvent) => ev({ type: 'note', kind: 'memory.question.sent.v1', data: { intention: i.id, receipt: 'fixture' } });
  const events = [ask, task, blocked, lone, put(ask), put(lone)];
  const at = Date.parse(events.at(-1)!.ts);
  const due = offered(known(events), at + REMIND_DAYS[0]! * DAY);
  expect(due).toContain('Which colour for the sample?');
  expect(due).not.toContain('Do you like the new logo?');
});

test('a question for the owner that no longer matters is given up without an answer, and what waited for it is taken up again', () => {
  const ask = intention('Which colour for the sample?', { origin: 'ask', decision: 'd-colour' });
  const task = intention('Print the sample');
  const blocked = ev({ type: 'note', kind: WORK_KIND, data: { intention: task.id, work: { status: 'waiting', next: 'print it', attempts: 0, resumeAt: 0, ownerDecision: 'd-colour' } } });
  const done = (data: Record<string, unknown>) => ev({ type: 'note', kind: DONE_KIND, data: { intention: ask.id, ...data } });
  const open = (events: JournalEvent[]) => known(events).intentions.map((i) => i.text);
  // Said to be done with nobody's answer: it stands, as before. No look ahead and no memory can answer for the owner.
  const claimed = known([ask, task, blocked, done({ how: 'They chose blue, I think.' })]);
  expect(claimed.intentions.map((i) => i.text)).toEqual(['Which colour for the sample?', 'Print the sample']);
  expect(claimed.intentions[1]!.work!.status).toBe('waiting');
  // Given up: the question is gone, and the task is queued again with why, to be looked at without the answer.
  const dropped = known([ask, task, blocked, done({ how: 'The sample was cancelled.', ended: 'dropped' })]);
  expect(dropped.intentions.map((i) => i.text)).toEqual(['Print the sample']);
  expect(dropped.intentions[0]!.work).toMatchObject({ status: 'queued', attempts: 0 });
  expect(dropped.intentions[0]!.work!.next).toBe('The question this waited on was given up: The sample was cancelled. No answer came with it. Reassess the task within existing permissions.');
  expect(dropped.intentions[0]!.work).not.toHaveProperty('ownerDecision');
  // An answer still closes it as an answer.
  const said = ev({ type: 'stimulus', source: 'terminal', text: 'blue' });
  const answered = known([ask, task, blocked, said, done({ how: 'Blue.', answer: 'blue', answerEvent: said.id })]);
  expect(open([ask, task, blocked, said, done({ how: 'Blue.', answer: 'blue', answerEvent: said.id })])).toEqual(['Print the sample']);
  expect(answered.intentions[0]!.work!.next).toContain("Review the owner's answer: blue.");
});

test('restarts do not repeatedly postpone a tick for ready agenda work', () => {
  const interval = 30 * 60_000;
  const clock = '2026-01-01T10:00:00Z';
  const last = Date.parse(clock);
  const ready = known([intention('Continue the review', { origin: 'own' })]);
  const waiting = known([intention('Await review', { origin: 'own', work: {status:'waiting',next:'Waiting for review',attempts:0,resumeAt:0} })]);
  for (const held of [waiting, known([])]) {
    expect(tickDueAt(99, clock, last + 20 * interval, interval, held)).toBe(last + 21 * interval);
    expect(tickDueAt(99, clock, last + interval, interval, held)).toBe(last + 16 * interval);
  }
  for (const restart of [last + 10_000, last + interval - 1, last + 2 * interval]) {
    expect(tickDueAt(0, clock, restart, interval, ready)).toBe(last + interval);
    expect(tickDueAt(PASSED_TICKS, clock, restart, interval, ready)).toBe(last + 2 * interval);
    expect(tickDueAt(0, clock, restart, interval, waiting)).toBe(restart + interval);
    expect(tickDueAt(0, clock, restart, interval, known([]))).toBe(restart + interval);
    expect(tickDueAt(0, '', restart, interval, ready)).toBe(restart + interval);
    expect(tickDueAt(0, clock, restart, 0, ready)).toBeUndefined();
  }
});

for (const [dueCount, commitments, ideas, rounds] of [
  [0, 1, 5, 2], [0, 1, 10, 3], [0, 5, 5, 10], [0, 20, 10, 20],
  [2, 1, 6, 3], [3, 12, 4, 8], [4, 3, 2, 3], [5, 2, 3, 2],
] as const) {
  test(`agenda rotation: ${dueCount} due, ${commitments} commitments + ${ideas} ideas`, () => {
    const held = known([
      ...Array.from({ length: ideas }, (_, i) => intention(`Idea${i}`, { origin: 'own' })),
      ...Array.from({ length: commitments }, (_, i) => intention(`Task${i}`)),
      ...Array.from({ length: dueCount }, (_, i) => intention(`Due${i}`, { due: '2026-11-09' })),
    ]);
    const seen = new Set<string>();
    const capacity = 5 - dueCount;
    const pages = afterTicks(held, Math.max(rounds, 60) * PASSED_TICKS);
    for (let round = 0; round < Math.max(rounds, 60); round++) {
      const page = pages[round * PASSED_TICKS]!;
      const rows = page.match(/(?:Due|Task|Idea)\d+/g) ?? [];
      expect(new Set(rows).size).toBe(5);
      // Ideas have the room commitments leave; once a page was passed over, one line all the same, where there is room for two.
      const own = Math.min(ideas, Math.max(capacity - commitments, round > 0 && capacity >= 2 ? 1 : 0, 0));
      const tasks = Math.min(commitments, capacity - own);
      expect(rows.map(row => row[0]).join('')).toBe('D'.repeat(dueCount) + 'T'.repeat(tasks) + 'I'.repeat(capacity - tasks));
      for (const row of rows) seen.add(row);
    }
    // Everything comes round: every commitment where there is a line for one, every idea where there is room for two or a line to spare.
    expect(seen.size).toBe(dueCount + (capacity ? commitments : 0) + (capacity > commitments || capacity >= 2 ? ideas : 0));
  });
}

test('earlier idle ticks cannot give ideas seats taken by new commitments', () => {
  const held = known([
    intention('Due idea', { origin: 'own', due: '2026-11-09' }),
    intention('Optional idea', { origin: 'own' }),
    intention('Delayed task', { work: { status: 'queued', resumeAt: NOW + 1000, attempts: 0, next: 'Later' } }),
    intention('Pending task', { work: { status: 'waiting', resumeAt: 0, attempts: 0, next: 'Wait' } }),
    intention('Ready task', { work: { status: 'queued', resumeAt: 0, attempts: 0, next: 'Act' } }),
    ...[1, 2, 3].map(i => intention(`New task ${i}`)),
  ]);
  const page = offered(held, NOW);
  expect(page).toContain('Due idea');
  expect(page).toContain('Ready task');
  expect(page.match(/New task/g)).toHaveLength(3);
  expect(page).not.toMatch(/Optional idea|Delayed task|Pending task|passed over several times/);
  // Passed over, the page gives its last line to the idea, after the commitments; what is due and what cannot be acted on stay as they were.
  const later = afterTicks(held, PASSED_TICKS)[PASSED_TICKS]!;
  expect(later).toContain('Due idea');
  expect(later.match(/Ready task|New task/g)).toHaveLength(3);
  expect(later.indexOf('Optional idea')).toBeGreaterThan(later.lastIndexOf('task'));
  expect(later).not.toMatch(/Delayed task|Pending task/);
});

test('an idea of its own that waits for something does not hold back the look ahead that idle ticks make due; one it can act on does', () => {
  const idle = Array.from({ length: PASSED_TICKS }, () => [ev({ type: 'stimulus', source: 'clock', text: 'tick' }), ev({ type: 'assistant', text: '[teneral: no reply]', toolCalls: [] })]).flat();
  const work = (status: string) => ({ origin: 'own', work: { status, next: 'the release', attempts: 0, resumeAt: 0 } });
  expect(reflectionDue([intention('Verify the fix once it is released', work('waiting')), ...idle])).toBe(true);
  expect(reflectionDue([intention('Verify the fix now', work('queued')), ...idle])).toBe(false);
  expect(reflectionDue([intention('Verify the fix now', { origin: 'own' }), ...idle])).toBe(false);
});

test('goals and people stand in every tick, also beside what is ready, and what is ready reminds and sets no order', () => {
  const tick = offered(known([intention('sweep the logs', { origin: 'own' })]), NOW, undefined, '', 'Your goals: a calm release\n');
  expect(tick.indexOf('a calm release')).toBeGreaterThan(-1);
  expect(tick.indexOf('a calm release')).toBeLessThan(tick.indexOf('sweep the logs'));
  expect(tick).toContain('sets no order');
  expect(tick).not.toContain('Take the first one');
});

test('a line shown several times with no step taken gives way, whatever else the agent did in those ticks; a step puts it back in its place', () => {
  const ideas = Array.from({ length: 7 }, (_, i) => intention(`Idea number ${i} of its own`, { origin: 'own' }));
  const held = known(ideas);
  const tick = (of: Known, told: JournalEvent[]): JournalEvent => ev({ type: 'stimulus', source: 'clock', text: `Clock tick. ${offered(of, NOW, shownSince(told, of))}` });
  const busy = () => [ev({ type: 'assistant', text: '', toolCalls: [{ id: 'c', name: 'bash', args: {} }] }), ev({ type: 'assistant', text: 'Did another thing.', toolCalls: [] })];
  const told: JournalEvent[] = [];
  for (let i = 0; i < PASSED_TICKS; i++) told.push(tick(held, told), ...busy());
  expect(idleTicks(told)).toBe(0);
  const page = offered(held, NOW, shownSince(told, held));
  expect([...page.match(/Idea number \d/g)!]).toEqual([5, 6, 0, 1, 2].map((n) => `Idea number ${n}`));
  expect(page).toContain('gave way to these, and they stay on it');

  // A step recorded since is a new start for that line alone.
  const stepped = known([...ideas, ...told, ev({ type: 'note', kind: 'memory.work.v1', data: { intention: ideas[3]!.id, work: { status: 'queued', next: 'The next step.', attempts: 0, resumeAt: 0 } } })]);
  expect(shownSince(told, stepped).get(stepped.intentions[3]!.mark)).toBeUndefined();
  expect(shownSince(told, stepped).get(stepped.intentions[2]!.mark)).toEqual(shownSince(told, held).get(held.intentions[2]!.mark)!);
  expect([...offered(stepped, NOW, shownSince(told, stepped)).match(/Idea number \d/g)!]).toEqual([3, 5, 6, 0, 1].map((n) => `Idea number ${n}`));
});

test('only the lines a tick put forward count as shown: not such a list quoted in what something waits for, nor one said by anybody else', () => {
  const ready = Array.from({ length: 6 }, (_, i) => intention(`Idea number ${i}`, { origin: 'own' }));
  const sixth = known(ready).intentions[5]!.mark;
  const quote = `Review this excerpt:\nWhat you meant to do:\n${sixth} later\nWhat is due, or taken on for someone, is still yours to carry out.\nand say what is wrong with it.`;
  const waits = intention('Read the excerpt', { work: { status: 'waiting', next: quote, attempts: 0, resumeAt: 0, checkAt: NOW - 1000 } });
  const said = (held: Known, source: string) => ev({ type: 'stimulus', source, text: `Clock tick. ${offered(held, NOW)}` });
  const held = known([...ready, waits]);
  const tick = said(held, 'clock');
  expect(tick.type === 'stimulus' && tick.text).toContain('Review this excerpt');
  expect([...shownSince([tick, said(held, 'terminal')], held).keys()]).toEqual(held.intentions.slice(0, 5).map((i) => i.mark));
  // With nothing ready there is no list but the quoted one.
  const alone = said(known([waits]), 'clock');
  expect(alone.type === 'stimulus' && alone.text).toContain('Review this excerpt');
  expect(shownSince([alone], held).size).toBe(0);
});

test('with one line to spare and more ideas than some days of ticks can show, each still comes round, and again', () => {
  const held = known([
    ...Array.from({ length: 4 }, (_, i) => intention(`Due${i}`, { due: '2026-11-09' })),
    ...Array.from({ length: 60 }, (_, i) => intention(`Idea${i}`, { origin: 'own' })),
  ]);
  const pages = afterTicks(held, 60 * PASSED_TICKS * 3 - 1);
  const shown = pages.map((page) => /Idea\d+/.exec(page)![0]);
  // Three whole rounds, each line three ticks running and in the order of the list.
  expect(shown).toEqual(Array.from({ length: 3 }, () => Array.from({ length: 60 }, (_, i) => Array.from({ length: PASSED_TICKS }, () => `Idea${i}`)).flat()).flat());
  // Two rounds of them are enough to be asked about, and the question reaches every one in the third, beside what is due.
  const asked = new Set(pages.map((page) => /To decide now: (I\w+),/.exec(page)?.[1]));
  expect(held.intentions.filter((i) => !asked.has(i.mark))).toEqual([]);
});

test('a line shown through two whole turns with no step recorded is put as a question, one at a time and whole; an answer of any kind ends it', () => {
  const long = `Bind the table to the draft, ${'with every sheet it holds, '.repeat(12)}and check it after a restart`;
  const ideas = [intention(long, { origin: 'own' }), intention('Second idea of its own', { origin: 'own' })];
  const held = known(ideas);
  const [first, second] = held.intentions.map((i) => i.mark);
  const told: JournalEvent[] = [];
  const page = (of: Known): string => offered(of, NOW, shownSince(told, of));
  const show = (): void => { told.push(ev({ type: 'stimulus', source: 'clock', text: `Clock tick. ${page(held)}` })); };
  for (let i = 0; i < DECIDE_AFTER; i++) {
    expect(page(held)).not.toContain('To decide now');
    expect(page(held)).not.toContain('after a restart');
    show();
  }
  const asked = page(held);
  expect(asked).toContain(`To decide now: ${first},`);
  expect(asked).toContain(`${DECIDE_AFTER} times`);
  expect(asked.match(/To decide now/g)).toHaveLength(1);
  // It is the row of the list that is whole: the question names it and does not say it twice.
  expect(asked.match(/after a restart/g)).toHaveLength(1);
  // The question is no row of the list, and does not hide the list from the next count.
  show();
  expect(shownSince(told, held).get(first!)!.times).toBe(DECIDE_AFTER + 1);

  const after = (e: JournalEvent): string => page(known([...ideas, ...told, e]));
  for (const status of ['queued', 'waiting']) {
    const next = after(ev({ type: 'note', kind: 'memory.work.v1', data: { intention: ideas[0]!.id, work: { status, next: 'The next request to print.', attempts: 0, resumeAt: 0 } } }));
    expect(next).toContain(`To decide now: ${second},`);
  }
  // After a step it takes as many showings again.
  const step = ev({ type: 'note', kind: 'memory.work.v1', data: { intention: ideas[0]!.id, work: { status: 'queued', next: 'The next step.', attempts: 0, resumeAt: 0 } } });
  const alone = known([ideas[0]!, step]);
  const again: JournalEvent[] = [...told];
  const pages = Array.from({ length: DECIDE_AFTER + 1 }, () => { const p = offered(alone, NOW, shownSince(again, alone)); again.push(ev({ type: 'stimulus', source: 'clock', text: `Clock tick. ${p}` })); return p.includes('To decide now'); });
  expect(pages).toEqual([...Array.from({ length: DECIDE_AFTER }, () => false), true]);
  expect(after(ev({ type: 'note', kind: 'memory.intention.done.v1', data: { intention: ideas[0]!.id, how: 'Not worth it.', ended: 'dropped' } }))).toContain(`To decide now: ${second},`);
});

test('a line that is not decided does not keep the question from the others', () => {
  const held = known(Array.from({ length: 7 }, (_, i) => intention(`Idea number ${i}`, { origin: 'own' })));
  const asked = afterTicks(held, DECIDE_AFTER * 7).map((page) => /To decide now: (I\w+)/.exec(page)?.[1]).filter((mark) => mark !== undefined);
  expect(new Set(asked).size).toBe(7);
});

test('a question quoted by a line, a goal or anything else a tick says is not taken for the one it asked', () => {
  const plain = known([intention('First idea', { origin: 'own' }), intention('Second idea', { origin: 'own' })]);
  const [first, second] = plain.intentions.map((i) => i.mark);
  const quote = `Mend the words "To decide now: ${first}, which stands above"`;
  const held = { ...plain, intentions: plain.intentions.map((i) => (i.mark === second ? { ...i, text: quote } : i)) };
  const toward = `Your goals:\n- ${quote}\nTo decide now: ${first}, and so on.\n`;
  const told: JournalEvent[] = [];
  const asked: (string | undefined)[] = [];
  for (let i = 0; i < DECIDE_AFTER + 6; i++) {
    const page = offered(held, NOW, shownSince(told, held), `Quoted: To decide now: ${second}, too.\n`, toward);
    asked.push(/^To decide now: (I\w+), which stands above\. It/m.exec(page)?.[1]);
    told.push(ev({ type: 'stimulus', source: 'clock', text: `Clock tick. ${page}` }));
    // With no question of its own, a tick asked about nothing, whatever it quotes.
    if (i < DECIDE_AFTER) expect([...shownSince(told, held).values()].map((s) => s.asked)).toEqual([0, 0]);
  }
  expect(asked.slice(DECIDE_AFTER)).toEqual([first, second, first, second, first, second]);
});

test('what was taken on for someone is not given up without telling them; an idea of its own is', () => {
  const asked = (more: Record<string, unknown>): string => afterTicks(known([intention('Compare the two reports', more)]), DECIDE_AFTER)[DECIDE_AFTER]!;
  expect(asked({})).toContain('tell whom you took it on for');
  expect(asked({ origin: 'own' })).not.toContain('tell whom you took it on for');
  for (const more of [{}, { origin: 'own' }]) expect(asked(more)).toContain('ended: dropped');
});

test('what was shown is read from the latest ticks of the past, in their order', () => {
  const ideas = Array.from({ length: 7 }, (_, i) => intention(`Idea number ${i}`, { origin: 'own' }));
  const held = known(ideas);
  const told: JournalEvent[] = [];
  for (let i = 0; i < PASSED_TICKS + 1; i++) told.push(ev({ type: 'stimulus', source: 'clock', text: `Clock tick. ${offered(held, NOW, shownSince(told, held))}` }), ev({ type: 'assistant', text: 'Busy.', toolCalls: [] }));
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-shown-')), 'journal.jsonl');
  writeFileSync(journal, [...ideas, ...told].map((e) => `${JSON.stringify(e)}\n`).join(''));
  const read = shownLately(journalPast(journal), held);
  expect(read).toEqual(shownSince(told, held));
  expect(offered(held, NOW, read)).toMatch(/Idea number 5[^]*Idea number 6/);
});

test('an idea that leads to no goal is reached though newer ones that lead to a goal stand before it', () => {
  const goal = intention('A calm release', { origin: 'own' });
  const held = known([intention('Idea without a goal', { origin: 'own' }), ...Array.from({ length: 6 }, (_, i) => intention(`Idea ${i} towards it`, { origin: 'own', goal: goal.id }))]);
  const withGoals = { ...held, intentions: held.intentions.map((i, n) => (n === 0 ? i : { ...i, goal: 'A calm release' })) };
  const pages = afterTicks(withGoals, PASSED_TICKS);
  expect(pages[0]).not.toContain('Idea without a goal');
  expect(pages[PASSED_TICKS]).toContain('Idea without a goal');
});

test('a question answered with silence is not put again until something changes or a day is over', () => {
  const tick = ev({ type: 'stimulus', source: 'clock', text: 'Clock tick.' });
  const quiet = ev({ type: 'assistant', text: 'Nothing.', toolCalls: [] });
  const at = Date.parse(quiet.ts);
  expect(silentSince(1, tick, quiet, at + 60_000)).toBe(true);
  expect(silentSince(1, tick, quiet, Date.parse(tick.ts) + SAME_QUESTION_MS)).toBe(false);
  // Something was done, something else arrived, or the tick's turn failed and nothing answered it.
  expect(silentSince(0, tick, quiet, at)).toBe(false);
  expect(silentSince(1, ev({ type: 'stimulus', source: 'agent:zulip', text: 'hello' }), quiet, at)).toBe(false);
  expect(silentSince(1, tick, ev({ type: 'assistant', text: 'before', toolCalls: [] }, -600_000), at)).toBe(false);
  expect(silentSince(1, tick, null, at)).toBe(false);
});

test('a tick has nothing to offer only when nothing is ready, due for a look, to be asked or to be reported', () => {
  const at = clock + 1000;
  const work = (more: Record<string, unknown>) => ({ work: { next: 'x', attempts: 0, resumeAt: 0, ...more } });
  expect(nothingOffered(known([]), at)).toBe(true);
  expect(nothingOffered(known([]), at, 'Tell your owner.')).toBe(false);
  expect(nothingOffered(known([intention('Water the plants')]), at)).toBe(false);
  expect(nothingOffered(known([intention('Wait', work({ status: 'waiting', checkAt: at + 1000 }))]), at)).toBe(true);
  expect(nothingOffered(known([intention('Wait', work({ status: 'waiting', checkAt: at - 1 }))]), at)).toBe(false);
  expect(nothingOffered(known([intention('Later', work({ status: 'queued', resumeAt: at + 1000 }))]), at)).toBe(true);
  expect(nothingOffered(known([intention('Which colour?', { origin: 'ask' })]), at)).toBe(false);
});

const HALF = 30 * 60_000;
const tickOf = (after = HALF): JournalEvent => ev({ type: 'stimulus', source: 'clock', text: 'Clock tick.' }, after);
const quietOf = (after = 1000): JournalEvent => ev({ type: 'assistant', text: 'Nothing.', toolCalls: [] }, after);
const heldBack = (after = HALF): JournalEvent => ev({ type: 'note', kind: TICK_HELD_KIND, data: {} }, after);

test('a tick held back counts as the idle tick it would have been: the same count, pace and look ahead', () => {
  const lookedNow = (): JournalEvent => ev({ type: 'note', kind: REFLECTION_KIND, data: {} });
  const owner = (): JournalEvent[] => [ev({ type: 'stimulus', source: 'terminal', text: 'hello' }), quietOf()];
  const did = (): JournalEvent[] => [tickOf(), ev({ type: 'assistant', text: '', toolCalls: [{ id: 'c', type: 'function', function: { name: 'bash', arguments: '{}' } }] as never })];
  // Each life twice: with ticks held back, and with a tick answered with nothing in the place of each.
  const lives: ((held: () => JournalEvent[]) => JournalEvent[])[] = [
    (held) => [tickOf(), quietOf(), ...held(), ...held()],
    (held) => [lookedNow(), tickOf(), quietOf(), ...held()],
    // Something arrives between, and a real tick after it: what was held back before is not forgotten.
    (held) => [lookedNow(), tickOf(), quietOf(), ...held(), ...owner(), tickOf(), quietOf()],
    // Work done on a tick ends the run, whatever was held back before.
    (held) => [lookedNow(), tickOf(), quietOf(), ...held(), ...held(), ...did()],
    (held) => [lookedNow(), tickOf(), quietOf(), ...held(), ...did(), tickOf(), quietOf(), ...held()],
    // Six idle ones, a look, and one more.
    (held) => [tickOf(), quietOf(), ...held(), ...held(), ...held(), ...held(), ...held(), lookedNow(), tickOf(), quietOf()],
  ];
  for (const life of lives) {
    const held = life(() => [heldBack()]), real = life(() => [tickOf(), quietOf(1)]);
    expect(idleTicks(held)).toBe(idleTicks(real));
    expect(reflectionDue(held)).toBe(reflectionDue(real));
  }
  expect(lives.map((life) => reflectionDue(life(() => [heldBack()])))).toEqual([true, false, true, false, false, false]);
});

test('a tick that took an hour to answer brings no look by the time alone', async () => {
  const { deps, journal, seen } = setup([tickOf(), quietOf(61 * 60_000)], []);
  expect(await reflect({ ...deps, now: () => clock + 5 * HALF }, readEvents(journal))).toBe('nothing');
  expect(seen).toHaveLength(0);
});

test('the clock goes on from a tick held back', () => {
  const held = heldBack();
  expect(journalPast(setup([tickOf(), quietOf(), held], []).journal).stands()).toMatchObject({ idle: 2, clock: held.ts });
});

test.skipIf(!library)('the database counts a tick held back as the journal does, also when opened again', () => {
  const { journal } = setup([tickOf(), quietOf(), heldBack(), ev({ type: 'stimulus', source: 'terminal', text: 'hello' }), quietOf(), tickOf(), quietOf(), heldBack()], []);
  for (let round = 0; round < 2; round++) {
    const store = openStore(ray(), journal, undefined, projections());
    const past = storePast(journal, ray(), store, false);
    const { idle, clock: last } = past.stands();
    expect({ idle, clock: last }).toEqual((({ idle, clock }) => ({ idle, clock }))(journalPast(journal).stands()));
    expect(idle).toBe(4);
    store.persist();
  }
});

test('how long it has not looked at itself is a measure, which speaks once a day when enough was lived', () => {
  const m = (MEASURES as unknown as Measure[]).find((x) => x.id === 'unlooked')!;
  const memory = (outcome = 'done') => ev({ type: 'note', kind: EPISODE_KIND, data: { outcome } });
  const self = ev({ type: 'note', kind: SELF_KIND, data: { what: 'review', seen: {} } });
  const six = Array.from({ length: REFLECT_EVERY }, () => memory());
  const said = (notes: JournalEvent[], at: number): string => { const v = m.count({ at, notes: () => notes } as unknown as Source); return v === null ? 'none' : m.agent(v, { tools: [] }); };
  const looked = Date.parse(self.ts);
  expect(said([self, ...six], looked + DAY)).toContain('you formed 6 memories since you last looked at yourself');
  expect(said([self, ...six], looked + DAY / 2)).toBe('');
  expect(said([self, ...six.slice(1), memory('quiet')], looked + DAY)).toBe('');
  expect(said([self, ...six.slice(1), ev({ type: "note", kind: EPISODE_KIND, data: { outcome: "done", recovered: true } })], looked + DAY)).toBe("");
  expect(said([...six, self], looked + 2 * DAY)).toBe('');
  // One that never looked at itself has a day from its first memory.
  expect(said(six, looked)).toBe('');
  expect(said(six, Date.parse(six[0]!.ts) + DAY)).not.toBe('');
  expect(said([], looked)).toBe('none');
  // It was told before and is told again: that it stands is the news.
  expect(freshOf({ unlooked: 1 }, { unlooked: 1 })).toEqual(['unlooked']);
  expect(m.owner({ memories: 51, days: 3.8 } as never)).toBe('51 memories in 3.8 days since it last looked at itself');
});

test('mixed settlement sees both requests and the exact chat receipt even with a latest-stimulus tail', async () => {
  const terminal = ev({ type: 'stimulus', source: 'terminal', text: 'Which build is live?' });
  const chat = ev({ type: 'stimulus', source: 'owner:zulip', text: 'Zulip private 321\nWhat time is it?' });
  const call = { id: 'm', name: 'chat_reply', args: { message: 'zulip:321', content: 'Noon.', then: 'end' } };
  for (const pair of [[terminal, chat], [chat, terminal]]) {
    const s = setup([...pair,
      ev({ type: 'assistant', text: '', toolCalls: [call] }),
      ev({ type: 'tool.intent', callId: call.id, name: call.name, args: call.args }),
      ev({ type: 'tool.result', callId: call.id, ok: true, output: 'Reply sent as zulip:322.' }),
      ev({ type: 'assistant', text: '[teneral: no reply]', toolCalls: [] }),
    ], [answer('Nothing')]);
    await settle(s.deps, readEvents(s.journal).slice(1));
    const shown = JSON.stringify(s.seen[0]);
    for (const part of ['Which build is live?', 'What time is it?', call.args.message, 'Reply sent as zulip:322.']) expect(shown).toContain(part);
    expect(known(readEvents(s.journal)).intentions).toHaveLength(0);
  }
});

test('initiative distinguishes answered ticks from held ones without changing the idle run', () => {
  const events = [heldBack(), tickOf(), ev({ type: 'assistant', text: '', toolCalls: [{ id: 'c', name: 'bash', args: {} }] }), tickOf(), quietOf(), heldBack(), heldBack()];
  const m = initiative(events);
  expect(m.idle).toBe(3);
  expect(initiativeText(m, journalPast(setup(events, []).journal))).toContain('answered without tools: 1, held without asking the model: 2');
  expect(initiativeText(m, { count: () => 400, standingFrom: () => events.slice(-2) })).toContain('including any held');
});
