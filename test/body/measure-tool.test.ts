import { expect, test } from 'bun:test';
import { openCommunity } from '../../body/community';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measureTool } from '../../body/measure-tool';
import type { ToolContext } from '../../body/tools';
import { appendEvent, readEvents } from '../../brain/journal';
import { MEASURE_DROPPED_KIND, MEASURE_KIND, MEASURE_TIED_KIND } from '../../brain/own-measures';
import { journalPast } from '../../brain/past';

function context(): ToolContext {
  const data = mkdtempSync(join(tmpdir(), 'teneral-measure-'));
  const soul = join(data, 'soul');
  mkdirSync(soul, { recursive: true });
  return { workspace: data, journal: join(data, 'journal.jsonl'), past: journalPast(join(data, 'journal.jsonl')), gen: 'gen', mutationCommit: null, community: openCommunity(null, []), toolNames: ['bash'], id: 'me', inbox: join(data, 'inbox'), peers: join(data, 'peers.json'), soul } as ToolContext;
}
const run = (ctx: ToolContext, args: Record<string, unknown>): Promise<string> => measureTool.run(args, ctx);
const READS = { id: 'file-reads', what: 'the journal read as a file', count: { type: 'tool.intent', name: 'bash', has: ['TENERAL_JOURNAL'] }, days: 1, above: 1, decide: 'Decide which tool should have answered them' };

test('the agent tries a selection, sets a measure of its own, reads it among the species\', ties a task to it and drops it with a reason', async () => {
  const ctx = context();
  for (const command of ['jq . $TENERAL_JOURNAL', 'rg x $TENERAL_JOURNAL', 'ls']) appendEvent(ctx.journal, ctx.gen, { type: 'tool.intent', callId: command, name: 'bash', args: { command } });
  const task = appendEvent(ctx.journal, ctx.gen, { type: 'note', kind: 'memory.intention.v1', data: { text: 'Give the past a lookup by fields', origin: 'own' } });
  const mark = `I${task.id.replace(/[^0-9a-zA-Z]/g, '').slice(0, 8)}`;

  // A trial says the count and names what it counts; it makes nothing.
  const tried = await run(ctx, { action: 'try', count: READS.count, days: 1, id: '', what: '', has: [] });
  expect(tried).toContain('2 in the last day.');
  expect(tried.split('\n').filter((line) => /^ {2}\d{4}-/.test(line))).toHaveLength(2);
  expect(readEvents(ctx.journal).some((e) => e.type === 'note' && e.kind === MEASURE_KIND)).toBe(false);

  // Set, with the zero and the empty values a model puts where it meant nothing.
  const set = await run(ctx, { action: 'add', ...READS, below: 0, of: { type: '' }, intention: mark, why: '' });
  expect(set).toContain('Your measure file-reads is set: it counts tool.intent, name bash, has "teneral_journal", over 1 day; bad above 1.');
  expect(set).toContain('2 in the last day, which would be bad.');
  expect(set).toContain(`${mark} is held to it`);
  expect(readEvents(ctx.journal).filter((e) => e.type === 'note' && [MEASURE_KIND, MEASURE_TIED_KIND].includes(e.kind))).toHaveLength(2);

  // A definition does not change, the species' names are the species', and a species' measure is not dropped.
  await expect(run(ctx, { action: 'add', ...READS, above: 50 })).rejects.toThrow(/does not change: drop it with why/);
  await expect(run(ctx, { action: 'add', ...READS, id: 'journal' })).rejects.toThrow(/measure of the species/);
  await expect(run(ctx, { action: 'drop', id: 'journal', why: 'I would rather not be counted by this one' })).rejects.toThrow(/not dropped: to change it, offer the change/);
  await expect(run(ctx, { action: 'tie', id: 'journal', intention: mark })).rejects.toThrow(/no measure journal of your own/);
  await expect(run(ctx, { action: 'tie', id: 'file-reads', intention: 'Inothing00' })).rejects.toThrow(/no intention has the mark/);

  // Read among the species' own, and one by one.
  const listed = await run(ctx, { action: 'list' });
  expect(listed).toContain('The species\' measures, which every individual is counted by:');
  expect(listed).toContain('  journal  direct journal-read commands, other mentions, and memory-tool calls:');
  expect(listed).toContain('  file-reads  the journal read as a file: not counted yet  (tied to ');
  expect(await run(ctx, { action: 'show', id: 'file-reads' })).toContain('Asks: Decide which tool should have answered them');
  expect(await run(ctx, { action: 'show', id: 'spend' })).toContain('A measure of the species');
  await expect(run(ctx, { action: 'show', id: 'no-such' })).rejects.toThrow(/there is no measure no-such/);

  // Dropped with a reason, and the record says it stood bad.
  await expect(run(ctx, { action: 'drop', id: 'file-reads', why: 'no' })).rejects.toThrow(/drop needs `why`/);
  expect(await run(ctx, { action: 'drop', id: 'file-reads', why: 'It counts my replays over a copy too, which are no readings of the past' })).toContain('Dropped file-reads, which stood at 2 in the last day: bad.');
  expect(readEvents(ctx.journal).findLast((e) => e.type === 'note' && e.kind === MEASURE_DROPPED_KIND)).toMatchObject({ data: { id: 'file-reads', bad: true, shown: '2 in the last day' } });
  expect(await run(ctx, { action: 'list' })).toContain('You have set no measure of your own.');
});

test('waits points to silent lines without quoting them or mistaking interrupted replies for silence', async () => {
  const ctx = context();
  const put = (e: import('../../brain/journal').EventBody) => appendEvent(ctx.journal, ctx.gen, e);
  const shown = (through: string) => put({ type: 'note', kind: 'brain.shown.v1', data: { through } });
  const say = (text: string) => put({ type: 'assistant', text, toolCalls: [] });
  const a = put({ type: 'stimulus', source: 'terminal', text: 'Question?' });
  put({ type: 'turn.interrupted' }); shown(a.id); say('Yes.');
  const b = put({ type: 'stimulus', source: 'owner:zulip', text: 'Zulip private 11\nAPI-verified owner message.\nReady?' });
  shown(b.id);
  put({ type: 'assistant', text: '', toolCalls: [{ id: 'c', name: 'chat_reply', args: { message: 'zulip:11', content: 'Yes.' } }] });
  put({ type: 'tool.intent', callId: 'c', name: 'chat_reply', args: { message: 'zulip:11', content: 'Yes.' } });
  put({ type: 'tool.result', callId: 'c', ok: true, output: 'Reply sent as zulip:21.' });
  const c = put({ type: 'stimulus', source: 'terminal', text: 'Update the private sample. Отчёт не нужен.' });
  shown(c.id); say('[teneral: no reply]');
  const d = put({ type: 'stimulus', source: 'terminal', text: 'Where is the private sample?' });
  shown(d.id); say('[teneral: no reply]');
  const ambient = put({ type: 'stimulus', source: 'owner:zulip', text: 'Zulip stream 10\nAPI-verified owner messages in a channel. Nobody addressed you with a mention: this is talk in a channel you are a member of, shown once it paused.' });
  const chat = put({ type: 'stimulus', source: 'owner:zulip', text: 'Zulip private 12\nAPI-verified owner message.\nWhere is it?' });
  shown(chat.id); say('[teneral: no reply]');
  const update = put({ type: 'stimulus', source: 'terminal', text: 'Take the species update with `update`, then ask to mutate. No report is needed: tell me only if something of your own could not be kept, or if it changes something I will notice, in a line and in plain words.' });
  shown(update.id); say('[teneral: no reply]');
  const result = await run(ctx, { action: 'show', id: 'waits' });
  expect(result.split('\n').filter((line) => /^  \d{4}-/.test(line))).toEqual([
    ...[c, d, chat].map((e) => `  ${e.ts} ${e.id}`),
    `  ${update.ts} ${update.id} [conditional update]`,
  ]);
  for (const hidden of [a.id, b.id, ambient.id, 'private sample']) expect(result).not.toContain(hidden);
});
