import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventBody, JournalEvent } from '../../brain/journal';
import { BACK_KIND } from '../../brain/owned';
import { journalPast, projections, storePast, type Past } from '../../brain/past';
import { chooseTalk, newTalk, TALK_KIND } from '../../brain/reminded';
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

test('it is shown once, only what is not in front already, and where they left off only after a silence', () => {
  const old = [...wrote(7, 'зачем тебе в письме кнопочки?'), ...answered('Кнопочка — подпись')], later = Array.from({ length: 8 }, (_, i) => wrote(7, `привет номер ${i}`)).flat();
  const now = wrote(7, 'а что по кнопочкам?');
  const journal = join(mkdtempSync(join(tmpdir(), 'talks-')), 'journal.jsonl');
  writeFileSync(journal, [...old, ...later, ...now].map((e) => `${JSON.stringify(e)}\n`).join(''));
  const past = journalPast(journal);
  const away = chooseTalk(past, now[1]!, '')!;
  expect(away.text).toContain('they: зачем тебе в письме кнопочки?');
  expect(away.text).toContain('you: Кнопочка — подпись');
  expect(away.text).toContain('Where you left off:');
  const lines = away.text.split('\n').filter((l) => /^\d{4}-/.test(l));
  expect(new Set(lines).size).toBe(lines.length);
  expect(away.ids).toHaveLength(lines.length);
  // The talk goes on in front of the agent: only the old passage is new to it.
  const live = chooseTalk(past, now[1]!, (later.at(-1) as { text: string }).text)!;
  expect(live.text).toContain('Кнопочка — подпись');
  expect(live.text).not.toContain('Where you left off:');
  expect(chooseTalk(past, now[1]!, away.text)).toBeNull();
});

test('a word as short as yes is not taken for being in front because it stands inside something else', () => {
  const life = [...wrote(7, 'да'), ...answered('Хорошо')], now = wrote(7, 'ну как?');
  const journal = join(mkdtempSync(join(tmpdir(), 'talks-')), 'journal.jsonl');
  writeFileSync(journal, [...life, ...now].map((e) => `${JSON.stringify(e)}\n`).join(''));
  const past = journalPast(journal);
  expect(chooseTalk(past, now[1]!, 'всегда и тогда')!.text).toContain('they: да (');
  expect(chooseTalk(past, now[1]!, (life[1] as { text: string }).text)).toBeNull();
});

test('it is looked up for messages said to the agent alone that no request has shown, and for the owner\'s only the short ones', () => {
  const long = 'x'.repeat(60);
  const [other, short, owner] = [wrote(7, long)[1]!, wrote(9, 'ну да', 'owner:zulip')[1]!, wrote(9, long, 'owner:zulip')[1]!];
  const room = ev({ type: 'stimulus', source: 'agent:zulip', text: 'Zulip mention 5\n{"content":"hi"}' });
  expect(newTalk([other, short, owner, room, ev({ type: 'stimulus', source: 'terminal', text: 'hi' })]).map((e) => e.id)).toEqual([other.id, short.id]);
  expect(newTalk([other, ev({ type: 'note', kind: SHOWN_KIND, data: { through: other.id } }), short, ev({ type: 'note', kind: TALK_KIND, data: { of: short.id } })])).toEqual([]);
});
