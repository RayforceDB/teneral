import { expect, test } from 'bun:test';
import { openCommunity } from '../../body/community';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventsTool } from '../../body/events-tool';
import type { ToolContext } from '../../body/tools';
import { appendEvent } from '../../brain/journal';
import { journalPast } from '../../brain/past';

function context(): ToolContext {
  const data = mkdtempSync(join(tmpdir(), 'teneral-events-'));
  const soul = join(data, 'soul');
  mkdirSync(soul, { recursive: true });
  return { workspace: data, journal: join(data, 'journal.jsonl'), past: journalPast(join(data, 'journal.jsonl')), gen: 'gen', mutationCommit: null, community: openCommunity(null, []), toolNames: ['bash'], id: 'me', inbox: join(data, 'inbox'), peers: join(data, 'peers.json'), soul } as ToolContext;
}
const run = (ctx: ToolContext, args: Record<string, unknown>): Promise<string> => eventsTool.run(args, ctx);

test('the agent asks its journal by fields: rows with the fields it names, the newest first, and counts in all and by a column', async () => {
  const ctx = context();
  for (const command of ['jq . "$TENERAL_JOURNAL"', 'ls body', 'rg x memory/journal.jsonl']) appendEvent(ctx.journal, ctx.gen, { type: 'tool.intent', callId: command, name: 'bash', args: { command } });
  appendEvent(ctx.journal, ctx.gen, { type: 'tool.intent', callId: 'r', name: 'recall', args: { question: 'x' } });
  appendEvent(ctx.journal, ctx.gen, { type: 'stimulus', source: 'clock', text: 'tick' });
  const trouble = appendEvent(ctx.journal, ctx.gen, { type: 'note', kind: 'body.trouble.v1', data: { where: 'memory', text: 'the store was closed' } });

  // The fields named, by their paths; the newest first; a model's empty values are taken as left out.
  const rows = await run(ctx, { type: 'tool.intent', source: ['bash'], has: ['journal'], fields: ['args.command'], since: '', until: '', count: '', limit: 0 });
  expect(rows.split('\n').filter((line) => line.startsWith('    '))).toEqual(['    args.command: rg x memory/journal.jsonl', '    args.command: jq . "$TENERAL_JOURNAL"']);
  expect(rows).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} {2}\S+ {2}tool\.intent$/m);
  // Left out, what the event says; the oldest first when asked; cut to the limit.
  expect(await run(ctx, { type: 'note', source: 'body.trouble.v1' })).toBe(`${trouble.ts.slice(0, 19).replace('T', ' ')}  ${trouble.id}  note\n    kind: body.trouble.v1\n    data: {"where":"memory","text":"the store was closed"}`);
  expect((await run(ctx, { type: 'tool.intent', oldest: true, limit: 1, fields: ['name', 'args.command'] })).split('\n').slice(1)).toEqual(['    name: bash', '    args.command: jq . "$TENERAL_JOURNAL"']);
  // Counted.
  expect(await run(ctx, { type: 'tool.intent', source: ['bash'], has: ['TENERAL_JOURNAL', 'journal.jsonl'], count: 'all' })).toBe('2 counted. To see the events themselves, leave count out.');
  expect(await run(ctx, { type: 'tool.intent', count: 'source' })).toBe('      3  bash\n      1  recall');
  expect(await run(ctx, { count: 'type' })).toBe('      4  tool.intent\n      1  note\n      1  stimulus');
  expect(await run(ctx, { since: '1h', count: 'all' })).toBe('6 counted. To see the events themselves, leave count out.');
  expect(await run(ctx, { until: '1h', count: 'all' })).toBe('0 counted. To see the events themselves, leave count out.');
  expect(await run(ctx, { has: ['never said'] })).toBe('None.');
  // What is not understood is said, in words that can be acted on.
  await expect(run(ctx, { type: 'everything' })).rejects.toThrow(/type must be one of/);
  await expect(run(ctx, { since: 'yesterday' })).rejects.toThrow(/since must be a time/);
  await expect(run(ctx, { count: 'week' })).rejects.toThrow(/count is one of/);
  await expect(run(ctx, { limit: 9999 })).rejects.toThrow(/limit is a whole number/);
  await expect(run(ctx, { has: ['x'] })).rejects.toThrow(/at least 2 characters/);
});

test('events advertises and enforces the same field path limits', async () => {
  const properties = eventsTool.spec.parameters.properties as { fields: { maxItems: number; items: { maxLength: number }; description: string }; strict: { type: string } };
  expect([properties.fields.maxItems, properties.fields.items.maxLength, properties.strict.type]).toEqual([8, 80, 'boolean']);
  expect(properties.fields.description).toContain('400 characters');
  const ctx = context();
  const fields = Array.from({ length: 8 }, (_, i) => 'x'.repeat(79) + i);
  expect(await run(ctx, { fields })).toBe('None.');
  await expect(run(ctx, { fields: [...fields, 'text'] })).rejects.toThrow(/at most 8 texts/);
  await expect(run(ctx, { fields: ['x'.repeat(81)] })).rejects.toThrow(/at most 80 characters/);
});

test('strict checks formatted values before returning any rows, without changing default clipping', async () => {
  const ctx = context();
  const prefix = 'x'.repeat(400);
  const long = appendEvent(ctx.journal, ctx.gen, { type: 'stimulus', source: 'clock', text: prefix + 'y' });
  const exact = 'x'.repeat(398) + ' …';
  appendEvent(ctx.journal, ctx.gen, { type: 'stimulus', source: 'clock', text: 'x'.repeat(398) + ' \n …' });
  const args = { fields: ['text'], strict: true };
  expect(await run(ctx, { ...args, limit: 1 })).toEndWith(`    text: ${exact}`);
  expect(await run(ctx, { ...args, fields: ['source'] })).toEndWith('    source: clock');
  const rows = await run(ctx, { fields: ['text'] });
  expect(rows).toEndWith(`    text: ${prefix}…`);
  expect(await run(ctx, { ...args, strict: false })).toBe(rows);
  await expect(run(ctx, args)).rejects.toThrow(`field text of event ${long.id} would be clipped at 400 characters`);
  await expect(run(ctx, { strict: true })).rejects.toThrow(/field text/);
  await expect(run(ctx, { strict: 'true' })).rejects.toThrow(/must be a boolean/);
  expect(await run(ctx, { count: 'all', strict: true })).toStartWith('2 counted.');
});

test('events advertises the journal filter limits before a script runs', async () => {
  const ctx = context();
  const { properties } = eventsTool.spec.parameters as { properties: Record<string, unknown> };
  for (const [key, count, length] of [['has', 6, 200], ['source', 12, 64]] as const) {
    expect(properties[key]).toMatchObject({ maxItems: count, items: { maxLength: length } });
    const values = Array(count).fill('a'.repeat(length));
    expect(await run(ctx, { [key]: values })).toBe('None.');
    await expect(run(ctx, { [key]: [...values, 'ab'] })).rejects.toThrow('takes at most');
    await expect(run(ctx, { [key]: ['a'.repeat(length + 1)] })).rejects.toThrow('takes at most');
  }
});
