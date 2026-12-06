import { expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventBody, JournalEvent } from '../../brain/journal';
import { CHAT_DELIVERED_KIND, chatRoute, known, knownOf, knownStart, knownStep } from '../../brain/known';
import { knownFrom, knownProjection, putsFrom } from '../../brain/known-table';
import { journalPast, storePast, projections } from '../../brain/past';
import { knownAsOf } from '../../brain/frame';
import { journalKnownAsOf } from '../../brain/sleep';
import { openStore } from '../../brain/store';
import { library, ray } from './rayforce';

const real = test.skipIf(library === null);

let n = 0;
const ev = (hour: number, body: EventBody): JournalEvent =>
  ({ v: 1, id: `kt${(++n).toString(36).padStart(6, '0')}`, ts: new Date(Date.parse('2026-11-10T00:00:00.000Z') + hour * 3_600_000 + n).toISOString(), gen: 'g1', ...body }) as JournalEvent;
const note = (hour: number, kind: string, data: Record<string, unknown>) => ev(hour, { type: 'note', kind, data });
const mark = (letter: string, e: JournalEvent): string => `${letter}${e.id.replace(/[^0-9a-zA-Z]/g, '').slice(0, 8)}`;
const line = (e: JournalEvent): string => `${JSON.stringify(e)}\n`;

/** A life in which facts were replaced, forgotten and withdrawn, and intentions of every kind were asked, allowed, worked on and closed. */
function life(): JournalEvent[] {
  const first = ev(0, { type: 'stimulus', source: 'terminal', text: 'hello' });
  const f1 = note(1, 'memory.fact.v1', { text: 'The office is in Lisbon.', source: 'owner', episode: first.id });
  const f2 = note(2, 'memory.fact.v1', { text: 'The office is in Porto.', source: 'owner', episode: first.id, replaces: [f1.id] });
  const f3 = note(2, 'memory.fact.v1', { text: 'Ivan answers for the release.', source: 'seen', episode: first.id, about: 'Ivan Petrov' });
  const f4 = note(3, 'memory.fact.v1', { text: 'The door code is 4711.', source: 'read', episode: first.id });
  const f5 = note(3, 'memory.fact.v1', { text: 'The lift is out of order.', source: 'inferred', episode: first.id });
  const bad = note(3, 'memory.fact.v1', { text: 'No source, so no fact.', episode: first.id });
  const todo = note(4, 'memory.intention.v1', { text: 'Send the report to the owner.', due: '2026-11-12', episode: first.id });
  const ask = note(4, 'memory.intention.v1', { text: 'Which address should the report go to?', origin: 'ask', to: 'the owner, in the terminal' });
  const idea = note(5, 'memory.intention.v1', { text: 'Tidy the notes directory.', origin: 'own', unsure: true });
  const own = note(5, 'memory.intention.v1', { text: 'Look at the failing test again.', origin: 'own' });
  const refused = note(5, 'memory.intention.v1', { text: 'Rewrite the build in another language.', origin: 'own', unsure: true });
  const queued = note(6, 'memory.intention.v1', { text: 'Publish the notes.', status: 'queued', next: 'write the first page', attempts: 0, resumeAt: 0 });
  return [
    first, f1, f2, f3, f4, f5, bad, todo, ask, idea, own, refused, queued,
    // The question is put twice within half a day, which is one asking, and once more a day later, which is another.
    ev(7, { type: 'assistant', text: `A question for you, ${mark('I', ask)}: which address?`, toolCalls: [] }),
    ev(9, { type: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'say', args: { text: `again ${mark('I', ask)} and ${mark('I', idea)}` } }] }),
    ev(40, { type: 'assistant', text: `Still open: ${mark('I', ask)}.`, toolCalls: [] }),
    ev(41, { type: 'assistant', text: 'Nothing to do with any mark.', toolCalls: [] }),
    note(42, 'memory.intention.allowed.v1', { intention: idea.id, words: 'yes, tidy it', source: 'terminal' }),
    note(43, 'memory.work.v1', { intention: queued.id, status: 'waiting', next: 'the owner reads the draft', attempts: 1, resumeAt: 5, checkAt: 9, outcome: 'a draft exists' }),
    note(44, 'memory.intention.done.v1', { intention: todo.id, how: 'sent' }),
    note(44, 'memory.intention.done.v1', { intention: ask.id, how: 'the work address' }),
    note(45, 'memory.intention.done.v1', { intention: refused.id, how: 'the owner said no' }),
    note(45, 'memory.intention.done.v1', { intention: own.id, how: 'not worth it', ended: 'dropped' }),
    // A note of progress that comes after the end changes nothing.
    note(46, 'memory.work.v1', { intention: todo.id, status: 'queued', next: 'send it again', attempts: 2, resumeAt: 0 }),
    note(47, 'memory.forget.v1', { ids: [f4.id] }),
    note(48, 'memory.withdraw.v1', { ids: [f5.id] }),
    ev(49, { type: 'stimulus', source: 'terminal', text: 'thanks' }),
  ];
}

test('the step taken event by event gives what the journal read whole gives', () => {
  const events = life();
  const state = knownStart();
  const changed = events.map((e) => knownStep(state, e));
  expect(knownOf(state)).toEqual(known(events));
  const held = known(events);
  expect(held.facts.map((f) => f.text)).toEqual(['The office is in Porto.', 'Ivan answers for the release.']);
  expect(held.intentions.map((i) => i.text)).toEqual(['Tidy the notes directory.', 'Publish the notes.']);
  expect(held.closed.map((i) => i.ended)).toEqual(['done', 'answered', 'dropped', 'refused']);
  // Something said to the agent changes nothing; a reply does only when it names what waits.
  expect(changed[0]).toBe(false);
  expect(changed.at(-1)).toBe(false);
  expect(events.map((e, i) => (e.type === 'assistant' ? changed[i] : null)).filter((c) => c !== null)).toEqual([true, false, true, false]);
});

real('the tables of the database hold what is known, as the journal read whole gives it', () => {
  const events = life();
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-known-')), 'journal.jsonl');
  writeFileSync(journal, events.slice(0, 14).map(line).join(''));
  const store = openStore(ray(), journal, undefined, [knownProjection()]);
  expect(knownFrom(ray())).toEqual(known(events.slice(0, 14)));
  // As the journal grows the tables follow, one portion or one event at a time.
  let had = 14;
  for (const upTo of [15, 16, 18, 19, 24, events.length]) {
    appendFileSync(journal, events.slice(had, upTo).map(line).join(''));
    had = upTo;
    store.sync();
    store.settle();
    expect(knownFrom(ray())).toEqual(known(events.slice(0, upTo)));
  }
  // What can be asked of the columns: the facts about one person that stand, and what waits for the owner.
  const about = ray().table("(select {from: mem_known_facts where: (and standing (== about \"Ivan Petrov\")) text: text})");
  expect(about.columns.text).toEqual(['Ivan answers for the release.']);
  store.persist();

  // Written out and opened again, they are read back and not made again; what the journal gained meanwhile is taken in.
  const later = note(50, 'memory.fact.v1', { text: 'The kitchen is on the second floor.', source: 'seen', episode: events[0]!.id });
  appendFileSync(journal, line(later));
  const again = knownProjection();
  let stepped = 0;
  const counting = { ...again, step: (e: JournalEvent, seq: number) => { stepped += 1; return again.step(e, seq); } };
  openStore(ray(), journal, undefined, [counting]);
  expect(knownFrom(ray())).toEqual(known([...events, later]));
  // Only the one new event was taken in: the rest came back from the tables as they were written.
  expect(stepped).toBe(1);
}, 30_000);

real('laying out an event does not pay for the tables made from it: they are made when read, and written only when they changed', () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-known-')), 'journal.jsonl');
  const first = ev(0, { type: 'stimulus', source: 'terminal', text: 'hello' });
  writeFileSync(journal, line(first));
  const inner = knownProjection();
  let made = 0;
  const counting = { ...inner, tables: () => { made += 1; return inner.tables(); } };
  const store = openStore(ray(), journal, undefined, [counting]);
  const afterOpen = made;
  for (let i = 0; i < 5; i++) {
    appendFileSync(journal, line(ev(1, { type: 'stimulus', source: 'terminal', text: `more ${i}` })));
    store.sync();
  }
  // Five events laid out, and nothing was asked of the tables.
  expect(made).toBe(afterOpen);
  appendFileSync(journal, line(note(2, 'memory.fact.v1', { text: 'The office is in Lisbon.', source: 'owner', episode: first.id })));
  store.sync();
  expect(made).toBe(afterOpen);
  store.settle();
  expect(knownFrom(ray()).facts.map((f) => f.text)).toEqual(['The office is in Lisbon.']);
  // The very same columns until something changes: that is how the store knows not to send or write them again.
  expect(inner.tables().facts).toBe(inner.tables().facts);
  const before = inner.tables().facts;
  appendFileSync(journal, line(ev(3, { type: 'stimulus', source: 'terminal', text: 'nothing that is known changes' })));
  store.sync();
  store.settle();
  expect(inner.tables().facts).toBe(before);
}, 30_000);

const askSam = () => note(1, 'memory.intention.v1', { origin: 'ask', to: 'Sam (fixture:7)', text: 'Which address?' });
const send = (ask: JournalEvent, args = {}, name = 'chat_send') => ev(2, { type: 'tool.intent', name, callId: 'c', args: { service: 'fixture', user: '7', content: `Which? (${mark('I', ask)})`, ...args } });
const receipt = (hour: number, output = 'Message sent as fixture:10.', ok = true) => ev(hour, { type: 'tool.result', callId: 'c', ok, output });

test('only a complete receipt for the marked send to the intended destination is evidence', () => {
  const ask = askSam(), intent = send(ask), ok = receipt(3);
  for (const events of [
    [ok], [intent], [send(ask, { user: '8' }), ok], [send(ask, { service: 'elsewhere' }), ok],
    [send(ask, { user: undefined, channel: '7' }), ok], [send(ask, { content: mark('I', ask) + 'x' }), ok],
    [send(ask, {}, 'chat_history'), ok], [intent, { ...ok, gen: 'other' }], [intent, { ...ok, within: 'other' }], [intent, { ...ok, callId: 'other' }],
    [intent, receipt(3, 'Message sent as fixture:10.', false), ok], [intent, receipt(3, 'part 2 may or may not have been sent. Already sent: fixture:10')],
    [intent, receipt(3, 'Message sent as elsewhere:10.')], [intent, receipt(3, 'Message sent as fixture:10 (2 parts).')],
  ]) expect(known([ask, ...events]).intentions[0]).toMatchObject({ put: false, puts: 0 });
  expect(known([ask, intent, ok, intent, receipt(4), intent, receipt(27)]).intentions[0]).toMatchObject({ puts: 2 });
});

// Invented participant and content. Only the envelope and opaque receipt have the legacy shape.
const maple = (id = '671', name = 'Maple') => note(0, 'chat.participant.v1', { service: 'zulip', id, name });
const legacyAsk = { ...note(1, 'memory.intention.v1', { origin: 'ask', text: 'Which fixture?', to: 'Maple, in a Zulip DM' }), id: 'ab12cd34-fixture' };
const legacyArgs = { service: 'zulip', channel: '', thread: '', user: '671', question_mark: '', content: 'Which fixture? (Iab12cd34)', choices: [], file: '' };
const legacySend = (overrides = {}) => send(legacyAsk, { ...legacyArgs, ...overrides });
const legacyOk = receipt(3, 'Message sent as zulip:70001.');

test('legacy prose DM needs a unique journal mapping at intent time, an exact mark and a complete receipt', () => {
  const intent = legacySend(), p = maple();
  const put = (...events: JournalEvent[]) => known([legacyAsk, ...events]).intentions[0]?.put;
  expect(put(p, intent, maple('847'), legacyOk)).toBe(true); // later ambiguity does not rewrite delivery
  for (const events of [
    [intent, p, legacyOk], [maple('847'), intent, legacyOk], [p, maple('847', 'MAPLE'), intent, legacyOk],
    [p, maple('671', 'Birch'), intent, legacyOk], [p, legacySend({ user: '0671' }), legacyOk],
    [p, intent, intent, legacyOk], [p, legacySend({ channel: '671' }), legacyOk], [p, legacySend({ thread: 'somewhere' }), legacyOk],
    [p, { ...legacyAsk, id: 'ab12cd34-other' }, intent, legacyOk], [p, intent, { ...legacyOk, ok: false }, legacyOk],
    [p, intent, receipt(3, 'Message sent as zulip:invalid.')], [p, intent, receipt(3, 'part 2 was not sent')],
  ]) expect(put(...events)).toBe(false);
});

real('a checkpoint between chat_send and its receipt survives restart; historical puts use result sequence', () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-send-')), 'journal.jsonl');
  const ask = legacyAsk, intent = legacySend(), result = legacyOk;
  writeFileSync(journal, [ask, maple()].map(line).join(''));
  openStore(ray(), journal, undefined, [knownProjection()]);
  appendFileSync(journal, line(intent));
  openStore(ray(), journal, undefined, [knownProjection()]);
  expect(knownFrom(ray()).intentions[0]?.put).toBe(false);
  appendFileSync(journal, line(result));
  openStore(ray(), journal, undefined, [knownProjection()]);
  expect(knownFrom(ray())).toEqual(known([ask, maple(), intent, result]));
  expect(knownFrom(ray()).intentions[0]).toMatchObject({ put: true, putAt: result.ts, puts: 1 });
  expect(putsFrom(ray())).toEqual([{ seq: 3, ids: [ask.id], ts: result.ts }]);
});

test('legacy marked terminal reply control', () => {
  const ask = note(0, 'memory.intention.v1', { origin: 'ask', text: 'Which fixture?', to: 'the owner, in the terminal' });
  const reply = ev(1, { type: 'assistant', text: `Which fixture? (${mark('I', ask)})`, toolCalls: [] });
  expect(known([ask, reply]).intentions[0]).toMatchObject({ put: true, putAt: reply.ts, puts: 1 });
});

real('file and DB agree now and at each historical receipt boundary', () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'receipt-parity-')), 'journal.jsonl');
  const send = legacySend();
  const back = note(4, 'memory.back.v1', { to: send.id });
  const events = [maple(), legacyAsk, send, legacyOk, back];
  writeFileSync(journal, events.map(line).join(''));
  const file = journalPast(journal);
  const db = storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false);
  expect(file.known().intentions[0]).toMatchObject({ put: true, putAt: legacyOk.ts, puts: 1 });
  expect(db.known()).toEqual(file.known());
  for (const past of [file, db]) {
    const ids = past.standingFrom(0).map(e => e.id);
    expect(ids).toContain(legacyAsk.id);
    expect(ids).not.toContain(send.id);
    expect(ids).not.toContain(legacyOk.id);
    expect(ids).toContain(back.id);
  }
  for (const to of [2, 3, 4, 5]) {
    const folded = journalKnownAsOf(events, { first: events[0]!.id, last: events[to - 1]!.id });
    expect(folded.intentions[0]?.put).toBe(to >= 4);
    expect(knownAsOf(db, { fromSeq: 0, toSeq: to })).toEqual(folded);
  }
});

test('overlapping invocations drain without attribution, including across projection restore', () => {
  const ask = askSam(), eligible = send(ask);
  for (const peer of [eligible, send(ask, { user: '8' }), send(ask, {}, 'chat_history')]) {
    for (const pair of [[peer, eligible], [eligible, peer]]) {
      const events = [ask, ...pair, receipt(3), eligible, receipt(4), receipt(5), eligible, receipt(6)];
      let p = knownProjection();
      for (const [seq, event] of events.entries()) {
        p.step(event, seq);
        const tables = p.tables();
        const expected = seq === events.length - 1;
        expect(known(events.slice(0, seq + 1)).intentions[0]?.put).toBe(expected);
        expect(Array.from(tables.puts!.seq!.data as BigInt64Array)).toEqual(expected ? [BigInt(seq)] : []);
        // Round trip the actual checkpoint columns after *every* event, no database required.
        const snapshot = Object.fromEntries(Object.entries(tables).map(([name, cols]) => [name, {
          names: Object.keys(cols), rows: Object.values(cols)[0]!.data.length,
          columns: Object.fromEntries(Object.entries(cols).map(([k, col]) => [k, col.data])),
        }]));
        p = knownProjection();
        p.restore(snapshot);
      }
    }
  }
});

test('structured proof belongs to one raw intent, route and delivered mark', () => {
  const ask = askSam(), intent = send(ask, { user: 7 });
  const data = { intent: intent.id, callId: 'c', route: chatRoute('fixture', { user: '7' }), marks: [mark('I', ask)] };
  const proof = (changes = {}) => note(3, CHAT_DELIVERED_KIND, { ...data, ...changes });
  for (const changes of [{ intent: 'stale' }, { callId: 'else' }, { marks: [] },
    { route: chatRoute('fixture', { channel: '7', thread: 'topic' }) }]) {
    expect(known([ask, intent, proof(changes)]).intentions[0]?.put).toBe(false);
  }
  const complete = proof();
  const events = [ask, intent, complete, proof(), receipt(8)];
  const projection = knownProjection();
  for (const [seq, e] of events.entries()) {
    projection.step(e, seq);
    expect(Array.from(projection.tables().puts!.seq!.data as BigInt64Array)).toEqual(seq >= 2 ? [2n] : []);
    expect(journalKnownAsOf(events, { first: ask.id, last: e.id }).intentions[0]?.put).toBe(seq >= 2);
  }
  expect(known(events).intentions[0]).toMatchObject({ putAt: complete.ts, puts: 1 });
});
