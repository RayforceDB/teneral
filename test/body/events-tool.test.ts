import { expect, setSystemTime, test } from 'bun:test';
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

type Measure = { present: false } | { present: true; length: number; wouldClip: boolean };
type Summary = { clipAt: number; maxBytes: number; rows: { ts: string; id: string; type: string; fields: Record<string, Measure> }[]; shown: number; hasMore: boolean | null; cut: 'bytes' | 'limit' | null };
/** The context with its calls into the database counted. */
function counted(ctx: ToolContext): { calls: () => number } {
  let n = 0;
  const past = ctx.past;
  ctx.past = new Proxy(past, { get: (target, key) => key === 'chosen' ? (...a: Parameters<typeof past.chosen>) => { n++; return target.chosen(...a); } : Reflect.get(target, key) });
  return { calls: () => n };
}

test('a week of receipts: summary says which replies are long, in one query and without their words, where strict refused and the fallback exposed reply text', async () => {
  const ctx = context();
  const start = Date.now() - 6.5 * 86_400_000;
  const replies: { id: string; ts: string; length: number }[] = [];
  try {
    for (let day = 0; day < 7; day++) {
      setSystemTime(new Date(start + day * 86_400_000));
      appendEvent(ctx.journal, ctx.gen, { type: 'stimulus', source: 'clock', text: `tick ${day}` });
      // Six days of long replies, one short reply that itself ends in an ellipsis.
      const text = day === 3 ? 'SECRET '.repeat(56) + '…' : `SECRET day ${day} `.repeat(200);
      const e = appendEvent(ctx.journal, ctx.gen, { type: 'assistant', text, toolCalls: [], loopCloseFor: `marker-${day}` });
      replies.push({ id: e.id, ts: e.ts, length: text.replace(/\s+/g, ' ').length });
    }
  } finally {
    setSystemTime();
  }
  const { calls } = counted(ctx);
  const week = { type: 'assistant', since: '7d', fields: ['text', 'loopCloseFor'], oldest: true };

  // Before: strict refuses the whole week for one long reply, and the fallback exposes reply text.
  // A trailing ellipsis alone is not evidence of clipping.
  await expect(run(ctx, { ...week, strict: true })).rejects.toThrow(/would be clipped at 400/);
  const fallback = await run(ctx, week);
  expect(calls()).toBe(2);
  expect(fallback.split('\n').filter((line) => line.startsWith('    text: ')).every((line) => line.endsWith('…'))).toBe(true);
  expect(fallback).toContain('SECRET');

  // Now: one query, exact times, lengths and whether each would be clipped; no words at all.
  for (const strict of [false, true]) {
    const before = calls();
    const out = await run(ctx, { ...week, summary: true, strict });
    expect(calls() - before).toBe(1);
    expect(out).not.toContain('SECRET');
    expect(out).not.toContain('marker-');
    expect(out).not.toContain('…');
    const summary = JSON.parse(out) as Summary;
    expect(summary).toMatchObject({ clipAt: 400, maxBytes: 20_000, shown: 7, hasMore: false, cut: null });
    expect(summary.rows.map(({ ts, id, type }) => ({ ts, id, type }))).toEqual(replies.map(({ ts, id }) => ({ ts, id, type: 'assistant' })));
    expect(summary.rows.map((row) => row.fields)).toEqual(replies.map(({ length }) => ({ text: { present: true, length, wouldClip: length > 400 }, loopCloseFor: { present: true, length: 8, wouldClip: false } })));
    expect(summary.rows.filter((row) => row.fields.text!.present && row.fields.text!.wouldClip).length).toBe(6);
    expect(summary.rows[3]!.fields.text).toEqual({ present: true, length: 393, wouldClip: false });
  }
});

test('summary tells missing fields from empty ones, and follows only an event\'s own properties', async () => {
  const ctx = context();
  const e = appendEvent(ctx.journal, ctx.gen, { type: 'assistant', text: '', toolCalls: [], usage: { input: 12, output: 3 } as never });
  const out = await run(ctx, { summary: true, fields: ['text', 'loopCloseFor', 'usage.input', 'constructor', 'toString', '__proto__', 'text.length', 'text'] });
  const summary = JSON.parse(out) as Summary;
  expect(summary.rows).toHaveLength(1);
  expect(summary.rows[0]!.id).toBe(e.id);
  expect(Object.getPrototypeOf(summary.rows[0]!.fields)).toBe(Object.prototype);
  expect(Object.entries(summary.rows[0]!.fields)).toEqual([
    ['text', { present: true, length: 0, wouldClip: false }],
    ['loopCloseFor', { present: false }],
    ['usage.input', { present: true, length: 2, wouldClip: false }],
    ['constructor', { present: false }],
    ['toString', { present: false }],
    ['__proto__', { present: false }],
    ['text.length', { present: false }],
  ]);
  // Left out, the fields are what the event says.
  expect(Object.keys((JSON.parse(await run(ctx, { summary: true })) as Summary).rows[0]!.fields)).toEqual(['text']);
});

test('summary is bounded in bytes by whole rows, says when and why there are more, and strict refuses rather than cut', async () => {
  const ctx = context();
  const { calls } = counted(ctx);
  expect(JSON.parse(await run(ctx, { summary: true }))).toEqual({ clipAt: 400, maxBytes: 20000, rows: [], shown: 0, hasMore: false, cut: null });
  for (let i = 0; i < 120; i++) appendEvent(ctx.journal, ctx.gen, { type: 'stimulus', source: i % 2 === 0 ? 'clock' : 'terminal', text: `event ${i} ${'y'.repeat(i * 10)}` });
  const fields = ['text', 'source', 'gen', 'v', 'ts', 'id', 'type', 'missing.path'];

  // Cut by the limit: one more was chosen than shown.
  const two = JSON.parse(await run(ctx, { summary: true, limit: 2, fields: ['text'] })) as Summary;
  expect([two.shown, two.hasMore, two.cut]).toEqual([2, true, 'limit']);
  const filtered = JSON.parse(await run(ctx, { summary: true, source: ['terminal'], has: ['event 119 '], fields: ['text'] })) as Summary;
  expect([filtered.shown, filtered.hasMore, filtered.rows[0]!.fields.text]).toEqual([1, null, { present: true, length: 'event 119 '.length + 1190, wouldClip: true }]);

  // Cut by bytes: whole rows only, within the bound, the newest first as without summary.
  const before = calls();
  const out = await run(ctx, { summary: true, limit: 120, fields });
  expect(calls() - before).toBe(1);
  expect(Buffer.byteLength(out)).toBeLessThanOrEqual(20_000);
  const cut = JSON.parse(out) as Summary;
  expect(cut.hasMore).toBe(true);
  expect(cut.cut).toBe('bytes');
  expect(cut.shown).toBe(cut.rows.length);
  expect(cut.shown).toBeGreaterThan(10);
  expect(cut.shown).toBeLessThan(120);
  expect(cut.rows.every((row) => Object.keys(row.fields).length === fields.length)).toBe(true);
  const newest = (await run(ctx, { limit: cut.shown, fields: ['id'] })).split('\n').filter((line) => !line.startsWith('    ')).map((line) => line.split('  ')[1]);
  expect(cut.rows.map((row) => row.id)).toEqual(newest);
  // Oldest first, the same bound.
  const oldest = JSON.parse(await run(ctx, { summary: true, limit: 120, fields, oldest: true })) as Summary;
  expect(oldest.rows[0]!.fields.text).toMatchObject({ length: 'event 0 '.length });
  await expect(run(ctx, { summary: true, limit: 120, fields, strict: true })).rejects.toThrow(/120 summary rows do not fit in 20000 bytes/);
  expect((JSON.parse(await run(ctx, { summary: true, limit: cut.shown, fields, strict: true })) as Summary).shown).toBe(cut.shown);

  // The widest row that can be asked for still fits whole, with every character escaped.
  const widest = Array.from({ length: 8 }, (_, i) => '\u0001'.repeat(79) + i);
  const wide = await run(ctx, { summary: true, limit: 1, fields: widest, strict: true });
  expect(Buffer.byteLength(wide)).toBeLessThanOrEqual(20_000);
  expect((JSON.parse(wide) as Summary).rows[0]!.fields[widest[0]!]).toEqual({ present: false });

  // Not with count, and only a boolean; strict and the default are as they were.
  await expect(run(ctx, { summary: true, count: 'all' })).rejects.toThrow(/summary and count do not go together/);
  await expect(run(ctx, { summary: 'true' })).rejects.toThrow(/summary must be a boolean/);
  expect(await run(ctx, { summary: false, limit: 3 })).toBe(await run(ctx, { limit: 3 }));
  await expect(run(ctx, { fields: ['text'], strict: true })).rejects.toThrow(/would be clipped/);
  const spec = eventsTool.spec.parameters.properties as Record<string, { type: string; description: string }>;
  expect(spec.summary!.type).toBe('boolean');
  expect(spec.summary!.description).toContain('20000 bytes');
  expect(spec.strict!.description).toContain('with summary');
});

test('one strict summary holds 80 assistant receipts including the loop marker lengths', async () => {
  const ctx = context();
  for (let i = 0; i < 80; i++) appendEvent(ctx.journal, ctx.gen, { type: 'assistant', text: 'a'.repeat(2500), toolCalls: [], loopCloseFor: crypto.randomUUID() });
  const result = await run(ctx, { type: 'assistant', summary: true, fields: ['text', 'loopCloseFor'], limit: 80, strict: true });
  expect(Buffer.byteLength(result)).toBeLessThanOrEqual(20_000);
  expect(JSON.parse(result).shown).toBe(80);
});

test('summary never promises exhaustion after literal filtering and stays within the selection cap', async () => {
  const ctx = context();
  for (const text of ['a*b', 'axb', 'a*b']) appendEvent(ctx.journal, ctx.gen, { type: 'assistant', text, toolCalls: [] });
  const past = ctx.past;
  ctx.past = new Proxy(past, { get: (target, key) => key === 'chosen' ? (...a: Parameters<typeof past.chosen>) => {
    expect(a[2]).toBeLessThanOrEqual(500);
    return target.chosen(...a);
  } : Reflect.get(target, key) });
  const result = JSON.parse(await run(ctx, { summary: true, limit: 1, has: ['a*b'] }));
  expect(result.shown).toBe(1);
  expect(result.hasMore).not.toBe(false);
  expect(JSON.parse(await run(ctx, { summary: true, limit: 500 })).shown).toBe(3);
});
