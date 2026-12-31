import { expect, test } from 'bun:test';
import type { JournalEvent } from '../../brain/journal';
import { Heart, afterTurn, heartCommand, restInOf, type HeartAsks, type HeartState } from '../../heart/coordinator';
import { appendEvent, readEvents, type EventBody } from '../../brain/journal';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { known } from '../../brain/known';
import { agendaFor } from './agenda-for';
import { owes } from '../../brain/memory';
import { standing } from '../../brain/owned';
import { journalPast } from '../../brain/past';
import { clockText, clockTick } from '../../body/sensors';
import { endedBatch } from '../../body/jobs';
import { together } from '../../body/gather';

/** A journal's last turn: from the last thing said to the agent. */
const lastTurn = (events: JournalEvent[]): JournalEvent[] => events.slice(events.findLastIndex((e) => e.type === 'stimulus'));

/** What a body gives its heart to ask, answered here from a journal read through. */
const asksOf = (journal: string): HeartAsks => {
  const past = journalPast(journal);
  return {
    owed: () => owes(standing(standing(readEvents(journal)))),
    owner: () => past.stands().owner,
    known: () => past.known(),
    pulse: (now) => ({ source: 'clock', text: `${clockText(new Date(now))} ${agendaFor(readEvents(journal), now)}` }),
  };
};

const setup = () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-heart-')), 'journal.jsonl');
  appendEvent(journal, 'g', { type: 'stimulus', source: 'birth', text: 'Hello.' });
  appendEvent(journal, 'g', { type: 'assistant', text: 'Here.', toolCalls: [] });
  return journal;
};

test('the heart command is one exact owner line, not an arbitrary message', () => {
  expect(heartCommand(' /heart ')).toBe(true);
  expect(heartCommand('/heart now')).toBe(false);
  expect(heartCommand('please /heart')).toBe(false);
});

test('a turn that did something is settled once; a tick, an interruption, a quiet reply and a turn that kept its own agenda are not', () => {
  const look = (...more: EventBody[]): boolean => {
    const journal = setup();
    const from = readEvents(journal).length;
    for (const e of more) appendEvent(journal, 'g', e);
    const state: HeartState = { look: false, pulse: false };
    afterTurn(state, readEvents(journal).slice(from));
    return state.look;
  };
  const asked: EventBody = { type: 'stimulus', source: 'terminal', text: 'do it' };
  const said = (text: string): EventBody => ({ type: 'assistant', text, toolCalls: [] });
  const tool = (name: string): EventBody => ({ type: 'tool.intent', callId: name, name, args: {} });
  // The owner asked: even a turn of words alone may hold a promise.
  expect(look(asked, said('I will.'))).toBe(true);
  expect(look({ type: 'stimulus', source: 'clock', text: 'tick' }, said('Did it.'))).toBe(false);
  expect(look({ type: 'stimulus', source: 'work', text: 'Resume' }, tool('bash'), said('Did it.'))).toBe(false);
  expect(look(asked, { type: 'turn.interrupted' })).toBe(false);
  // Someone else's message that was only answered leaves nothing; one that set work going does.
  expect(look({ type: 'stimulus', source: 'agent:zulip', text: 'hello' }, said('[teneral: no reply]'))).toBe(false);
  expect(look({ type: 'stimulus', source: 'agent:zulip', text: 'hello' }, said('Hello.'))).toBe(false);
  expect(look({ type: 'stimulus', source: 'agent:github', text: 'a commit' }, tool('bash'), said('Fetched it.'))).toBe(true);
  // A turn in a chat ends with nothing said here, its words having gone out by a tool: what it began is settled like any other's.
  expect(look({ type: 'stimulus', source: 'owner:zulip', text: 'and what about the model?' }, tool('bash'), tool('zulip_send'), said('[teneral: no reply]'))).toBe(true);
  expect(look({ type: 'stimulus', source: 'owner:zulip', text: 'thanks' }, said('[teneral: no reply]'))).toBe(false);
  expect(look({ type: 'stimulus', source: 'owner:zulip', text: 'record it' }, tool('work'), said('[teneral: no reply]'))).toBe(false);
  expect(look({ type: 'stimulus', source: 'agent:github', text: 'a commit' }, tool('bash'), said('[teneral: no reply]'))).toBe(false);
  expect(look(asked, tool('bash'), tool('work'), said('Recorded.'))).toBe(false);
  // Stopped by the limit of rounds, it is asked whatever it recorded.
  expect(look(asked, tool('work'), tool('bash'), said('[round limit reached; waiting for the next stimulus]'))).toBe(true);
  // A turn the agent ended itself, with a message sent with then: end, has said there is nothing left: it is not asked again.
  const ending = (name: string, then?: string): EventBody[] => [
    { type: 'assistant', text: '', toolCalls: [{ id: 'm', name, args: { content: 'Done.', ...(then === undefined ? {} : { then }) } }] },
    { type: 'tool.intent', callId: 'm', name, args: { content: 'Done.', ...(then === undefined ? {} : { then }) } },
  ];
  const ownerAsks: EventBody = { type: 'stimulus', source: 'owner:zulip', text: 'and what about the model?' };
  expect(look(ownerAsks, tool('bash'), ...ending('chat_reply', 'end'), said('[teneral: no reply]'))).toBe(false);
  expect(look(ownerAsks, tool('bash'), ...ending('chat_send', 'end'), said('[teneral: no reply]'))).toBe(false);
  // Without then: end, or when the turn went on after it to a reply of its own, it is settled as before.
  expect(look(ownerAsks, tool('bash'), ...ending('chat_reply'), said('[teneral: no reply]'))).toBe(true);
  expect(look(ownerAsks, ...ending('chat_reply', 'end'), tool('bash'), said('I also started the rebuild.'))).toBe(true);
});

test('a scheduled work turn preserves an already requested look without starting another', () => {
  const state: HeartState = { look: true, pulse: false };
  const events = setup();
  appendEvent(events, 'g', { type: 'stimulus', source: 'work', text: 'Resume a waiting commitment.' });
  appendEvent(events, 'g', { type: 'assistant', text: 'Checked the dependency.', toolCalls: [] });
  afterTurn(state, lastTurn(readEvents(events)));
  expect(state.look).toBe(true);
  const fresh: HeartState = { look: false, pulse: false };
  afterTurn(fresh, lastTurn(readEvents(events)));
  expect(fresh.look).toBe(false);
});

const deps = (journal: string, more: Partial<ConstructorParameters<typeof Heart>[0]> = {}) => ({
  born: () => true, asks: asksOf(journal), emit: (s: { source: string; text: string }) => { appendEvent(journal, 'g', { type: 'stimulus', source: s.source, text: s.text }); },
  settle: async () => {}, remember: async () => false, onError: () => {}, ...more,
});

test('an owner pulse is coalesced and does not call the model by itself', async () => {
  const journal = setup();
  const pulses: string[] = [];
  let remembered = 0;
  const heart = new Heart(deps(journal, { emit: s => { pulses.push(s.text); }, settle: async () => { throw new Error('not requested'); }, remember: async () => { remembered++; return false; } }));
  heart.requestPulse(); heart.requestPulse();
  expect(await heart.next()).toBe('pulse');
  expect(pulses).toHaveLength(1);
  expect(await heart.next()).toBe('wait');
  expect(remembered).toBe(1);
});

test('settling a turn makes up no tick: a step it queued is told when its time comes', async () => {
  const journal = setup();
  appendEvent(journal, 'g', { type: 'stimulus', source: 'terminal', text: 'finish' });
  appendEvent(journal, 'g', { type: 'assistant', text: 'Half of it is done.', toolCalls: [] });
  let settled = 0;
  const heart = new Heart(deps(journal, { restMs: 600_000, settle: async () => {
    settled++;
    appendEvent(journal, 'g', { type: 'note', kind: 'memory.intention.v1', data: { text: 'Finish the other half.', work: { status: 'queued', next: 'Run the second step.', attempts: 0, resumeAt: 0 } } });
  } }));
  heart.completed(lastTurn(readEvents(journal)));
  expect(await heart.next()).toBe('reflect');
  expect(settled).toBe(1);
  expect(known(readEvents(journal)).intentions[0]!.work?.status).toBe('queued');
  // Once, and then it waits: no clock stimulus was written, and nothing of rest runs while the owner is near.
  expect(await heart.next()).toBe('wait');
  expect(readEvents(journal).some(e => e.type === 'stimulus' && e.source === 'clock')).toBe(false);
});

test('nothing of its own runs while the owner is in conversation; at rest it remembers', async () => {
  const journal = setup();
  appendEvent(journal, 'g', { type: 'stimulus', source: 'terminal', text: 'a question' });
  appendEvent(journal, 'g', { type: 'assistant', text: 'An answer.', toolCalls: [] });
  const said = Date.parse(readEvents(journal).findLast(e => e.type === 'stimulus')!.ts);
  let remembered = 0, now = said + 60_000, backlog = 0;
  const heart = new Heart(deps(journal, { restMs: 600_000, now: () => now, backlog: () => backlog, remember: async () => { remembered++; return remembered === 1; } }));
  expect(heart.restIn()).toBe(540_000);
  expect(await heart.next()).toBe('wait');
  expect(remembered).toBe(0);
  // Other people's messages do not put rest off, and the agent's own turns do not either.
  appendEvent(journal, 'g', { type: 'stimulus', source: 'agent:zulip', text: 'chatter' });
  appendEvent(journal, 'g', { type: 'assistant', text: '[teneral: no reply]', toolCalls: [] });
  expect(restInOf(asksOf(journal).owner(), said + 600_000, 600_000)).toBe(0);
  // A long conversation must not leave memory behind: a backlog is worked off without rest.
  backlog = 4;
  expect(await heart.next()).toBe('remember');
  backlog = 0;
  expect(await heart.next()).toBe('wait');
  now = said + 600_001;
  expect(heart.restIn()).toBe(0);
  expect(await heart.next()).toBe('wait');
  expect(remembered).toBe(2);
});

test('a look ahead at rest that sets down something to begin is offered at once, not at the next tick', async () => {
  const journal = setup();
  const heart = new Heart(deps(journal, { restMs: 0, remember: async () => {
    appendEvent(journal, 'g', { type: 'note', kind: 'memory.intention.v1', data: { text: 'Do the next safe step.', origin: 'own', episode: 'fixture' } });
    return true;
  } }));
  expect(await heart.next()).toBe('remember');
  const pulse = readEvents(journal).findLast(e => e.type === 'stimulus');
  expect(pulse?.type === 'stimulus' && pulse.source === 'clock' && pulse.text.includes('Do the next safe step.')).toBe(true);
  expect(await heart.next()).toBe('turn');
});

test('a fresh individual waits for its first dialogue instead of starting idle work', async () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-birth-heart-')), 'journal.jsonl');
  let reflected = 0;
  const heart = new Heart({ asks: asksOf(journal), born: () => false, emit: () => { throw new Error('no agenda before birth'); }, settle: async () => { reflected++; }, remember: async () => { throw new Error('no memory work before birth'); }, onError: () => {} });
  appendEvent(journal, 'g', { type: 'stimulus', source: 'birth', text: 'Hello.' });
  heart.completed(lastTurn(readEvents(journal)));
  expect(await heart.next()).toBe('turn');
  appendEvent(journal, 'g', { type: 'assistant', text: 'Hello. What may I call you?', toolCalls: [] });
  expect(await heart.next()).toBe('wait');
  expect(reflected).toBe(0);
});

test('what the agent waits for is told when it has come: after the turn is settled, before rest, in conversation as at rest, and once', async () => {
  const journal = setup();
  // The owner has just spoken: not at rest.
  appendEvent(journal, 'g', { type: 'stimulus', source: 'terminal', text: 'run the tests' });
  appendEvent(journal, 'g', { type: 'assistant', text: 'They are running.', toolCalls: [] });
  const order: string[] = [];
  let come: { source: string; text: string } | null = null;
  const heart = new Heart(deps(journal, {
    restMs: 600_000,
    settle: async () => { order.push('settle'); },
    remember: async () => { order.push('remember'); return false; },
    arrived: () => { order.push('ask'); const s = come; come = null; return s; },
  }));
  heart.completed(lastTurn(readEvents(journal)));
  expect(await heart.next()).toBe('reflect');
  // Nothing has come, and it is not rest: it waits, having asked.
  expect(await heart.next()).toBe('wait');
  expect(order).toEqual(['settle', 'ask']);
  come = { source: 'work', text: 'The background job suite that you left running has ended.' };
  expect(await heart.next()).toBe('wake');
  expect(readEvents(journal).at(-1)).toMatchObject({ type: 'stimulus', source: 'work', text: 'The background job suite that you left running has ended.' });
  // The turn it owes now comes first; nothing is asked or remembered over it.
  expect(await heart.next()).toBe('turn');
  expect(order).toEqual(['settle', 'ask', 'ask']);
});

test('failure to look for arriving work is reported even before soul files exist', async () => {
  const journal = setup();
  const unborn = new Heart(deps(journal, { born: () => false, arrived: () => { throw new Error('not before birth'); } }));
  expect(await unborn.next()).toBe('wait');
  const errors: unknown[] = [];
  const heart = new Heart(deps(journal, { restMs: 600_000, arrived: () => { throw new Error('unreadable'); }, onError: (e) => errors.push(e) }));
  appendEvent(journal, 'g', { type: 'stimulus', source: 'terminal', text: 'hello' });
  appendEvent(journal, 'g', { type: 'assistant', text: 'Hello.', toolCalls: [] });
  expect(await heart.next()).toBe('wait');
  expect(errors).toHaveLength(1);
});

test('the body sleeps until rest or until what it waits for may have come, whichever is sooner, and never spins on a time already past', () => {
  const journal = setup();
  let now = Date.parse('2026-11-20T12:00:00Z');
  let look: number | undefined;
  const heart = new Heart(deps(journal, { restMs: 600_000, now: () => now, nextLook: () => look }));
  // At rest with nothing awaited: until something arrives.
  expect(heart.waitFor()).toBeUndefined();
  // A look ahead that is due by the day alone wakes it by itself; one that is overdue and not yet done is asked for again in a while, not at once.
  const daily = new Heart(deps(journal, { restMs: 600_000, now: () => now, nextRest: () => 3_600_000 }));
  expect(daily.waitFor()).toBe(3_601_000);
  expect(new Heart(deps(journal, { restMs: 600_000, now: () => now, nextRest: () => -5 })).waitFor()).toBe(60_000);
  look = 2000;
  expect(heart.waitFor()).toBe(2000);
  look = -5000;
  expect(heart.waitFor()).toBe(1000);
  // The owner spoke a minute ago: rest is nine minutes off, and a look in three is sooner.
  appendEvent(journal, 'g', { type: 'stimulus', source: 'terminal', text: 'hello' });
  appendEvent(journal, 'g', { type: 'assistant', text: 'Hello.', toolCalls: [] });
  now = Date.parse(readEvents(journal).at(-2)!.ts) + 60_000;
  look = 180_000;
  expect(heart.waitFor()).toBe(180_000);
  look = undefined;
  expect(heart.waitFor()).toBe(540_000 + 1000);
});

test('a tick of the clock is the heart\'s to give: at rest, when one is due, before the work of memory; never in conversation', async () => {
  const journal = setup();
  let now = Date.parse(readEvents(journal).at(-1)!.ts) + 1000;
  const order: string[] = [];
  let due = false;
  const heart = new Heart(deps(journal, {
    restMs: 600_000, now: () => now,
    remember: async () => { order.push('remember'); return false; },
    tick: () => { order.push('tick?'); return due ? { source: 'clock', text: 'Clock tick. Your agenda: one thing.' } : null; },
  }));
  // At rest (the owner never spoke after birth), none due: memory's turn.
  expect(await heart.next()).toBe('wait');
  expect(order).toEqual(['tick?', 'remember']);
  due = true;
  expect(await heart.next()).toBe('pulse');
  expect(readEvents(journal).at(-1)).toMatchObject({ type: 'stimulus', source: 'clock' });
  expect(order).toEqual(['tick?', 'remember', 'tick?']);
  // The owner is in conversation: nothing of the agent's own is asked for.
  appendEvent(journal, 'g', { type: 'assistant', text: '[teneral: no reply]', toolCalls: [] });
  appendEvent(journal, 'g', { type: 'stimulus', source: 'terminal', text: 'hello' });
  appendEvent(journal, 'g', { type: 'assistant', text: 'Hello.', toolCalls: [] });
  now = Date.parse(readEvents(journal).at(-1)!.ts) + 1000;
  expect(await heart.next()).toBe('wait');
  expect(order).toEqual(['tick?', 'remember', 'tick?']);
});

test('the sleep reaches to the next tick, and a tick that is overdue and not given is asked for again in a while, not at once', () => {
  const journal = setup();
  let tick: number | undefined = 90_000;
  const heart = new Heart(deps(journal, { nextTick: () => tick, nextLook: () => 300_000 }));
  expect(heart.waitFor()).toBe(90_000);
  tick = -4000;
  expect(heart.waitFor()).toBe(60_000);
  tick = undefined;
  expect(heart.waitFor()).toBe(300_000);
});

test('while the heart does its own work it goes on looking: what the agent waits for and comes meanwhile is told then, not after', async () => {
  const journal = setup();
  const order: string[] = [];
  let asks = 0;
  const heart = new Heart(deps(journal, {
    restMs: 0, lookFloorMs: 5, nextLook: () => 10,
    arrived: () => { asks += 1; return asks === 3 ? { source: 'work', text: 'The background job suite that you left running has ended.' } : null; },
    emit: (s) => { order.push('told'); appendEvent(journal, 'g', { type: 'stimulus', source: s.source, text: s.text }); },
    // A memory being formed: a request that takes a while.
    remember: async () => { order.push('remembering'); await Bun.sleep(120); order.push('remembered'); return true; },
  }));
  // The first ask is the beat's own, before the work begins; the others come while it runs.
  expect(await heart.next()).toBe('remember');
  expect(order).toEqual(['remembering', 'told', 'remembered']);
  // Once one has come nothing more is looked for in that piece of work, and none after it is over.
  const asked = asks;
  expect(asked).toBe(3);
  await Bun.sleep(40);
  expect(asks).toBe(asked);
  expect(await heart.next()).toBe('turn');
});


test('an abandoned introduction resumes on a due clock at rest, respecting its eligibility check', async () => {
  const journal = setup();
  let now = Date.now();
  let allowed = true;
  appendEvent(journal, 'g', { type: 'stimulus', source: 'terminal', text: 'Hello' });
  appendEvent(journal, 'g', { type: 'assistant', text: 'Hello, I can choose a name.', toolCalls: [] });
  const heart = new Heart(deps(journal, {
    born: () => false, now: () => now, restMs: 600_000,
    tick: () => allowed ? { source: 'clock', text: 'Finish your introduction and begin.' } : null,
  }));
  expect(await heart.next()).toBe('wait');
  now += 600_001;
  allowed = false; // e.g. budget exhausted or the owner interrupted
  expect(await heart.next()).toBe('wait');
  allowed = true;
  expect(await heart.next()).toBe('pulse');
  expect(await heart.next()).toBe('turn');
  expect(readEvents(journal).at(-1)).toMatchObject({ type: 'stimulus', source: 'clock' });
});


test('work begun for the owner continues before the introduction is complete', async () => {
  const journal = setup();
  appendEvent(journal, 'g', { type: 'stimulus', source: 'terminal', text: 'Start the build.' });
  appendEvent(journal, 'g', { type: 'tool.intent', callId: 'b', name: 'bash', args: {} });
  appendEvent(journal, 'g', { type: 'assistant', text: 'The build is running.', toolCalls: [] });
  let settled = 0;
  const heart = new Heart(deps(journal, {
    born: () => false, restMs: 600_000, settle: async () => { settled++; },
    arrived: () => ({ source: 'work', text: 'The build finished.' }),
  }));
  heart.completed(lastTurn(readEvents(journal)));
  // The meeting's turns are not settled before the soul is written, and what the agent waits for still arrives.
  expect(await heart.next()).toBe('wake');
  expect(settled).toBe(0);
  expect(await heart.next()).toBe('turn');
});

test('a gathered failure wakes the heart with its status and output even alongside a successful ending', async () => {
  const journal = setup();
  const log = `${journal}.log`, exit = `${journal}.exit`;
  writeFileSync(log, 'missing manifest');
  writeFileSync(exit, '7');
  const failed = endedBatch([{ name: 'build', command: 'make', log, exit }]);
  const heart = new Heart(deps(journal, {
    arrived: () => together([{ source: 'work', text: failed }, { source: 'work', text: 'Review passed.' }]),
  }));
  expect(await heart.next()).toBe('wake');
  const wake = readEvents(journal).at(-1);
  expect(wake).toMatchObject({ type: 'stimulus', source: 'work', text: `${failed}\n\nReview passed.` });
  expect(failed).toContain('It failed: it exited with status 7.');
  expect(failed).toContain('missing manifest');
  expect(await heart.next()).toBe('turn');
});

test('a due clock tick with an actionable agenda reaches the journal and owes a turn', async () => {
  const journal = setup();
  const now = Date.parse(readEvents(journal).at(-1)!.ts) + 1000;
  const agenda = 'Due now: inspect the failed build and report the missing manifest.';
  const heart = new Heart(deps(journal, {
    now: () => now, tick: () => clockTick(now, now, () => true, () => agenda),
  }));
  expect(await heart.next()).toBe('pulse');
  expect(readEvents(journal).at(-1)).toMatchObject({ type: 'stimulus', source: 'clock', text: `${clockText(new Date(now))} ${agenda}` });
  expect(await heart.next()).toBe('turn');
});

test('a chat close or agenda call cannot settle a separate terminal request in the same turn', () => {
  const terminal: EventBody = { type: 'stimulus', source: 'terminal', text: 'Which build?' };
  const chat: EventBody = { type: 'stimulus', source: 'owner:zulip', text: 'Zulip private 1\nWhat time?' };
  const task = { id: 'w', name: 'work', args: { task: 'Check the build', status: 'queued', next: 'Read the version' } };
  const work: EventBody[] = [
    { type: 'assistant', text: '', toolCalls: [task] },
    { type: 'tool.intent', name: task.name, callId: task.id, args: task.args },
    { type: 'tool.result', callId: task.id, ok: true, output: 'Work queued.' },
  ];
  const args = { message: 'zulip:1', content: 'Noon.', then: 'end' };
  const close: EventBody[] = [
    { type: 'assistant', text: '', toolCalls: [{ id: 'm', name: 'chat_reply', args }] },
    { type: 'tool.intent', name: 'chat_reply', callId: 'm', args },
    { type: 'tool.result', callId: 'm', ok: true, output: 'Reply sent as zulip:2.' },
    { type: 'assistant', text: '[teneral: no reply]', toolCalls: [] },
  ];
  function looks(...events: EventBody[]) {
    const journal = setup();
    for (const e of events) appendEvent(journal, 'g', e);
    const state = { look: false, pulse: false };
    afterTurn(state, readEvents(journal).slice(-events.length));
    return state.look;
  }
  expect(looks(chat, ...close)).toBe(false);
  expect(looks(terminal, { type: 'stimulus', source: 'owner:pairing', text: 'paired' }, ...work, { type: 'assistant', text: 'Recorded.', toolCalls: [] })).toBe(false);
  expect(looks(terminal, chat, ...close)).toBe(true);
  expect(looks(chat, terminal, ...work, ...close)).toBe(true);
  expect(looks(terminal, chat, ...work, { type: 'assistant', text: 'Build 3.', toolCalls: [] })).toBe(true);
  expect(looks(terminal, chat, ...close, { type: 'turn.interrupted' })).toBe(false);
});
