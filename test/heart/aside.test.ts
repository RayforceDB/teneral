import { expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCommunity } from '../../body/community';
import type { Tool, ToolContext } from '../../body/tools';
import { requestFrom } from '../../brain/frame';
import { appendEvent, readEvents, type JournalEvent } from '../../brain/journal';
import { runTurn } from '../../brain/loop';
import { MEASURES, type Measure, type Refusals, type Source } from '../../brain/measures';
import { journalPast, projections, storePast, type Past } from '../../brain/past';
import { ProviderError, type ChatMessage, type Provider, type ToolSpec } from '../../brain/provider';
import { openStore } from '../../brain/store';
import { WITHHELD_KIND, hashOf, veiled, withheldOf } from '../../brain/withheld';
import { ASIDE_TRIES, REST_MS, broken, freed, setAside, suspects } from '../../heart/aside';
import { library, ray } from '../brain/rayforce';

const AUDIT = `FINDING: high. Repeated indices write past the list and the process dies with SIGSEGV. ${'It was run on a debug build. '.repeat(20)}`;
const plain = (i: number): string => `build ${i}: ${'all is well here. '.repeat(20)}`;
const refusal = (): ProviderError => new ProviderError('refused', 400, '{"error": {"code": "cyber_policy", "message": "flagged"}}');
const textOf = (messages: ChatMessage[]): string => messages.map((m) => m.content ?? '').join('\n');

/** A conversation in which `reads` were read by a tool one after another, the last thing the owner said, and a provider that refuses whatever `bad` finds in a request. */
function life(reads: string[], bad: (text: string) => boolean, o: { owner?: string; picks?: number[]; stored?: boolean } = {}) {
  const journal = join(mkdtempSync(join(tmpdir(), 'aside-')), 'journal.jsonl');
  const put = (e: Parameters<typeof appendEvent>[2]): JournalEvent => appendEvent(journal, 'g', e);
  put({ type: 'stimulus', source: 'terminal', text: 'See how the review goes.' });
  reads.forEach((output, i) => {
    put({ type: 'assistant', text: '', toolCalls: [{ id: `c${i}`, name: 'room_read', args: { room: i } }] });
    put({ type: 'tool.intent', callId: `c${i}`, name: 'room_read', args: { room: i } });
    put({ type: 'tool.result', callId: `c${i}`, ok: true, output });
  });
  put({ type: 'assistant', text: 'Read.', toolCalls: [] });
  put({ type: 'stimulus', source: 'owner:zulip', text: o.owner ?? 'Yes, one large task.' });
  const past: Past = o.stored ? storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false) : journalPast(journal);
  const sent: string[] = [], asked: string[] = [], said: string[] = [];
  const provider: Provider = async (messages) => {
    sent.push(textOf(messages));
    if (bad(textOf(messages))) throw refusal();
    return { text: 'I go on.', toolCalls: [] };
  };
  const small: Provider = async (messages: ChatMessage[], tools: ToolSpec[]) => {
    asked.push(textOf(messages));
    expect(tools.map((t) => t.name)).toEqual(['set_aside']);
    return { text: '', toolCalls: [{ id: 's', name: 'set_aside', args: { numbers: o.picks ?? [] } }] };
  };
  const ctx = { workspace: '/tmp', journal, past, gen: 'g', mutationCommit: null, community: openCommunity(null, []), toolNames: [], id: 'me', peers: {} } as unknown as ToolContext;
  const deps = { journal, gen: 'g', past, provider: small, say: (l: string) => { said.push(l); } };
  const turn = () => runTurn({
    journal, gen: 'g', provider, tools: [] as Tool[], ctx, system: () => 'SYS', budgetChars: 400_000,
    aside: { leaveOut: (shown, times) => { past.sync(); return setAside({ ...deps, shown, times }); }, freed: () => { past.sync(); freed(deps); } },
  });
  const notes = () => readEvents(journal).filter((e) => e.type === 'note' && e.kind === WITHHELD_KIND).map((e) => (e as { data: Record<string, unknown> }).data);
  return { journal, past, sent, asked, said, deps, turn, notes, put };
}

for (const stored of [false, true]) test.skipIf(stored && !library)(`what was read last is left out after the second refusal, and the turn goes on: ${stored ? 'database' : 'journal'}`, async () => {
  const l = life([plain(1), AUDIT], (t) => t.includes('SIGSEGV'), { stored });
  expect(await l.turn()).toBe('done');
  // As it was, once more as it was, and without the report.
  expect(l.sent.map((t) => t.includes('SIGSEGV'))).toEqual([true, true, false]);
  // Nothing else is gone: what the owner said, what was read before it.
  expect(l.sent[2]).toContain('Yes, one large task.');
  expect(l.sent[2]).toContain('build 1: all is well');
  expect(l.sent[2]).toContain(`[left out: ${AUDIT.length} characters.`);
  expect(l.asked).toEqual([]);
  expect(l.notes()).toMatchObject([{ by: 'rule', what: ['room_read'] }, { helped: true }]);
  // The journal keeps it, and says nothing of it in the notes.
  expect(readEvents(l.journal).some((e) => e.type === 'tool.result' && e.output === AUDIT)).toBe(true);
  expect(JSON.stringify(l.notes())).not.toContain('SIGSEGV');
  // Every later request is without it, whoever makes it, also when the very same text comes again.
  l.put({ type: 'stimulus', source: 'terminal', text: 'And now?' });
  l.put({ type: 'assistant', text: '', toolCalls: [{ id: 'again', name: 'room_read', args: {} }] });
  l.put({ type: 'tool.intent', callId: 'again', name: 'room_read', args: {} });
  l.put({ type: 'tool.result', callId: 'again', ok: true, output: AUDIT });
  l.past.sync();
  expect(textOf(requestFrom(l.past, readEvents(l.journal), 'SYS', 400_000, undefined))).not.toContain('SIGSEGV');
  expect(await l.turn()).toBe('done');
  expect(l.sent).toHaveLength(4);
});

test('a filter that thinks better of it the second time costs nothing but that', async () => {
  let times = 0;
  const l = life([AUDIT], () => times++ === 0);
  expect(await l.turn()).toBe('done');
  expect(l.notes()).toEqual([]);
  expect(l.sent[1]).toContain('SIGSEGV');
});

test('where the rule does not find it the model is asked, and is shown what was called and how much came, and no text', async () => {
  // The newest three are harmless and are left out by the rule; of what is left, the second of the list is the report.
  const l = life([AUDIT, plain(1), plain(2), plain(3), plain(4)], (t) => t.includes('SIGSEGV'), { picks: [2] });
  expect(await l.turn()).toBe('done');
  expect(l.asked).toHaveLength(1);
  expect(l.asked[0]).toContain(`2. `);
  expect(l.asked[0]).toContain(`room_read: ${AUDIT.length} characters`);
  expect(l.asked[0]).not.toContain('SIGSEGV');
  // Nor what the tools were asked: it may be a message itself.
  expect(l.asked[0]).not.toContain('"room"');
  expect(l.asked[0]).not.toContain('one large task');
  expect(l.notes().map((n) => n.by ?? 'end')).toEqual(['rule', 'rule', 'rule', 'model', 'end']);
  expect(l.sent.at(-1)).toContain('build 1: all is well');
});

test('what the owner said is never left out: when that is what is refused all is shown again, the turn fails, and it is not begun anew at once', async () => {
  const l = life(Array.from({ length: 9 }, (_, i) => plain(i)), (t) => t.includes('my own exploit'), { owner: 'Here is my own exploit.', picks: [1] });
  await expect(l.turn()).rejects.toThrow('refused');
  // Twice as it was, and once for each try.
  expect(l.sent).toHaveLength(2 + ASIDE_TRIES);
  for (const t of l.sent) expect(t).toContain('Here is my own exploit.');
  const all = l.notes();
  expect((all.at(-1)!.back as string[]).length).toBe(ASIDE_TRIES);
  l.past.sync();
  expect(withheldOf(l.past.notes([WITHHELD_KIND])).ids.size).toBe(0);
  expect(textOf(requestFrom(l.past, readEvents(l.journal), 'SYS', 400_000, undefined))).not.toContain('[left out:');
  const before = l.sent.length;
  await expect(l.turn()).rejects.toThrow('refused');
  expect(l.sent).toHaveLength(before + 1);
  expect(l.notes()).toHaveLength(all.length);
  // An hour later it may be something else.
  const shown = readEvents(l.journal);
  l.past.sync();
  expect(await setAside({ ...l.deps, shown, times: 2, now: () => Date.now() + REST_MS + 1000 })).toBe(true);
});

test('with nothing to leave out the refusal is the turn\'s, as before', async () => {
  const l = life(['short'], () => true);
  await expect(l.turn()).rejects.toThrow('refused');
  expect(l.sent).toHaveLength(1);
  expect(l.notes()).toEqual([]);
});

test('messages of others may be left out, the owner\'s and the agent\'s own never, and another model judges for itself', () => {
  const e = (id: string, body: object): JournalEvent => ({ v: 1, id, ts: '2026-12-30T20:00:00.000Z', gen: 'g', ...body }) as JournalEvent;
  const long = 'x'.repeat(300);
  const shown = [
    e('other', { type: 'stimulus', source: 'agent:zulip', text: long }), e('owner', { type: 'stimulus', source: 'owner:zulip', text: long }),
    e('typed', { type: 'stimulus', source: 'terminal', text: long }), e('clock', { type: 'stimulus', source: 'clock', text: long }), e('mine', { type: 'assistant', text: long, toolCalls: [] }),
  ];
  expect(suspects(shown).map((s) => s.id)).toEqual(['other']);
  const route = { provider: 'p', baseUrl: 'b', model: 'one' };
  const notes = [e('n', { type: 'note', kind: WITHHELD_KIND, data: { route, ids: ['other'], hashes: ['h'] } })];
  expect([...withheldOf(notes, route).ids]).toEqual(['other']);
  expect(withheldOf(notes, { ...route, model: 'two' }).ids.size).toBe(0);
});

test('how often it happened is a measure, with where the texts came from', async () => {
  const l = life([plain(1), AUDIT], (t) => t.includes('SIGSEGV'));
  await l.turn();
  l.past.sync();
  const m = (MEASURES as unknown as Measure<Refusals>[]).find((x) => x.id === 'refusals')!;
  const v = m.count({ at: Date.now(), notes: (k: readonly string[]) => l.past.notes([...k]) } as unknown as Source)!;
  expect(v).toEqual({ times: 1, freed: 1, given: 0, from: [{ tool: 'room_read', times: 1 }] });
  expect(m.owner(v)).toContain('room_read 1');
});

test('a trial that is broken off leaves nothing out, does not rest, and keeps what was confirmed before', async () => {
  const l = life([plain(0), plain(1), plain(2), plain(3), AUDIT], (t) => t.includes('SIGSEGV'));
  expect(await l.turn()).toBe('done');
  l.past.sync();
  const confirmed = [...withheldOf(l.past.notes([WITHHELD_KIND])).ids];
  expect(confirmed).toHaveLength(1);
  const shown = readEvents(l.journal), stop = new AbortController();
  for (let i = 0; i < 3; i++) { l.past.sync(); expect(await setAside({ ...l.deps, shown, times: 2 + i })).toBe(true); }
  l.past.sync();
  expect(withheldOf(l.past.notes([WITHHELD_KIND])).ids.size).toBe(4);
  // Interrupted while the model is asked.
  expect(await setAside({ ...l.deps, shown, times: 5, signal: stop.signal, provider: async () => { stop.abort(); throw new Error('aborted'); } })).toBe(false);
  l.past.sync();
  broken(l.deps);
  l.past.sync();
  expect([...withheldOf(l.past.notes([WITHHELD_KIND])).ids]).toEqual(confirmed);
  // Nothing more is written for a trial that is over, and the next has all its tries.
  const before = l.notes().length;
  broken(l.deps);
  expect(l.notes()).toHaveLength(before);
  expect(await setAside({ ...l.deps, shown, times: 2 })).toBe(true);
  expect(l.notes().at(-1)).toMatchObject({ by: 'rule' });
});

test('whether a message was delivered is never left out, and of any other call it stays said how it ended', () => {
  const e = (id: string, body: object): JournalEvent => ({ v: 1, id, ts: '2026-12-30T20:00:00.000Z', gen: 'g', ...body }) as JournalEvent;
  const long = 'part 1 was sent '.repeat(20);
  const shown = ['chat_send', 'chat_reply', 'bash'].flatMap((name) => [e(`i${name}`, { type: 'tool.intent', callId: name, name, args: { content: 'SECRET' } }), e(name, { type: 'tool.result', callId: name, ok: name !== 'bash', output: `${name} ${long}` })]);
  const found = suspects(shown);
  expect(found.map((s) => [s.id, s.what])).toEqual([['bash', 'bash']]);
  const out = (ok: boolean) => (veiled([e('x', { type: 'tool.result', callId: 'c', ok, output: long })], { ids: new Set(['y']), hashes: new Set([hashOf(long)]) })[0] as { output: string }).output;
  expect(out(true)).toContain('The call itself went through');
  expect(out(false)).toContain('part of it may have been done');
  expect(out(false)).not.toContain('part 1 was sent');
});
