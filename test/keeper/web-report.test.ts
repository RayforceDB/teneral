import { expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, readEvents } from '../../brain/journal';
import { offsetAt, reportOf } from '../../keeper/web/report';

test('a stretch of the journal is told as what was taken on, closed, decided, sent out, said and what failed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-report-'));
  const journal = join(dir, 'journal.jsonl');
  const g = 'g1';
  appendEvent(journal, g, { type: 'stimulus', source: 'terminal', text: 'Measure it.' });
  const taken = appendEvent(journal, g, { type: 'note', kind: 'memory.intention.v1', data: { text: 'Measure the merges.', origin: 'taken' } });
  const own = appendEvent(journal, g, { type: 'note', kind: 'memory.intention.v1', data: { text: 'Mend the receipt.', origin: 'own' } });
  appendEvent(journal, g, { type: 'note', kind: 'memory.work.v1', data: { intention: own.id, work: { status: 'waiting', next: 'When the check ends, read it.', attempts: 0, resumeAt: 0 } } });
  appendEvent(journal, g, { type: 'assistant', text: 'The first merge comes after episode 7.', toolCalls: [], usage: { input: 1000, output: 20, cached: 600 } });
  appendEvent(journal, g, { type: 'note', kind: 'memory.intention.done.v1', data: { intention: taken.id, how: 'Twenty synthetic runs.', evidence: 'the table' } });
  appendEvent(journal, g, { type: 'note', kind: 'memory.lesson.v1', data: { topic: 'Replays', text: 'Freeze the budget first.' } });
  appendEvent(journal, g, { type: 'offer.published', commit: 'a'.repeat(40), branch: 'contrib/me/quota', url: 'https://github.com/o/r/pull/7' } as never);
  appendEvent(journal, g, { type: 'generation.promoted', commit: 'b'.repeat(40), previous: g } as never);
  for (let i = 0; i < 3; i++) appendEvent(journal, g, { type: 'note', kind: 'turn.failed', data: { kind: 'passing', failures: i + 1, message: `the provider answered 50${i}` } });
  appendEvent(journal, g, { type: 'note', kind: 'body.subagent.v1', data: { name: 'replay', gen: g, task: 'Run it.', dir, state: 'running' } });
  appendEvent(journal, g, { type: 'note', kind: 'body.subagent.v1', data: { name: 'replay', gen: g, task: 'Run it.', dir, state: 'ended', outcome: 'returned' } });
  // A turn nobody of the owner's began: what is said in it is not said to the owner.
  appendEvent(journal, g, { type: 'stimulus', source: 'clock', text: 'tick' });
  appendEvent(journal, g, { type: 'assistant', text: 'Nothing to do.', toolCalls: [] });

  const now = Date.now() + 1000;
  const r = reportOf(journal, dir, now - 3_600_000, now);
  expect(r.pulse).toMatchObject({ requests: 1, input: 1000, cached: 600, turns: 2, ownerLines: 1, failures: 3, generations: 1 });
  expect(r.took.map((t) => [t.text, t.state, t.own])).toEqual(expect.arrayContaining([['Measure the merges.', 'done', false], ['Mend the receipt.', 'waiting', true]]));
  expect(r.took.find((t) => t.own)!.next).toBe('When the check ends, read it.');
  expect(r.done).toEqual([expect.objectContaining({ text: 'Measure the merges.', how: 'Twenty synthetic runs.', evidence: 'the table' })]);
  expect(r.decided).toEqual([expect.objectContaining({ kind: 'lesson', title: 'Replays' })]);
  expect(r.shipped.map((x) => x.kind).sort()).toEqual(['became', 'offer']);
  expect(r.shipped.find((x) => x.kind === 'offer')).toMatchObject({ text: 'quota', url: 'https://github.com/o/r/pull/7' });
  expect(r.said.map((s) => s.text)).toEqual(['The first merge comes after episode 7.']);
  expect(r.heard.map((h) => h.text)).toEqual(['Measure it.']);
  // The same failure with another number in it is one failure, counted.
  expect(r.wrong).toEqual([expect.objectContaining({ where: 'turn', times: 3 })]);
  expect(r.workers).toEqual([expect.objectContaining({ name: 'replay', who: 'own', outcome: 'returned' })]);
  // Nothing before the stretch is told, and where a stretch begins is found without reading what lies before it.
  expect(reportOf(journal, dir, now, now + 1).took).toEqual([]);
  expect(offsetAt(journal, 0)).toBe(0);
  expect(offsetAt(journal, Date.parse(readEvents(journal).at(-1)!.ts) + 10)).toBeGreaterThanOrEqual(0);
});
