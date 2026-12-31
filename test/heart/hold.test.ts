import { expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, readEvents } from '../../brain/journal';
import { journalPast } from '../../brain/past';
import { HOLDING_ON, costStart, costStep } from '../../brain/costs-table';
import type { ChatMessage, Provider } from '../../brain/provider';
import { AWAY_MS, CAPPED_MS, FAILED_MS, HELD_KIND, HELD_MAX, KNOWN_MAX, LOOK_THROUGH_MS, OTHERS_MAX, PROMISES_MAX, PROMISES_OTHERS_MAX, PROMISE_FLOOR_MS, PUSHES_A_DAY, PUSH_FLOOR_MS, PUSH_MAX_MS, STILL_MS, TALK_MS, THINK_FLOOR_MS, UNHEARD_MAX, dueIn, holding, pushFrom, think, thinkAt, thoughtsOf, type Held } from '../../heart/hold';
import { Heart } from '../../heart/coordinator';

const NEW = 'TROUBLE new\nBADLY: The night report comes out short.\nDIFFERENT: Maria can rely on the report every morning.\nPEOPLE:\n- Maria | has it | nothing yet\n- Lena | brought it | asked for a look\nKNOWN:\n- said: Maria thinks the network drops\nUNTRIED:\n- run it while something writes\nOVER: no\nPUSH: Run the report while a second process writes orders, and compare the totals.';
const on = (push: string, over = 'no', n: string | number = 1): string => `TROUBLE ${n}\nKNOWN:\n- tried: ran it once\nUNTRIED:\n- one transaction\nOVER: ${over}\nPUSH: ${push}`;

function life(answers: (string | Error)[]) {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-hold-')), 'journal.jsonl');
  const asked: ChatMessage[][] = [];
  const provider: Provider = async (messages, tools) => {
    expect(tools).toEqual([]);
    asked.push(messages);
    const said = answers.shift() ?? 'NONE';
    if (said instanceof Error) throw said;
    return { text: said, toolCalls: [], usage: { input: 700, output: 90 } };
  };
  let ahead = 0;
  const l = {
    journal, asked,
    hears: (source: string, text: string) => appendEvent(journal, 'g', { type: 'stimulus', source, text }),
    /** A turn that called a tool and then said nothing more. */
    does: (name = 'bash', args: Record<string, unknown> = {}, output = 'ok') => {
      const callId = `c${Math.random()}`;
      appendEvent(journal, 'g', { type: 'assistant', text: '', toolCalls: [{ id: callId, name, args }] });
      appendEvent(journal, 'g', { type: 'tool.intent', callId, name, args });
      appendEvent(journal, 'g', { type: 'tool.result', callId, ok: true, output });
      appendEvent(journal, 'g', { type: 'assistant', text: '[teneral: no reply]', toolCalls: [] });
    },
    // A past made anew each time: nothing is kept between two thoughts but the journal, as after a restart.
    past: () => journalPast(journal),
    later: (ms: number) => { ahead += ms; },
    now: () => Date.now() + ahead,
    /** Thinks when a thought is due and a step may be given: a little after the floor, the owner's last word and the pace of the steps there were. */
    thinks: () => { ahead = Math.max(ahead + THINK_FLOOR_MS, TALK_MS, ...holding(journalPast(journal)).map((h) => pushFrom(h) - Date.now())) + 1000; return l.thinksNow(); },
    thinksNow: () => { return think({ journal, gen: 'g', provider, who: () => '# Rook', past: journalPast(journal), now: l.now }); },
    held: (): Held[] => holding(journalPast(journal)),
  };
  return l;
}
const brought = (l: ReturnType<typeof life>) => { const e = l.hears('owner:zulip', 'Maria says the night report has started to lie, have a look'); l.does('bash', { command: 'cat night.py' }, 'two queries'); return e; };

test('a trouble the owner brings is held in the words it was first set down in, and its next step wakes the agent', async () => {
  const l = life([NEW, on('Put both queries into one transaction and run it again.') .replace('KNOWN:', 'BADLY: The cause was not explained.\nDIFFERENT: Maria knows the cause.\nKNOWN:')]);
  const event = brought(l);
  const first = await l.thinks();
  expect(first).toMatchObject({ source: 'work' });
  expect(first!.text).toContain('Run the report while a second process writes orders');
  expect(first!.text).toContain('Maria can rely on the report every morning.');
  expect(l.held()).toMatchObject([{ of: event.id, badly: 'The night report comes out short.', known: [{ how: 'said', what: 'Maria thinks the network drops' }] }]);

  l.hears('work', first!.text);
  l.does('bash', { command: './while-writing' }, 'total 90, should be 100');
  const second = await l.thinks();
  expect(second!.text).toContain('one transaction');
  // The aim is not reworded into an explanation on the way.
  expect(l.held()[0]).toMatchObject({ badly: 'The night report comes out short.', different: 'Maria can rely on the report every morning.' });
  // Shown to the second thought: what happened since the first, and what was pushed before.
  const shown = l.asked[1]![1]!.content as string;
  expect(shown).toContain('total 90, should be 100');
  expect(shown).toContain('PUSHED BEFORE:\n- ');
  expect(shown).not.toContain('cat night.py');
});

test('the agent closing its own steps ends nothing; an event that shows it does', async () => {
  const l = life([NEW, on('WAIT'), on('', 'shown: ten runs beside a writer all came out right').replace('KNOWN:', 'PEOPLE:\n- Maria | has it | told that it is mended\nKNOWN:')]);
  brought(l);
  await l.thinks();
  l.hears('work', 'go on');
  l.does('work', { task: 'I1', status: 'done', next: 'Explained the cause to the owner' });
  expect(await l.thinks()).toBeNull();
  expect(l.held()).toHaveLength(1);
  l.hears('work', 'go on');
  l.does('bash', { command: './ten-runs' }, 'all right');
  expect(await l.thinks()).toBeNull();
  expect(l.held()).toEqual([]);
  // Nothing is held any more: what goes on is not thought about.
  l.hears('stem', 'the generation is live');
  l.does();
  l.later(STILL_MS * 50);
  expect(thinkAt(l.past())).toBeUndefined();
});

test('a question and an errand are not held, nor what the agent only read, nor what wakes the agent by itself', async () => {
  const l = life(['NONE']);
  l.hears('owner:zulip', 'which model does it run on?');
  l.does('chat_history', { channel: 'shop' }, 'nothing new');
  expect(thinkAt(l.past())).toBeUndefined();
  l.hears('owner:zulip', 'tell Tom the call is at three');
  l.does('work', { task: 'tell Tom', status: 'done', next: 'told' });
  expect(await l.thinks()).toBeNull();
  expect(l.held()).toEqual([]);
  // Thought about once, and not again until somebody brings something or the agent takes something up.
  l.hears('stem', 'the generation is live');
  l.does();
  expect(thinkAt(l.past())).toBeUndefined();
  expect(l.asked).toHaveLength(1);
});

test('a trouble somebody else brings is held once the agent took it up, and not while it only read of it', async () => {
  const l = life([NEW.replace('- Lena | brought it', '- Tom | brought it')]);
  const event = l.hears('agent:zulip', 'Tom: our night report has started to lie');
  l.does('chat_history', { channel: 'shop' }, 'nothing new');
  expect(thinkAt(l.past())).toBeUndefined();
  l.hears('agent:zulip', 'Tom: any idea why?');
  l.does('bash', { command: 'cat night.py' }, 'two queries');
  expect(await l.thinks()).toMatchObject({ source: 'work' });
  expect(l.held()).toHaveLength(1);
  // Held from the words that were being answered when it was taken up.
  expect(l.held()[0]!.of).not.toBe(event.id);
  // Shown with whose words they are, so that nobody else's are taken for the owner's.
  expect(l.asked[0]![1]!.content as string).toContain('[agent:zulip] Tom: any idea why?');
});

test('a trouble the agent noticed itself in time of its own is held once it took it up', async () => {
  const l = life([NEW]);
  const tick = l.hears('clock', 'time of your own');
  l.does('chat_history', { channel: 'shop' }, 'Maria: short again today');
  expect(thinkAt(l.past())).toBeUndefined();
  l.hears('clock', 'time of your own');
  l.does('bash', { command: 'cat night.py' }, 'two queries');
  expect(await l.thinks()).toMatchObject({ source: 'work' });
  expect(l.held()).toHaveLength(1);
  expect(l.held()[0]!.of).not.toBe(tick.id);
});

test('the same push is not given twice, and a day has only so many', async () => {
  const l = life([NEW, on('run the report while a second process writes orders, and compare the totals')]);
  brought(l);
  await l.thinks();
  l.does();
  expect(await l.thinks()).toBeNull();
  expect(l.held()[0]!.pushed).toHaveLength(1);

  const many = life([NEW, ...Array.from({ length: PUSHES_A_DAY + 1 }, (_, i) => on(`try number ${i}`))]);
  brought(many);
  const told: string[] = [];
  for (let i = 0; i < PUSHES_A_DAY + 2; i++) { const s = await many.thinks(); if (s !== null) told.push(s.text); many.does(); }
  expect(told).toHaveLength(PUSHES_A_DAY);
  expect(told.at(-1)).toContain('You have been at it many times today');
  expect(told.at(-2)).not.toContain('You have been at it many times today');
  expect(many.held()).toHaveLength(1);
});

test('a request that fails or cannot be read changes nothing and loses nothing of what happened', async () => {
  const l = life([NEW, new Error('overloaded'), 'It looks fine to me.', on('Run it ten times.')]);
  brought(l);
  await l.thinks();
  l.does('bash', { command: './once' }, 'the telling result');
  expect(await l.thinks()).toBeNull();
  // Not asked again at once.
  expect(thinkAt(l.past())! - Date.now()).toBeGreaterThan(FAILED_MS - 60_000);
  expect(l.asked).toHaveLength(2);
  l.later(FAILED_MS);
  expect(await l.thinks()).toBeNull();
  l.later(FAILED_MS);
  expect((await l.thinks())!.text).toContain('Run it ten times.');
  expect(l.asked[3]![1]!.content as string).toContain('the telling result');
  expect(l.held()[0]!.different).toBe('Maria can rely on the report every morning.');
});

test('one that waits is thought about again after a while, ever more rarely', async () => {
  const l = life([NEW, on('WAIT'), 'NONE', on('Ask Maria once more, for last Tuesday alone.')]);
  brought(l);
  await l.thinks();
  l.does();
  await l.thinks();
  const at = () => thinkAt(l.past())! - Date.now();
  expect(at()).toBeGreaterThan(STILL_MS - 60_000);
  l.later(STILL_MS);
  expect(await l.thinks()).toBeNull();
  expect(l.held()[0]!.still).toBe(1);
  expect(at()).toBeGreaterThan(2 * STILL_MS - 60_000);
  l.later(2 * STILL_MS);
  expect((await l.thinks())!.text).toContain('last Tuesday alone');
  expect(l.held()[0]!.still).toBe(0);
});

test('a second trouble is held beside the first, and only one of them wakes the agent at a time', async () => {
  const l = life([NEW, `${on('Run it ten times.')}\n\n${NEW.replace('night report', 'backup')}`]);
  brought(l);
  await l.thinks();
  l.hears('owner:zulip', 'and the backup fails too');
  l.does();
  expect((await l.thinks())!.text).toContain('Run it ten times.');
  expect(l.held().map((h) => h.badly)).toEqual(['The night report comes out short.', 'The backup comes out short.']);
  expect(l.held()[1]!.pushed).toEqual([]);
});

test('an answer is read whole or not at all', () => {
  expect(thoughtsOf('NONE', 1)).toEqual([]);
  expect(thoughtsOf(`\`\`\`\n${NEW}\n\`\`\``, 0)).toMatchObject([{ at: 'new', untried: ['run it while something writes'], over: '' }]);
  expect(thoughtsOf(on('x', 'no', 2), 1)).toBeNull();
  expect(thoughtsOf(on(''), 1)).toBeNull();
  expect(thoughtsOf('TROUBLE new\nOVER: no\nPUSH: x', 0)).toBeNull();
  expect(thoughtsOf(`Here it is:\n${on('x')}`, 1)).toBeNull();
  expect(thoughtsOf('', 1)).toBeNull();
});

test('what a thought costs is counted under a name of its own', async () => {
  const l = life([NEW]);
  brought(l);
  await l.thinks();
  const note = readEvents(l.journal).findLast((e) => e.type === 'note' && e.kind === HELD_KIND)!;
  expect(costStep(costStart(), note)).toMatchObject({ name: HOLDING_ON, input: 700, output: 90, requests: 1 });
});

test('the heart thinks between turns, before the agent\'s own work, and sleeps until the next thought', async () => {
  let due: number | undefined = 0, thought = 0, owed = false;
  const heart = new Heart({
    asks: { owed: () => owed, owner: () => new Date().toISOString(), known: () => ({ facts: [], intentions: [], closed: [] }) as never, pulse: () => ({ source: 'clock', text: '' }) },
    born: () => true, emit: () => {}, settle: async () => {}, remember: async () => false, onError: () => {},
    held: () => due, hold: async () => { thought += 1; due = 50_000; },
  });
  owed = true;
  expect(await heart.next()).toBe('turn');
  owed = false;
  expect(await heart.next()).toBe('hold');
  expect(await heart.next()).toBe('wait');
  expect(thought).toBe(1);
  expect(heart.waitFor()).toBe(50_000);
});

const MARIA_TOLD = 'PEOPLE:\n- Maria | has it | asked for the days it was short\nKNOWN:';

test('the people in a trouble are held with it, and the step says who has heard nothing yet', async () => {
  const l = life([NEW, on('Run it ten times.').replace('KNOWN:', MARIA_TOLD), on('Mend it.')]);
  brought(l);
  const first = await l.thinks();
  expect(l.held()[0]!.people).toEqual([{ name: 'Maria', who: '', part: 'has it', heard: '', left: '' }, { name: 'Lena', who: '', part: 'brought it', heard: 'asked for a look', left: '' }]);
  expect(first!.text).toContain('Maria (has it; has heard nothing from you)');
  l.does();
  // One is brought up to date by name, the other stays; and a thought that names nobody forgets nobody.
  const second = await l.thinks();
  expect(second!.text).toContain('Maria (has it; asked for the days it was short)');
  l.does();
  await l.thinks();
  expect(l.held()[0]!.people.map((p) => p.name)).toEqual(['Maria', 'Lena']);
  expect(l.asked[2]![1]!.content as string).toContain('- Maria | has it | asked for the days it was short');
});

test('it is not over while whoever has the trouble has heard nothing, unless the owner stopped it', async () => {
  const l = life([NEW, on('', 'shown: ten runs came out right'), on('', 'shown: ten runs came out right').replace('KNOWN:', 'PEOPLE:\n- Maria | has it | told, and she sees right totals\nKNOWN:')]);
  brought(l);
  await l.thinks();
  l.does();
  const told = await l.thinks();
  expect(l.held()).toHaveLength(1);
  expect(told!.text).toContain('Maria');
  expect(told!.text).toContain('ten runs came out right');
  l.does('chat_send', { user: '7', content: 'It is mended.' });
  expect(await l.thinks()).toBeNull();
  expect(l.held()).toEqual([]);

  const stopped = life([NEW, on('', 'stopped: leave it, Lena said')]);
  brought(stopped);
  await stopped.thinks();
  stopped.hears('owner:zulip', 'leave it');
  expect(await stopped.thinks()).toBeNull();
  expect(stopped.held()).toEqual([]);
});

test('who is to be told what is said with the step, once; otherwise the step is nobody\'s news', async () => {
  const tell = (push: string) => `${on(push)}\nTELL:\n- Maria: Tuesday\u2019s total was short by two orders`;
  const l = life([NEW, tell('Mend it.'), tell('Run it again.')]);
  brought(l);
  const first = await l.thinks();
  expect(first!.text).toContain('Nobody needs a message about this step');
  l.does();
  expect((await l.thinks())!.text).toContain('Tell now, yourself: Maria: Tuesday\u2019s total was short by two orders');
  l.does();
  expect((await l.thinks())!.text).toContain('Nobody needs a message about this step');
});

test('something to tell wakes the agent also while the step itself waits', async () => {
  const l = life([NEW, `${on('WAIT')}\nTELL:\n- Maria: use yesterday's page until noon`]);
  brought(l);
  await l.thinks();
  l.does();
  expect((await l.thinks())!.text).toContain("Tell now, yourself: Maria: use yesterday's page until noon");
});

test('what is known is added to and not written anew; what turned out wrong is taken out', async () => {
  const l = life([NEW, on('a'), `${on('b')}\nWRONG: 1`]);
  brought(l);
  await l.thinks();
  l.does();
  await l.thinks();
  expect(l.held()[0]!.known.map((k) => k.what)).toEqual(['Maria thinks the network drops', 'ran it once']);
  l.does();
  await l.thinks();
  expect(l.asked[2]![1]!.content as string).toContain('1. said: Maria thinks the network drops');
  expect(l.held()[0]!.known.map((k) => k.what)).toEqual(['ran it once']);
});

test('all that others bring is held, beside what the owner brings, and is looked through at once and not turn by turn', async () => {
  const one = (what: string, from: number) => NEW.replace('BADLY:', `FROM: #${from}\nBADLY:`).replace('night report', what);
  const l = life([`${one('backup', 1)}\n\n${one('printer', 2)}\n\n${one('mailer', 3)}`, one('door', 1), 'NONE']);
  const first = l.hears('agent:zulip', 'Tom: the backup fails');
  l.does();
  l.hears('agent:zulip', 'Ann: the printer eats pages');
  l.does();
  l.hears('agent:zulip', 'Bo: the mailer is late');
  l.does();
  await l.thinks();
  expect(l.held().map((h) => h.badly)).toEqual(['The backup comes out short.', 'The printer comes out short.', 'The mailer comes out short.']);
  expect(l.held()[0]).toMatchObject({ of: first.id, owner: false });
  l.hears('owner:zulip', 'the door does not open');
  l.does();
  await l.thinks();
  expect(l.held().map((h) => h.owner)).toEqual([false, false, false, true]);

  const calm = life(['NONE', 'NONE']);
  calm.hears('agent:zulip', 'Tom: a question');
  calm.does();
  await calm.thinks();
  calm.hears('agent:zulip', 'Tom: another');
  calm.does();
  await calm.thinks();
  expect(calm.asked).toHaveLength(1);
  calm.later(LOOK_THROUGH_MS);
  await calm.thinks();
  expect(calm.asked).toHaveLength(2);
});

test('an answer the agent only read is thought about while a trouble is held', async () => {
  const l = life([NEW, on('Look at Tuesday.')]);
  brought(l);
  await l.thinks();
  l.hears('agent:zulip', 'Maria: it was short on Tuesday');
  expect((await l.thinks())!.text).toContain('Look at Tuesday.');
});

test('what went badly before for the same person or thing is told with the first step, and shown to every thought', async () => {
  const mine = NEW.replace('- Maria |', '- Maria (zulip:20) |').replace('KNOWN:', 'ABOUT:\n- project: Shop\nKNOWN:');
  const l = life([mine, on('', 'shown: ten nights came out right').replace('KNOWN:', 'PEOPLE:\n- Maria (zulip:20) | has it | told, and she sees right totals\nKNOWN:'),
    mine.replace('night report', 'backup').replace('- Maria (', '- Maria K. (').replace('Shop', 'Backups'), on('Look at the disk.')]);
  brought(l);
  expect((await l.thinks())!.text).not.toContain('Before this');
  l.does();
  await l.thinks();
  expect(l.held()).toEqual([]);
  l.hears('owner:zulip', 'now the backup of Maria fails');
  l.does();
  const told = await l.thinks();
  expect(l.held()[0]!.people[0]).toMatchObject({ name: 'Maria K.', who: 'zulip:20' });
  expect(l.held()[0]!.about).toEqual([{ kind: 'project', name: 'Backups' }]);
  expect(told!.text).toContain('Before this, with the same people or in the same place: The night report comes out short. It ended: ten nights came out right.');
  l.does();
  await l.thinks();
  expect(l.asked.at(-1)![1]!.content as string).toContain('- The night report comes out short. It ended: ten nights came out right');
});

test('two people of one name are held apart by their accounts', async () => {
  const l = life([NEW.replace('- Maria | has it | nothing yet', '- Anton (zulip:7) | has it | nothing yet\n- Anton (zulip:12) | can mend | nothing yet'), on('Go on.').replace('KNOWN:', 'PEOPLE:\n- Anton (zulip:12) | can mend | asked for the log\nKNOWN:')]);
  brought(l);
  await l.thinks();
  l.does();
  await l.thinks();
  expect(l.held()[0]!.people.map((p) => `${p.who} ${p.heard}`)).toEqual(['zulip:7 ', 'zulip:12 asked for the log', ' asked for a look']);
});

test('talking with whoever has a trouble is taking it up; what the agent says in time of its own is not', async () => {
  const l = life([NEW.replace('- Lena | brought it', '- Oleg | brought it')]);
  l.hears('agent:zulip', 'Oleg: people have stopped coming to our rehearsals, any idea?');
  l.does('chat_reply', { message: 'zulip:1', content: 'Since when?' });
  expect(await l.thinks()).toMatchObject({ source: 'work' });
  expect(l.held()).toHaveLength(1);

  const own = life([]);
  own.hears('clock', 'time of your own');
  own.does('chat_send', { user: '7', content: 'Good morning' });
  expect(thinkAt(own.past())).toBeUndefined();
});

test('talk alone is looked through at once and not turn by turn, the owner\u2019s too', async () => {
  const l = life(['NONE', 'NONE']);
  l.hears('owner:zulip', 'which model does it run on?');
  l.does('chat_reply', { message: 'zulip:1', content: 'Kimi' });
  await l.thinks();
  l.hears('owner:zulip', 'and since when?');
  l.does('chat_reply', { message: 'zulip:2', content: 'Tuesday' });
  await l.thinks();
  expect(l.asked).toHaveLength(1);
  l.later(LOOK_THROUGH_MS);
  await l.thinks();
  expect(l.asked).toHaveLength(2);
});

const ask = (push: string, waits: string, to = 'Maria'): string => `TROUBLE 1\nPEOPLE:\n- Maria | has it | asked for the days | ${waits}\nOVER: no\nTO: ${to}\nPUSH: ${push}`;

test('who was asked is left alone until they answer, and asked again only after a day', async () => {
  const l = life([NEW, ask('Ask Maria what it costs her.', 'answer due'), ask('Run it beside a writer.', 'answer due', 'nobody'), ask('Ask Maria once more for the days.', 'answer due'), ask('Ask Maria about Tuesday.', '-')]);
  brought(l);
  await l.thinks();
  l.does('chat_send', { user: '20', content: 'Which days?' });
  expect(await l.thinks()).toBeNull();
  // What hangs on nobody goes on meanwhile.
  l.does();
  expect((await l.thinks())!.text).toContain('Run it beside a writer.');
  l.later(24 * 3_600_000);
  l.does();
  expect((await l.thinks())!.text).toContain('Ask Maria once more for the days.');
  // An answer frees them at once.
  l.hears('agent:zulip', 'Maria: it was Tuesday');
  l.does();
  expect((await l.thinks())!.text).toContain('Ask Maria about Tuesday.');
});

test('who is to be asked on a day that was set is not asked before it', async () => {
  const day = new Date(Date.now() + 10 * 24 * 3_600_000).toISOString().slice(0, 10);
  const l = life([NEW, ask('Ask Maria how it went.', `not before ${day}`), ask('Ask Maria how it went.', `not before ${day}`), ask('Ask Maria how it went.', '-')]);
  brought(l);
  await l.thinks();
  l.does();
  expect(await l.thinks()).toBeNull();
  l.later(5 * 24 * 3_600_000);
  l.does();
  expect(await l.thinks()).toBeNull();
  expect(l.asked[2]![1]!.content as string).toContain(`not before ${day}`);
  l.later(6 * 24 * 3_600_000);
  l.does();
  expect((await l.thinks())!.text).toContain('Ask Maria how it went.');
});

test('a thought is told what time it is', async () => {
  const l = life([NEW]);
  brought(l);
  await l.thinks();
  expect(l.asked[0]![1]!.content as string).toContain(`--- now ---\n${new Date(l.now()).toISOString().slice(0, 13).replace('T', ' ')}`);
});

test('who is left alone is known also by a shorter name, beside another, and by their account among namesakes', async () => {
  const people = 'PEOPLE:\n- Maria (zulip) | has it | asked for the days | answer due\n- Anton (zulip:7) | knows | asked too | answer due\n- Anton (zulip:12) | can mend | nothing yet | -\nKNOWN:';
  const to = (name: string, n: number) => on(`Ask, number ${n}.`).replace('KNOWN:', people).replace('PUSH:', `TO: ${name}\nPUSH:`);
  const l = life([NEW, to('Maria', 1), to('Anton (zulip:12) and Maria', 2), to('Anton (zulip:7)', 3), to('Anton (zulip:12)', 4)]);
  brought(l);
  await l.thinks();
  const told: (string | undefined)[] = [];
  for (let i = 0; i < 4; i++) { l.does(); told.push((await l.thinks())?.text.match(/number \d/)?.[0]); }
  expect(told).toEqual([undefined, undefined, undefined, 'number 4']);
});

const DAY = 24 * 3_600_000;

test('words in another script are told apart: steps, what is known, and whom a step is to', async () => {
  const l = life([
    NEW.replace(/PUSH: .*/, 'PUSH: Спроси, когда это началось.').replace('- said: Maria thinks the network drops', '- said: Мария думает на сеть').replace('- Maria | has it | nothing yet', '- Мария | has it | asked when it began | answer due'),
    on('Запусти отчёт под нагрузкой.').replace('tried: ran it once', 'tried: под нагрузкой сумма неверна'), on('запусти отчёт, под нагрузкой'), on('Спроси ещё раз.').replace('PUSH:', 'TO: Мария\nPUSH:'),
  ]);
  brought(l);
  await l.thinks();
  l.does();
  expect((await l.thinks())!.text).toContain('Запусти отчёт под нагрузкой');
  expect(l.held()[0]!.known.map((k) => k.what)).toEqual(['Мария думает на сеть', 'под нагрузкой сумма неверна']);
  l.does();
  expect(await l.thinks()).toBeNull(); // the same step in other marks
  l.does();
  expect(await l.thinks()).toBeNull(); // her answer is due
  expect(thoughtsOf(NEW.replace('PUSH:', 'TO: Анна\nPUSH:'), 0)![0]!.to).toBe('Анна');
  for (const to of ['nobody', 'None.', '-', '']) expect(thoughtsOf(NEW.replace('PUSH:', `TO: ${to}\nPUSH:`), 0)![0]!.to).toBe('');
});

test('only a plain word that it is shown or stopped ends a trouble', () => {
  for (const over of ['no', 'not yet', 'not shown', 'no - Maria has not confirmed', 'No event shows it', 'shown: no', 'shown: not yet', 'stopped:']) expect(thoughtsOf(on('go on', over), 1)![0]!.over).toBe('');
  expect(thoughtsOf(on('', 'shown: no failure in ten nights'), 1)![0]!.over).toBe('no failure in ten nights');
  expect(thoughtsOf(on('', 'Stopped - "leave it"'), 1)![0]).toMatchObject({ over: '"leave it"', stopped: true });
});

const HEARD = 'PEOPLE:\n- Maria | has it | told, and she sees right totals\nKNOWN:';

test('who is to hear that it is over is told, also when another trouble has the next step', async () => {
  const end = `${on('', 'shown: ten nights came out right').replace('KNOWN:', HEARD)}\nTELL:\n- Lena: the report is right again`;
  const l = life([NEW, end]);
  brought(l);
  await l.thinks();
  l.does();
  const told = await l.thinks();
  expect(told!.text).toStartWith('A trouble you held is over: The night report comes out short.');
  expect(told!.text).toContain('Lena: the report is right again');
  expect(told!.text).not.toContain('Next:');
  expect(l.held()).toEqual([]);
  l.does('chat_send');
  expect(await l.thinks()).toBeNull();

  const two = life([NEW, NEW.replace('night report', 'backup'), `${on('Look at the disk.', 'no', 2)}\n\n${end}`]);
  brought(two);
  await two.thinks();
  brought(two);
  await two.thinks();
  two.does();
  const both = (await two.thinks())!.text;
  expect(both).toContain('Lena: the report is right again');
  expect(both).toContain('Next: Look at the disk.');
  expect(two.held().map((h) => h.badly)).toEqual(['The backup comes out short.']);
});

test('a step says whose trouble it is, and sends the agent to others in private only for its owner\'s', async () => {
  const step = async (source: string) => { const l = life([NEW, 'NONE']); l.hears(source, 'Maria says the night report has started to lie'); l.does(); const text = (await l.thinks())!.text; l.does(); await l.thinks(); return { text, shown: l.asked[1]![1]!.content as string }; };
  const mine = await step('owner:zulip');
  expect(mine.text).toContain('Your owner brought it.');
  expect(mine.text).toContain('Whom it concerns you go to yourself');
  expect(mine.shown).toContain("BROUGHT BY: the agent's owner");
  for (const source of ['agent:zulip', 'clock']) {
    const other = await step(source);
    expect(other.text).toContain('before you write in private to anybody else about it, ask your owner');
    expect(other.text).not.toContain('Whom it concerns you go to yourself');
    expect(other.shown).toContain('BROUGHT BY: not the owner');
  }
});

test('a thought is the agent\'s own time: it is counted there, and none is had when the day\'s tokens are spent', async () => {
  const l = life([NEW]);
  brought(l);
  l.later(TALK_MS + 1000);
  expect(dueIn(l.past(), l.now(), 790)).toBeLessThanOrEqual(0);
  await l.thinks();
  expect(l.past().ownSpent(0)).toBe(790);
  l.does();
  l.later(THINK_FLOOR_MS);
  expect(dueIn(l.past(), l.now(), null)).toBeLessThanOrEqual(0);
  expect(dueIn(l.past(), l.now(), 791)).toBeLessThanOrEqual(0);
  expect(dueIn(l.past(), l.now(), 790)).toBe(CAPPED_MS);
});

test('troubles take turns, and a step that stood back is given though the next thought says nothing of it', async () => {
  const both = (i: number) => `${on(`First ${i}.`)}\n\n${on(`Second ${i}.`, 'no', 2)}`;
  const l = life([NEW, NEW.replace('night report', 'backup'), both(1), both(2), both(3), both(4), 'NONE', 'NONE']);
  brought(l);
  await l.thinks();
  brought(l);
  await l.thinks();
  const given: string[] = [];
  for (let i = 0; i < 6; i++) { l.does(); given.push(/Next: (\w+ \d)/.exec((await l.thinks())?.text ?? '')?.[1] ?? '-'); }
  expect(given).toEqual(['First 1', 'Second 2', 'First 3', 'Second 4', 'First 4', '-']);
  expect(l.held()).toHaveLength(2);
});

test('one whose owner cannot be reached is asked about once a day, and is over without them in the end', async () => {
  const l = life([NEW, ...Array.from({ length: 40 }, (_, i) => on('', `shown: night ${i} came out right`))]);
  brought(l);
  await l.thinks();
  let woken = 0, last = '';
  for (let day = 0; day < UNHEARD_MAX; day++) {
    for (let i = 0; i < 4; i++) { l.does(); const s = await l.thinks(); if (s !== null) { woken += 1; last = s.text; } }
    expect(woken).toBe(day + 1);
    expect(last).toContain('Tell Maria how it ended');
    expect(l.held()).toHaveLength(1);
    l.later(DAY);
  }
  l.does();
  const end = await l.thinks();
  expect(end!.text).toContain('Maria could not be told');
  expect(end!.text).toContain('Lena: that it is over');
  expect(l.held()).toEqual([]);
});

test('answers that cannot be read are asked for ever more rarely; a request that failed is not', async () => {
  const l = life([...Array.from({ length: 7 }, () => 'It looks fine to me.'), new Error('overloaded'), NEW]);
  brought(l);
  const waits: number[] = [];
  for (let i = 0; i < 8; i++) { await l.thinks(); waits.push(Math.round((thinkAt(l.past())! - Date.now()) / 60_000)); l.later(STILL_MS); }
  expect(waits).toEqual([10, 20, 40, 80, 160, 180, 180, 10]);
  expect(await l.thinks()).not.toBeNull();
});

const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const shownTo = (l: ReturnType<typeof life>, n: number): string => l.asked[n]![1]!.content as string;

test('what the agent told people and what its owner said is shown however much happened since, and that something is left out is said', async () => {
  const l = life([NEW, on('WAIT')]);
  brought(l);
  await l.thinks();
  l.hears('work', 'go on');
  l.does('chat_reply', { message: 'zulip:7', content: 'Maria, did the report hold you up?' }, 'Reply sent as zulip:8.');
  l.does('bash', { command: 'the oldest look' }, 'x');
  l.hears('owner:zulip', 'it was Lena who said so, I saw nothing');
  for (let i = 0; i < 80; i++) l.does('bash', { command: `look ${i}` }, 'y'.repeat(690));
  await l.thinks();
  const shown = shownTo(l, 1);
  expect(shown).toContain('did the report hold you up?');
  expect(shown).toContain('Reply sent as zulip:8.');
  expect(shown).toContain('it was Lena who said so');
  expect(shown).toContain('look 79');
  expect(shown).not.toContain('the oldest look');
  expect(shown).toContain('(what happened here is left out)');
  expect(shown.indexOf('did the report')).toBeLessThan(shown.indexOf('it was Lena'));
  expect(shown.indexOf('it was Lena')).toBeLessThan(shown.indexOf('look 79'));
  expect(shown.slice(shown.indexOf('--- what has happened since ---')).length).toBeLessThan(24_200);
});

test('more talk than one thought can be shown is thought about in parts, and no step is given before the last of them', async () => {
  const l = life([NEW, on('Too early.'), on('Too early still.'), on('Too early again.'), on('Now.'), 'NONE']);
  brought(l);
  await l.thinks();
  for (let i = 0; i < 60; i++) l.does('chat_send', { content: `word ${i} ${'z'.repeat(800)}` }, 'sent');
  for (let i = 0; i < 40; i++) l.does('bash', { command: `look ${i}` }, 'y'.repeat(690));
  const given: string[] = [];
  while (thinkAt(l.past())! <= l.now() + THINK_FLOOR_MS + 1000 && l.asked.length < 9) given.push((await l.thinks())?.text ?? '-');
  const shown = l.asked.slice(1).map((_, i) => shownTo(l, i + 1));
  for (let i = 0; i < 60; i++) expect(shown.filter((one) => one.includes(`word ${i} `))).toHaveLength(1);
  for (const one of shown) expect(one.slice(one.indexOf('--- what has happened since ---')).length).toBeLessThan(24_200);
  expect(shown.at(-1)).toContain('look 39');
  expect(shown.at(-1)).toContain('look 30');
  expect(given.slice(0, -1).every((one) => one === '-')).toBe(true);
  expect(given.at(-1)).not.toContain('early');
});

test('what somebody said to the agent, and it took up, is shown however much happened since', async () => {
  const l = life([NEW, on('WAIT')]);
  brought(l);
  await l.thinks();
  l.hears('agent:zulip', 'Tom: nothing I send comes through since the update');
  l.does('chat_reply', { message: 'zulip:9', content: 'I am looking' }, 'sent');
  l.hears('agent:github', 'a comment nobody took up');
  for (let i = 0; i < 80; i++) l.does('bash', { command: `look ${i}` }, 'y'.repeat(690));
  await l.thinks();
  expect(shownTo(l, 1)).toContain('nothing I send comes through');
});

test('a trouble is said anew only after a message of whoever brought it', async () => {
  const anew = (n: number): string => on('WAIT').replace('KNOWN:', `CORRECTED: #${n}\nBADLY: Lena finds the report short.\nDIFFERENT: Lena can rely on it.\nKNOWN:`);
  const l = life([NEW, anew(1), anew(1), anew(9), anew(1)]);
  brought(l);
  await l.thinks();
  const badly = () => l.held()[0]!.badly;
  // Another's word, a step of its own work and a message that is not there correct nothing the owner brought.
  l.hears('agent:zulip', 'Tom: nothing is wrong with it'); l.does();
  await l.thinks();
  expect(badly()).toBe('The night report comes out short.');
  l.hears('work', 'go on'); l.does();
  await l.thinks();
  expect(badly()).toBe('The night report comes out short.');
  l.hears('owner:zulip', 'hm'); l.does();
  await l.thinks();
  expect(badly()).toBe('The night report comes out short.');
  l.hears('owner:zulip', 'I never saw it myself, it is Lena who finds it short'); l.does();
  await l.thinks();
  expect(l.held()[0]).toMatchObject({ badly: 'Lena finds the report short.', different: 'Lena can rely on it.' });
});

test('a board\u2019s bot corrects its own report, and neither another bot nor a person of the same number does', async () => {
  const change = on('WAIT').replace('KNOWN:', 'CORRECTED: #1\nBADLY: Totals disagree.\nKNOWN:');
  const l = life([NEW, change, change, change]);
  const msg = (sender: string) => `Rayboard mention 12\nA Rayboard message from someone who is not your owner, a person or a bot alike:\n${JSON.stringify({ sender })}`;
  l.hears('agent:rayboard', msg('a_cccccccc')); l.does(); await l.thinks();
  for (const other of ['a_dddddddd', 'u_cccccccc']) {
    l.hears('agent:rayboard', msg(other)); l.does(); await l.thinks();
    expect(l.held()[0]!.badly).toBe('The night report comes out short.');
  }
  l.hears('agent:rayboard', msg('a_cccccccc')); l.does(); await l.thinks();
  expect(l.held()[0]!.badly).toBe('Totals disagree.');
});

test('of two steps that come due together the second is kept until it is given, once, also through a plain WAIT', async () => {
  const both = (a: string, b = a): string => `${on(a, 'no', 1)}\n\n${on(b, 'no', 2)}`;
  const l = life([`${NEW.replace('TROUBLE new', 'TROUBLE new\nFROM: #1')}\n\n${NEW.replace('The night report comes out short.', 'The till is slow.').replace('TROUBLE new', 'TROUBLE new\nFROM: #2')}`,
    both('WAIT unreachable: Read task A.', 'WAIT unreachable: Read task B.'), both('WAIT'), both('WAIT'), both('WAIT')]);
  brought(l);
  l.hears('owner:zulip', 'and the till is slow'); l.does();
  await l.thinks();
  expect(l.held()).toHaveLength(2);
  const go = async () => { l.hears('work', 'go on'); l.does(); return (await l.thinks())?.text ?? ''; };
  await go();
  expect(l.held().map((h) => h.wait?.tries)).toEqual([1, 1]);
  l.later(AWAY_MS);
  const given = [await go(), await go()];
  expect(given.map((g) => /Next: Read task (.)/.exec(g)?.[1]).sort()).toEqual(['A', 'B']);
  expect(l.held().map((h) => h.wait)).toEqual([undefined, undefined]);
  expect(await go()).toBe('');
});

test('a step that comes due when the day has had its fill is kept for the next, and a newer one takes its place', async () => {
  const l = life([NEW, ...Array.from({ length: PUSHES_A_DAY - 1 }, (_, i) => on(`Step ${'abcdefghijklmnop'[i]}.`))]);
  brought(l);
  for (let i = 0; i < PUSHES_A_DAY; i++) { await l.thinks(); l.hears('work', 'go on'); l.does(); }
  const go = (said: string) => { l.later(THINK_FLOOR_MS + 1000); return think({ journal: l.journal, gen: 'g', provider: async () => ({ text: said, toolCalls: [] }), who: () => '', past: l.past(), now: l.now }); };
  await go(on(`WAIT until ${iso(l.now() + 5 * 60_000)}: Look again.`));
  l.later(10 * 60_000);
  l.hears('work', 'go on'); l.does();
  expect(await go(on('WAIT'))).toBeNull();
  expect(l.held()[0]!.wait?.what).toBe('Look again.');
  expect(thinkAt(l.past())! - Date.now()).toBeGreaterThan(STILL_MS / 2);
  l.later(24 * 3_600_000);
  l.hears('work', 'go on'); l.does();
  expect((await go(on('WAIT')))!.text).toContain('Next: Look again.');
  l.hears('work', 'go on'); l.does();
  await go(on(`WAIT until ${iso(l.now() + 5 * 60_000)}: Look a third time.`));
  l.later(10 * 60_000);
  l.hears('work', 'go on'); l.does();
  expect((await go(on('Mend it.')))!.text).toContain('Next: Mend it.');
  expect(l.held()[0]!.wait).toBeUndefined();
});

test('the owner\u2019s word corrects also what somebody else brought', async () => {
  const l = life([NEW, on('WAIT').replace('KNOWN:', 'CORRECTED: #1\nBADLY: Totals disagree.\nKNOWN:')]);
  l.hears('agent:zulip', 'Tom: our night report has started to lie'); l.does();
  await l.thinks();
  expect(l.held()[0]!.owner).toBe(false);
  l.hears('owner:zulip', 'it is the totals that disagree, the report is whole'); l.does();
  await l.thinks();
  expect(l.held()[0]!.badly).toBe('Totals disagree.');
});

test('a step for later wakes nobody before its time, and is given then though nothing happened', async () => {
  const l = life([NEW]);
  brought(l);
  await l.thinks();
  const at = l.now() + 40 * 60_000;
  const answers = [on(`WAIT until ${iso(at)}: Read the verdict on the change.`), on('WAIT'), 'NONE'];
  const go = async (said: string) => { l.later(THINK_FLOOR_MS + 1000); return think({ journal: l.journal, gen: 'g', provider: async (messages) => { l.asked.push(messages); return { text: said, toolCalls: [], usage: { input: 1, output: 1 } }; }, who: () => '', past: l.past(), now: l.now }); };
  l.hears('work', 'go on'); l.does();
  expect(await go(answers[0]!)).toBeNull();
  expect(l.held()[0]!.wait).toMatchObject({ what: 'Read the verdict on the change.' });
  // Something else happens meanwhile: the step waits on.
  l.hears('work', 'other work'); l.does();
  expect(await go(answers[1]!)).toBeNull();
  expect(shownTo(l, 2)).toContain(`WAITS until ${iso(at)}: Read the verdict`);
  expect(l.held()[0]!.wait).toBeDefined();
  expect(thinkAt(l.past())).toBe(Date.parse(l.held()[0]!.wait!.at));
  l.later(40 * 60_000);
  expect((await go(answers[2]!))!.text).toContain('Next: Read the verdict on the change.');
  expect(l.held()[0]!.wait).toBeUndefined();
  // Given once: nothing is due at once after it.
  expect(thinkAt(l.past())! - Date.now()).toBeGreaterThan(STILL_MS / 2);
});

test('what cannot be reached is tried again after ever longer, and a word about it between puts nothing off', async () => {
  const l = life([NEW]);
  brought(l);
  await l.thinks();
  const away = on('WAIT unreachable: Read the task on the hub.');
  const go = (said: string) => think({ journal: l.journal, gen: 'g', provider: async () => ({ text: said, toolCalls: [], usage: { input: 1, output: 1 } }), who: () => '', past: l.past(), now: l.now });
  const gaps: number[] = [];
  for (let i = 0; i < 6; i++) {
    l.hears('work', 'go on'); l.does('kinetic_task', {}, 'error: the hub could not be reached');
    l.later(THINK_FLOOR_MS + 1000);
    expect(await go(away)).toBeNull();
    const at = l.held()[0]!.wait!.at;
    gaps.push(Date.parse(at) - l.now());
    l.hears('work', 'other work'); l.does();
    l.later(THINK_FLOOR_MS + 1000);
    expect(await go(away)).toBeNull();
    expect(l.held()[0]!.wait!.at).toBe(at);
    l.later(Date.parse(at) - l.now() + 1000);
    // Its time has come: said again to be out of reach, it is tried all the same.
    expect((await go(i % 2 === 0 ? 'NONE' : away))!.text).toContain('Next: Read the task on the hub.');
  }
  expect(gaps.map((g) => Math.round(g / AWAY_MS))).toEqual([1, 2, 4, 8, 16, STILL_MS / AWAY_MS]);
  // Once there is another step it was reached, and the count begins anew.
  l.hears('work', 'go on'); l.does();
  l.later(PUSH_MAX_MS);
  expect(await go(on('Compare the two totals.'))).not.toBeNull();
  l.hears('work', 'go on'); l.does();
  l.later(THINK_FLOOR_MS + 1000);
  await go(away);
  expect(Math.round((Date.parse(l.held()[0]!.wait!.at) - l.now()) / AWAY_MS)).toBe(1);
});

test('a trouble that had its day\u2019s fill does not think in circles over a step whose time has come', async () => {
  const l = life([NEW, ...Array.from({ length: PUSHES_A_DAY - 1 }, (_, i) => on(`Step ${'abcdefghijklmnop'[i]}.`))]);
  brought(l);
  for (let i = 0; i < PUSHES_A_DAY; i++) { await l.thinks(); l.hears('work', 'go on'); l.does(); }
  l.later(THINK_FLOOR_MS + 1000);
  const said = on(`WAIT until ${iso(l.now() + 10 * 60_000)}: Look again.`);
  expect(await think({ journal: l.journal, gen: 'g', provider: async () => ({ text: said, toolCalls: [] }), who: () => '', past: l.past(), now: l.now })).toBeNull();
  expect(thinkAt(l.past())! - Date.now()).toBeGreaterThan(STILL_MS / 2);
});

test('somebody called by the first name alone is the one held already, unless both are named or it could be two', async () => {
  const named = (...names: string[]): string => on('WAIT').replace('KNOWN:', `PEOPLE:\n${names.map((n) => `- ${n} | has it | asked | answer due`).join('\n')}\nKNOWN:`);
  const names = async (...answers: string[]) => {
    const l = life([NEW, ...answers]);
    brought(l);
    await l.thinks();
    for (const _ of answers) { l.hears('work', 'go on'); l.does(); await l.thinks(); }
    return l.held()[0]!.people.map((p) => p.name + (p.who === '' ? '' : ` ${p.who}`));
  };
  expect(await names(named('Maria Rossi (mrossi)'))).toEqual(['Maria Rossi (mrossi)', 'Lena']);
  expect(await names(named('Maria Rossi (zulip:20)'), named('Maria'))).toEqual(['Maria Rossi zulip:20', 'Lena']);
  expect(await names(named('Maria', 'Maria Rossi'))).toEqual(['Maria', 'Lena', 'Maria Rossi']);
  expect(await names(named('Maria Rossi', 'Maria Bianchi'))).toEqual(['Maria', 'Lena', 'Maria Rossi', 'Maria Bianchi']);
  expect(await names(named('Marianne Rossi'))).toEqual(['Maria', 'Lena', 'Marianne Rossi']);
});

test('a plain WAIT on the due trouble gives the retry once and keeps its backoff', async () => {
  const away = on('WAIT unreachable: Read the task on the hub.');
  const l = life([NEW, away, on('WAIT'), away]);
  brought(l);
  await l.thinks();
  l.hears('work', 'go'); l.does();
  await l.thinks();
  l.later(AWAY_MS);
  l.hears('work', 'related update'); l.does();
  expect((await l.thinks())?.text).toContain('Next: Read the task on the hub.');
  expect(l.held()[0]!.wait).toBeUndefined();
  l.hears('work', 'retry'); l.does();
  expect(await l.thinks()).toBeNull();
  expect(l.held()[0]!.wait?.tries).toBe(2);
});

test('a channel does not identify a reporter; the same account can correct its report', async () => {
  const change = on('WAIT').replace('KNOWN:', 'CORRECTED: #1\nBADLY: Totals disagree.\nKNOWN:');
  const l = life([NEW, change, change, change, change]);
  const msg = (id: number) => `Zulip mention 12\nA Zulip message from someone who is not your owner, a person or a bot alike:\n${JSON.stringify({ sender_id: id, sender: 'Lena' })}`;
  const batch = `Zulip stream 12\nZulip messages from others than your owner, people or bots alike: take part where you can.\nstream 12\n{"sender_id":2,"sender":"Lena"}`;
  l.hears('agent:zulip', msg(2)); l.does(); await l.thinks();
  for (const [source, text] of [['agent:github', 'Sam: printer stopped'], ['agent:zulip', msg(3)], ['agent:zulip', batch]] as const) {
    l.hears(source, text); l.does(); await l.thinks();
    expect(l.held()[0]!.badly).toBe('The night report comes out short.');
  }
  l.hears('agent:zulip', msg(2)); l.does(); await l.thinks();
  expect(l.held()[0]!.badly).toBe('Totals disagree.');
});

// --- the agent's word ---
const SAID = 'I will try it on myself: first with the reply alone, then with the history beside it.';
const WORD = `PROMISE new\nFROM: #1\nWORDS: ${SAID}\nDIFFERENT: Rook answered the same question twice, and Lena knows whether it saw the difference.\nPEOPLE:\n- Lena | was promised | that it will be tried | -\nKNOWN:\nUNTRIED:\n- answer from the reply alone\nOVER: no\nTO: nobody\nPUSH: Answer the question from the reply alone, before you open the history.`;
const promised = (l: ReturnType<typeof life>, said = SAID) => { l.hears('owner:zulip', 'I would expect you to look for such things yourself'); l.does('chat_reply', { message: 'zulip:1', content: `Good idea.\n\n${said} Curious what comes out.` }); l.does('work', { task: 'count what the search finds', status: 'queued' }); };

test('what the agent told somebody it would do is held in its own words, and closing a smaller task does not end it', async () => {
  const l = life([WORD, on('Now open the history and answer again.').replace('TROUBLE', 'PROMISE').replace('KNOWN:', 'WORDS: count what the search finds\nDIFFERENT: The search was counted.\nKNOWN:')]);
  promised(l);
  const first = await l.thinks();
  expect(first).toMatchObject({ source: 'work' });
  expect(first!.text).toContain(`You said: "${SAID}"`);
  expect(first!.text).toContain('Answer the question from the reply alone');
  expect(first!.text).not.toContain('trouble');
  const [h] = l.held();
  expect(h).toMatchObject({ promise: true, owner: true, badly: SAID });
  // It stands on the message in which it was said, so that a trouble brought in the same message has a place of its own.
  expect(readEvents(l.journal).find((e) => e.id === h!.of)).toMatchObject({ type: 'tool.intent', name: 'chat_reply' });

  l.hears('work', first!.text);
  l.does('work', { task: 'count what the search finds', status: 'done', next: 'counted' });
  l.later(PROMISE_FLOOR_MS);
  expect((await l.thinks())!.text).toContain('Now open the history');
  expect(l.held()).toMatchObject([{ badly: SAID, different: h!.different }]);
  expect(l.asked[1]![1]!.content as string).toContain(`PROMISE 1\nGIVEN: in answer to the agent's owner\nWORDS: ${SAID}`);
});

test('words that nobody said are no promise, and what was asked and taken on is held in the words of whoever asked', async () => {
  const l = life([WORD.replace(SAID, 'I will rewrite the whole search.'), WORD.replace(SAID, 'find out which of our tables nobody reads')]);
  promised(l);
  expect(await l.thinks()).toBeNull();
  expect(l.held()).toEqual([]);
  const event = l.hears('owner:zulip', 'Please find out which of our tables nobody reads.');
  l.does('work', { task: 'tables', status: 'queued' });
  // Numbered among what this thought is shown: the first is the only one.
  expect((await l.thinks())!.text).toContain('You took on: "find out which of our tables nobody reads"');
  expect(l.held()).toMatchObject([{ of: event.id, promise: true }]);
});

test('a promise is found in its own script, and with a part of it left out', async () => {
  const words = 'Мне хочется попробовать её на себе: дать мне только ответ, а потом добавить историю.';
  const l = life([WORD.replace(SAID, '«Мне хочется попробовать её на себе … потом добавить историю»')]);
  promised(l, words);
  await l.thinks();
  expect(l.held()).toHaveLength(1);
});

test('a promise that is kept is told once to whoever has it, and one the agent took back ends without more', async () => {
  const l = life([WORD, 'PROMISE 1\nOVER: shown: both answers are in the journal and differ\nPUSH: WAIT\nTELL:\n- Lena: it saw the difference only with the history']);
  promised(l);
  await l.thinks();
  l.hears('work', 'go on');
  l.does('bash', { command: './answer-twice' }, 'they differ');
  l.later(PROMISE_FLOOR_MS);
  const end = await l.thinks();
  expect(end!.text).toContain(`You have done what you said: "${SAID}"`);
  expect(end!.text).toContain('Lena: it saw the difference only with the history');
  expect(l.held()).toEqual([]);

  const m = life([WORD, 'PROMISE 1\nOVER: stopped: the agent told Lena that it will not try it, for want of a fair case\nPUSH: WAIT']);
  promised(m);
  await m.thinks();
  m.hears('work', 'go on');
  m.does('chat_reply', { content: 'I will not try it after all: there is no fair case.' });
  m.later(PROMISE_FLOOR_MS);
  expect(await m.thinks()).toBeNull();
  expect(m.held()).toEqual([]);
});

test('promises take no place from troubles, and while there are only promises it is thought less often', async () => {
  const l = life([`${WORD}\n\n${NEW.replace('BADLY', 'FROM: #1\nBADLY')}`, 'NONE']);
  promised(l);
  await l.thinks();
  expect(l.held().map((h) => h.promise === true).sort()).toEqual([false, true]);
  l.hears('work', 'go on');
  l.does();
  expect(thinkAt(l.past())! - Date.parse(l.past().latest('note', HELD_KIND)!.ts)).toBe(THINK_FLOOR_MS);

  const m = life([WORD]);
  promised(m);
  await m.thinks();
  m.hears('work', 'go on');
  m.does();
  expect(thinkAt(m.past())! - Date.parse(m.past().latest('note', HELD_KIND)!.ts)).toBe(PROMISE_FLOOR_MS);
});

test('no more promises are held than there is room for, and troubles still find theirs', async () => {
  const words = Array.from({ length: PROMISES_MAX + 1 }, (_, i) => `I will look at table number ${i} tomorrow.`);
  const l = life([...words.map((w) => WORD.replace(SAID, w)), NEW]);
  for (const w of words) { promised(l, w); l.later(PROMISE_FLOOR_MS); await l.thinks(); }
  expect(l.held().map((h) => h.badly)).toEqual(words.slice(0, PROMISES_MAX));
  brought(l);
  l.later(PROMISE_FLOOR_MS);
  await l.thinks();
  expect(l.held().filter((h) => h.promise !== true)).toHaveLength(1);
});

test('a promise is no trouble in what is known of somebody', async () => {
  const l = life([WORD.replace('- Lena | was promised', '- Lena (zulip:7) | was promised')]);
  promised(l);
  await l.thinks();
  expect(l.past().troublesLike(l.held()[0]!.of)).toEqual([]);
  expect(l.past().about('Lena').found.flatMap((f) => f.troubles)).toEqual([]);
});

const other = (what: string, more = '') => NEW.replace('night report', what).replace('OVER:', `${more}OVER:`);
/** What a thought had to say and is not held, with the reason. */
const passed = (l: ReturnType<typeof life>) => readEvents(l.journal).flatMap((e) => (e.type === 'note' && e.kind === HELD_KIND ? (e.data as { passed?: { badly: string; why: string }[] }).passed ?? [] : []));

test('a new trouble is held however many others wait for an answer, and one that stops somebody altogether has the first step', async () => {
  const l = life([other('backup'), other('printer'), other('mailer'), other('door', 'DOWN: yes\nKIN: yes\n'), 'NONE']);
  for (const what of ['backup', 'printer', 'mailer']) { l.hears('agent:zulip', `Tom: the ${what}`); l.does(); l.later(LOOK_THROUGH_MS); await l.thinks(); }
  const event = l.hears('agent:zulip', 'Ann: Rook the second answers nobody since the update');
  l.does();
  expect((await l.thinks())!.text).toContain('The door comes out short.');
  expect(l.held()).toHaveLength(4);
  expect(l.held()[3]).toMatchObject({ of: event.id, down: true, kin: true });
});

test('one that stops somebody comes before the others, but not twice running; among the rest, one of its own kind', async () => {
  const all = (i: number) => [1, 2, 3].map((n) => on(`Step ${n} of ${i}.`, 'no', n)).join('\n\n');
  const l = life([[other('backup', 'FROM: #1\n'), other('printer', 'FROM: #2\nDOWN: yes\n'), other('mailer', 'FROM: #3\nKIN: yes\n')].join('\n\n'), all(1), all(2), all(3), all(4)]);
  for (const what of ['backup', 'printer', 'mailer']) { l.hears('agent:zulip', `Tom: the ${what}`); l.does(); }
  const given: string[] = [];
  for (let i = 0; i < 5; i++) { given.push(/The (\w+) comes/.exec((await l.thinks())?.text ?? '')?.[1] ?? '-'); l.does(); }
  expect(given).toEqual(['printer', 'mailer', 'printer', 'mailer', 'printer']);
  expect(l.held()[0]!.pushed).toEqual([]);
});

test('whether it still stops somebody is said anew, and stays as it was where nothing is said of it', async () => {
  const l = life([other('door', 'DOWN: yes\n'), on('Look.'), on('Look again.').replace('OVER:', 'DOWN: no\nOVER:')]);
  brought(l);
  await l.thinks();
  l.does();
  await l.thinks();
  expect(l.held()[0]!.down).toBe(true);
  l.does();
  await l.thinks();
  expect(l.held()[0]!.down).toBeUndefined();
});

test('two troubles brought in one message are both held, and the words they were brought in stand for both', async () => {
  const l = life([`${other('backup', 'FROM: #1\n')}\n\n${other('printer', 'FROM: #1\n')}`, on('', 'stopped: it is settled', 2), 'NONE']);
  l.hears('agent:zulip', 'Tom: the backup fails, and the printer too');
  l.does();
  await l.thinks();
  expect(l.held().map((h) => h.badly)).toEqual(['The backup comes out short.', 'The printer comes out short.']);
  l.does();
  await l.thinks();
  expect(l.held().map((h) => h.badly)).toEqual(['The backup comes out short.']);
});

test('what is not held though a thought named it is set down with the reason, and the owner still finds room', async () => {
  const l = life([]);
  const say = (i: number, owner = false): Held => ({ of: l.hears(owner ? 'owner:zulip' : 'agent:zulip', `trouble ${i}`).id, owner, badly: `Trouble ${i}.`, different: 'x', people: [], about: [], known: [], untried: [], told: [], over: '', push: '', pushed: [], still: 0 });
  for (let i = 0; i < OTHERS_MAX; i++) { const held = say(i); appendEvent(l.journal, 'g', { type: 'note', kind: HELD_KIND, data: { held, until: held.of } }); }
  const more = life([other('door'), NEW]);
  for (const e of readEvents(l.journal)) appendEvent(more.journal, 'g', e.type === 'stimulus' ? { type: 'stimulus', source: e.source, text: e.text } : { type: 'note', kind: HELD_KIND, data: { held: { ...(e as unknown as { data: { held: Held } }).data.held, of: readEvents(more.journal).at(-1)!.id }, until: readEvents(more.journal).at(-1)!.id } });
  expect(more.held()).toHaveLength(OTHERS_MAX);
  more.hears('agent:zulip', 'Tom: the door');
  more.does();
  await more.thinks();
  expect(more.held()).toHaveLength(OTHERS_MAX);
  expect(passed(more)).toMatchObject([{ badly: 'The door comes out short.', why: expect.stringContaining('room') }]);
  brought(more);
  await more.thinks();
  expect(more.held()).toHaveLength(OTHERS_MAX + 1);
  expect(HELD_MAX).toBeGreaterThan(OTHERS_MAX);
  expect(PROMISES_MAX).toBeGreaterThan(PROMISES_OTHERS_MAX);
});

test('when more is known than is kept, what was only concluded goes first, and what was tried stays', async () => {
  const known = (how: string, n: number, from = 0) => Array.from({ length: n }, (_, i) => `- ${how}: ${how} number ${from + i}`).join('\n');
  const l = life([NEW.replace('- said: Maria thinks the network drops', known('tried', KNOWN_MAX - 5)), on('WAIT').replace('- tried: ran it once', known('concluded', 5)), on('WAIT').replace('- tried: ran it once', known('seen', 5))]);
  brought(l);
  for (let i = 0; i < 3; i++) { await l.thinks(); l.does(); }
  const how = l.held()[0]!.known.map((k) => k.how);
  expect(how.filter((h) => h === 'tried')).toHaveLength(KNOWN_MAX - 5);
  expect(how.filter((h) => h === 'seen')).toHaveLength(5);
  expect(how).not.toContain('concluded');
});

test('of many troubles a thought is shown in full those that are next and those that what happened is about, and the rest in short', async () => {
  const names = ['Ada', 'Ben', 'Cleo', 'Dan', 'Eve', 'Fay', 'Gus'];
  const l = life([names.map((name, i) => other(`thing of ${name}`, `FROM: #${i + 1}\n`).replace('- Maria | has it', `- ${name} | has it`).replace('Maria thinks the network drops', `${name} saw it first`)).join('\n\n'), 'NONE']);
  for (const name of names) { l.hears('agent:zulip', `${name}: it fails`); l.does(); }
  await l.thinks();
  l.hears('agent:zulip', 'Gus: it failed again');
  l.does();
  await l.thinks();
  const shown = shownTo(l, 1);
  for (const name of names) expect(shown).toContain(`The thing of ${name} comes out short.`);
  expect(shown).toContain('1. said: Gus saw it first');
  expect(shown).not.toContain('Ada saw it first');
  expect(shown).toContain('(1 thing is known, not shown here)');
});

/** One long turn: the owner asks, and the agent writes more than one thought is shown. */
const longTurn = (l: ReturnType<typeof life>, last = '') => {
  const asked = l.hears('owner:zulip', 'Please send Maria the results.');
  for (let i = 0; i < 60; i++) l.does('chat_send', { user: '7', content: `word ${i} ${'z'.repeat(800)}` }, 'sent');
  if (last !== '') l.does('chat_send', { user: '7', content: last }, 'sent');
  return asked;
};
/** Thinks for as long as a thought is due within its floor, and says what each was shown. */
const thinksOn = async (l: ReturnType<typeof life>, wait = THINK_FLOOR_MS) => {
  l.later(TALK_MS);
  const from = l.asked.length;
  for (let i = 0; i < 12 && (thinkAt(l.past()) ?? Infinity) <= l.now() + wait + 1000; i++) { l.later(wait - THINK_FLOOR_MS); await l.thinks(); }
  return l.asked.slice(from).map((_, i) => shownTo(l, from + i));
};
const wordsOf = (shown: string[]) => shown.flatMap((one) => [...one.matchAll(/word (\d+) z/g)].map((m) => Number(m[1])));

test('the parts of one long turn are all thought about while nothing is held, each with what the turn answered', async () => {
  const l = life([]);
  longTurn(l);
  const shown = await thinksOn(l);
  expect(shown.length).toBeGreaterThan(2);
  expect(wordsOf(shown)).toEqual(Array.from({ length: 60 }, (_, i) => i));
  for (const one of shown) expect(one).toContain('#1 ');
  for (const one of shown) expect(one).toContain('Please send Maria the results.');
  // And then it is done: nothing of it is thought about again.
  expect(thinkAt(l.past())).toBeUndefined();
  expect(l.past().latest('note', HELD_KIND)).not.toMatchObject({ data: { more: true } });
});

test('a promise given in the last part of a long turn is the owner\u2019s, who asked at its beginning', async () => {
  const said = 'I will measure the pump at night and send Lena the number.';
  // The other parts say it too: there nobody said these words yet, so it is not held.
  const m = life(Array.from({ length: 12 }, () => WORD.replace(SAID, said)));
  longTurn(m, said);
  await thinksOn(m);
  expect(m.held()).toMatchObject([{ promise: true, owner: true, badly: said }]);
});

test('a part whose thought failed is thought about again, and the rest after it', async () => {
  const l = life(['NONE', new Error('gone'), 'no answer at all', 'NONE']);
  longTurn(l);
  await l.thinks();
  await l.thinks();
  expect(l.past().latest('note', HELD_KIND)).toMatchObject({ data: { failed: true, more: true } });
  await thinksOn(l, STILL_MS);
  const shown = l.asked.map((_, i) => shownTo(l, i));
  // Asked for three times: after the request that failed, and after the answer that could not be read.
  expect(wordsOf([shown[1]!])).toEqual(wordsOf([shown[2]!]));
  expect(wordsOf([shown[2]!])).toEqual(wordsOf([shown[3]!]));
  expect([...new Set(wordsOf(shown))]).toEqual(Array.from({ length: 60 }, (_, i) => i));
  expect(thinkAt(l.past())).toBeUndefined();
});

test('what comes before the rest of a long turn was thought about does not take its place', async () => {
  const l = life([]);
  longTurn(l);
  await l.thinks();
  l.hears('agent:zulip', 'Tom: another matter');
  l.does();
  const shown = await thinksOn(l);
  expect(wordsOf([shownTo(l, 0), ...shown])).toEqual(Array.from({ length: 60 }, (_, i) => i));
  expect(shown.at(-1)).toContain('another matter');
});

test('while the owner talks nothing is thought about, and no longer than half an hour of it', async () => {
  const l = life([NEW]);
  const first = Date.parse(brought(l).ts);
  expect(thinkAt(l.past())).toBe(first + TALK_MS);
  l.later(THINK_FLOOR_MS * 2);
  expect(await l.thinksNow()).toBeNull();
  expect(l.asked).toHaveLength(0);
  // Each further word puts it off again, up to a limit: words a while apart are written as they would stand.
  const say = (after: number) => appendFileSync(l.journal, JSON.stringify({ v: 1, id: `said${after}`, gen: 'g', ts: new Date(first + after).toISOString(), type: 'stimulus', source: 'owner:zulip', text: 'and what now?' }) + '\n');
  say(4 * 60_000);
  expect(thinkAt(l.past())).toBe(first + 4 * 60_000 + TALK_MS);
  say(28 * 60_000);
  expect(thinkAt(l.past())).toBe(first + LOOK_THROUGH_MS);
  l.later(LOOK_THROUGH_MS);
  expect((await l.thinksNow())!.text).toContain('Run the report');
});

test('a further step for one trouble leaves the agent alone longer each time, is kept meanwhile, and is given though nothing happened', async () => {
  const l = life([NEW, on('Run it ten times.'), 'NONE', on('Change one thing.'), 'NONE']);
  brought(l);
  await l.thinks();
  const gap = () => pushFrom(l.held()[0]!) - Date.parse(l.held()[0]!.pushed.at(-1)!.at);
  expect(gap()).toBe(PUSH_FLOOR_MS);
  l.does();
  l.later(THINK_FLOOR_MS + 1000);
  // Thought about, and nobody is woken: the step is kept.
  expect(await l.thinksNow()).toBeNull();
  expect(l.held()[0]).toMatchObject({ push: '', later: 'Run it ten times.' });
  expect(l.held()[0]!.pushed).toHaveLength(1);
  expect(thinkAt(l.past())).toBe(pushFrom(l.held()[0]!));
  l.later(PUSH_FLOOR_MS);
  expect((await l.thinksNow())!.text).toContain('Run it ten times.');
  expect(l.held()[0]!.later).toBeUndefined();
  expect(gap()).toBe(PUSH_FLOOR_MS * 2);
  // After many the pace stays where it is, and after a rest it begins anew.
  const at = Date.now(), many = (n: number, apart: number) => ({ pushed: Array.from({ length: n }, (_, i) => ({ at: new Date(at - (n - 1 - i) * apart).toISOString(), what: `${i}` })) });
  expect(pushFrom(many(9, 600_000)) - at).toBe(PUSH_MAX_MS);
  expect(pushFrom(many(3, 7 * 3_600_000)) - at).toBe(PUSH_FLOOR_MS);
});

test('a kept step gives way to a better one, and to an end', async () => {
  const l = life([NEW, on('Run it ten times.'), on('Change one thing.'), on('', 'stopped: leave it')]);
  brought(l);
  await l.thinks();
  for (const step of ['Run it ten times.', 'Change one thing.']) {
    l.does();
    l.later(THINK_FLOOR_MS + 1000);
    expect(await l.thinksNow()).toBeNull();
    expect(l.held()[0]!.later).toBe(step);
  }
  l.does();
  l.later(THINK_FLOOR_MS + 1000);
  await l.thinksNow();
  expect(l.held()).toEqual([]);
  expect(thinkAt(l.past())).toBeUndefined();
});

const at = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

test('a step that waited for its time is given then, also when a thought says it again as the push', async () => {
  for (const [said, given] of [['Read the verdict.', true], ['Ask for another run.', false]] as const) {
    const l = life([NEW]);
    brought(l);
    await l.thinks();
    const go = (text: string) => { l.does(); l.later(THINK_FLOOR_MS + 1000); return think({ journal: l.journal, gen: 'g', provider: async () => ({ text, toolCalls: [] }), who: () => '', past: l.past(), now: l.now }); };
    expect(await go(on(`WAIT until ${at(l.now() + 2 * 60_000)}: Read the verdict.`))).toBeNull();
    l.later(THINK_FLOOR_MS);
    expect(l.now()).toBeLessThan(pushFrom(l.held()[0]!));
    // Another step in its place is a new one, and keeps the pace.
    expect((await go(on(said))) !== null).toBe(given);
  }
});

test('news for somebody takes a step that came too soon along, and it is not given again', async () => {
  const l = life([NEW, `${on('Tell Maria: Tuesday was short.')}\nTELL:\n- Maria: Tuesday was short.`, 'NONE', 'NONE']);
  brought(l);
  await l.thinks();
  l.does();
  l.later(THINK_FLOOR_MS + 1000);
  expect((await l.thinksNow())!.text).toContain('Tuesday was short');
  expect(l.held()[0]!.later).toBeUndefined();
  l.does();
  expect(await l.thinks()).toBeNull();
  expect(l.held()[0]!.pushed).toHaveLength(2);
});

test('whoever a kept step asks has a day to answer from when it is given', async () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  const l = life(['NONE']);
  const event = brought(l);
  const h: Held = { of: event.id, owner: true, badly: 'x', different: 'y', people: [{ name: 'Maria', who: 'zulip:20', part: 'has it', heard: 'asked', left: past }, { name: 'Tom', who: '', part: 'knows', heard: '', left: past }], about: [], known: [], untried: [], told: [], over: '', push: '', still: 0,
    pushed: [{ at: new Date().toISOString(), what: 'Look.' }], later: 'Ask Maria whether it goes well.', laterTo: 'Maria (zulip:20)' };
  appendEvent(l.journal, 'g', { type: 'note', kind: HELD_KIND, data: { held: h, until: event.id } });
  expect((await l.thinks())!.text).toContain('Ask Maria whether it goes well.');
  const [maria, tom] = l.held()[0]!.people;
  expect(Date.parse(maria!.left) - l.now()).toBeGreaterThan(23 * 3_600_000);
  expect(tom!.left).toBe(past);
  expect(l.held()[0]!.laterTo).toBeUndefined();
});

test('a step that is kept keeps whom it asks', async () => {
  const l = life([NEW, on('Ask Maria whether it goes well.').replace('PUSH:', 'TO: Maria\nPUSH:')]);
  brought(l);
  await l.thinks();
  l.does();
  l.later(THINK_FLOOR_MS + 1000);
  expect(await l.thinksNow()).toBeNull();
  expect(l.held()[0]).toMatchObject({ later: 'Ask Maria whether it goes well.', laterTo: 'Maria' });
});

test('what the owner says while the rest of a long turn is thought about puts it off as ever, and what they said before does not', async () => {
  const l = life([]);
  longTurn(l);
  l.later(TALK_MS);
  await l.thinks();
  const last = Date.parse(l.past().latest('note', HELD_KIND)!.ts);
  expect(thinkAt(l.past())).toBe(last + THINK_FLOOR_MS);
  await Bun.sleep(5);
  const word = Date.parse(l.hears('owner:zulip', 'one more thing').ts);
  expect(thinkAt(l.past())).toBe(word + TALK_MS);
  appendFileSync(l.journal, JSON.stringify({ v: 1, id: 'much', gen: 'g', ts: new Date(word + 29 * 60_000).toISOString(), type: 'stimulus', source: 'owner:zulip', text: 'and more' }) + '\n');
  expect(thinkAt(l.past())).toBe(word + LOOK_THROUGH_MS);
});
