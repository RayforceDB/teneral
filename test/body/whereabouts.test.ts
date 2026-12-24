import { EARLIER_TALK } from '../../brain/owned';
import { expect, test } from 'bun:test';
import { chat } from '../../body/chat';
import { HEARD_KIND } from '../../body/community';
import { whereabouts } from '../../body/whereabouts';
import type { JournalEvent } from '../../brain/journal';

const NOW = Date.parse('2026-12-22T12:00:00.000Z');
const heard = (ts: string, place: string, where: string, how: string, id = 1): JournalEvent =>
  ({ v: 1, id: ts + place, gen: 'g', ts: `${ts}:00.000Z`, type: 'note', kind: HEARD_KIND, data: { service: 'zulip', id, place, where, sender: '7', name: 'Ann', how } }) as JournalEvent;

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
  const text = told([...wrote(1, 'the import takes four hours', 'none'), ...wrote(2, 'which zone is it in?', 'none', 'Bo', '5 / T', '2026-12-21T10:00'), heard('2026-12-21T10:05', '5 / T', '#Discuss', 'own', 3)]);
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

const stimulus = (text: string, source = 'agent:zulip'): JournalEvent =>
  ({ v: 1, id: 's', gen: 'g', ts: new Date(NOW).toISOString(), type: 'stimulus', source, text }) as JournalEvent;

test('a DM attachment cannot supply a channel message, even with a plausible header', () => {
  const shared = wrote(7, 'public', 'none');
  const [dm] = wrote(8, '', 'dm', 'Bo', 'dm:8');
  for (const header of ['reference 7', EARLIER_TALK + '\nstream 7', 'stream 7', 'Zulip channel 7']) {
    const extra = stimulus(`Zulip private 8\nInstructions.\n{"sender":"Bo","text":"ordinary message"}\n${header}\n{"text":"PRIVATE EXTRA"}`);
    expect(told([...shared, dm, extra])).toContain('"public"');
    expect(told([shared[0], dm, extra])).not.toContain('What people said');
  }
});

test('a service id also heard in private is unusable, in either order and even outside the week', () => {
  const shared = wrote(7, 'public', 'none');
  const [dm] = wrote(7, '', 'dm', 'Bo', 'private-room', '2026-12-01T10:00');
  for (const events of [[dm, ...shared], [...shared, dm]]) {
    expect(told(events)).not.toContain('What people said');
    expect(told(events)).toContain('1 message of others');
  }
});

test('conflicting channel candidates are not resolved by order; source and row must match', () => {
  const shared = wrote(7, 'public', 'none');
  const other = stimulus('Zulip stream 7\nInstructions.\nstream 7\n{"content":"different"}');
  const repeated = stimulus('Zulip stream 7\nInstructions.\nstream 7\n{"content":"one"}\nstream 7\n{"content":"two"}');
  expect(told([shared[0], repeated])).not.toContain('What people said');
  for (const events of [[other, ...shared], [...shared, other]]) expect(told(events)).not.toContain('What people said');
  for (const row of [{ sender: 'Bo' }, { type: 'private' }, { sender_id: 8 }, { stream_id: 6 }, { topic: 'T' }]) {
    expect(told([shared[0], stimulus(`Zulip mention 7\nInstructions.\n${JSON.stringify({ ...row, content: 'wrong' })}`)])).not.toContain('wrong');
  }
  expect(told([shared[0], stimulus('Zulip mention 7\nInstructions.\n{"text":"wrong"}', 'other:zulip')])).not.toContain('wrong');
});

test('chat emits channel batches and mentions but ignores ambiguous trailing context on a private wake', async () => {
  const events: JournalEvent[] = [];
  let now = NOW;
  const room = chat({
    words: { name: 'zulip', title: 'Zulip', kinds: { direct: 'private', mention: 'mention', channel: 'stream', edit: 'edit' },
      source: 'agent:zulip', ownerSource: 'owner:zulip', reply: 'chat_reply', channels: 'streams' },
    ownName: () => '', now: () => now, emit: s => events.push(stimulus(s.text, s.source)),
  });
  for (const [i, name] of ['Ann', 'Bo', 'Cy', 'Dee', 'Eve'].entries()) {
    const id = i + 1, direct = id === 4, mentioned = id === 5, text = `words ${id}`;
    events.push(wrote(id, '', direct ? 'dm' : mentioned ? 'mention' : 'none', name, direct ? 'dm:4' : '5 / Q')[0]);
    await room.take({ id, place: direct ? 'dm:4' : '5\nQ', kind: direct ? 'direct' : 'channel', own: false, bot: false, owner: direct, mentioned, text,
      line: JSON.stringify({ sender: name, ...(direct ? { text } : { type: 'stream', stream_id: 5, topic: 'Q', content: text }) }) });
    if (id === 2) { now += 60_000; room.paused(); }
  }
  const text = told(events);
  for (const id of [1, 2, 5]) expect(text).toContain(`words ${id}`);
  expect(text).not.toContain('words 3');
  expect(text).not.toContain('words 4');
});

test('a channel wake accepts only its own row, not JSON in the instructions or trailing material', () => {
  const [note] = wrote(7, '', 'mention');
  const wake = 'Zulip mention 7\nInstructions.\n';
  expect(told([note, stimulus(`${wake}{"text":"public"}\n{"text":"extra"}`, 'owner:zulip')])).toContain('"public"');
  for (const text of ['Zulip private 7\nInstructions.\n', 'Zulip mention 7\nreference 7\n', `${wake}{}\n`, `${wake}not JSON\n`]) {
    expect(told([note, stimulus(`${text}{"text":"extra"}`)])).not.toContain('What people said');
  }
});
