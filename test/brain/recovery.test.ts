import { REFLECT_EVERY, reflectionDueOf } from '../../brain/agenda';
import { LEAST, whoNow } from '../../brain/self';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GAP_MS } from '../../brain/episodes';
import { WITHDRAW_KIND } from '../../brain/owned';
import { appendEvent, readEvents, type EventBody, type JournalEvent } from '../../brain/journal';
import { INTENTION_KIND, known, markOf } from '../../brain/known';
import { journalPast, projections, storePast } from '../../brain/past';
import { ProviderError, type ChatMessage, type Provider, type ToolSpec } from '../../brain/provider';
import { EPISODE_KIND, QUARANTINE_KIND } from '../../brain/remembered';
import { DID_NOT_FIT, sleep } from '../../brain/sleep';
import { openStore } from '../../brain/store';
import { library, ray } from './rayforce';

for (const store of [false, true]) test.skipIf(store && !library)(`${store ? 'persisted Rayforce' : 'journal'}: sleep recovers a DID_NOT_FIT episode once, in its original place, without replaying old decisions`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-recovery-'));
  const journal = join(dir, 'journal.jsonl');
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const events: JournalEvent[] = [];
  function add(id: string, body: EventBody, after = 1000) {
    clock += after;
    events.push({ v: 1, id, gen: 'g1', ts: new Date(clock).toISOString(), ...body });
  }
  const old = 'Use the work address for mail. Please check the archive.';
  const current = 'Use the home address instead.';
  add('old', { type: 'stimulus', source: 'terminal', text: old });
  add('abc12345', { type: 'note', kind: INTENTION_KIND, data: { text: 'Send the archive report.' } });
  add('report', { type: 'assistant', text: 'I checked another archive entry. '.repeat(2000) + 'Inspection complete.', toolCalls: [] });
  add('new', { type: 'stimulus', source: 'terminal', text: current }, GAP_MS + 1000);
  add('ack', { type: 'assistant', text: 'I changed the mail address.', toolCalls: [] });
  add('live', { type: 'stimulus', source: 'terminal', text: 'Now the calendar.' }, GAP_MS + 1000);
  writeFileSync(journal, events.map(e => JSON.stringify(e) + '\n').join(''));

  const seen: { messages: ChatMessage[]; tools: ToolSpec[] }[] = [];
  const provider: Provider = async (messages, tools) => {
    seen.push({ messages, tools });
    const text = [
      'Title: Changed address\nOutcome: done\n\nI changed the mail address to the home address as requested.\n\nFacts:\n- [owner] Use the home address for mail => Use the home address instead.',
      // Even if the model adds the usual lists, they must not change what holds now.
      `Title: Archive inspection\nOutcome: done\n\nI checked the archive and my owner asked me to use the work address.\n\nFacts:\n- [owner] Use the work address for mail => Use the work address for mail.\n\nDone:\n- ${markOf('I', 'abc12345')} I sent the report.`,
      'Title: Revised archive\nOutcome: done\n\nI reviewed the archive and found several letters inside.\n\nFacts:\n- [owner] Use the work address for mail => Use the work address for mail.',
      'malformed',
    ][seen.length - 1];
    if (!text) throw new Error('unexpected extra provider request');
    return { text, toolCalls: [] };
  };
  const open = () => store ? storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false) : journalPast(journal);
  let asked = open();
  const restart = () => {
    asked.sync();
    asked.persist();
    asked.close();
    asked = open();
    expect(asked.by).toBe(store ? 'store' : 'journal');
  };
  const nap = (budgetChars: number) => sleep({
    asked, budgetChars, journal, gen: 'g2', provider, system: () => 'SYS',
    specs: [{ name: 'send', description: 'Send mail', parameters: { type: 'object' } }],
  });
  try {
    expect(await nap(30_000)).toBe('quarantined');
    expect(seen).toHaveLength(0);
    expect(readEvents(journal).at(-1)).toMatchObject({ kind: QUARANTINE_KIND, data: { from: 'old', to: 'report', reason: DID_NOT_FIT } });
    expect(await nap(30_000)).toBe('remembered');
    expect(seen).toHaveLength(1);
    expect([...asked.remembered().memories.keys()]).toEqual(['new']);
    const before = asked.known();
    expect(before.facts.map(f => f.text)).toEqual(['Use the home address for mail']);
    expect(before.intentions.map(i => i.id)).toEqual(['abc12345']);
    // Spend two attempts before success: only withdrawal can permit a fourth send.
    for (let i = 0; i < 2; i++) appendEvent(journal, 'g2', {
      type: 'note', kind: 'memory.recovery-attempt.v1', data: { from: 'old', to: 'report' },
    });
    const n = readEvents(journal).length;

    restart();
    expect(await nap(500_000)).toBe('remembered');
    expect(seen).toHaveLength(2);
    const { messages, tools } = seen[1]!;
    expect(tools).toEqual([]);
    const sent = messages.map(m => m.content);
    expect(sent).toContain(old);
    expect(sent.join('')).toContain('Inspection complete.');
    expect(sent.join('')).not.toContain('home address');
    expect(sent.at(-1)).not.toContain('Facts:');
    expect(sent.at(-1)).not.toContain('Done:');
    const appended = readEvents(journal).slice(n);
    expect(appended).toHaveLength(2);
    expect(appended[0]).toMatchObject({ kind: 'memory.recovery-attempt.v1', data: { from: 'old', to: 'report' } });
    expect(appended[1]).toMatchObject({ kind: EPISODE_KIND, data: { from: 'old', to: 'report', title: 'Archive inspection' } });
    expect(asked.known()).toEqual(before);
    expect(asked.kept().map(e => asked.remembered().memories.get(e.first)?.title)).toEqual(['Archive inspection', 'Changed address']);
    expect(asked.remembered().quarantined.size).toBe(0);

    restart();
    expect(asked.kept().map(e => asked.remembered().memories.get(e.first)?.title)).toEqual(['Archive inspection', 'Changed address']);
    expect(await nap(500_000)).toBe('nothing');
    expect(seen).toHaveLength(2);
    expect(readEvents(journal)).toHaveLength(n + 2);
    function withdraw() {
      const id = asked.remembered().memories.get('old')!.id;
      appendEvent(journal, 'g2', { type: 'note', kind: WITHDRAW_KIND, data: { ids: [id] } });
      restart();
    }
    withdraw();
    expect(await nap(500_000)).toBe('remembered');
    expect(asked.remembered().memories.get('old')?.title).toBe('Revised archive');
    expect(readEvents(journal).at(-1)).toMatchObject({ kind: EPISODE_KIND, data: { recovered: true } });
    expect(asked.known()).toEqual(before);
    withdraw();
    expect(await nap(500_000)).toBe('quarantined');
    restart();
    expect(await nap(500_000)).toBe('nothing');
    expect(seen).toHaveLength(4);
  } finally {
    asked.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const store of [false, true]) for (const mode of ['legacy', 'malformed', 'policy', 'policy-abort', 'prior-policy', 'abort', 'abort-throw', 'failure', 'cap', 'blocked', 'merged'] as const) test.skipIf(store && !library)(`${store ? 'store' : 'journal'}: old quarantine without a recorded budget: ${mode}`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-recovery-'));
  const journal = join(dir, 'journal.jsonl');
  const base = Date.parse('2026-01-01T00:00:00Z');
  const at = (i: number) => new Date(base + i * (GAP_MS + 1000)).toISOString();
  const events: JournalEvent[] = [];
  const add = (id: string, body: EventBody, i = 0) => events.push({ v: 1, gen: 'old', id, ts: at(i), ...body });
  const span = { from: 'a', to: 'b', start: at(0), end: at(0) };
  const writer = { provider: 'mock', model: 'test' };
  add('a', { type: 'stimulus', source: 'terminal', text: 'Read my archive.' });
  add('b', { type: 'assistant', text: 'The archive contains many letters. '.repeat(1900), toolCalls: [] });
  add('c', { type: 'stimulus', source: 'terminal', text: 'Read newer mail.' }, 1);
  add('d', { type: 'assistant', text: 'New mail.', toolCalls: [] }, 1);
  add('e', { type: 'stimulus', source: 'terminal', text: 'Another topic.' }, 2);
  add('q', { type: 'note', kind: QUARANTINE_KIND, data: { ...span, reason: DID_NOT_FIT } }, 2);
  const newer = { title: 'Recent', text: 'I read the newer messages.', outcome: 'done' };
  add('m', { type: 'note', kind: EPISODE_KIND, data: { from: 'c', to: 'd', start: at(1), end: at(1), ...newer } }, 2);
  if (mode === 'merged') add('wide', { type: 'note', kind: 'memory.merge.v1', data: { ...span, ...newer, to: 'd', end: at(1), level: 2 } }, 2);
  if (mode === 'prior-policy') {
    add('attempt', { type: 'note', kind: 'memory.recovery-attempt.v1', data: span }, 2);
    add('denied', { type: 'note', kind: 'memory.formation-refused.v1', data: { ...span, ...writer, level: 1 } }, 2);
  }
  if (mode === 'blocked') for (const id of ['r1', 'r2']) add(id, { type: 'note', kind: 'memory.formation-refused.v1', data: { ...span, ...writer, level: 1 } }, 2);
  writeFileSync(journal, events.map(e => JSON.stringify(e) + '\n').join(''));
  let calls = 0;
  let billed = 0;
  const beforeCall: (JournalEvent | undefined)[] = [];
  const nap = async (budgetChars: number, ownTokensDay?: number) => {
    const stop = new AbortController();
    const provider: Provider = async () => {
      calls++;
      beforeCall.push(readEvents(journal).at(-1));
      if (mode === 'policy-abort') stop.abort();
      if (mode === 'policy' || mode === 'policy-abort') throw new ProviderError('refused', 400, 'content_policy_violation');
      if (mode === 'cap' || (mode === 'failure' && calls === 1)) throw new Error('lost connection');
      if (calls === 1 && (mode === 'abort' || mode === 'abort-throw')) {
        stop.abort();
        if (mode === 'abort-throw') throw stop.signal.reason;
      }
      billed += 105;
      return { text: mode === 'malformed' ? 'invalid' : 'Title: Letters\nOutcome: done\n\nI read the archive and found many letters in it.', toolCalls: [], usage: { input: 100, output: 5 } };
    };
    const asked = store ? storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false) : journalPast(journal);
    try {
      const result = await sleep({ journal, gen: 'now', writer, asked, ownTokensDay, budgetChars, system: () => 'SYS', specs: [], provider, signal: stop.signal });
      asked.sync();
      asked.persist();
      expect(asked.by).toBe(store ? 'store' : 'journal');
      expect(asked.ownSpent(0)).toBe(billed);
      return result;
    } finally { asked.close(); }
  };
  try {
    expect(await nap(30_000)).toBe('nothing');
    expect(calls).toBe(0);
    expect(await nap(500_000, 0)).toBe('nothing');
    expect(calls).toBe(0);
    const skipped = mode === 'prior-policy' || mode === 'blocked' || mode === 'merged';
    const aborted = mode === 'abort' || mode === 'abort-throw';
    const retry = aborted || mode === 'failure';
    if (mode === 'cap') {
      // A process died after committing a send, without leaving any result.
      appendEvent(journal, 'now', { type: 'note', kind: 'memory.recovery-attempt.v1', data: span });
      await expect(nap(500_000)).rejects.toThrow('lost connection');
    }
    if (mode === 'cap' || mode === 'failure') await expect(nap(500_000)).rejects.toThrow('lost connection');
    else expect(await nap(500_000)).toBe(skipped ? 'nothing' : aborted || mode === 'policy-abort' ? 'woken' : mode === 'legacy' ? 'remembered' : 'quarantined');
    if (retry) {
      expect(calls).toBe(1);
      expect(journalPast(journal).remembered().quarantined.has('a')).toBe(true);
      expect(await nap(500_000)).toBe('remembered');
    }
    expect(await nap(600_000)).toBe('nothing');
    expect(calls).toBe(skipped ? 0 : retry || mode === 'cap' ? 2 : 1);
    for (const last of beforeCall) expect(last).toMatchObject({ kind: 'memory.recovery-attempt.v1', data: span });
    const past = journalPast(journal);
    expect(past.notes(['memory.recovery-attempt.v1'])).toHaveLength(mode === 'prior-policy' ? 1 : mode === 'cap' ? 3 : calls);
    if (mode === 'policy') expect(past.notes(['memory.formation-refused.v1'])).toHaveLength(1);
    const state = past.remembered();
    expect(state.memories.has('a')).toBe(mode === 'legacy' || retry);
    expect(state.quarantined.has('a')).toBe(!(mode === 'legacy' || retry));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('backfilling old summaries is not living through new episodes', () => {
  const recovered = Array.from({ length: Math.max(LEAST, REFLECT_EVERY) }, (_, i): JournalEvent => ({
    id: `m${i}`, ts: new Date().toISOString(), gen: 'g', v: 1, type: 'note', kind: EPISODE_KIND, data: { recovered: true, outcome: 'done' },
  }));
  expect(whoNow(recovered, 0)).toBeNull();
  expect(reflectionDueOf(recovered, known([]), () => 0)).toBe(false);
});
