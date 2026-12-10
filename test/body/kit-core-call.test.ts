import { expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCommunity } from '../../body/community';
import { kitCore, noCore, type CoreDeps } from '../../body/kit-core';
import type { Tool, ToolContext } from '../../body/tools';
import { readEvents, type JournalEvent } from '../../brain/journal';
import { journalPast } from '../../brain/past';

function setup(tools: Tool[], own: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-kit-call-'));
  const ctx: ToolContext = { workspace: dir, journal: join(dir, 'journal.jsonl'), past: journalPast(join(dir, 'journal.jsonl')), gen: 'g1', mutationCommit: null, community: openCommunity(null, []), toolNames: tools.map((t) => t.spec.name), id: 'me', inbox: join(dir, 'inbox'), peers: join(dir, 'peers.json'), soul: dir };
  let context: ToolContext | null = ctx;
  const deps: CoreDeps = {
    api: 2, id: 'me', emit: () => null, owners: () => ({ is: () => false, claim: () => false, any: () => false }), who: () => '', peer: () => () => false, mode: () => 'ambient', heard: () => () => {},
    delivered: () => [], concerns: () => true, entered: () => '', notes: { put: () => {}, all: () => [] }, keepImage: async () => '', imageMaxBytes: 0, say: () => {}, gen: 'g1', species: () => null, worker: () => () => {},
    hands: (kit) => ({ tools, own: kit === 'toy' ? own : [], ctx: context }),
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
