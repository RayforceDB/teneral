import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventBody, JournalEvent } from '../../brain/journal';
import { requestFrom } from '../../brain/frame';
import { BACK_KIND, TALK_KIND } from '../../brain/owned';
import { journalPast, projections, storePast, type Past } from '../../brain/past';
import { chooseTalk, newTalk } from '../../brain/reminded';
import { SHOWN_KIND } from '../../brain/shown';
import { openStore } from '../../brain/store';
import { library, ray } from './rayforce';

const T0 = Date.parse('2026-12-01T09:00:00Z');
let n = 0;
const ev = (body: EventBody, at = T0 + n * 60_000): JournalEvent => ({ v: 1, id: `e${String(++n).padStart(6, '0')}`, ts: new Date(at).toISOString(), gen: 'g', ...body });

let message = 100, heard = 0;
/** A message as body/chat.ts journals it: the note that it was heard, then what wakes the agent. */
function wrote(from: number, content: string, source = 'agent:zulip'): JournalEvent[] {
  const id = heard = ++message;
  return [
    ev({ type: 'note', kind: 'chat.heard.v1', data: { service: 'zulip', id, place: `dm:${from}`, where: 'a direct message', sender: String(from), name: 'Someone', how: 'dm' } }),
    ev({ type: 'stimulus', source, text: `Zulip private ${id}\nA Zulip message from someone who is not your owner.\n${JSON.stringify({ sender_id: from, content })}\nWho is speaking, and what you know of each:\n- Someone (zulip:${from}): likes tables` }),
  ];
}
function answered(content: string, ok = true): JournalEvent[] {
  const callId = `c${++message}`;
  return [ev({ type: 'tool.intent', callId, name: 'chat_reply', args: { message: `zulip:${heard}`, content } }), ev({ type: 'tool.result', callId, ok, output: ok ? 'Reply sent.' : 'error' })];
}
const sent = (user: string, content: string): JournalEvent[] => {
  const callId = `s${++n}`;
  return [ev({ type: 'tool.intent', callId, name: 'chat_send', args: { service: 'zulip', user, content } }), ev({ type: 'tool.result', callId, ok: true, output: 'Sent.' })];
};

/** The same asked of a journal read through and, where there is one, of the database, before and after it is opened again. */
function both(events: JournalEvent[], ask: (past: Past) => unknown): void {
  const journal = join(mkdtempSync(join(tmpdir(), 'talks-')), 'journal.jsonl');
  writeFileSync(journal, events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  const plain = ask(journalPast(journal));
  if (library === null) return;
  const store = openStore(ray(), journal, undefined, projections());
  const past = storePast(journal, ray(), store, false);
  expect(ask(past)).toEqual(plain as never);
  past.persist();
  past.close();
  const again = storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false);
  expect(ask(again)).toEqual(plain as never);
  again.close();
}
const texts = (lines: { text: string }[]): string[] => lines.map((l) => l.text);

test('a short line leads to what the two said of it before, in their own conversation and in no other', () => {
  const life = [
    ...wrote(7, 'зачем тебе в письме кнопочки?'), ...answered('Кнопочка в конце письма — подпись'),
    ...wrote(8, 'кнопочки мне не нравятся, это секрет'), ...answered('Хорошо, никому.'),
    ...Array.from({ length: 12 }, (_, i) => [...wrote(7, `вопрос номер ${i} про погоду`), ...answered(`ответ ${i}`)]).flat(),
    ...sent('7', 'Кстати, чайник вскипел'),
  ];
  const now = wrote(7, 'а что по кнопочкам?');
  both([...life, ...now], (past) => {
    const talk = past.talk(now[1]!)!;
    expect(talk.passages).toHaveLength(1);
    expect(texts(talk.passages[0]!)).toEqual(['зачем тебе в письме кнопочки?', 'Кнопочка в конце письма — подпись', 'вопрос номер 0 про погоду']);
    expect(talk.last).toHaveLength(6);
    // What was said there, by either side, was said in a direct conversation; anything else was not.
    const ids = [...talk.last.map((l) => l.id), 'nothing', life[0]!.id];
    expect([...past.direct(ids)].sort()).toEqual(talk.last.map((l) => l.id).sort());
    expect(texts(talk.last).slice(-2)).toEqual(['ответ 11', 'Кстати, чайник вскипел']);
    expect(talk.last.at(-1)!.mine).toBe(true);
    expect(JSON.stringify(talk)).not.toContain('секрет');
    return talk;
  });
});

test('a word shared by chance brings nothing: a line must hold much of what was asked', () => {
  const life = [...wrote(7, 'тогда просто поставь чайник'), ...answered('Поставила'), ...wrote(7, 'браузер открывает страницы'), ...answered('Открывает'), ...Array.from({ length: 9 }, (_, i) => wrote(7, `слово${i} другое${i}`)).flat()];
  const [chance, meant] = [wrote(7, 'ну тогда заморачиваться нечего, стабильные варианты поищем завтра'), wrote(7, 'а что браузер?')];
  both([...life, ...chance, ...meant], (past) => {
    const [a, b] = [past.talk(chance[1]!)!, past.talk(meant[1]!)!];
    expect(a.passages).toEqual([]);
    expect(b.passages.map((lines) => lines.some((l) => l.text === 'браузер открывает страницы'))).toEqual([true]);
    return [a, b];
  });
});

test('what was not delivered was not said, what the owner took back is gone, and what is no direct message has no talk', () => {
  const back = wrote(7, 'пароль от склада');
  const mine = wrote(7, 'помнишь про склад и пароль?');
  const life = [...wrote(7, 'склад закрыт'), ...answered('склад проверю', false), ...answered('узнаю про склад'), ...back, ev({ type: 'note', kind: BACK_KIND, data: { to: back[1]!.id } })];
  both([...life, ...mine], (past) => {
    const talk = past.talk(mine[1]!)!;
    expect(texts(talk.last)).toEqual(['склад закрыт', 'узнаю про склад']);
    for (const other of [ev({ type: 'stimulus', source: 'terminal', text: 'склад' }), ev({ type: 'stimulus', source: 'agent:zulip', text: 'Zulip stream 5\n{"content":"склад"}' }), ev({ type: 'stimulus', source: 'agent:zulip', text: 'Zulip private 999999\n{"content":"склад"}' })]) expect(past.talk(other)).toBeNull();
    return talk;
  });
});

const pastOf = (events: JournalEvent[]): Past => {
  const journal = join(mkdtempSync(join(tmpdir(), 'talks-')), 'journal.jsonl');
  writeFileSync(journal, events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  return journalPast(journal);
};
const text = (e: JournalEvent | undefined): string => `[agent:zulip] ${(e as { text: string }).text}\n`;

test('it is shown once, only what is not in front already, and where it was left off only after a silence', () => {
  const old = [...wrote(7, 'зачем тебе в письме кнопочки?'), ...answered('Кнопочка — подпись')], later = Array.from({ length: 8 }, (_, i) => wrote(7, `привет номер ${i}`)).flat();
  const now = wrote(7, 'а что по кнопочкам?');
  const past = pastOf([...old, ...later, ...now]);
  const away = chooseTalk(past, now[1]!, () => text(now[1]))!;
  expect(away.text).toContain('Someone: зачем тебе в письме кнопочки?');
  expect(away.text).toContain('you: Кнопочка — подпись');
  expect(away.text).toContain('Where it was left off:');
  const lines = away.text.split('\n').filter((l) => /^\d{4}-/.test(l));
  expect(new Set(lines).size).toBe(lines.length);
  expect(away.ids).toHaveLength(lines.length);
  // The talk goes on in front of the agent: only the old passage is new to it.
  const live = chooseTalk(past, now[1]!, () => text(later.at(-1)) + text(now[1]))!;
  expect(live.text).toContain('Кнопочка — подпись');
  expect(live.text).not.toContain('Where it was left off:');
  expect(chooseTalk(past, now[1]!, () => away.text)).toBeNull();
});

test('a line is in front when its own message is, not when its words are: a question asked twice brings the answer it had', () => {
  const asked = wrote(2, 'when?'), reply = answered('After the last train.'), again = wrote(2, 'when?');
  const past = pastOf([...asked, ...reply, ...again]);
  for (const front of [text(again[1]), `${text(again[1])}[agent:zulip] Zulip stream 5\n{"content":"when?"}\n`]) expect(chooseTalk(past, again[1]!, () => front)!.text).toContain('you: After the last train.');
  expect(chooseTalk(past, again[1]!, () => text(asked[1]) + text(again[1]))).toBeNull();
  expect(chooseTalk(past, again[1]!, () => `call ${(reply[0] as { callId: string }).callId}\n`)).toBeNull();
});

test('it says which message and which conversation it is for, and who said each line where several are in one', () => {
  const [one, two] = [wrote(7, 'ключ под ковриком'), wrote(8, 'поезд в девять')], [a, b] = [wrote(7, 'ну?'), wrote(8, 'ну?')];
  const past = pastOf([...one, ...two, ...a, ...b]);
  const [first, second] = [a, b].map((m) => chooseTalk(past, m[1]!, () => text(a[1]) + text(b[1]))!.text) as [string, string];
  expect(first).toStartWith(`[memory] For \`${(a[1] as { text: string }).text.split('\n')[0]}\` alone: what was said earlier in that same direct conversation (zulip dm:7)`);
  expect(first).not.toContain('поезд');
  expect(second).toContain('(zulip dm:8)');
  expect(second).not.toContain('ключ');
  // A direct conversation of three, on a service that names its places and its messages in its own way.
  const board = (id: number, name: string, content: string): JournalEvent[] => [
    ev({ type: 'note', kind: 'chat.heard.v1', data: { service: 'rayboard', id, place: 'x_4kq', where: 'a direct message', sender: name, name, how: 'dm' } }),
    ev({ type: 'stimulus', source: 'agent:rayboard', text: `Rayboard dm ${id}\nA message.\n${JSON.stringify({ text: `${name} in x: ${content}` })}` }),
  ];
  const last = board(3, 'Ann', 'So?');
  const said = chooseTalk(pastOf([...board(1, 'Ann', 'Tea'), ...board(2, 'Bo', 'Coffee'), ...last]), last[1]!, () => '')!.text;
  expect(said).toContain(' Ann: Tea (');
  expect(said).toContain(' Bo: Coffee (');
});

test('of lines that answer equally the newest are taken, by the database too', () => {
  const life = Array.from({ length: 60 }, (_, i) => wrote(7, `customer support ${String(i).padStart(6, '0')}`)).flat(), now = wrote(7, 'customer support');
  both([...life, ...now], (past) => { const talk = past.talk(now[1]!)!; expect(talk.passages[0]!.at(-1)!.text).toBe('customer support 000059'); return talk; });
});

test('what the owner took back leaves the request with the note that quoted it, in every way a request is made', () => {
  const first = wrote(7, 'синий зонтик'), filler = ev({ type: 'assistant', text: 'x'.repeat(50_000), toolCalls: [] }), now = wrote(7, 'зонтик?');
  const life = [...first, filler, ...now];
  const note = ev({ type: 'note', kind: TALK_KIND, data: chooseTalk(pastOf(life), now[1]!, () => '') });
  const shown = (past: Past): string => JSON.stringify(requestFrom(past, past.standingFrom(0), 'S', 30_000, undefined));
  expect(shown(pastOf([...life, note]))).toContain('синий зонтик');
  both([...life, note, ev({ type: 'note', kind: BACK_KIND, data: { to: first[1]!.id } })], (past) => { const request = shown(past); expect(request).not.toContain('зонтик'); expect(past.standingFrom(0).some((e) => e.id === note.id)).toBe(false); return request; });
});

test('it is looked up for messages no request has shown, and for the owner\'s only the short ones', () => {
  const long = 'x'.repeat(60);
  const [other, short, owner] = [wrote(7, long)[1]!, wrote(9, 'ну да', 'owner:zulip')[1]!, wrote(9, long, 'owner:zulip')[1]!];
  expect(newTalk([other, short, owner, ev({ type: 'stimulus', source: 'agent:github', text: 'GitHub answers on your own' }), ev({ type: 'stimulus', source: 'terminal', text: 'hi' })]).map((e) => e.id)).toEqual([other.id, short.id]);
  expect(newTalk([other, ev({ type: 'note', kind: SHOWN_KIND, data: { through: other.id } }), short, ev({ type: 'note', kind: TALK_KIND, data: { of: short.id } })])).toEqual([]);
});
