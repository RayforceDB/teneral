import { expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MaybeSent, register, unregister, type ChatService, type Destination } from '../../body/chat-tools';
import { ASIDE_MS, TOLD_KIND, Teller, toOwner } from '../../body/tell';
import type { ToolContext } from '../../body/tools';
import { appendEvent, readEvents } from '../../brain/journal';
import { journalPast } from '../../brain/past';

/** An owner with an account on each of `known`, and what was sent to them. */
function owner(known: string[], fails: Record<string, () => Error> = {}) {
  const journal = join(mkdtempSync(join(tmpdir(), 'tell-')), 'journal.jsonl');
  appendEvent(journal, 'g', { type: 'stimulus', source: 'birth', text: 'Hello.' });
  for (const name of known) appendEvent(journal, 'g', { type: 'stimulus', source: 'terminal', text: `${name} user 7 is me` });
  const sent: { on: string; to: Destination; text: string }[] = [], said: string[] = [];
  for (const name of ['here', 'there']) {
    register({ name, limit: 1000, reply: async () => '1', send: async (_c, to, text) => { const f = fails[name]; if (f) throw f(); sent.push({ on: name, to, text }); return '1'; } } as ChatService);
  }
  let at = Date.now();
  const past = { notes: (k: readonly string[]) => journalPast(journal).notes([...k]), stimuli: (k: readonly string[]) => journalPast(journal).stimuli(k) };
  const d = { journal, gen: 'g', past, ctx: {} as ToolContext, say: (l: string) => { said.push(l); }, now: () => at };
  return { journal, sent, said, d, later: (ms: number) => { at += ms; }, notes: () => readEvents(journal).filter((e) => e.type === 'note' && e.kind === TOLD_KIND) };
}

test('the owner is written to where they wrote last, at their own account', async () => {
  const o = owner(['here', 'there']);
  appendEvent(o.journal, 'g', { type: 'stimulus', source: 'owner:there', text: 'hi' });
  expect(await toOwner(o.d, 'x')).toBe('there');
  expect(o.sent).toEqual([{ on: 'there', to: { user: '7' }, text: 'x' }]);
});

test('where one service does not take it the next is asked, and what may have arrived is not said twice', async () => {
  const o = owner(['here', 'there'], { here: () => new Error('down') });
  expect(await toOwner(o.d, 'x')).toBe('there');
  expect(o.said[0]).toContain('could not be sent: down');
  const p = owner(['here', 'there'], { here: () => new MaybeSent('no receipt') });
  expect(await toOwner(p.d, 'x')).toBe('here');
  expect(p.sent).toEqual([]);
});

test('an owner known on no chat is written to nowhere, and the trouble stays untold', async () => {
  const o = owner([]);
  await new Teller(o.d).stuck('why.');
  expect([o.sent.length, o.notes().length]).toEqual([0, 0]);
  unregister('here'); unregister('there');
});

test('one trouble is told once, also by the next body, and its end only when it was told', async () => {
  const o = owner(['here']);
  const t = new Teller(o.d);
  await t.well();
  expect(o.sent).toEqual([]);
  // Close together: the second finds that the first said it.
  await Promise.all([t.stuck('a.'), t.stuck('b.')]);
  await new Teller(o.d).stuck('c.');
  expect(o.sent).toHaveLength(1);
  await new Teller(o.d).well();
  await t.well();
  expect(o.sent.map((s) => s.text.slice(0, 22))).toEqual(['I cannot answer now: a', 'My model answers again']);
  await t.stuck('again.');
  expect(o.sent).toHaveLength(3);
});

test('of texts left out the owner hears once in an hour', async () => {
  const o = owner(['here']);
  const t = new Teller(o.d);
  await t.aside('one text (from room_read)');
  await t.aside('one text (from bash)');
  expect(o.sent).toHaveLength(1);
  expect(o.sent[0]!.text).toContain('I left out one text (from room_read)');
  o.later(ASIDE_MS + 1000);
  await t.aside('one text (from bash)');
  expect(o.sent).toHaveLength(2);
});
