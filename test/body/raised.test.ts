import { expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { work } from '../../body/work';
import { TOOLS, type ToolContext } from '../../body/tools';
import { appendEvent, readEvents } from '../../brain/journal';
import { WORK_KIND, known, knownText, raisedBy } from '../../brain/known';
import { journalPast } from '../../brain/past';

const setup = () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'raised-')), 'journal.jsonl');
  const ctx = { journal, past: journalPast(journal), gen: 'g1' } as ToolContext;
  const tool = (name: string, args: object) => TOOLS.find((t) => t.spec.name === name)!.run(args as Record<string, unknown>, ctx);
  return { journal, ctx, tool, held: () => known(readEvents(journal)) };
};
const WHO = 'Mira, in the issue example/tool#7 and in #help, topic exports';

test('who raised a thing is kept through its steps and shown beside it', async () => {
  const s = setup();
  await work.run({ status: 'queued', task: 'Mend the export', next: 'Reproduce it', raised: WHO }, s.ctx);
  await work.run({ status: 'waiting', task: 'Mend the export', next: 'The review' }, s.ctx);
  const [item] = s.held().intentions;
  expect(raisedBy(item!)).toBe(WHO);
  expect(knownText(s.held(), '2026-12-26', '[memory]')).toContain(`raised by: ${WHO}`);
  // An unfilled field changes nothing, and a later one that says more takes its place.
  await work.run({ status: 'queued', task: item!.mark, next: 'Merge it', raised: ' ' }, s.ctx);
  expect(raisedBy(s.held().intentions[0]!)).toBe(WHO);
  await work.run({ status: 'queued', task: item!.mark, next: 'Merge it now', raised: 'Mira and Joan, in #help' }, s.ctx);
  expect(raisedBy(s.held().intentions[0]!)).toBe('Mira and Joan, in #help');
});

test('closing what somebody raised asks whether it changes something for them, by either tool; nobody raised, nothing asked', async () => {
  const s = setup();
  await work.run({ status: 'queued', task: 'Mend the export', next: 'Reproduce it', raised: WHO }, s.ctx);
  await s.tool('intend', { text: 'Look into the slow import', origin: 'own', raised: 'Joan, in #help' });
  await s.tool('intend', { text: 'Tidy the old scripts', origin: 'own' });
  const [mend, slow, tidy] = s.held().intentions.map((i) => i.mark);
  const first = await work.run({ status: 'done', task: mend!, next: 'Merged' }, s.ctx) as string;
  expect(first).toContain(`Raised by ${WHO}.`);
  expect(first).toContain('what they can do now');
  expect(await s.tool('done', { intention: slow!, how: 'Found and mended' })).toContain('Raised by Joan, in #help.');
  expect(await s.tool('done', { intention: tidy!, how: 'Tidied' })).not.toContain('Raised by');
});

test('of what is given up they are told only that, and are not offered a result', async () => {
  const s = setup();
  await s.tool('intend', { text: 'Look into the slow import', raised: 'Joan, in #help' });
  const said = await s.tool('done', { intention: s.held().intentions[0]!.mark, how: 'Not worth it', ended: 'dropped' });
  expect(said).toContain('Raised by Joan, in #help.');
  expect(said).toContain('will not come');
  expect(said).not.toContain('what they can do now');
});

test('a record whose name of who raised it is unusable is still read, without it', async () => {
  const s = setup();
  await s.tool('intend', { text: 'Look into the slow import', raised: 'Joan, in #help' });
  const [item] = s.held().intentions;
  appendEvent(s.journal, 'g1', { type: 'note', kind: WORK_KIND, data: { intention: item!.id, work: { status: 'queued', next: 'Measure it', attempts: 0, resumeAt: 0, raised: 7 } } });
  expect(s.held().intentions[0]!.work?.next).toBe('Measure it');
  expect(raisedBy(s.held().intentions[0]!)).toBe('Joan, in #help');
});
