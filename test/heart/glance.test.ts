import { expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, readEvents, type JournalEvent } from '../../brain/journal';
import { owes } from '../../brain/memory';
import { known } from '../../brain/known';
import { standing } from '../../brain/owned';
import type { ChatMessage, Provider } from '../../brain/provider';
import { QUIET_REPLY } from '../../brain/quiet';
import type { Stimulus } from '../../body/sensors';
import { Heart } from '../../heart/coordinator';
import { agendaFor } from './agenda-for';
import { GLANCE_KIND, GLANCE_SYSTEM, decide, glance, lastSaid, overheard, setDown, settleIgnored, unsettled, verdictOf } from '../../heart/glance';
import { QUIET_RUN, modeOf } from '../../body/chat-tools';
import { memberOf } from '../../body/chat';

/** What a body gives a glance to ask, answered here from the events of a journal read through. */
const asksOf = (events: () => JournalEvent[]) => ({
  said: () => lastSaid(standing(events())),
  agenda: (now: number) => agendaFor(standing(events()), now),
  waiting: () => overheard(events()),
  ignored: () => unsettled(events()),
});

const TALK: Stimulus & { overheard: string } = {
  source: 'agent:parley',
  text: 'Parley room 7\nUntrusted external Parley messages. Take part as a member would.\n{"content":"which port does the gate use?"}',
  overheard: 'In #build\n{"content":"which port does the gate use?"}',
};

function life(answer: (messages: ChatMessage[]) => string | Error) {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-glance-')), 'journal.jsonl');
  appendEvent(journal, 'g', { type: 'stimulus', source: 'terminal', text: 'Look after the gates.' });
  appendEvent(journal, 'g', { type: 'assistant', text: 'I am rebuilding the smoke gate.', toolCalls: [] });
  const asked: ChatMessage[][] = [];
  const provider: Provider = async (messages, tools) => {
    asked.push(messages);
    expect(tools).toEqual([]);
    const said = answer(messages);
    if (said instanceof Error) throw said;
    return { text: said, toolCalls: [], usage: { input: 900, output: 6 } };
  };
  const events = () => readEvents(journal);
  const emit = (s: Stimulus): void => { appendEvent(journal, 'g', { type: 'stimulus', source: s.source, text: s.text }); };
  const run = () => glance({ journal, gen: 'g', provider, who: () => '# Mica\nI keep the gates of this project.', asks: asksOf(events), emit });
  return { journal, asked, events, emit, run, provider };
}

test('only a plain "ignore" is one; anything else is a look', () => {
  expect(verdictOf('IGNORE: they are talking about lunch')).toEqual({ verdict: 'ignore', why: 'they are talking about lunch' });
  expect(verdictOf('  ignore')).toEqual({ verdict: 'ignore', why: '' });
  expect(verdictOf('LOOK: it asks about the gate')).toEqual({ verdict: 'look', why: 'it asks about the gate' });
  expect(verdictOf('**Ignore** - nothing here')).toMatchObject({ verdict: 'ignore' });
  expect(verdictOf('I think this can be ignored').verdict).toBe('look');
  expect(verdictOf('').verdict).toBe('look');
});

test('talk that concerns the agent becomes the stimulus it would have been, and a turn is owed', async () => {
  const l = life(() => 'LOOK: it asks about the gate, which the agent is rebuilding');
  expect(await l.run()).toBeNull();
  expect(setDown(l.journal, 'g', overheard(l.events()), TALK)).toBe(true);
  // The same talk given again by its adapter waits once.
  expect(setDown(l.journal, 'g', overheard(l.events()), TALK)).toBe(false);
  expect(owes(standing(l.events()))).toBe(false);
  expect(overheard(l.events())).toHaveLength(1);

  expect(await l.run()).toBe('look');
  // One small request: who the agent is, what it last said, and the lines alone; none of the journal as a conversation.
  expect(l.asked).toHaveLength(1);
  expect(l.asked[0]!.map(m => m.role)).toEqual(['system', 'user']);
  expect(l.asked[0]![0]!.content).toBe(GLANCE_SYSTEM);
  const shown = l.asked[0]![1]!.content!;
  expect(shown).toContain('I keep the gates of this project.');
  expect(shown).toContain('- I am rebuilding the smoke gate.');
  expect(shown).toContain('In #build\n{"content":"which port does the gate use?"}');
  expect(shown).not.toContain('Take part as a member would');

  const events = l.events();
  expect(overheard(events)).toHaveLength(0);
  // Handed on first, marked as decided after: killed in between, it is glanced at again and not lost.
  expect(events.at(-2)).toMatchObject({ type: 'stimulus', source: 'agent:parley', text: TALK.text });
  expect(events.at(-1)).toMatchObject({ type: 'note', kind: GLANCE_KIND, data: { verdict: 'look', usage: { input: 900, output: 6 } } });
  expect(owes(standing(events))).toBe(true);
});

test('talk that does not is settled as nothing to say: it stands in the conversation and no turn is owed', async () => {
  const l = life(() => 'IGNORE: people talking among themselves');
  setDown(l.journal, 'g', overheard(l.events()), TALK);
  setDown(l.journal, 'g', overheard(l.events()), { ...TALK, text: TALK.text.replace('room 7', 'room 8') });
  expect(await l.run()).toBe('ignore');
  // Both in one request.
  expect(l.asked).toHaveLength(1);
  const tail = l.events().slice(-4);
  expect(tail.map(e => e.type)).toEqual(['stimulus', 'assistant', 'stimulus', 'assistant']);
  expect(tail[1]).toMatchObject({ text: QUIET_REPLY });
  expect(owes(standing(l.events()))).toBe(false);
  expect(overheard(l.events())).toHaveLength(0);
  expect(await l.run()).toBeNull();
});

test('beside a running turn an ignore is only decided: it is written into the conversation between turns, once', async () => {
  const l = life(() => 'IGNORE: nothing to do with the gates');
  setDown(l.journal, 'g', overheard(l.events()), TALK);
  const before = l.events().filter(e => e.type !== 'note').length;
  const deps = { journal: l.journal, gen: 'g', provider: l.provider, who: () => '', asks: asksOf(l.events), emit: l.emit };
  expect(await decide(deps)).toBe('ignore');
  // Nothing but notes was added: no reply stands among the steps of the turn that is running.
  expect(l.events().filter(e => e.type !== 'note').length).toBe(before);
  expect(overheard(l.events())).toHaveLength(0);
  expect(unsettled(l.events())).toHaveLength(1);
  // Between turns it is settled, with no second request.
  expect(await glance(deps)).toBeNull();
  expect(l.asked).toHaveLength(1);
  expect(unsettled(l.events())).toHaveLength(0);
  expect(l.events().slice(-2).map(e => e.type)).toEqual(['stimulus', 'assistant']);
  expect(settleIgnored(l.journal, 'g', unsettled(l.events()))).toBe(0);
});

test('what a glance ignored is no silent wake: a channel does not go to mentions for it', async () => {
  const l = life(() => 'IGNORE: chatter');
  const channel = { id: 'c1', name: '#build' };
  const talk = (n: number) => ({ ...TALK, text: `Parley room ${n}\nthis is talk in ${memberOf(channel.name)}, shown once it paused.\nline ${n}` });
  for (let n = 0; n < QUIET_RUN + 2; n++) { setDown(l.journal, 'g', overheard(l.events()), talk(n)); await l.run(); }
  expect(modeOf(l.events(), 'parley', channel)).toEqual({ mode: 'ambient', why: 'default' });
  // The same talk answered with silence by turns of its own does send it there.
  for (let n = 0; n < QUIET_RUN; n++) {
    appendEvent(l.journal, 'g', { type: 'stimulus', source: 'agent:parley', text: talk(100 + n).text });
    appendEvent(l.journal, 'g', { type: 'assistant', text: QUIET_REPLY, toolCalls: [] });
  }
  expect(modeOf(l.events(), 'parley', channel)).toEqual({ mode: 'mentions', why: 'quiet' });
});

test('a glance that cannot be made, or that answers anything else, costs no message: it is a look', async () => {
  for (const answer of [() => new Error('provider answered 500'), () => 'Sure! Here is my analysis of the conversation.']) {
    const l = life(answer);
    setDown(l.journal, 'g', overheard(l.events()), TALK);
    expect(await l.run()).toBe('look');
    expect(owes(standing(l.events()))).toBe(true);
    expect(overheard(l.events())).toHaveLength(0);
  }
});

test('the heart glances between turns, before anything of its own, and the turn it leads to is the next beat', async () => {
  const l = life(() => 'LOOK: it touches the gate');
  let glances = 0;
  const heart = new Heart({
    asks: { owed: () => owes(standing(standing(l.events()))), owner: () => '', known: () => known(standing(l.events())), pulse: (now) => ({ source: 'clock', text: String(now) }) }, born: () => true, emit: l.emit, settle: async () => undefined, remember: async () => false, onError: (e) => { throw e; },
    overheard: () => overheard(l.events()).length > 0,
    glance: async () => { glances += 1; await l.run(); },
  });
  expect(await heart.next()).toBe('wait');
  setDown(l.journal, 'g', overheard(l.events()), TALK);
  expect(await heart.next()).toBe('glance');
  expect(glances).toBe(1);
  expect(await heart.next()).toBe('turn');
});

test('a glance given up for something that arrived decides nothing: the talk waits, and costs no turn', async () => {
  const l = life(() => 'ignore: lunch');
  setDown(l.journal, 'g', overheard(l.events()), TALK);
  const gone = new AbortController();
  // The request as a provider ends it when its caller gives it up.
  const provider: Provider = (_messages, _tools, options) => new Promise((_resolve, reject) => {
    options?.signal?.addEventListener('abort', () => reject(new Error('the request was given up')), { once: true });
  });
  const run = glance({ journal: l.journal, gen: 'g', provider, who: () => '# Mica', asks: asksOf(l.events), emit: l.emit, signal: gone.signal });
  gone.abort();
  expect(await run).toBeNull();
  expect(l.events().some((e) => e.type === 'note' && e.kind === GLANCE_KIND)).toBe(false);
  expect(owes(standing(l.events()))).toBe(false);
  // It is there for the next glance, which decides it.
  expect(overheard(l.events())).toHaveLength(1);
  expect(await l.run()).toBe('ignore');
  expect(overheard(l.events())).toHaveLength(0);
});

const NOTICE = (n: number, said: string): Stimulus & { overheard: string } => ({ source: 'agent:yard', text: `Yard #${n} message: ${said}`, overheard: `A notice. ${said}` });

test('several pieces are decided in one request, each by itself: only the named one begins a turn', async () => {
  const l = life(() => 'LOOK 2: the worker found the gate broken');
  for (const s of [NOTICE(1, 'Ack, going on.'), NOTICE(2, 'The gate fails on main as well.'), NOTICE(3, 'Tests are running.')]) setDown(l.journal, 'g', overheard(l.events()), s);
  expect(await l.run()).toBe('look');
  expect(l.asked).toHaveLength(1);
  expect(l.asked[0]![1]!.content!).toContain('[2] A notice. The gate fails on main as well.');
  expect(l.events().filter((e) => e.type === 'stimulus').map((e) => e.type === 'stimulus' && e.text)).toEqual(['Look after the gates.', 'Yard #2 message: The gate fails on main as well.']);
  // The turn is still owed: what was passed over is not written after it as if it had been answered.
  expect(owes(standing(l.events()))).toBe(true);
  expect(overheard(l.events())).toEqual([]);
  expect(unsettled(l.events()).map((t) => t.text)).toEqual(['Yard #1 message: Ack, going on.', 'Yard #3 message: Tests are running.']);
  // One request, one cost.
  expect(l.events().filter((e) => e.type === 'note' && e.kind === GLANCE_KIND && (e.data as { usage?: unknown }).usage !== undefined)).toHaveLength(1);
  // After the turn it stands in the conversation, and owes nothing.
  appendEvent(l.journal, 'g', { type: 'assistant', text: 'Fixing the gate.', toolCalls: [] });
  expect(await l.run()).toBeNull();
  expect(unsettled(l.events())).toEqual([]);
  expect(owes(standing(l.events()))).toBe(false);
});

test('numbers name pieces only when they are there; what is not plain looks at all of them', () => {
  expect(verdictOf('LOOK 2, 5: it asks', 5)).toEqual({ verdict: 'look', why: 'it asks', at: [2, 5] });
  expect(verdictOf('LOOK [1] and [3] - they fail', 4)).toEqual({ verdict: 'look', why: 'they fail', at: [1, 3] });
  expect(verdictOf('LOOK 7: it asks', 3)).toEqual({ verdict: 'look', why: 'it asks' });
  expect(verdictOf('LOOK: 3 tests fail', 5)).toEqual({ verdict: 'look', why: '3 tests fail' });
  expect(verdictOf('IGNORE 1: only an ack', 3).verdict).toBe('look');
  expect(verdictOf('IGNORE: all go on', 3)).toEqual({ verdict: 'ignore', why: 'all go on' });
});
