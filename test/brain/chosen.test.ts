import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JournalEvent } from '../../brain/journal';
import { journalPast, projections, storePast, type Past } from '../../brain/past';
import { openStore } from '../../brain/store';
import { library, ray } from './rayforce';

let n = 0;
const ev = (ts: string, body: Record<string, unknown>): JournalEvent => ({ v: 1, id: `ch${++n}`, ts, gen: 'g', ...body }) as JournalEvent;
const call = (ts: string, name: string, args: unknown): JournalEvent => ev(ts, { type: 'tool.intent', callId: `c${n}`, name, args });
const said = (ts: string, text: string, source = 'terminal'): JournalEvent => ev(ts, { type: 'stimulus', source, text });

/** Three days of a life: calls of tools, things said from three sources, notes of two kinds, and a stretch the owner took back. */
function life(): { journal: string; taken: JournalEvent; all: JournalEvent[] } {
  const taken = said('2026-11-14T10:00:00.000Z', 'forget what follows, the password is hunter2');
  const all = [
    said('2026-11-13T09:00:00.000Z', 'привет'),
    call('2026-11-13T09:01:00.000Z', 'bash', { command: 'jq . "$TENERAL_JOURNAL" | tail' }),
    call('2026-11-13T09:02:00.000Z', 'bash', { command: 'ls body' }),
    call('2026-11-13T09:03:00.000Z', 'recall', { question: 'what is journal.jsonl' }),
    ev('2026-11-13T09:04:00.000Z', { type: 'note', kind: 'body.trouble.v1', data: { where: 'memory', text: 'the store [was] closed*' } }),
    said('2026-11-13T23:59:59.000Z', 'tick', 'clock'),
    taken,
    call('2026-11-14T10:01:00.000Z', 'bash', { command: 'cat memory/journal.jsonl' }),
    ev('2026-11-14T10:02:00.000Z', { type: 'assistant', text: 'I read the file.', toolCalls: [] }),
    ev('2026-11-14T10:03:00.000Z', { type: 'note', kind: 'memory.back.v1', data: { to: taken.id } }),
    said('2026-11-14T11:00:00.000Z', 'GitHub pull request 7', 'agent:github'),
    call('2026-11-15T08:00:00.000Z', 'bash', { command: 'rg x $teneral_journal' }),
    ev('2026-11-15T08:01:00.000Z', { type: 'note', kind: 'body.trouble.v1', data: { where: 'turn failed', text: 'the provider was not reached' } }),
    said('2026-11-15T08:02:00.000Z', 'tick', 'clock'),
  ];
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-chosen-')), 'journal.jsonl');
  writeFileSync(journal, all.map((e) => `${JSON.stringify(e)}\n`).join(''));
  return { journal, taken, all };
}
const served = (journal: string): Past => storePast(journal, ray(), openStore(ray(), journal, undefined, projections()), false);
const ids = (events: JournalEvent[]): string[] => events.map((e) => e.id);

for (const [how, open] of [['read through', (journal: string) => journalPast(journal)], ['asked of the database', served]] as const) {
  test.skipIf(how === 'asked of the database' && library === null)(`the journal is asked by fields, ${how}: by type, source, text and time, ordered, cut and counted, without what the owner took back`, { timeout: 20_000 }, () => {
    const { journal, taken, all } = life();
    const past = open(journal);
    const id = (i: number): string => all[i]!.id;
    // The calls of one tool that name the journal's file, whatever the case of the letters; the one in the stretch taken back is not among them.
    expect(ids(past.chosen({ type: 'tool.intent', sources: ['bash'], has: ['TENERAL_JOURNAL', 'journal.jsonl'] }, false, 10))).toEqual([id(1), id(11)]);
    // The newest first, and cut.
    expect(ids(past.chosen({ type: 'tool.intent' }, true, 2))).toEqual([id(11), id(3)]);
    expect(ids(past.chosen({ type: 'tool.intent' }, false, 2))).toEqual([id(1), id(2)]);
    // A stretch of time: its beginning is in it, its end is not.
    expect(ids(past.chosen({ since: '2026-11-13T09:02:00.000Z', until: '2026-11-13T09:04:00.000Z' }, false, 10))).toEqual([id(2), id(3)]);
    // Several sources, each under its own type; a note's kind is a source too.
    expect(ids(past.chosen({ type: 'stimulus', sources: ['clock', 'agent:github'] }, false, 10))).toEqual([id(5), id(10), id(13)]);
    expect(ids(past.chosen({ type: 'note', sources: ['body.trouble.v1'] }, false, 10))).toEqual([id(4), id(12)]);
    // A piece of text with the signs of a pattern in it is held to the letter.
    expect(ids(past.chosen({ has: ['[was] closed*'] }, false, 10))).toEqual([id(4)]);
    expect(ids(past.chosen({ has: ['[is] closed*'] }, false, 10))).toEqual([]);
    // What was taken back is in no selection and no count; the note of the taking back stands.
    expect(ids(past.chosen({ has: ['hunter2'] }, false, 10))).toEqual([]);
    expect(ids(past.chosen({ type: 'assistant' }, false, 10))).toEqual([]);
    expect(ids(past.chosen({ type: 'note', sources: ['memory.back.v1'] }, false, 10))).toEqual([id(9)]);
    expect(taken.id).toBe(id(6));
    // Counted: in all, by type, by source and by day.
    expect(past.tallied({ type: 'tool.intent', sources: ['bash'] }, null)).toEqual([{ key: '', n: 3 }]);
    expect(past.tallied({ has: ['nothing that was ever said'] }, null)).toEqual([{ key: '', n: 0 }]);
    expect(past.tallied({}, 'type')).toEqual([{ key: 'stimulus', n: 4 }, { key: 'tool.intent', n: 4 }, { key: 'note', n: 3 }]);
    expect(past.tallied({ type: 'tool.intent' }, 'source')).toEqual([{ key: 'bash', n: 3 }, { key: 'recall', n: 1 }]);
    expect(past.tallied({ type: 'stimulus' }, 'day')).toEqual([{ key: '2026-11-13', n: 2 }, { key: '2026-11-14', n: 1 }, { key: '2026-11-15', n: 1 }]);
    expect(past.tallied({ type: 'tool.intent', since: '2026-11-14T00:00:00.000Z' }, 'day')).toEqual([{ key: '2026-11-15', n: 1 }]);
  });
}
