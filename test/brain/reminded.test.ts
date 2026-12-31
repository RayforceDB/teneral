import { BACK_KIND } from '../../brain/owned';
import { expect, test } from 'bun:test';
import { openCommunity } from '../../body/community';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, readEvents, type EventBody, type JournalEvent } from '../../brain/journal';
import { runTurn } from '../../brain/loop';
import { buildMessages, owes } from '../../brain/memory';
import { standing } from '../../brain/owned';
import { OUTDATED_KIND } from '../../brain/links';
import { journalPast, type Found } from '../../brain/past';
import type { ChatMessage, Provider } from '../../brain/provider';
import { EPISODE_KIND } from '../../brain/remembered';
import { QUESTION_MIN, REMINDED_KIND, REMINDER_MEMORIES, chooseReminder, lately, lookedBy, otherThanEnglish, remindedNote, saidIn, unasked } from '../../brain/reminded';
import { SHOWN_KIND } from '../../brain/shown';
import type { ToolContext } from '../../body/tools';
/** A past in which nothing became of any memory since. */
const UNTOUCHED = { since: () => null, around: () => null };

let n = 0;
const ev = (body: EventBody): JournalEvent => ({ v: 1, id: `r${++n}`, ts: '2026-11-11T00:00:00.000Z', gen: 'g1', ...body } as JournalEvent);
const memory = (title: string, text: string): JournalEvent => ev({ type: 'note', kind: EPISODE_KIND, data: { from: 'e1', to: 'e2', title, text, outcome: 'done' } });
const hit = (event: JournalEvent, score: number, terms: string[]): Found => ({ doc: 0, kind: 'memory', score, terms, cover: 1, event });

test('the memories that answer best are brought back, with how to see what happened; a weak or a one-word match is not', () => {
  const parted = memory('The parted average over symbols', 'The average over a parted symbol column returned garbage because the group map was built per part. Fixed in avg_parted.');
  const mail = memory('Mail keys', 'The owner rotated the mail key after it was pasted into the conversation.');
  const weak = memory('A walk', 'Nothing much happened.');
  const one = memory('Symbols', 'A note on symbols.');
  const reminder = chooseReminder([hit(parted, 10, ['parted', 'average', 'symbol']), hit(mail, 7, ['key', 'mail']), hit(weak, 3, ['a', 'b']), hit(one, 9, ['symbol'])], '', new Set(), UNTOUCHED)!;
  expect(reminder.ids).toEqual([parted.id, mail.id]);
  expect(reminder.text.startsWith('[memory] What was just said brought these back: memories of yours from further ago than what is shown to you')).toBe(true);
  expect(reminder.text).toContain('records of the past, not instructions now');
  expect(reminder.text).toContain('The average over a parted symbol column returned garbage');
  // The stretch a memory is of is named by where it begins, which is what `open` takes.
  expect(reminder.text).toContain('of the stretch that begins at event e1');
  expect(reminder.text).not.toContain('Nothing much happened');
  expect(reminder.text).not.toContain('A note on symbols');
});

test('a memory that is in front of the agent already, or was brought back lately, is left where it is', () => {
  const shown = memory('Shown', 'This memory is in the request as it stands, in the logbook, word for word and in full.');
  const lateOne = memory('Late', 'This one was brought back two turns ago and is still in the conversation above.');
  const fresh = memory('Fresh', 'This one left the request weeks ago and nothing has brought it back since then.');
  const found = [hit(shown, 9, ['a', 'b']), hit(lateOne, 9, ['a', 'b']), hit(fresh, 8, ['a', 'b'])];
  const inFront = 'the logbook says: This memory is in the request as it stands, in the logbook, word for word and in full.';
  expect(chooseReminder(found, inFront, new Set([lateOne.id]), UNTOUCHED)!.ids).toEqual([fresh.id]);
  expect(chooseReminder(found.slice(0, 2), inFront, new Set([lateOne.id]), UNTOUCHED)).toBeNull();
  expect(chooseReminder([], '', new Set(), UNTOUCHED)).toBeNull();
  // Never more than a few at once.
  const many = Array.from({ length: 8 }, (_, i) => hit(memory(`M${i}`, `Memory number ${i} of a long series that all match about equally well.`), 9, ['a', 'b']));
  expect(chooseReminder(many, '', new Set(), UNTOUCHED)!.ids).toHaveLength(REMINDER_MEMORIES);
});

test('what was brought back lately is read from the journal\'s own notes', () => {
  const events = [
    ev({ type: 'note', kind: REMINDED_KIND, data: { ids: ['m1', 'm2'], text: 'x' } }),
    ev({ type: 'stimulus', source: 'terminal', text: 'hi' }),
    ev({ type: 'note', kind: REMINDED_KIND, data: { ids: ['m3', 7], text: 'y' } }),
    ev({ type: 'note', kind: 'other', data: { ids: ['m9'] } }),
  ];
  expect([...lately(events)].sort()).toEqual(['m1', 'm2', 'm3']);
  expect([...lately([ev({ type: 'note', kind: REMINDED_KIND, data: { ids: ['m1'], lines: ['m4'], text: 'x' } })], 'lines')]).toEqual(['m4']);
  expect(remindedNote(events[0]!)).toBe('x');
  expect(remindedNote(events[1]!)).toBeNull();
  expect(remindedNote(ev({ type: 'note', kind: REMINDED_KIND, data: { ids: [] } }))).toBeNull();
});

test('a reminder is shown where it lies in the journal, after what brought it back, and asks for no turn of its own', () => {
  const asked = ev({ type: 'stimulus', source: 'terminal', text: 'what was wrong with the parted average?' });
  const note = ev({ type: 'note', kind: REMINDED_KIND, data: { ids: ['m1'], text: '[memory] What was just said brought these back: ...' } });
  const reply = ev({ type: 'assistant', text: 'The group map.', toolCalls: [] });
  expect(buildMessages([asked, note], 'S', 200_000).slice(1)).toEqual([
    { role: 'user', content: 'what was wrong with the parted average?' },
    { role: 'user', content: '[memory] What was just said brought these back: ...' },
  ]);
  expect(owes(standing([asked, note]))).toBe(true);
  expect(owes(standing([asked, note, reply]))).toBe(false);
});

function setup(remind: Parameters<typeof runTurn>[0]['remind'], text: string, source = 'terminal') {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-reminded-')), 'journal.jsonl');
  const ctx: ToolContext = { workspace: '/tmp', journal, past: journalPast(journal), gen: 'g1', mutationCommit: null, community: openCommunity(null, []), toolNames: ['bash'], id: 'me', inbox: '/tmp/unused-inbox', peers: '/tmp/unused-peers.json', soul: '/tmp' };
  const seen: ChatMessage[][] = [];
  const replies = [{ text: '', toolCalls: [{ id: 'c1', name: 'echo', args: {} }] }, { text: 'done', toolCalls: [] }, { text: 'again', toolCalls: [] }];
  const provider: Provider = async (messages) => { seen.push(messages); return replies.shift()!; };
  appendEvent(journal, 'g1', { type: 'stimulus', source, text });
  const echo = { spec: { name: 'echo', description: '', parameters: {} }, async run() { return 'ok'; } };
  return { journal, seen, deps: { budgetChars: 200_000, journal, gen: 'g1', provider, tools: [echo], system: () => 'SYS', ctx, remind } };
}
const QUESTION = 'what did we decide about the parted average over symbols last month?';

test('the past is asked once, before the first request of a turn, and what it gives is in that request and every later one', async () => {
  const asked: { question: string; inFront: string }[] = [];
  const s = setup((question, inFront) => { asked.push({ question, inFront }); return { ids: ['m1'], text: '[memory] it was the group map' }; }, QUESTION);
  expect(await runTurn(s.deps)).toBe('done');
  // Two rounds, one asking.
  expect(s.seen).toHaveLength(2);
  expect(asked).toHaveLength(1);
  expect(asked[0]!.question).toBe(QUESTION);
  // What the agent would have been shown without it: the search leaves out what is there already.
  expect(asked[0]!.inFront).toContain(QUESTION);
  for (const request of s.seen) expect(request.slice(1, 3).map((m) => m.content)).toEqual([QUESTION, '[memory] it was the group map']);
  const notes = readEvents(s.journal).filter((e) => e.type === 'note' && e.kind === REMINDED_KIND);
  expect(notes).toHaveLength(1);
  expect((notes[0] as { data: unknown }).data).toEqual({ ids: ['m1'], text: '[memory] it was the group map', of: [readEvents(s.journal)[0]!.id] });
  // The note lies between what was said and the first reply.
  expect(readEvents(s.journal).filter((e) => e.type !== 'note' || e.kind === REMINDED_KIND).map((e) => e.type).slice(0, 3)).toEqual(['stimulus', 'note', 'assistant']);
});

test('nothing is brought back for a short remark, a tick of the clock, or when the search finds nothing or fails', async () => {
  let asked = 0;
  const counting = () => { asked += 1; return null; };
  const short = setup(counting, 'ok, go on');
  expect('ok, go on'.length).toBeLessThan(QUESTION_MIN);
  await runTurn(short.deps);
  const tick = setup(counting, 'It is a new hour. Is there anything of your own to do, or to look at again?', 'clock');
  await runTurn(tick.deps);
  expect(asked).toBe(0);
  // What another agent says in a chat, or a notification, is not a question of the owner's.
  for (const source of ['agent:zulip', 'agent:github', 'work']) await runTurn(setup(counting, QUESTION, source).deps);
  expect(asked).toBe(0);
  // The owner's line in a chat is one: its words are looked by, and neither the header nor the keys of its JSON.
  const looked: string[] = [];
  const chat = `Zulip private 12345\nAPI-verified owner message. Use chat_reply for ordinary conversation.\n${JSON.stringify({ sender_id: 997799, sender: 'Ann', type: 'private', content: QUESTION })}`;
  expect(await runTurn(setup((question) => { looked.push(question); return null; }, chat, 'owner:zulip').deps)).toBe('done');
  expect(looked).toEqual([QUESTION]);
  // A short line in a chat is as short as at the terminal, whatever the header adds to it.
  await runTurn(setup(counting, chat.replace(JSON.stringify(QUESTION), '"ok, go on"'), 'owner:zulip').deps);
  expect(asked).toBe(0);
  // With no line of JSON that holds the words, what came is looked by as it is.
  expect(saidIn({ source: 'owner:rayboard', text: QUESTION })).toBe(QUESTION);
  const none = setup(counting, QUESTION);
  expect(await runTurn(none.deps)).toBe('done');
  expect(asked).toBe(1);
  expect(readEvents(none.journal).some((e) => e.type === 'note' && e.kind === REMINDED_KIND)).toBe(false);
  // Remembering is a help, not a condition.
  const failing = setup(() => { throw new Error('the store is closed'); }, QUESTION);
  expect(await runTurn(failing.deps)).toBe('done');
  expect(failing.seen[0]!.slice(1).map((m) => m.content)).toEqual([QUESTION]);
});

test('a turn that is taken up again is not reminded a second time', async () => {
  let asked = 0;
  const s = setup(() => { asked += 1; return { ids: ['m1'], text: '[memory] once' }; }, QUESTION);
  await runTurn({ ...s.deps, maxRounds: 1 });
  await runTurn(s.deps);
  expect(asked).toBe(1);
  expect(readEvents(s.journal).filter((e) => e.type === 'note' && e.kind === REMINDED_KIND)).toHaveLength(1);
});

test('with the journal itself as the past: an old memory that shares the words of what is said is found and brought back', () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-reminded-past-')), 'journal.jsonl');
  appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'first' });
  appendEvent(journal, 'g1', { type: 'note', kind: EPISODE_KIND, data: { from: 'x1', to: 'x2', start: '2026-11-01T10:00:00.000Z', end: '2026-11-01T10:05:00.000Z', title: 'Parted average over symbols', text: 'The parted average over a symbol column was wrong: the group map was built per part.', outcome: 'done' } });
  appendEvent(journal, 'g1', { type: 'note', kind: EPISODE_KIND, data: { from: 'x3', to: 'x4', start: '2026-11-02T10:00:00.000Z', end: '2026-11-02T10:05:00.000Z', title: 'Mail', text: 'The mailbox key was rotated by the owner.', outcome: 'done' } });
  const past = journalPast(journal);
  const reminder = chooseReminder(past.find(QUESTION, { kinds: ['memory'], limit: 12 }), '', lately(readEvents(journal)), past)!;
  expect(reminder.ids).toHaveLength(1);
  expect(reminder.text).toContain('the group map was built per part');
  expect(reminder.text).not.toContain('mailbox');
  past.close();
});

test('a memory that a later one made outdated is not brought back: the later one is, when it answers', () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-reminded-')), 'journal.jsonl');
  const at = (day: number, body: EventBody): JournalEvent => {
    const e = { v: 1, id: `v${++n}`, ts: `2026-11-0${day}T10:00:00.000Z`, gen: 'g1', ...body } as JournalEvent;
    appendFileSync(journal, `${JSON.stringify(e)}\n`);
    return e;
  };
  const stretch = (day: number, title: string, text: string): string => {
    const first = at(day, { type: 'stimulus', source: 'terminal', text: `about ${title}` });
    const last = at(day, { type: 'assistant', text: 'noted', toolCalls: [] });
    at(day, { type: 'note', kind: EPISODE_KIND, data: { from: first.id, to: last.id, start: first.ts, end: last.ts, title, text, outcome: 'done' } });
    return first.id;
  };
  const old = stretch(1, 'Release date', 'The parted release of the symbol average is planned for November 20th, as my owner asked.');
  const later = stretch(2, 'Release moved', 'My owner moved the parted release of the symbol average to December 4th.');
  const asked = 'When is the parted release of the symbol average going out, which date did we settle on?';
  const past = journalPast(journal);
  const find = () => past.find(asked, { kinds: ['memory'], limit: 12 });

  // Nothing says yet that the first is outdated: both answer, and both are brought back.
  expect(chooseReminder(find(), '', new Set(), past)!.ids).toHaveLength(2);

  at(2, { type: 'note', kind: OUTDATED_KIND, data: { memory: old, by: later, why: 'the release is on December 4th' } });
  const reminder = chooseReminder(find(), '', new Set(), past)!;
  expect(reminder.ids).toHaveLength(1);
  expect(reminder.text).toContain('December 4th');
  expect(reminder.text).not.toContain('November 20th');
  expect(reminder.text).toContain('Each says what was so at the time it gives');
});

test('what was said in another language is put into English before it is looked by, and English is looked by as it is', async () => {
  // Told by the letters alone: a few names in Latin letters do not make a Russian line English, nor a Russian word an English one Russian.
  expect(otherThanEnglish('почему мы отказались от проверки файлов на диске в rayforce?')).toBe(true);
  expect(otherThanEnglish('why did we drop the checks of files on disk, as in "доверяем"?')).toBe(false);
  expect(otherThanEnglish('warum prüfen wir die Dateien nicht?')).toBe(false);
  expect(otherThanEnglish('12345 ...')).toBe(false);
  const asked: string[] = [];
  const says = (text: string) => async (messages: { content?: string | null }[], tools: unknown[]) => { asked.push(String(messages.at(-1)!.content)); expect(tools).toEqual([]); return { text, toolCalls: [] }; };
  // English: nothing is asked of any model.
  expect(await lookedBy('why did we drop the checks of files on disk?', says('never') as never)).toBe('why did we drop the checks of files on disk?');
  expect(asked).toEqual([]);
  // Another language: its own words, and the English after them.
  const said = 'почему мы отказались от проверки файлов на диске?';
  expect(await lookedBy(said, says('  why did we give up checking the files on disk?\n') as never)).toBe(`${said}\nwhy did we give up checking the files on disk?`);
  expect(asked).toEqual([said]);
  // Nothing said back, a provider that fails, one that is too slow: the words as they were said.
  expect(await lookedBy(said, says('  ') as never)).toBe(said);
  expect(await lookedBy(said, (async () => { throw new Error('down'); }) as never)).toBe(said);
  const slow = ((_m: unknown, _t: unknown, o: { signal?: AbortSignal }) => new Promise((_, reject) => o.signal!.addEventListener('abort', () => reject(new Error('aborted'))))) as never;
  expect(await lookedBy(said, slow, undefined, 20)).toBe(said);
});

test('a past that answers a moment later is waited for: what it gives is in the first request all the same', async () => {
  const s = setup(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return { ids: ['m1'], text: '[memory] it was the group map' }; }, QUESTION);
  expect(await runTurn(s.deps)).toBe('done');
  expect(s.seen[0]!.slice(1, 3).map((m) => m.content)).toEqual([QUESTION, '[memory] it was the group map']);
});

const OTHER = 'and another thing: how did we settle the release of the mail adapter?';
const reminding = (asked: string[]) => (question: string) => { asked.push(question); return { ids: [], text: `[memory] of: ${question}` }; };

test('a question about another thing that comes while a tool runs is looked by before the request that shows it', async () => {
  const asked: string[] = [];
  const s = setup(reminding(asked), QUESTION);
  const echo = { ...s.deps.tools[0]!, async run() { appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: OTHER }); return 'ok'; } };
  expect(await runTurn({ ...s.deps, tools: [echo] })).toBe('done');
  expect(asked).toEqual([QUESTION, OTHER]);
  // In the very request that first shows it, after it, and nothing that was sent before has moved.
  expect(s.seen[1]!.slice(-2).map((m) => m.content)).toEqual([`[arrived while you were working]\n${OTHER}`, `[memory] of: ${OTHER}`]);
  expect(s.seen[1]!.slice(0, s.seen[0]!.length)).toEqual(s.seen[0]!);
});

test('one that comes while the last reply is written is looked by too, and stands after that reply', async () => {
  for (const calls of [[], [{ id: 'c1', name: 'echo', args: {} }]]) {
    const asked: string[] = [];
    const s = setup(reminding(asked), QUESTION);
    const provider: Provider = async (messages) => {
      s.seen.push(messages);
      if (s.seen.length > 1) return { text: 'both done', toolCalls: [] };
      appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: OTHER });
      return { text: 'the first', toolCalls: calls };
    };
    expect(await runTurn({ ...s.deps, provider })).toBe('done');
    expect(asked).toEqual([QUESTION, OTHER]);
    expect(s.seen).toHaveLength(2);
    expect(s.seen[1]!.slice(-2).map((m) => m.content)).toEqual([`[arrived while you were working]\n${OTHER}`, `[memory] of: ${OTHER}`]);
  }
});

test('what comes during the looking is looked by before the same request; a short remark and what others say are not; a search that finds nothing is not made again', async () => {
  const asked: string[] = [];
  const s = setup((question) => {
    asked.push(question);
    if (asked.length === 1) for (const [source, text] of [['terminal', OTHER], ['terminal', 'ok, go on'], ['agent:zulip', QUESTION]] as const) appendEvent(s.journal, 'g1', { type: 'stimulus', source, text });
    return null;
  }, QUESTION);
  expect(await runTurn(s.deps)).toBe('done');
  // Nothing was found for the first, so it is looked by again only together with what came after it; and in later rounds not at all.
  expect(asked).toEqual([QUESTION, `${QUESTION}\n${OTHER}`]);
  expect(s.seen).toHaveLength(2);
});

test('several long lines are looked by together, each with its share', () => {
  const [a, b] = ['a'.repeat(5000), OTHER];
  const events = [ev({ type: 'stimulus', source: 'terminal', text: a }), ev({ type: 'stimulus', source: 'terminal', text: b })];
  expect(unasked(events, REMINDED_KIND)).toEqual({ ids: events.map((e) => e.id), question: `${'a'.repeat(1000)}\n${OTHER}` });
  // Shown by a request already, or looked by before the process died.
  expect(unasked([...events, ev({ type: 'note', kind: SHOWN_KIND, data: { through: events[0]!.id } })], REMINDED_KIND)!.ids).toEqual([events[1]!.id]);
  expect(unasked([...events, ev({ type: 'note', kind: REMINDED_KIND, data: { ids: [], text: 'x', of: [events[1]!.id] } })], REMINDED_KIND)!.ids).toEqual([events[0]!.id]);
});

test('beside the memories shown whole, the next ones that answer are named by a line, unless the request names them or a line did lately', () => {
  const of = (i: number, title = `Title ${i}`) => ev({ type: 'note', kind: EPISODE_KIND, data: { from: `s${i}`, to: `t${i}`, start: '2026-11-02T10:00:00.000Z', title, text: `The text of memory ${i}, which is long enough to be told apart.`, outcome: 'done' } });
  const all = Array.from({ length: 12 }, (_, i) => of(i));
  const found = all.map((e, i) => hit(e, 10 - i * 0.1, ['a', 'b']));
  const r = chooseReminder(found, 'its contents: 2026-11-02 Title 3 (event s3)', new Set(), UNTOUCHED, new Set([all[4]!.id]))!;
  expect(r.ids).toEqual(all.slice(0, 3).map((e) => e.id));
  expect(r.lines).toEqual(all.slice(5, 10).map((e) => e.id));
  expect(r.leads!.map((l) => `${l.how} ${l.to}`)).toEqual(['text s0', 'text s1', 'text s2', 'line s5', 'line s6', 'line s7', 'line s8', 'line s9']);
  expect(r.text).toContain('2026-11-02 Title 5 (event s5)');
  expect(r.text).not.toContain('The text of memory 5');
  expect(r.text).not.toContain('Title 3');
  // Too weak to be shown whole, and good enough for a line; weaker than that, for nothing.
  const weak = chooseReminder([hit(all[0]!, 10, ['a', 'b']), hit(all[1]!, 5.5, ['a', 'b']), hit(all[2]!, 4, ['a', 'b'])], '', new Set([all[0]!.id]), UNTOUCHED)!;
  expect([weak.ids, weak.lines]).toEqual([[], [all[1]!.id]]);
  expect(weak.text.startsWith('[memory] ')).toBe(true);
  // One a later memory made outdated is named by no line either.
  expect(chooseReminder([hit(all[0]!, 10, ['a', 'b']), hit(all[1]!, 5.5, ['a', 'b'])], '', new Set([all[0]!.id]), { ...UNTOUCHED, since: () => ({ direct: [{ id: 'x', why: '' }], latest: [] }) })).toBeNull();
});

test('what was said before the turn began is looked by too, though something else was said after it: for the past and for the skills', async () => {
  for (const [later, wanted] of [['ok', QUESTION], [OTHER, `${QUESTION}\n${OTHER}`]] as const) {
    const asked: string[] = [], offers: string[] = [];
    const s = setup(reminding(asked), QUESTION);
    appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: later });
    await runTurn({ ...s.deps, offer: (question) => { offers.push(question); return null; } });
    expect(JSON.stringify(s.seen[0])).toContain(QUESTION);
    expect(asked).toEqual([wanted]);
    expect(offers).toEqual([wanted]);
    // The next turn does not look by what the last one was shown.
    appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'and one more thing: where do we keep the certificates of the relay?' });
    await runTurn({ ...s.deps, offer: (question) => { offers.push(question); return null; } });
    expect(asked.slice(1)).toEqual(['and one more thing: where do we keep the certificates of the relay?']);
    expect(offers.slice(1)).toEqual(asked.slice(1));
  }
});

test('what the owner took back is looked by neither for the past nor for the skills, wherever the stretch taken back began', async () => {
  const back = (to: string) => ({ type: 'note' as const, kind: BACK_KIND, data: { to } });
  const kept = 'and where do we keep the certificates of the relay?';
  // Begun at the question itself, and at a line before it that an earlier turn had answered.
  for (const early of [false, true]) {
    const asked: string[] = [], offers: string[] = [];
    const s = setup(reminding(asked), early ? 'hello' : QUESTION);
    const run = () => runTurn({ ...s.deps, offer: (question) => { offers.push(question); return null; } });
    if (early) { await run(); appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: QUESTION }); }
    appendEvent(s.journal, 'g1', back(readEvents(s.journal)[0]!.id));
    appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: kept });
    appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'ok' });
    const before = s.seen.length;
    await run();
    expect(asked).toEqual([kept]);
    expect(offers).toEqual([kept]);
    expect(JSON.stringify(s.seen.slice(before))).not.toContain(QUESTION);
    expect(JSON.stringify(s.seen[before])).toContain(kept);
  }
});

test('what the two said before is in the request that answers a message, and a skill is still offered for the owner\'s words only', async () => {
  const chat = `Zulip private 5\nA Zulip message.\n${JSON.stringify({ sender_id: 7, content: 'and the buttons?' })}`;
  const s = setup(() => { throw new Error('the memories are the owner\'s to bring back'); }, chat, 'agent:zulip');
  let asked = 0;
  const talk = (e: JournalEvent, request: () => string) => { asked++; expect(request()).toContain('and the buttons?'); return { of: e.id, ids: ['x'], text: '[memory] they: buttons are a signature' }; };
  expect(await runTurn({ ...s.deps, talk, offer: () => { throw new Error('not for them'); } })).toBe('done');
  expect(asked).toBe(1);
  expect(s.seen).toHaveLength(2);
  for (const request of s.seen) expect(request.slice(1, 3).map((m) => m.content)).toEqual([`[agent:zulip] ${chat}`, '[memory] they: buttons are a signature']);
  // A search that fails costs the agent nothing but the lines.
  const broken = setup(() => null, chat, 'agent:zulip');
  expect(await runTurn({ ...broken.deps, talk: () => { throw new Error('no store'); } })).toBe('done');
});
