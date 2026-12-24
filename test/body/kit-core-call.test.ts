import { expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCommunity } from '../../body/community';
import { asKitTools, kitCore, noCore, type CoreDeps } from '../../body/kit-core';
import { SCRIPT_CALLS } from '../../body/script';
import type { Tool, ToolContext } from '../../body/tools';
import { readEvents, type JournalEvent } from '../../brain/journal';
import { journalPast } from '../../brain/past';

function setup(tools: Tool[], own: string[] = [], kits: string[] = own) {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-kit-call-'));
  const ctx: ToolContext = { workspace: dir, journal: join(dir, 'journal.jsonl'), past: journalPast(join(dir, 'journal.jsonl')), gen: 'g1', mutationCommit: null, community: openCommunity(null, []), toolNames: tools.map((t) => t.spec.name), id: 'me', inbox: join(dir, 'inbox'), peers: join(dir, 'peers.json'), soul: dir };
  let context: ToolContext | null = ctx;
  const deps: CoreDeps = {
    api: 2, id: 'me', emit: () => null, owners: () => ({ is: () => false, claim: () => false, any: () => false }), who: () => '', peer: () => () => false, mode: () => 'ambient', heard: () => () => {},
    delivered: () => [], concerns: () => true, entered: () => '', notes: { put: () => {}, all: () => [] }, keepImage: async () => '', imageMaxBytes: 0, say: () => {}, gen: 'g1', species: () => null, worker: () => () => {},
    hands: (kit) => ({ tools, own: kit === 'toy' ? own : [], kits, ctx: context }),
  };
  return { ctx, core: kitCore('toy', deps).core, none: () => { context = null; } };
}

const echo: Tool = { spec: { name: 'echo', description: '', parameters: { type: 'object', properties: { word: { type: 'string' } } } }, scripted: true, async run(args) { return `echo ${(args as { word: string }).word}`; } };
const fails: Tool = { spec: { name: 'fails', description: '', parameters: {} }, scripted: true, async run() { throw new Error('it broke'); } };
const speak: Tool = { spec: { name: 'speak', description: '', parameters: {} }, async run() { return 'said'; } };
const script: Tool = { spec: { name: 'script', description: '', parameters: {} }, scripted: true, async run() { return 'ran'; } };
const mine: Tool = { spec: { name: 'toy_sum', description: '', parameters: {} }, scripted: true, async run() { return 'summed'; } };

test('a kit\'s tool calls the agent\'s other tools, and each call is journaled as the agent\'s own', async () => {
  const { ctx, core } = setup([echo, fails]);
  expect(await core.call('echo', { word: 'a' })).toBe('echo a');
  await expect(core.call('fails', {})).rejects.toThrow('it broke');
  const events = readEvents(ctx.journal) as (JournalEvent & { callId: string; name?: string; within?: string; ok?: boolean; output?: string; args?: unknown })[];
  expect(events.map((e) => `${e.type} ${e.name ?? e.ok}`)).toEqual(['tool.intent echo', 'tool.result true', 'tool.intent fails', 'tool.result false']);
  // Marked as made within the kit, as a script's calls are marked with the call that ran it: no reply asked for them.
  expect(events.every((e) => e.within === 'kit:toy')).toBe(true);
  expect(events[0]!.callId).toBe(events[1]!.callId);
  expect(events[0]!.callId).not.toBe(events[2]!.callId);
  expect(events[0]!.args).toEqual({ word: 'a' });
  expect(events[1]!.output).toBe('echo a');
  expect(events[3]!.output).toBe('error: it broke');
});

test('a kit\'s tool calls only what a script may, and never script or its own kit\'s tools', async () => {
  const { ctx, core, none } = setup([echo, speak, script, mine], ['toy_sum']);
  await expect(core.call('nothing', {})).rejects.toThrow('unknown tool: nothing; a kit\'s tool can call: echo');
  await expect(core.call('speak', {})).rejects.toThrow('speak cannot be called from a kit\'s tool');
  await expect(core.call('script', {})).rejects.toThrow('script cannot be called from a kit\'s tool');
  await expect(core.call('toy_sum', {})).rejects.toThrow('toy_sum is of the kit toy itself');
  // What was refused began nothing, and nothing of it is journaled.
  expect(readEvents(ctx.journal)).toEqual([]);
  none();
  await expect(core.call('echo', { word: 'a' })).rejects.toThrow('no running agent');
  await expect(noCore(2).call('echo', {})).rejects.toThrow('no running agent');
});

/** The kit's own tool as the agent holds it, which calls `name` through the core as many times as it is asked. */
function caller(core: ReturnType<typeof setup>['core'], name: string): Tool {
  return { spec: { name: 'toy_go', description: '', parameters: {} }, async run(args) {
    const said: string[] = [];
    for (let i = 0; i < ((args as { times?: number }).times ?? 1); i++) said.push(await core.call(name, { word: String(i) }));
    return said.join(',');
  } };
}

test('a call made while a kit\'s tool runs is marked with that call, runs under its signal and its context, and stops when it is stopped', async () => {
  const seen: { signal?: AbortSignal; ctx?: ToolContext }[] = [];
  const looks: Tool = { spec: { name: 'looks', description: '', parameters: {} }, scripted: true, async run(_args, ctx, signal) { seen.push({ signal, ctx }); return 'looked'; } };
  const { ctx, core } = setup([looks]);
  const [go] = asKitTools('toy', [caller(core, 'looks')]);
  const stop = new AbortController();
  const turnCtx = { ...ctx };
  expect(await go!.run({}, turnCtx, stop.signal, { id: 'c7' })).toBe('looked');
  expect(seen[0]!.signal).toBe(stop.signal);
  expect(seen[0]!.ctx).toBe(turnCtx);
  const events = readEvents(ctx.journal) as (JournalEvent & { callId: string; within?: string })[];
  expect(events.map((e) => e.within)).toEqual(['kit:toy/c7', 'kit:toy/c7']);
  expect(events[0]!.callId).toBe('kit:toy/c7/1');
  stop.abort();
  await expect(go!.run({}, turnCtx, stop.signal, { id: 'c8' })).rejects.toThrow('looks was not run: the tool that called it was stopped');
  expect(seen.length).toBe(1);
});

// Some four hundred calls, each journaled: under a full run beside the other files this takes longer than the default five seconds.
test('a kit\'s tool makes as many calls as a script may, and each run of it has its own', async () => {
  const { core } = setup([echo]);
  const [go] = asKitTools('toy', [caller(core, 'echo')]);
  expect((await go!.run({ times: SCRIPT_CALLS }, setup([]).ctx)).split(',').length).toBe(SCRIPT_CALLS);
  await expect(go!.run({ times: SCRIPT_CALLS + 1 }, setup([]).ctx)).rejects.toThrow(`echo was not run: a kit's tool may make ${SCRIPT_CALLS} calls`);
}, 30_000);

test('a kit\'s tool never calls another kit\'s, so that no two kits call each other round', async () => {
  const other: Tool = { spec: { name: 'other_go', description: '', parameters: {} }, scripted: true, async run() { return 'went'; } };
  const { ctx, core } = setup([echo, other], ['toy_sum'], ['toy_sum', 'other_go']);
  await expect(core.call('other_go', {})).rejects.toThrow('other_go cannot be called from a kit\'s tool: other_go is a kit\'s tool; a kit\'s tool can call: echo');
  expect(readEvents(ctx.journal)).toEqual([]);
});

test('a kit that searches asks no model to choose among what is found', async () => {
  const seen: unknown[] = [];
  const recall: Tool = { spec: { name: 'recall', description: '', parameters: {} }, scripted: true, async run(_args, given) { seen.push(given.chooser, given.journal); return 'found'; } };
  const { ctx, core } = setup([recall]);
  ctx.chooser = { provider: async () => { throw new Error('asked'); }, note: () => {} };
  expect(await core.call('recall', { query: 'x' })).toBe('found');
  expect(seen).toEqual([undefined, ctx.journal]);
});
