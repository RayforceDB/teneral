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
  expect(text).toBe('- #Discuss on zulip: in the last week 2 messages of others that reached you and 1 of yours; topics: "Q" (last 12-21 09:00, someone else), "BLAS" (last 12-20 10:05, you); conversations you began there: none');
});

test('a topic the agent spoke in first is one it began; a channel gone quiet is still named; private talk alone is no place', () => {
  expect(whereabouts([heard('2026-12-01T10:00', '5 / idea', '#Discuss', 'own'), heard('2026-12-01T11:00', '5 / idea', '#Discuss', 'quote')], NOW)).toBe('- #Discuss on zulip: quiet since 2026-12-01; conversations you began there: 1');
  expect(whereabouts([heard('2026-12-21T10:00', 'dm:9', 'a direct message', 'dm')], NOW)).toBe('');
});

test('where a service never told the agent of its own messages, nothing is said of how much it spoke', () => {
  expect(whereabouts([heard('2026-12-21T10:00', '5 / idea', '#Board', 'none')], NOW)).toBe('- #Board on zulip: in the last week 1 message of others that reached you; topics: "idea" (last 12-21 10:00, someone else)');
});

test('a direct message is no channel, whatever its place is called', () => {
  expect(whereabouts([heard('2026-12-21T10:00', 'ann-and-me', 'Ann', 'dm'), heard('2026-12-21T10:01', 'ann-and-me', 'Ann', 'own')], NOW)).toBe('');
});
