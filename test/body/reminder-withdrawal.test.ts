import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOOLS, type ToolContext } from '../../body/tools';
import { dueWorkOf, workDueAtOf } from '../../body/work';
import { appendEvent, readEvents } from '../../brain/journal';
import { clarificationRevision, INTENTION_KIND, known, knownText, QUESTION_SENT_KIND, REMINDER_WITHDRAWN_KIND } from '../../brain/known';
import { offered, reportAsk, toAsk, worthATick } from '../../brain/agenda';
import { pulseNeeded } from '../../heart/coordinator';
import { journalPast } from '../../brain/past';
import { answer } from '../../body/door';
import { memoryCommand } from '../../keeper/memory';
import { waitsBadge } from '../../brain/known';
import { reportOf } from '../../keeper/web/report';

for (const sent of [false, true]) test(`withdraw only the exact clarification reminder (already sent: ${sent})`, async () => {
  const journal = join(mkdtempSync(join(tmpdir(), 'withdraw-reminder-')), 'journal.jsonl'), gen = 'fixture';
  const note = (kind: string, data: unknown) => appendEvent(journal, gen, { type: 'note', kind, data });
  const intention = (data: object) => note(INTENTION_KIND, data).id;
  const id = intention({ origin: 'ask', text: 'Which fixture color?', decision: 'color' });
  if (sent) note(QUESTION_SENT_KIND, { intention: id });
  const now = Date.now() + 2 * 86_400_000;
  for (const link of [{ ownerDecision: 'color' }, { after: id, checkAt: now + 86_400_000 }]) {
    intention({ text: `Fixture dependency ${Object.keys(link)[0]}`, work: { status: 'waiting', next: 'Inspect fixture', attempts: 0, ...link } });
  }
  const load = () => known(readEvents(journal));
  const before = load(), q = before.intentions.find(i => i.id === id)!;
  const revision = clarificationRevision(q)!, reason = 'The sample already shows both variants.';
  const args = { intention: id, revision, reason };
  const run = (changes = {}) => TOOLS.find(t => t.spec.name === 'withdraw_reminder')!.run({ ...args, ...changes }, { journal, gen, past: journalPast(journal) } as ToolContext, new AbortController().signal);
  expect(toAsk(before, now)).toEqual([q]);
  for (const change of [{ intention: q.mark }, { intention: id.slice(0, 8) }, { revision: 'stale' }, { reason: ' ' }, { reason: 'x'.repeat(401) }]) {
    const bytes = readFileSync(journal);
    await expect(run(change)).rejects.toThrow();
    expect(readFileSync(journal)).toEqual(bytes);
    note(REMINDER_WITHDRAWN_KIND, { ...args, ...change }); // Replay must enforce the same checks.
    expect(load()).toEqual(before);
  }
  const count = readEvents(journal).length;
  await run();
  const bytes = readFileSync(journal);
  await run(); // Fresh context reading from disk, including the first audit note.
  await expect(run({ reason: 'overwrite' })).rejects.toThrow();
  expect(readEvents(journal).slice(count)).toMatchObject([{ type: 'note', kind: REMINDER_WITHDRAWN_KIND, data: args }]);
  const held = journalPast(journal).known();
  expect(held).toEqual({ ...before, intentions: before.intentions.map(i => i.id === id ? { ...i, reminderWithdrawal: { revision, reason } } : i) });
  expect(JSON.stringify(answer(journalPast(journal), 'known', {}, { gen, budget: () => 180000 }))).toContain(reason);
  expect(knownText(held, '2026-01-01', '[memory]')).toContain('[still open; reminder withdrawn]');
  expect(knownText(held, '2026-01-01', '[memory]')).not.toContain(reason);
  expect(toAsk(held, now)).toEqual([]);
  expect(worthATick(held, now)).toBe(false);
  expect(pulseNeeded(held, now)).toBe(false);
  expect(reportAsk(readEvents(journal), now)).toBe('');
  expect(workDueAtOf(held, now)).toBe(now + 86_400_000);
  expect(dueWorkOf(journal, gen, now, held)).toBeNull();
  expect(readFileSync(journal)).toEqual(bytes);

  const other = intention({ origin: 'ask', text: q.text });
  const unsure = intention({ origin: 'own', unsure: true, text: 'May I change the fixture?' });
  const ordinary = intention({ text: 'Another commitment' });
  for (const target of [unsure, ordinary]) {
    await expect(run({ intention: target })).rejects.toThrow();
    note(REMINDER_WITHDRAWN_KIND, { ...args, intention: target });
  }
  const controls = load();
  expect(toAsk(controls, now).map(i => i.id)).toEqual([other, unsure]);
  expect(controls.intentions.find(i => i.id === unsure)?.allowed).toBeUndefined();
  const pulse = offered(controls, now);
  expect(pulse).not.toContain(q.mark);
  expect(pulse).toContain(controls.intentions.find(i => i.id === unsure)!.mark);
});

test('echoed withdrawal receipts do not deliver either question sharing a mark', async () => {
  const root = mkdtempSync(join(tmpdir(), 'withdraw-collision-')), journal = join(root, 'journal.jsonl'), gen = 'fixture';
  const questions = ['First fixture?', 'Other fixture?'].map((text, n) => ({
    v: 1, id: `aaaaaaaa-${n}`, gen, ts: new Date(n).toISOString(), type: 'note', kind: INTENTION_KIND, data: { origin: 'ask', text },
  }));
  writeFileSync(journal, questions.map(q => JSON.stringify(q) + '\n').join(''));
  const load = () => known(readEvents(journal));
  const [a, b] = load().intentions;
  expect(a!.mark).toBe(b!.mark);
  const tool = TOOLS.find(t => t.spec.name === 'withdraw_reminder')!;
  const run = () => tool.run({ intention: a!.id, revision: clarificationRevision(a!), reason: 'Synthetic audit.' }, { journal, gen, past: journalPast(journal) } as ToolContext, new AbortController().signal);
  const say = (text: string) => appendEvent(journal, gen, { type: 'assistant', text, toolCalls: [] });
  for (const receipt of [await run(), await run()]) {
    expect(receipt).not.toContain(a!.mark);
    say(receipt);
  }
  expect(load().intentions.map(i => i.puts)).toEqual([0, 0]);
  const now = Date.now();
  expect(waitsBadge(load(), now)).toBe('1 for you · 1 still open; reminder withdrawn');
  const page = memoryCommand(journalPast(journal), '', now, () => 180000).lines.join('\n');
  const active = page.split('Still open; reminder withdrawn:')[0]!;
  expect(active).toContain('Other fixture?');
  expect(active).not.toContain('First fixture?');
  expect(page).toContain('1 wait, 1 still open with reminder withdrawn');
  expect(page).toContain(`Still open; reminder withdrawn:\n  ${a!.mark}  First fixture?`);
  expect(reportOf(journal, root, 0, now).took.map(t => [t.id, t.state])).toEqual([[b!.id, 'asks'], [a!.id, 'withdrawn']]);
  say(`${b!.mark}: Other fixture?`);
  expect(load().intentions.map(i => i.puts)).toEqual([0, 1]);
  appendEvent(journal, gen, { type: 'note', kind: QUESTION_SENT_KIND, data: { intention: a!.id, receipt: 'fixture' } });
  expect(load().intentions.map(i => i.puts)).toEqual([1, 1]);
});
