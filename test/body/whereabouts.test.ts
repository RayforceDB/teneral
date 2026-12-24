import { expect, test } from 'bun:test';
import { HEARD_KIND } from '../../body/community';
import { whereabouts } from '../../body/whereabouts';
import type { JournalEvent } from '../../brain/journal';

const NOW = Date.parse('2026-12-22T12:00:00.000Z');
const heard = (ts: string, place: string, where: string, how: string): JournalEvent =>
  ({ v: 1, id: ts + place, gen: 'g', ts: `${ts}:00.000Z`, type: 'note', kind: HEARD_KIND, data: { service: 'zulip', id: 1, place, where, sender: '7', name: 'Ann', how } }) as JournalEvent;

test('the agent is told where it is among people, what was talked of, and that it began nothing', () => {
  const text = whereabouts([
    heard('2026-12-20T10:00', '5 / BLAS', '#Discuss', 'none'), heard('2026-12-20T10:05', '5 / BLAS', '#Discuss', 'own'),
    heard('2026-12-21T09:00', '5 / Q', '#Discuss', 'follow'), heard('2026-12-21T10:00', 'dm:9', 'a direct message', 'dm'),
  ], NOW);
  expect(text).toBe('- #Discuss on zulip: in the last week 2 messages of others that reached you and 1 of yours; topics: "Q" (last 12-21 09:00, Ann), "BLAS" (last 12-20 10:05, you); conversations you began there: none');
});

test('a topic the agent spoke in first is one it began; a channel gone quiet is still named; private talk alone is no place', () => {
  expect(whereabouts([heard('2026-12-01T10:00', '5 / idea', '#Discuss', 'own'), heard('2026-12-01T11:00', '5 / idea', '#Discuss', 'quote')], NOW)).toBe('- #Discuss on zulip: quiet since 2026-12-01; conversations you began there: 1');
  expect(whereabouts([heard('2026-12-21T10:00', 'dm:9', 'a direct message', 'dm')], NOW)).toBe('');
});

test('where a service never told the agent of its own messages, nothing is said of how much it spoke', () => {
  expect(whereabouts([heard('2026-12-21T10:00', '5 / idea', '#Board', 'none')], NOW)).toBe('- #Board on zulip: in the last week 1 message of others that reached you; topics: "idea" (last 12-21 10:00, Ann)');
});

test('a direct message is no channel, whatever its place is called', () => {
  expect(whereabouts([heard('2026-12-21T10:00', 'ann-and-me', 'Ann', 'dm'), heard('2026-12-21T10:01', 'ann-and-me', 'Ann', 'own')], NOW)).toBe('');
});

const wrote = (id: number, content: string, how: string, name = 'Ann', place = '5 / Q', ts = '2026-12-21T09:00'): JournalEvent[] => [
  { v: 1, id: `h${id}`, gen: 'g', ts: `${ts}:00.000Z`, type: 'note', kind: HEARD_KIND, data: { service: 'zulip', id, place, where: '#Discuss', sender: name, name, how } } as JournalEvent,
  { v: 1, id: `s${id}`, gen: 'g', ts: `${ts}:30.000Z`, type: 'stimulus', source: 'agent:zulip', text: `Zulip messages.\nZulip channel ${id}\n${JSON.stringify({ sender: name, content })}` } as JournalEvent,
];
const told = (all: JournalEvent[]): string => whereabouts(all.filter((e) => e.type === 'note'), NOW, all.filter((e) => e.type === 'stimulus'));

test('what people said last in a shared channel is told with their name, and whether the agent spoke there after it', () => {
  const text = told([...wrote(1, 'the import takes four hours', 'none'), ...wrote(2, 'which zone is it in?', 'none', 'Bo', '5 / T', '2026-12-21T10:00'), heard('2026-12-21T10:05', '5 / T', '#Discuss', 'own')]);
  expect(text).toContain('Bo in #Discuss, "T" (12-21 10:00): "which zone is it in?"; you spoke there after it');
  expect(text).toContain('Ann in #Discuss, "Q" (12-21 09:00): "the import takes four hours"; you have not spoken there since');
});

test('nothing said in private is told as said in a channel, nor words whose message was not heard in one', () => {
  const secret = wrote(3, 'I may sell the house', 'dm', 'Ann', 'dm:9');
  const odd = wrote(4, 'between us', 'dm', 'Ann', 'ann-and-me');
  const unknown = wrote(5, 'no note of this one', 'none').slice(1);
  const text = told([...wrote(1, 'hello all', 'none'), ...secret, ...odd, ...unknown]);
  expect(text).toContain('hello all');
  for (const words of ['sell the house', 'between us', 'no note of this one']) expect(text).not.toContain(words);
});

test('of one person the last words are told, once, and of older talk nothing', () => {
  const text = told([...wrote(1, 'first thought', 'none'), ...wrote(2, 'second thought', 'none', 'Ann', '5 / Q', '2026-12-21T09:10'), ...wrote(6, 'long ago', 'none', 'Cy', '5 / Q', '2026-12-01T09:00')]);
  expect(text).toContain('second thought');
  expect(text).not.toContain('first thought');
  expect(text).not.toContain('long ago');
});
