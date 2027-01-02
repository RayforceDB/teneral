import { stoppedAtLimit } from '../../brain/quiet';
import { checkWaits } from "./check-waits";
import { expect, test } from 'bun:test';
import { openCommunity } from '../../body/community';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTurn, noOpCall, NO_OP_RESULT } from '../../brain/loop';
import { CUT_CALL_REPLY, EMPTY_REPLY, NO_OP_REPLY, ROUND_LIMIT_REPLY, QUIET_REPLY, SAME_REQUEST_REPLY } from '../../brain/quiet';
import { HANDED_OVER } from '../../brain/loop';
import { ProviderError, openAiProvider, type ChatMessage, type Provider, type Reply } from '../../brain/provider';
import type { Tool, ToolContext } from '../../body/tools';
import { ARRIVED, owes } from '../../brain/memory';
import { BACK_KIND, standing } from '../../brain/owned';
import { steady } from '../../brain/steady';
import { decideBudget } from '../../body/adaptive-budget';

import { appendEvent, appendEvents, readEvents, type EventBody } from '../../brain/journal';
import { SHOWN_KIND } from '../../brain/shown';
import { INTENTION_KIND } from '../../brain/known';
import { EPISODE_KIND } from '../../brain/remembered';
import { buildMessages } from '../../brain/memory';

function setup(replies: Reply[], tools: Tool[] = []) {
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-loop-')), 'journal.jsonl');
  const ctx: ToolContext = { workspace: '/tmp', journal, past: journalPast(journal), gen: 'g1', mutationCommit: null, community: openCommunity(null, []), toolNames: ['bash'], id: 'me', inbox: '/tmp/unused-inbox', peers: '/tmp/unused-peers.json', soul: '/tmp' };
  const seen: ChatMessage[][] = [];
  const provider: Provider = async (messages) => {
    seen.push(messages);
    const next = replies.shift();
    if (!next) throw new Error('the script ran out of replies');
    return next;
  };
  appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'go' });
  return { journal, ctx, seen, deps: { budgetChars: 200_000, journal, gen: 'g1', provider, tools, system: () => 'SYS', ctx } };
}

const echo: Tool = {
  spec: { name: 'echo', description: '', parameters: {} },
  async run(args) { return `echo:${JSON.stringify(args)}`; },
};

test('a rayboard turn can end silently after its reply tool has an external receipt', async () => {
  const s = setup([{ text: QUIET_REPLY, toolCalls: [] }]);
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'agent:rayboard', text: 'Rayboard notification 41\nchannel question' });
  const shown: string[] = [];
  expect(await runTurn({ ...s.deps, onText: t => shown.push(t) })).toBe('done');
  expect(readEvents(s.journal).at(-1)?.type).toBe('assistant');
  expect(shown).toEqual([]);
});

test('a first turn still answers when tool schemas exhaust the request budget', async () => {
  const large = { ...echo, spec: { ...echo.spec, description: 'x'.repeat(100_000) } };
  const s = setup([{ text: 'hello', toolCalls: [] }], [large]);
  const provider: Provider = async (messages, specs, options) => {
    expect(specs).toEqual([]);
    expect(messages.some(m => m.content === 'go')).toBe(true);
    return s.deps.provider(messages, specs, options);
  };
  expect(await runTurn({ ...s.deps, provider, budgetChars: 100_000 })).toBe('done');
  expect(readEvents(s.journal).at(-1)).toMatchObject({ type: 'assistant', text: 'hello' });
});

for (const count of [1, 2]) {
  test(`exact fit retains ${count} tool schemas after skipping an oversized one`, async () => {
    const oversized = { ...echo, spec: { ...echo.spec, name: 'large', description: 'x'.repeat(100_000) } };
    const kept = Array.from({ length: count }, (_, i) => ({ ...echo, spec: { ...echo.spec, name: 'small' + i } }));
    const expected = kept.map(t => t.spec);
    expected[0]!.description += 'x'.repeat(50_000 - JSON.stringify(expected).length);
    const s = setup([{ text: 'hello', toolCalls: [] }], [oversized, ...kept]);
    const provider: Provider = async (messages, specs, options) => {
      expect(specs.map(t => t.name)).toEqual(expected.map(t => t.name));
      expect(JSON.stringify(specs).length).toBe(50_000);
      return s.deps.provider(messages, specs, options);
    };
    expect(await runTurn({ ...s.deps, provider, budgetChars: 100_000 })).toBe('done');
  });
}

test('a plain reply is journaled and ends the turn', async () => {
  const s = setup([{ text: 'hello', toolCalls: [] }]);
  const shown: string[] = [];
  expect(await runTurn({ ...s.deps, onText: (t) => shown.push(t) })).toBe('done');
  expect(readEvents(s.journal).map((e) => e.type)).toEqual(['stimulus', 'note', 'assistant']);
  expect(shown).toEqual(['hello']);
});

test('repeated no-reply markers on a clock tick become one hidden internal reply', async () => {
  const repeated = Array.from({ length: 42 }, () => QUIET_REPLY).join('\n\n');
  const s = setup([{ text: repeated, toolCalls: [] }]);
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'clock', text: 'tick' });
  const shown: string[] = [];
  expect(await runTurn({ ...s.deps, onText: (t) => shown.push(t) })).toBe('done');
  expect(readEvents(s.journal).at(-1)).toMatchObject({ type: 'assistant', text: QUIET_REPLY, toolCalls: [] });
  expect(shown).toEqual([]);
});

test('a repeated marker mixed into a real reply is not discarded', async () => {
  const text = `${QUIET_REPLY}\nI found the bug.`;
  const s = setup([{ text, toolCalls: [] }]);
  const shown: string[] = [];
  expect(await runTurn({ ...s.deps, onText: (t) => shown.push(t) })).toBe('done');
  expect(readEvents(s.journal).at(-1)).toMatchObject({ type: 'assistant', text });
  expect(shown).toEqual([text]);
});

test('repeated internal markers on a clock tick become one quiet marker, without hiding real prose', async () => {
  for (const [text, quiet] of [
    [Array.from({ length: 12 }, () => QUIET_REPLY).join('\n\n'), true],
    [`${QUIET_REPLY} I did work.`, false],
    [`Nothing here names me.\n\n${QUIET_REPLY}`, true],
    [`I will answer with ${QUIET_REPLY}`, false],
  ] as const) {
    const s = setup([{ text, toolCalls: [] }]);
    appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'clock', text: 'tick' });
    const shown: string[] = [];
    expect(await runTurn({ ...s.deps, onText: value => shown.push(value) })).toBe('done');
    expect(readEvents(s.journal).at(-1)).toMatchObject({ text: quiet ? QUIET_REPLY : text, toolCalls: [] });
    expect(shown).toEqual(quiet ? [] : [text]);
    // Why it stayed quiet is not lost: it is kept with its thoughts.
    if (text.startsWith('Nothing here')) expect(readEvents(s.journal).at(-1)).toMatchObject({ reasoning: 'Nothing here names me.' });
  }
});

test('streamed reply text is shown once, while a tool-only reply stays unchanged', async () => {
  for (const toolCalls of [[], [{ id: 'c1', name: 'echo', args: {} }]]) {
    const shown: string[] = [];
    const provider: Provider = async (_messages, _tools, options) => {
      if (toolCalls.length > 0) return { text: '', toolCalls };
      options?.onTextDelta?.('Hel');
      options?.onTextDelta?.('lo');
      return { text: 'Hello', toolCalls: [] };
    };
    const s = setup([], [echo]);
    expect(await runTurn({ ...s.deps, provider, onDelta: text => shown.push(text), onText: text => shown.push(text) })).toBe('done');
    expect(shown).toEqual(toolCalls.length > 0 ? [ROUND_LIMIT_REPLY] : ['Hel', 'lo']);
    expect(readEvents(s.journal).find(e => e.type === 'assistant')).toMatchObject({ text: toolCalls.length > 0 ? '' : 'Hello' });
  }
});

test('the intent is journaled before the tool runs, the result after', async () => {
  let typesWhenRun: string[] = [];
  const spy: Tool = {
    spec: { name: 'spy', description: '', parameters: {} },
    async run(_args, ctx) { typesWhenRun = readEvents(ctx.journal).map((e) => e.type); return 'ok'; },
  };
  const s = setup([{ text: '', toolCalls: [{ id: 'c1', name: 'spy', args: {} }] }, { text: 'done', toolCalls: [] }], [spy]);

  await runTurn(s.deps);

  expect(typesWhenRun).toEqual(['stimulus', 'note', 'assistant', 'tool.intent']);
  expect(readEvents(s.journal).map((e) => e.type)).toEqual(['stimulus', 'note', 'assistant', 'tool.intent', 'tool.result', 'note', 'assistant']);
  expect(s.seen[1]!.at(-1)).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'ok' });
});

test('a cut-off reply gets one continuation with its fragment, and no partial call runs', async () => {
  const fragment = 'half a reply\n[this reply was cut off by the provider: max_output_tokens]';
  let ran = 0;
  const spy: Tool = { spec: { name: 'echo', description: '', parameters: {} }, run: async () => { ran += 1; return 'ran'; } };
  const s = setup([{ text: fragment, toolCalls: [{ id: 'partial', name: 'echo', args: {} }], cutOff: true }, { text: 'continued', toolCalls: [] }], [spy]);
  expect(await runTurn(s.deps)).toBe('done');
  expect(s.seen).toHaveLength(2);
  expect(s.seen[1]!.some(m => m.role === 'assistant' && m.content === fragment)).toBe(true);
  expect(s.seen[1]!.at(-1)).toMatchObject({ role: 'user', content: expect.stringMatching(/Continue exactly where/) });
  expect(readEvents(s.journal).filter(e => e.type === 'assistant').map(e => e.text)).toEqual([fragment, 'continued']);
  expect(ran).toBe(0);
  expect(readEvents(s.journal).some(e => e.type === 'tool.intent')).toBe(false);
  expect(s.seen[1]!.some(m => m.role === 'tool')).toBe(false);
  expect(s.seen[1]!.some(m => m.tool_calls !== undefined)).toBe(false);
});

test('a cut-off reply containing only a partial call still has a valid continuation', async () => {
  const fragment = '[this reply was cut off by the provider: length]';
  const s = setup([{ text: fragment, toolCalls: [{ id: 'partial', name: 'echo', args: {} }], cutOff: true }, { text: 'finished', toolCalls: [] }]);
  expect(await runTurn(s.deps)).toBe('done');
  expect(s.seen).toHaveLength(2);
  expect(s.seen[1]!.at(-1)).toMatchObject({ role: 'user', content: expect.stringMatching(/Continue exactly where/) });
  expect(s.seen[1]!.some(m => m.role === 'tool' || m.tool_calls !== undefined)).toBe(false);
});

test('a second cut-off remains marked and does not loop forever', async () => {
  const fragment = 'half\n[this reply was cut off by the provider: length]';
  const s = setup([{ text: fragment, toolCalls: [], cutOff: true }, { text: 'still half', toolCalls: [], cutOff: true }]);
  expect(await runTurn(s.deps)).toBe('done');
  expect(s.seen).toHaveLength(2);
  expect(readEvents(s.journal).at(-1)).toMatchObject({ text: 'still half', toolCalls: [] });
});

test('later rounds parse only the journal suffix, with requests identical to a full reread', { timeout: 20_000 }, async () => {
  const s = setup([
    { text: '', toolCalls: [{ id: 'c1', name: 'echo', args: { round: 1 } }] },
    { text: '', toolCalls: [{ id: 'c2', name: 'echo', args: { round: 2 } }] },
    { text: 'finished', toolCalls: [] },
  ], [echo]);
  // This tests the size of the prefix read, not the latency of 1000 separate fsyncs.
  appendEvents(s.journal, 'g1', Array.from({ length: 1000 }, (_, i) => ({
    type: 'note' as const, kind: 'fixture.large.v1', data: { i, text: 'unchanged-prefix'.repeat(100) },
  })));
  const reads: { bytes: number }[] = [];
  expect(await runTurn({ ...s.deps, onJournalRead: (bytes) => { reads.push({ bytes }); } })).toBe('done');
  // Three requests and one final late-stimulus check. None reparses the unchanged prefix.
  expect(reads).toHaveLength(4);
  expect(reads.every(read => read.bytes < 2000)).toBe(true);
  expect(reads[0]!.bytes).toBe(0);
  const events = readEvents(s.journal);
  const requests: ChatMessage[][] = [];
  for (let end = 1002; end <= events.length - 1; end += 4) {
    requests.push(buildMessages(events.slice(0, end), 'SYS', 200000));
  }
  expect(requests).toHaveLength(3);
  expect(s.seen).toEqual(requests);
});

test('a tool that throws becomes a failed result the model can read', async () => {
  const boom: Tool = { spec: { name: 'boom', description: '', parameters: {} }, async run() { throw new Error('kaput'); } };
  const s = setup([{ text: '', toolCalls: [{ id: 'c1', name: 'boom', args: {} }] }, { text: 'ok', toolCalls: [] }], [boom]);
  await runTurn(s.deps);
  const result = readEvents(s.journal).find((e) => e.type === 'tool.result');
  expect(result).toMatchObject({ ok: false, output: 'error: kaput' });
});

test('an unknown tool is a failed result, not a crash', async () => {
  const s = setup([{ text: '', toolCalls: [{ id: 'c1', name: 'nope', args: {} }] }, { text: 'ok', toolCalls: [] }]);
  await runTurn(s.deps);
  expect(readEvents(s.journal).find((e) => e.type === 'tool.result')).toMatchObject({ ok: false, output: 'error: unknown tool: nope' });
});

test('a mutation ends the turn without another model call', async () => {
  const mutator: Tool = {
    spec: { name: 'mutate', description: '', parameters: {} },
    async run(_args, ctx) { ctx.mutationCommit = 'abc'; return 'requested'; },
  };
  const s = setup([{ text: 'mutating', toolCalls: [{ id: 'c1', name: 'mutate', args: {} }] }], [mutator]);
  expect(await runTurn(s.deps)).toBe('mutation');
  expect(s.seen).toHaveLength(1);
});

test('the round limit ends the turn with a note', async () => {
  const call = { text: '', toolCalls: [{ id: 'c', name: 'echo', args: {} }] };
  const s = setup([call, call, call], [echo]);
  expect(await runTurn({ ...s.deps, maxRounds: 2 })).toBe('done');
  const last = readEvents(s.journal).at(-1)!;
  expect(last).toMatchObject({ type: 'assistant', toolCalls: [] });
  expect(s.seen).toHaveLength(2);
});

test('a reply whose words went to a chat leaves no text in the journal beside the receipt', async () => {
  const replyTool: Tool = { spec: { name: 'chat_reply', description: '', parameters: {} }, async run() { return 'Reply sent as zulip:42.'; } };
  const s = setup([
    { text: 'Here is the full answer, with a summary after.', toolCalls: [{ id: 'r', name: 'chat_reply', args: { message: 'zulip:1', content: 'Here is the full answer.' } }] },
    { text: '', toolCalls: [] },
  ], [replyTool]);
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'owner:zulip', text: 'Zulip private 9' });
  expect(await runTurn(s.deps)).toBe('done');
  const asst = readEvents(s.journal).find((e) => e.type === 'assistant' && (e.toolCalls ?? []).some((c: { name: string }) => c.name === 'chat_reply'))!;
  const withSend = asst as { text: string; toolCalls: { name: string }[] };
  expect(withSend).toMatchObject({ type: 'assistant', text: '' });
  expect(withSend.toolCalls.map((c: { name: string }) => c.name)).toEqual(['chat_reply']);
});

test('a model that reuses a call id still sees each result with its own call', async () => {
  let runs = 0;
  const counter: Tool = { spec: { name: 'count', description: '', parameters: {} }, async run() { runs += 1; return `run ${runs}`; } };
  const call = { text: '', toolCalls: [{ id: 'c', name: 'count', args: {} }] };
  const s = setup([call, call, { text: 'done', toolCalls: [] }], [counter]);
  await runTurn(s.deps);
  expect(s.seen[2]!.filter((m) => m.role === 'tool').map((m) => m.content)).toEqual(['run 1', 'run 2']);
});

test('a stimulus that arrives while the last reply is on its way gets another round', async () => {
  const s = setup([]);
  const seen: ChatMessage[][] = [];
  const provider: Provider = async (messages) => {
    seen.push(messages);
    if (seen.length === 1) {
      appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'one more thing' });
      return { text: 'first answer', toolCalls: [] };
    }
    return { text: 'second answer', toolCalls: [] };
  };

  expect(await runTurn({ ...s.deps, provider })).toBe('done');

  expect(seen).toHaveLength(2);
  expect(seen[0]!.some((m) => m.content === 'one more thing')).toBe(false);
  // The late stimulus sits before the first answer in the journal; it is shown after it, marked as new.
  expect(seen[1]!.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
  expect(seen[1]!.at(-1)!.content).toBe(`${ARRIVED}\none more thing`);
  expect(readEvents(s.journal).map((e) => e.type)).toEqual(['stimulus', 'note', 'stimulus', 'assistant', 'note', 'assistant']);
});

test('a late stimulus before a finished reply remains owed if the process dies before the extra round', async () => {
  const s = setup([]);
  let calls = 0;
  const provider: Provider = async () => {
    calls += 1;
    if (calls > 1) throw new Error('simulated process death before the extra round');
    appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'arrived during the answer' });
    return { text: 'answer to the earlier question', toolCalls: [] };
  };
  await expect(runTurn({ ...s.deps, provider })).rejects.toThrow(/process death/);
  const events = readEvents(s.journal);
  expect(events.map(e => e.type)).toEqual(['stimulus', 'note', 'stimulus', 'assistant', 'note']);
  // Discard the just-started extra round to model the actual crash window.
  const crashed = events.slice(0, -1);
  expect(owes(standing(crashed))).toBe(true);
  // The restart answers the late event rather than treating the older answer as complete.
  let seen: ChatMessage[] = [];
  await runTurn({ ...s.deps, provider: async messages => { seen = messages; return { text: 'late answer', toolCalls: [] }; } });
  expect(seen.some(m => m.role === 'user' && m.content === `${ARRIVED}\narrived during the answer`)).toBe(true);
  expect(owes(standing(readEvents(s.journal)))).toBe(false);
});

test('a stem note that arrives while the last reply is on its way gets another round; other events do not', async () => {
  const during = async (body: Parameters<typeof appendEvent>[2]) => {
    const s = setup([]);
    let calls = 0;
    const provider: Provider = async (messages) => {
      calls += 1;
      // Whatever the round, the request ends with something to answer, never with the agent's own finished reply.
      expect(messages.at(-1)!.role).toBe('user');
      if (calls === 1) appendEvent(s.journal, 'g1', body);
      return { text: 'answer', toolCalls: [] };
    };
    await runTurn({ ...s.deps, provider });
    return calls;
  };
  expect(await during({ type: 'mutation.rejected', commit: 'b', gate: 'tests', output: '1 fail' })).toBe(2);
  expect(await during({ type: 'generation.ready', commit: 'g1' })).toBe(1);
});

test('after a mutation the rest of the reply is not run, and every call still has a result', async () => {
  let written = false;
  const mutator: Tool = {
    spec: { name: 'mutate', description: '', parameters: {} },
    async run(_args, ctx) { ctx.mutationCommit = 'abc'; return 'requested'; },
  };
  const writer: Tool = { spec: { name: 'write', description: '', parameters: {} }, async run() { written = true; return 'wrote'; } };
  const s = setup([{ text: '', toolCalls: [{ id: 'c1', name: 'mutate', args: {} }, { id: 'c2', name: 'write', args: {} }] }], [mutator, writer]);

  expect(await runTurn(s.deps)).toBe('mutation');

  expect(written).toBe(false);
  const events = readEvents(s.journal);
  expect(events.map((e) => e.type)).toEqual(['stimulus', 'note', 'assistant', 'tool.intent', 'tool.result', 'tool.result']);
  expect(events[4]).toMatchObject({ callId: 'c1', ok: true, output: 'requested' });
  expect(events[5]).toMatchObject({ callId: 'c2', ok: false });
  expect((events[5] as { output: string }).output).toMatch(/not run.*mutation/);
});

test('a tool that returns something other than text does not lose its result', async () => {
  const odd = (value: unknown): Tool => ({ spec: { name: 'odd', description: '', parameters: {} }, async run() { return value as string; } });
  for (const [value, text] of [[42, '42'], [undefined, 'undefined'], [{ a: 1 }, '[object Object]']] as const) {
    const s = setup([{ text: '', toolCalls: [{ id: 'c1', name: 'odd', args: {} }] }, { text: 'ok', toolCalls: [] }], [odd(value)]);
    await runTurn(s.deps);
    expect(readEvents(s.journal).find((e) => e.type === 'tool.result')).toMatchObject({ ok: true, output: text });
    expect(s.seen[1]!.at(-1)).toEqual({ role: 'tool', tool_call_id: 'c1', content: text });
  }
});

const sizeOf = (messages: ChatMessage[]) => messages.reduce((sum, m) => sum + (m.content?.length ?? 0) + JSON.stringify(m.tool_calls ?? '').length, 0);

test('the system prompt is composed again for every round, so a change made during the turn is seen', async () => {
  let soul = 'before';
  const rewrite: Tool = { spec: { name: 'rewrite', description: '', parameters: {} }, async run() { soul = 'after'; return 'ok'; } };
  const s = setup([{ text: '', toolCalls: [{ id: 'c1', name: 'rewrite', args: {} }] }, { text: 'done', toolCalls: [] }], [rewrite]);
  await runTurn({ ...s.deps, system: () => soul });
  expect(s.seen.map((messages) => messages[0]!.content)).toEqual(['before', 'after']);
});

test('each tool is announced as it starts, known or not, but not one skipped after a mutation', async () => {
  const mutator: Tool = { spec: { name: 'mutate', description: '', parameters: {} }, async run(_a, ctx) { ctx.mutationCommit = 'abc'; return 'ok'; } };
  const calls = [{ id: 'c1', name: 'echo', args: {} }, { id: 'c2', name: 'nope', args: {} }, { id: 'c3', name: 'mutate', args: {} }, { id: 'c4', name: 'echo', args: {} }];
  const s = setup([{ text: '', toolCalls: calls }], [echo, mutator]);
  const announced: string[] = [];
  await runTurn({ ...s.deps, onTool: (name) => announced.push(name) });
  expect(announced).toEqual(['echo', 'nope', 'mutate']);
});

test('what a tool returns or throws is journaled as well-formed text', async () => {
  const cut: Tool = { spec: { name: 'cut', description: '', parameters: {} }, async run() { return 'half \ud83d emoji'; } };
  const boom: Tool = { spec: { name: 'boom', description: '', parameters: {} }, async run() { throw new Error('bad \udc00 byte'); } };
  const s = setup([{ text: '', toolCalls: [{ id: 'c1', name: 'cut', args: {} }, { id: 'c2', name: 'boom', args: {} }] }, { text: 'ok', toolCalls: [] }], [cut, boom]);
  await runTurn(s.deps);
  const outputs = readEvents(s.journal).flatMap((e) => (e.type === 'tool.result' ? [e.output] : []));
  expect(outputs).toEqual(['half \ufffd emoji', 'error: bad \ufffd byte']);
});

test('the tool specs count against the budget', async () => {
  const wordy: Tool = { spec: { name: 'wordy', description: 'd'.repeat(500), parameters: {} }, async run() { return ''; } };
  const run = async (tools: Tool[]) => {
    const s = setup([{ text: 'ok', toolCalls: [] }], tools);
    appendEvent(s.journal, 'g1', { type: 'assistant', text: 'a'.repeat(300), toolCalls: [] });
    appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'newest' });
    await runTurn({ ...s.deps, budgetChars: 700 });
    return s.seen[0]!;
  };
  expect(await run([])).toHaveLength(4);
  const withSpecs = await run([wordy]);
  expect(withSpecs.map((m) => m.content)).toEqual(['SYS', 'newest']);
});

test('a successful adaptive-budget request journals provider timing without changing its reply', async () => {
  const s = setup([]);
  const provider: Provider = async (_messages, _tools, options) => {
    options?.onTiming?.({ durationMs: 123, firstByteMs: 45 });
    return { text: 'timed', toolCalls: [], usage: { input: 10, output: 2, cached: 5 } };
  };
  const budget = decideBudget([], null, 10_000);
  expect(await runTurn({ ...s.deps, provider, budget })).toBe('done');
  const note = readEvents(s.journal).find((e) => e.type === 'note' && e.kind === 'budget.sent.v1');
  expect(note).toMatchObject({ data: { durationMs: 123, firstByteMs: 45, input: 10, cached: 5, chars: 5, systemChars: 3, otherHistoryChars: 2, memoryChars: 0, toolOutputChars: 0 } });
  const data = note?.type === 'note' ? note.data : undefined;
  expect(data).not.toHaveProperty('dropped');
  expect(data).not.toHaveProperty('stepShare');
  expect(readEvents(s.journal).filter((e) => e.type === 'assistant').at(-1)).toMatchObject({ text: 'timed' });
});

test('sent sizes count rendered memory and multiple tool outputs without copying text', async () => {
  const s = setup([
    { text: 'private-history', toolCalls: ['a', 'b'].map(id => ({ id, name: 'echo', args: { text: `private-tool-${id}` } })) },
    { text: 'done', toolCalls: [] },
  ], [echo]);
  const first = readEvents(s.journal)[0]!;
  const last = appendEvent(s.journal, 'g1', { type: 'assistant', text: 'old reply', toolCalls: [] });
  appendEvent(s.journal, 'g1', { type: 'note', kind: EPISODE_KIND, data: {
    from: first.id, to: last.id, start: first.ts, end: last.ts, title: 'Past', text: 'private-episode', outcome: 'done',
  } });
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'again' });
  appendEvent(s.journal, 'g1', { type: 'note', kind: INTENTION_KIND, data: { text: 'private-memory' } });
  await runTurn({ ...s.deps, tailChars: 0, budget: decideBudget([], null, 10_000) });
  const notes = readEvents(s.journal).flatMap(e => e.type === 'note' && e.kind === 'budget.sent.v1' ? [e.data] : []);
  expect(notes).toHaveLength(2);
  const sent = s.seen[1]!;
  const memory = sent.filter(m => m.place === 'known' || m.place === 'memory').map(m => m.content).join('');
  expect(memory).toContain('private-memory');
  expect(memory).toContain('private-episode');
  const outputs = sent.filter(m => m.role === 'tool');
  expect(outputs).toHaveLength(2);
  expect(notes[1]).toMatchObject({
    chars: sent.map(m => m.content).join('').length, systemChars: 3, memoryChars: memory.length,
    toolOutputChars: outputs.map(m => m.content).join('').length, otherHistoryChars: sent.filter(m => !m.place && (m.role === 'user' || m.role === 'assistant')).map(m => m.content).join('').length,
  });
  expect(JSON.stringify(notes)).not.toContain('private-');
});

test('sent sizes describe only the accepted retry, not history dropped after refusal', async () => {
  const s = setup([]);
  appendEvent(s.journal, 'g1', { type: 'assistant', text: 'x'.repeat(2000), toolCalls: [] });
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'latest' });
  const provider: Provider = async messages => {
    s.seen.push(messages);
    if (s.seen.length === 1) throw new ProviderError('refused', 400, '{"error":{"message":"This model\'s maximum context length is 8192 tokens"}}');
    return { text: 'done', toolCalls: [] };
  };
  await runTurn({ ...s.deps, provider, budget: decideBudget([], null, 10_000) });
  expect(s.seen[0]!.length).toBeGreaterThan(s.seen[1]!.length);
  expect(s.seen[1]!.map(m => m.content)).toEqual(['SYS', 'latest']);
  const notes = readEvents(s.journal).filter(e => e.type === 'note' && e.kind === 'budget.sent.v1');
  expect(notes).toHaveLength(1);
  expect(notes[0]).toMatchObject({ data: { chars: 9, otherHistoryChars: 6 } });
});

test('a request the provider refuses as too long is tried again with half of what was sent, which then holds for the turn', async () => {
  const s = setup([]);
  for (let i = 0; i < 6; i++) {
    appendEvent(s.journal, 'g1', { type: 'assistant', text: 'a'.repeat(200), toolCalls: [] });
    appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: `more ${i}` });
  }
  const seen: ChatMessage[][] = [];
  const provider: Provider = async (messages) => {
    seen.push(messages);
    if (seen.length === 1) throw new ProviderError('refused', 400, '{"error":{"message":"This model\'s maximum context length is 8192 tokens"}}');
    return seen.length === 2 ? { text: '', toolCalls: [{ id: 'c1', name: 'echo', args: {} }] } : { text: 'done', toolCalls: [] };
  };
  expect(await runTurn({ ...s.deps, provider, tools: [echo], budgetChars: 2000 })).toBe('done');
  expect(seen).toHaveLength(3);
  expect(sizeOf(seen[0]!)).toBeGreaterThan(1000);
  expect(sizeOf(seen[1]!)).toBeLessThanOrEqual(1000);
  expect(sizeOf(seen[2]!)).toBeLessThanOrEqual(1000);
  expect(seen[1]!.at(-1)!.content).toBe('more 5');
});

test('a request of few characters and many tokens is cut until the provider takes it, with what was asked still in it', async () => {
  // Every character a token, and a window far below the budget: half the budget would cut nothing.
  const s = setup([]);
  const dense = (n: number) => Array.from({ length: n }, (_, i) => String.fromCharCode(0x4e00 + (i * 7919) % 20_000)).join('');
  for (let i = 0; i < 8; i++) {
    appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: `older ${i} ${dense(8_000)}` });
    appendEvent(s.journal, 'g1', { type: 'assistant', text: `answer ${i}`, toolCalls: [] });
  }
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'what does the archive hold?' });
  appendEvent(s.journal, 'g1', { type: 'assistant', text: '', toolCalls: [{ id: 'big', name: 'echo', args: {} }] });
  appendEvent(s.journal, 'g1', { type: 'tool.intent', callId: 'big', name: 'echo', args: {} });
  appendEvent(s.journal, 'g1', { type: 'tool.result', callId: 'big', ok: true, output: dense(20_000) });
  const sizes: number[] = [];
  let taken: ChatMessage[] = [];
  const provider: Provider = async (messages) => {
    sizes.push(sizeOf(messages));
    if (sizes.at(-1)! > 6_000) throw new ProviderError('refused', 400, '{"error":{"code":"context_length_exceeded","message":"too long"}}');
    taken = messages;
    return { text: 'done', toolCalls: [] };
  };
  expect(await runTurn({ ...s.deps, provider, budgetChars: 600_000 })).toBe('done');
  expect(sizes.length).toBeGreaterThan(2);
  for (let i = 1; i < sizes.length; i++) expect(sizes[i]!).toBeLessThan(sizes[i - 1]!);
  expect(taken.some((m) => m.content === 'what does the archive hold?')).toBe(true);
});

test('a refusal nothing can be left out for, or a failure that is not about length, is not retried', async () => {
  const failing = (err: Error) => {
    const s = setup([]);
    let calls = 0;
    const provider: Provider = async () => { calls += 1; throw err; };
    return { run: runTurn({ ...s.deps, provider }), calls: () => calls, journal: s.journal };
  };
  const tooLong = failing(new ProviderError('refused 413', 413, 'Request too large: reduce the length'));
  await expect(tooLong.run).rejects.toThrow(/413/);
  expect(tooLong.calls()).toBe(1);
  expect(readEvents(tooLong.journal).map((e) => e.type)).toEqual(['stimulus', 'note']);
  const others = [
    new ProviderError('unknown model', 400, 'unknown model'),
    new ProviderError('slow down', 429, 'token rate limit'),
    new ProviderError('timed out', null),
    // The words alone do not make it a refusal: this one is not from the provider.
    new Error('provider answered 400: maximum context length'),
  ];
  for (const err of others) {
    const other = failing(err);
    await expect(other.run).rejects.toBe(err);
    expect(other.calls()).toBe(1);
  }
});

test('at the round limit, something the model was never shown keeps the turn owed: no note is written over it', async () => {
  const noisy: Tool = {
    spec: { name: 'noisy', description: '', parameters: {} },
    async run(_args, ctx) { appendEvent(ctx.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'are you there?' }); return 'ok'; },
  };
  const call = { text: '', toolCalls: [{ id: 'c', name: 'noisy', args: {} }] };
  const s = setup([call, call], [noisy]);
  expect(await runTurn({ ...s.deps, maxRounds: 1 })).toBe('done');
  const events = readEvents(s.journal);
  expect(events.map((e) => e.type)).toEqual(['stimulus', 'note', 'assistant', 'tool.intent', 'stimulus', 'tool.result']);
  expect(owes(standing(events))).toBe(true);
  expect(s.seen).toHaveLength(1);
});

// --- usage, reasoning and images ---

import { imageStore } from '../../body/images';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

test('the usage and the summary of the reasoning are journaled with the reply, and left out when the provider gave none', async () => {
  const s = setup([
    { text: '', toolCalls: [{ id: 'c1', name: 'echo', args: {} }], usage: { input: 1200, output: 40, cached: 1000 }, reasoning: 'First I echo.' },
    { text: 'done', toolCalls: [], usage: { input: 1300, output: 5 } },
  ], [echo]);
  await runTurn(s.deps);
  const replies = readEvents(s.journal).filter((e) => e.type === 'assistant');
  expect(replies[0]).toMatchObject({ text: '', usage: { input: 1200, output: 40, cached: 1000 }, reasoning: 'First I echo.' });
  expect(replies[1]).toMatchObject({ text: 'done', usage: { input: 1300, output: 5 } });
  expect('reasoning' in replies[1]!).toBe(false);
  // The second request shows the first reply without either.
  expect(JSON.stringify(s.seen[1])).not.toContain('First I echo.');
  expect(JSON.stringify(s.seen[1])).not.toContain('1200');

  const bare = setup([{ text: 'hello', toolCalls: [] }]);
  await runTurn(bare.deps);
  const reply = readEvents(bare.journal).at(-1)!;
  expect(Object.keys(reply).sort()).toEqual(['gen', 'id', 'text', 'toolCalls', 'ts', 'type', 'v']);
});

const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

/** A turn's journal at `<root>/memory/journal.jsonl`, with one image in the store and the owner's message naming it. */
function withImage(provider: Provider) {
  const root = mkdtempSync(join(tmpdir(), 'teneral-loop-img-'));
  const journal = join(root, 'memory', 'journal.jsonl');
  const path = `memory/images/${'5'.repeat(64)}.png`;
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), PNG_BYTES);
  appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: `what is this?\n[image: ${path}]` });
  const ctx: ToolContext = { workspace: '/tmp', journal, past: journalPast(journal), gen: 'g1', mutationCommit: null, community: openCommunity(null, []), toolNames: ['bash'], id: 'me', inbox: '/tmp/unused-inbox', peers: '/tmp/unused-peers.json', soul: '/tmp' };
  return { journal, path, deps: { budgetChars: 200_000, journal, gen: 'g1', provider, tools: [echo], system: () => 'SYS', ctx, sight: { load: imageStore(root) } } };
}

test('the owner\'s image goes out with the message, read from the store beside the journal', async () => {
  const seen: ChatMessage[][] = [];
  const s = withImage(async (messages) => { seen.push(messages); return { text: 'a dot', toolCalls: [] }; });
  await runTurn(s.deps);
  expect(seen[0]![1]).toEqual({ role: 'user', content: 'what is this?', images: [{ name: `${'5'.repeat(64)}.png`, mime: 'image/png', data: PNG_BYTES.toString('base64'), width: 1, height: 1 }] });
  // The journal holds the marker, as it was typed, and no image data.
  expect(readEvents(s.journal)[0]).toMatchObject({ text: `what is this?\n[image: ${s.path}]` });
});

test('a request refused because of its image is asked once more with a note in its place, and the turn goes on without images', async () => {
  const seen: ChatMessage[][] = [];
  const s = withImage(async (messages) => {
    seen.push(messages);
    if (messages.some((m) => m.images)) throw new ProviderError('refused', 400, '{"error":{"message":"image_url is only supported by certain models"}}');
    return seen.length === 2 ? { text: '', toolCalls: [{ id: 'c1', name: 'echo', args: {} }] } : { text: 'I cannot see it.', toolCalls: [] };
  });
  expect(await runTurn(s.deps)).toBe('done');
  expect(seen).toHaveLength(3);
  expect(seen[0]![1]!.images).toHaveLength(1);
  expect(seen[1]![1]).toEqual({ role: 'user', content: `what is this?\n[image not shown: the model or the route in use does not take images: ${'5'.repeat(64)}.png]` });
  // The round after the tool call does not try the image again.
  expect(seen[2]![1]).toEqual(seen[1]![1]!);
  // Journaled as any turn is: each attempt left its boundary, and nothing is owed.
  expect(readEvents(s.journal).map((e) => e.type)).toEqual(['stimulus', 'note', 'note', 'assistant', 'tool.intent', 'tool.result', 'note', 'assistant']);
  expect(owes(standing(readEvents(s.journal)))).toBe(false);
});

test('an image refusal survives later turns and a new loader, and is scoped to its model and route', async () => {
  const route = { provider: 'responses', baseUrl: 'https://route.example/v1', model: 'vision-less' };
  const s = withImage(async () => ({ text: 'seen without the image', toolCalls: [] }));
  let calls = 0;
  const provider: Provider = async (messages) => {
    calls++;
    if (messages.some(m => m.images)) throw new ProviderError('refused', 400, 'image_url unsupported');
    return { text: 'done', toolCalls: [] };
  };
  await runTurn({ ...s.deps, provider, imageRoute: route });
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'another turn' });
  await runTurn({ ...s.deps, provider, imageRoute: route });
  expect(calls).toBe(3); // The initial retry once; neither later turn asks with the known image.
  expect(readEvents(s.journal).filter(e => e.type === 'note' && e.kind === 'image.refusal.v1')).toHaveLength(1);

  const root = dirname(dirname(s.journal));
  const second = `memory/images/${'6'.repeat(64)}.png`;
  writeFileSync(join(root, second), PNG_BYTES);
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: `a different image\n[image: ${second}]` });
  const beforeOther = calls;
  await runTurn({ ...s.deps, provider, imageRoute: route });
  expect(calls).toBe(beforeOther + 2);
  const notes = readEvents(s.journal).filter(e => e.type === 'note' && e.kind === 'image.refusal.v1');
  expect(notes).toHaveLength(2);

  const freshSight = { load: imageStore(root) };
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'after restart' });
  await runTurn({ ...s.deps, provider, sight: freshSight, imageRoute: route });
  expect(calls).toBe(beforeOther + 3);

  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'a different model' });
  await runTurn({ ...s.deps, provider, sight: freshSight, imageRoute: { ...route, model: 'vision-capable' } });
  expect(calls).toBe(beforeOther + 5);
});

test('a refusal that stays after the images are gone is passed on, and one about images without any in the request is not retried', async () => {
  let calls = 0;
  const always = new ProviderError('refused', 400, 'vision is not supported');
  const s = withImage(async () => { calls += 1; throw always; });
  await expect(runTurn(s.deps)).rejects.toBe(always);
  expect(calls).toBe(2);
  const [stimulus, first, retry] = readEvents(s.journal);
  const pastReads = { store: 0, journal: 3 };
  expect(first).toMatchObject({ kind: "brain.shown.v1", data: { through: stimulus!.id, attempt: 0, pastReads } });
  expect(retry).toMatchObject({ kind: "brain.shown.v1", data: { through: stimulus!.id, attempt: 1, retryOf: first!.id, pastReads } });

  const plain = setup([]);
  let asked = 0;
  await expect(runTurn({ ...plain.deps, provider: async () => { asked += 1; throw always; } })).rejects.toBe(always);
  expect(asked).toBe(1);
});

// --- interrupted by the owner ---

/** A provider that waits until its call is cancelled, as the real ones do, and counts how often it was asked. */
function stalling() {
  const state = { calls: 0, entered: () => {} };
  const provider: Provider = (_messages, _tools, options) => {
    state.calls += 1;
    state.entered();
    return new Promise<Reply>((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new ProviderError('provider request cancelled', null)), { once: true });
    });
  };
  return { state, provider };
}

/** Every call a reply made has exactly one result, and nothing else has one. */
function paired(journal: string): boolean {
  const events = readEvents(journal);
  const calls = events.flatMap((e) => (e.type === 'assistant' ? e.toolCalls.map((c) => c.id) : [])).sort();
  const results = events.flatMap((e) => (e.type === 'tool.result' ? [e.callId] : [])).sort();
  return JSON.stringify(calls) === JSON.stringify(results);
}

test('interrupted while the model is asked: the request is cancelled, not tried again, and the turn ends with nothing owed', async () => {
  const s = setup([]);
  const { state, provider } = stalling();
  const controller = new AbortController();
  state.entered = () => setTimeout(() => controller.abort(), 10);
  expect(await runTurn({ ...s.deps, provider, signal: controller.signal })).toBe('interrupted');
  expect(state.calls).toBe(1);
  expect(readEvents(s.journal).map((e) => e.type)).toEqual(['stimulus', 'note', 'turn.interrupted']);
  expect(owes(standing(readEvents(s.journal)))).toBe(false);
});

test('whatever the provider throws once the owner interrupted, nothing is asked again: not with less, not without the images', async () => {
  for (const error of [new ProviderError('provider answered 400: maximum context length', 400, 'maximum context length'), new ProviderError('provider answered 400: image input is not supported', 400, 'image input is not supported'), new Error('socket closed')]) {
    const s = setup([]);
    appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: `see\n[image: memory/images/${'a'.repeat(64)}.png]` });
    const controller = new AbortController();
    let calls = 0;
    const provider: Provider = async () => {
      calls += 1;
      controller.abort();
      throw error;
    };
    const sight = { load: () => ({ name: 'a.png', mime: 'image/png', data: 'AAAA' }) };
    expect(await runTurn({ ...s.deps, provider, sight, signal: controller.signal })).toBe('interrupted');
    expect(calls).toBe(1);
    expect(readEvents(s.journal).at(-1)!.type).toBe('turn.interrupted');
  }
});

test('interrupted while a tool runs: the tool is told, its result says so, the calls after it are answered unrun, and no new request is made', async () => {
  let told = false;
  const slow: Tool = {
    spec: { name: 'slow', description: '', parameters: {} },
    run: (_args, _ctx, signal) => new Promise<string>((resolve) => {
      signal!.addEventListener('abort', () => { told = true; resolve('stopped half-way'); }, { once: true });
    }),
  };
  const s = setup([
    { text: 'working', toolCalls: [{ id: 'c1', name: 'echo', args: {} }, { id: 'c2', name: 'slow', args: {} }, { id: 'c3', name: 'echo', args: {} }, { id: 'c4', name: 'slow', args: {} }] },
    { text: 'never asked for', toolCalls: [] },
  ], [echo, slow]);
  const controller = new AbortController();
  const started: string[] = [];
  const done = runTurn({ ...s.deps, signal: controller.signal, onTool: (name) => { started.push(name); if (name === 'slow') setTimeout(() => controller.abort(), 10); } });
  expect(await done).toBe('interrupted');
  expect(told).toBe(true);
  expect(started).toEqual(['echo', 'slow']);
  expect(s.seen).toHaveLength(1);
  const events = readEvents(s.journal);
  expect(events.map((e) => e.type)).toEqual(['stimulus', 'note', 'assistant', 'tool.intent', 'tool.result', 'tool.intent', 'tool.result', 'tool.result', 'tool.result', 'turn.interrupted']);
  const results = events.flatMap((e) => (e.type === 'tool.result' ? [e] : []));
  expect(results[0]).toMatchObject({ callId: 'c1', ok: true, output: 'echo:{}' });
  expect(results[1]).toMatchObject({ callId: 'c2', ok: false });
  expect(results[1]!.output).toMatch(/^\[interrupted\] Your owner interrupted this turn while this tool was running\..*\nstopped half-way$/s);
  for (const [i, id] of [[2, 'c3'], [3, 'c4']] as const) expect(results[i]).toMatchObject({ callId: id, ok: false, output: '[not started] Your owner interrupted this turn before this tool ran.' });
  expect(paired(s.journal)).toBe(true);
  expect(owes(standing(events))).toBe(false);
});

test('an interrupted idempotent read is retried once without the aborted signal', async () => {
  let calls = 0;
  const read: Tool = {
    idempotent: true,
    spec: { name: 'read', description: '', parameters: {} },
    run: async (_args, _ctx, signal) => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }));
        return 'partial';
      }
      expect(signal).toBeUndefined();
      return 'complete';
    },
  };
  const s = setup([{ text: '', toolCalls: [{ id: 'c1', name: 'read', args: { path: 'x' } }] }], [read]);
  const controller = new AbortController();
  const result = runTurn({ ...s.deps, signal: controller.signal, onTool: () => setTimeout(() => controller.abort(), 10) });
  expect(await result).toBe('interrupted');
  expect(calls).toBe(2);
  expect(readEvents(s.journal).filter(e => e.type === 'tool.result')[0]).toMatchObject({ ok: false, output: expect.stringContaining('complete') });
});

test('a tool that does not stop when asked is left behind after a moment, and what it does later disturbs nothing', async () => {
  let finish: (text: string) => void = () => {};
  let fail: (err: Error) => void = () => {};
  const deaf: Tool = { spec: { name: 'deaf', description: '', parameters: {} }, run: () => new Promise<string>((resolve) => { finish = resolve; }) };
  const doomed: Tool = { spec: { name: 'doomed', description: '', parameters: {} }, run: () => new Promise<string>((_resolve, reject) => { fail = reject; }) };
  for (const name of ['deaf', 'doomed']) {
    const s = setup([{ text: '', toolCalls: [{ id: 'c1', name, args: {} }] }], [deaf, doomed]);
    const controller = new AbortController();
    const began = Date.now();
    const done = runTurn({ ...s.deps, signal: controller.signal, abandonMs: 30, onTool: () => setTimeout(() => controller.abort(), 10) });
    expect(await done).toBe('interrupted');
    expect(Date.now() - began).toBeLessThan(2000);
    const result = readEvents(s.journal).find((e) => e.type === 'tool.result')!;
    expect(result).toMatchObject({ callId: 'c1', ok: false });
    expect((result as { output: string }).output).toMatch(/^\[interrupted\].*\nIt did not stop when asked and was left behind: it may still be running\.$/s);
    const before = readEvents(s.journal).length;
    // Late, and to nobody: no second result, and no rejection left unhandled to end the process.
    finish('late');
    fail(new Error('late'));
    await Bun.sleep(20);
    expect(readEvents(s.journal)).toHaveLength(before);
    expect(paired(s.journal)).toBe(true);
  }
});

test('a tool that throws because it was stopped is recorded as interrupted, with what it threw', async () => {
  const thrower: Tool = {
    spec: { name: 'thrower', description: '', parameters: {} },
    run: (_args, _ctx, signal) => new Promise<string>((_resolve, reject) => { signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); }),
  };
  const s = setup([{ text: '', toolCalls: [{ id: 'c1', name: 'thrower', args: {} }] }], [thrower]);
  const controller = new AbortController();
  expect(await runTurn({ ...s.deps, signal: controller.signal, onTool: () => setTimeout(() => controller.abort(), 10) })).toBe('interrupted');
  const result = readEvents(s.journal).find((e) => e.type === 'tool.result') as { ok: boolean; output: string };
  expect(result.ok).toBe(false);
  expect(result.output).toMatch(/^\[interrupted\].*\nerror: aborted$/s);
});

test('a reply with tool calls that arrived as the owner interrupted is journaled, none of its calls is run, and each has its answer', async () => {
  const controller = new AbortController();
  const s = setup([], [echo]);
  let ran = 0;
  const counted: Tool = { ...echo, async run() { ran += 1; return 'ran'; } };
  const provider: Provider = async () => {
    // A provider that does not hear the signal: the reply comes all the same.
    controller.abort();
    return { text: 'on it', toolCalls: [{ id: 'c1', name: 'echo', args: {} }, { id: 'c2', name: 'echo', args: {} }] };
  };
  expect(await runTurn({ ...s.deps, provider, tools: [counted], signal: controller.signal })).toBe('interrupted');
  expect(ran).toBe(0);
  expect(readEvents(s.journal).map((e) => e.type)).toEqual(['stimulus', 'note', 'assistant', 'tool.result', 'tool.result', 'turn.interrupted']);
  expect(paired(s.journal)).toBe(true);
});

test('a finished reply that had already arrived ends the turn as done: the interruption came too late and is dropped', async () => {
  const controller = new AbortController();
  const s = setup([]);
  const provider: Provider = async () => {
    controller.abort();
    return { text: 'all done', toolCalls: [] };
  };
  expect(await runTurn({ ...s.deps, provider, signal: controller.signal })).toBe('done');
  expect(readEvents(s.journal).map((e) => e.type)).toEqual(['stimulus', 'note', 'assistant']);
});

test('a signal already aborted when the turn begins asks the model nothing', async () => {
  const s = setup([{ text: 'never', toolCalls: [] }]);
  const controller = new AbortController();
  controller.abort();
  expect(await runTurn({ ...s.deps, signal: controller.signal })).toBe('interrupted');
  expect(s.seen).toHaveLength(0);
  expect(readEvents(s.journal).map((e) => e.type)).toEqual(['stimulus', 'turn.interrupted']);
});

test('a mutation requested before the interruption stays requested: the turn ends as a mutation, and the calls after it are not run', async () => {
  const controller = new AbortController();
  const mutating: Tool = {
    spec: { name: 'mutate', description: '', parameters: {} },
    async run(_args, ctx) {
      appendEvent(ctx.journal, ctx.gen, { type: 'mutation.requested', commit: 'c'.repeat(40), motive: 'm' });
      ctx.mutationCommit = 'c'.repeat(40);
      controller.abort();
      return 'requested';
    },
  };
  const s = setup([{ text: '', toolCalls: [{ id: 'c1', name: 'mutate', args: {} }, { id: 'c2', name: 'echo', args: {} }] }], [mutating, echo]);
  expect(await runTurn({ ...s.deps, signal: controller.signal })).toBe('mutation');
  const events = readEvents(s.journal);
  expect(events.map((e) => e.type)).not.toContain('turn.interrupted');
  expect(events.at(-1)).toMatchObject({ type: 'tool.result', callId: 'c2', ok: false, output: 'error: not run, because a mutation was requested earlier in this reply' });
  expect(paired(s.journal)).toBe(true);
});

test('a turn that is not interrupted is as it was: the signal changes nothing, and the tools are handed it', async () => {
  const handed: unknown[] = [];
  const spy: Tool = { spec: { name: 'spy', description: '', parameters: {} }, async run(_args, _ctx, signal) { handed.push(signal); return 'ok'; } };
  const controller = new AbortController();
  const s = setup([{ text: '', toolCalls: [{ id: 'c1', name: 'spy', args: {} }] }, { text: 'done', toolCalls: [] }], [spy]);
  expect(await runTurn({ ...s.deps, signal: controller.signal })).toBe('done');
  expect(handed).toEqual([controller.signal]);
  expect(readEvents(s.journal).map((e) => e.type)).toEqual(['stimulus', 'note', 'assistant', 'tool.intent', 'tool.result', 'note', 'assistant']);
  expect(readEvents(s.journal).find((e) => e.type === 'tool.result')).toMatchObject({ ok: true, output: 'ok' });
});

test('after an interruption the next thing said starts a turn that sees it', async () => {
  const s = setup([{ text: 'I had not begun; what now?', toolCalls: [] }]);
  appendEvent(s.journal, 'g1', { type: 'turn.interrupted' });
  expect(owes(standing(readEvents(s.journal)))).toBe(false);
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'something else' });
  expect(await runTurn(s.deps)).toBe('done');
  expect(s.seen[0]!.map((m) => m.content?.slice(0, 13))).toEqual(['SYS', 'go', '[interrupted]', 'something els']);
});

// --- images and length together ---

test('an image refused and then a request too long: each is answered once, in turn', async () => {
  const seen: ChatMessage[][] = [];
  const s = withImage(async (messages) => {
    seen.push(messages);
    if (messages.some((m) => m.images)) throw new ProviderError('refused', 400, 'unsupported image');
    if (seen.length === 2) throw new ProviderError('refused', 400, 'maximum context length is 10 tokens');
    return { text: 'ok', toolCalls: [] };
  });
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'words '.repeat(500) });
  expect(await runTurn(s.deps)).toBe('done');
  expect(seen).toHaveLength(3);
});

import { work } from '../../body/work';
import { known } from '../../brain/known';
import { journalPast } from '../../brain/past';

test("queued work final text does not request another model round without a new event", async () => {
  const s = setup([{ text: "Step verified.", toolCalls: [] }]);
  await work.run({task:"fix",status:"queued",next:"next step",outcome:"verified result"}, s.ctx);
  expect(await runTurn(s.deps)).toBe("done");
  expect(s.seen).toHaveLength(1);
  expect(readEvents(s.journal).filter(e=>e.type==="assistant")).toHaveLength(1);
  expect(known(readEvents(s.journal)).intentions.find((i) => i.text === 'fix')?.work).toMatchObject({ status: "queued", outcome: "verified result" });
});

test('completion cannot silently shrink an established outcome', async () => {
  const s = setup([]);
  await work.run({ task: 'fix', status: 'queued', next: 'implement', outcome: 'tested implementation' }, s.ctx);
  await expect(work.run({ task: 'fix', status: 'done', next: 'finished plan', outcome: 'write a plan' }, s.ctx)).rejects.toThrow('stays as it was set down');
  expect(known(readEvents(s.journal)).intentions.find((i) => i.text === 'fix')?.work).toMatchObject({ status: 'queued', outcome: 'tested implementation' });
});

test('calls that do nothing are recognised, and nothing else is', () => {
  for (const command of ['true', ' true ', ':', 'exit 0', 'exit', '', 'true;']) expect(noOpCall({ name: 'bash', args: { command, name: 'tick-stop-now' } })).toBe(true);
  expect(noOpCall({ name: 'bash', args: {} })).toBe(true);
  for (const command of ['false', 'true && rm x', 'ls', 'exit 1', 'echo true']) expect(noOpCall({ name: 'bash', args: { command } })).toBe(false);
  expect(noOpCall({ name: 'echo', args: { command: 'true' } })).toBe(false);
});

const bash = (id: string, command = 'true') => ({ id, name: 'bash', args: { command, name: id } });

test('a clock turn that only calls `true` is settled quietly on the first such round, and nothing is run', async () => {
  let ran = 0;
  const shell: Tool = { spec: { name: 'bash', description: '', parameters: {} }, async run() { ran++; return 'exit 0'; } };
  const s = setup([
    { text: '', toolCalls: [bash('settle-clock-tick')] },
    { text: 'never asked', toolCalls: [] },
  ], [shell]);
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'clock', text: 'tick' });
  expect(await runTurn(s.deps)).toBe('done');
  expect(ran).toBe(0);
  expect(s.seen.length).toBe(1);
  const events = readEvents(s.journal);
  expect(events.filter(e => e.type === 'tool.intent')).toEqual([]);
  expect(events.filter(e => e.type === 'tool.result').map(e => e.type === 'tool.result' && e.output)).toEqual([NO_OP_RESULT]);
  expect(events.at(-1)).toMatchObject({ type: 'assistant', text: QUIET_REPLY, toolCalls: [] });
});

test('at the owner terminal the stop is visible, and a real call between no-ops resets the count', async () => {
  const s = setup([
    { text: '', toolCalls: [bash('a')] },
    { text: '', toolCalls: [bash('b', 'echo hi')] },
    { text: '', toolCalls: [bash('c')] },
    { text: '', toolCalls: [bash('d', ':')] },
  ], [{ spec: { name: 'bash', description: '', parameters: {} }, async run() { return 'hi'; } }]);
  expect(await runTurn(s.deps)).toBe('done');
  expect(s.seen.length).toBe(4);
  expect(readEvents(s.journal).at(-1)).toMatchObject({ type: 'assistant', text: NO_OP_REPLY });
});

test('only a line typed at the owner\'s terminal must be answered in words; any other wake may end quietly', async () => {
  const { mayStayQuiet } = await import('../../brain/loop');
  expect(mayStayQuiet('terminal')).toBe(false);
  expect(mayStayQuiet('birth')).toBe(false);
  expect(mayStayQuiet(undefined)).toBe(false);
  for (const source of ['clock', 'work', 'agent:zulip', 'agent:github', 'owner:zulip']) expect(mayStayQuiet(source)).toBe(true);
});

test('a turn says it is being written for from its first moment to its last, also when it throws', async () => {
  const { runTurn } = await import('../../brain/loop');
  const { appendEvent } = await import('../../brain/journal');
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const journal = join(mkdtempSync(join(tmpdir(), 'teneral-typing-')), 'journal.jsonl');
  appendEvent(journal, 'g', { type: 'stimulus', source: 'agent:zulip', text: 'Zulip private 9' });
  const seen: string[] = [];
  const base = { budgetChars: 200_000, journal, gen: 'g', tools: [], system: () => 'SYS', ctx: { journal, past: journalPast(journal), gen: 'g', mutationCommit: null } as never,
    onTyping: (s?: { source: string }) => (on: boolean) => { seen.push(`${s?.source} ${on}`); } };
  await runTurn({ ...base, provider: async () => { seen.push('asked'); return { text: 'Here.', toolCalls: [] }; } });
  expect(seen).toEqual(['agent:zulip true', 'asked', 'agent:zulip false']);
  appendEvent(journal, 'g', { type: 'stimulus', source: 'agent:zulip', text: 'Zulip private 10' });
  await expect(runTurn({ ...base, provider: async () => { throw new Error('provider down'); } })).rejects.toThrow('provider down');
  expect(seen.slice(3)).toEqual(['agent:zulip true', 'agent:zulip false']);
});



test('a request that stops changing ends the turn at the third, with a reply that says so', async () => {
  // One step alone is more than the room, so nothing of it can be shown and every request is the same.
  let ran = 0;
  const flood: Tool = { spec: { name: 'flood', description: '', parameters: {} }, async run() { ran++; return 'x'.repeat(5000); } };
  const look = (id: string) => ({ text: '', toolCalls: [{ id, name: 'flood', args: {} }] });
  const s = setup([look('a'), look('b'), look('c'), look('d')], [flood]);
  const shown: string[] = [];
  expect(await runTurn({ ...s.deps, budgetChars: 1000, onText: (t) => shown.push(t) })).toBe('done');
  expect(JSON.stringify(s.seen[1])).toBe(JSON.stringify(s.seen[2]));
  expect(s.seen.length).toBe(3);
  expect(ran).toBe(3);
  expect(readEvents(s.journal).at(-1)).toMatchObject({ type: 'assistant', text: SAME_REQUEST_REPLY, toolCalls: [] });
  expect(shown).toEqual([SAME_REQUEST_REPLY]);
});

test('in the turn after a mutation was requested no tool runs, the model is told why and answers in words; calling on ends it at the second round', async () => {
  const ran: string[] = [];
  const tool: Tool = { spec: { name: 'chat_reply', description: '', parameters: {} }, async run() { ran.push('ran'); return 'sent'; } };
  const call = (id: string) => ({ id, name: 'chat_reply', args: {} });
  // It calls once, is told, and then says its words: the turn is done, and the body hands over.
  const a = setup([{ text: '', toolCalls: [call('c1')] }, { text: 'It is requested; I wait for the stem.', toolCalls: [] }], [tool]);
  a.deps.ctx.mutationCommit = 'abc';
  appendEvent(a.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'ask again' });
  expect(await runTurn(a.deps)).toBe('done');
  expect(readEvents(a.journal).find((e) => e.type === 'tool.result')).toMatchObject({ ok: false, output: HANDED_OVER });
  expect(readEvents(a.journal).at(-1)).toMatchObject({ type: 'assistant', text: 'It is requested; I wait for the stem.' });
  // It goes on calling: two rounds, and no more.
  const b = setup(Array.from({ length: 9 }, (_, i) => ({ text: 'I understand.', toolCalls: [call(`c${i}`)] })), [tool]);
  b.deps.ctx.mutationCommit = 'abc';
  appendEvent(b.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'ask again' });
  expect(await runTurn(b.deps)).toBe('mutation');
  expect(readEvents(b.journal).filter((e) => e.type === 'tool.result').length).toBe(2);
  expect(ran).toEqual([]);
});

test('a reply cut off twice inside a tool call is closed with a word, and no turn is owed for it for ever', async () => {
  const half = (id: string): Reply => ({ text: '[this reply was cut off by the provider: length]', toolCalls: [], cutOff: true, partialCalls: [{ id, name: 'echo', args: '{"content":"aaaa' }] });
  const s = setup([half('p1'), half('p2')], [echo]);
  const shown: string[] = [];
  expect(await runTurn({ ...s.deps, onText: (t) => shown.push(t) })).toBe('done');
  expect(s.seen).toHaveLength(2);
  const events = readEvents(s.journal);
  expect(events.at(-1)).toMatchObject({ type: 'assistant', text: CUT_CALL_REPLY, toolCalls: [] });
  expect(shown.at(-1)).toBe(CUT_CALL_REPLY);
  expect(events.some((e) => e.type === 'tool.intent')).toBe(false);
  expect(owes(standing(events))).toBe(false);
  // What is shown of it afterwards: the words, and no call that never ran, made up or otherwise.
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'and then?' });
  const later = buildMessages(readEvents(s.journal), 'SYS', 200_000);
  expect(later.some((m) => m.tool_calls !== undefined || m.role === 'tool')).toBe(false);
  expect(later.at(-1)).toEqual({ role: 'user', content: 'and then?' });
  expect(later.at(-2)!.content).toContain(CUT_CALL_REPLY);
});

test('an empty reply to the owner is asked for once more, and what the first one cost is counted', async () => {
  const s = setup([{ text: '', toolCalls: [], usage: { input: 100, output: 0 } }, { text: 'here I am', toolCalls: [], usage: { input: 110, output: 5, cached: 90 } }]);
  const shown: string[] = [];
  expect(await runTurn({ ...s.deps, onText: (t) => shown.push(t) })).toBe('done');
  expect(s.seen).toHaveLength(2);
  expect(shown).toEqual(['here I am']);
  const replies = readEvents(s.journal).filter((e) => e.type === 'assistant');
  expect(replies).toHaveLength(1);
  expect(replies[0]).toMatchObject({ text: 'here I am', usage: { input: 210, output: 5, cached: 90 } });
});

test('a second empty reply is said in the model\'s place, so the owner\'s line is not answered by silence', async () => {
  const s = setup([{ text: '', toolCalls: [] }, { text: '  ', toolCalls: [] }]);
  const shown: string[] = [];
  expect(await runTurn({ ...s.deps, onText: (t) => shown.push(t) })).toBe('done');
  expect(s.seen).toHaveLength(2);
  expect(shown).toEqual([EMPTY_REPLY]);
  expect(readEvents(s.journal).at(-1)).toMatchObject({ type: 'assistant', text: EMPTY_REPLY, toolCalls: [] });
  expect(owes(standing(readEvents(s.journal)))).toBe(false);
});

test('an empty reply to a clock tick is no fault: nobody is owed words there', async () => {
  const s = setup([{ text: '', toolCalls: [] }]);
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'clock', text: 'tick' });
  expect(await runTurn(s.deps)).toBe('done');
  expect(s.seen).toHaveLength(1);
});

test('a refusal for length is a measurement only once a smaller request was taken', async () => {
  const refusals = (journal: string) => readEvents(journal).filter((e) => e.type === 'note' && e.kind === 'budget.refused.v1');
  const tooLong = new ProviderError('refused', 400, '{"error":{"code":"context_length_exceeded","message":"too long"}}');
  // Refused, then taken smaller: the size was the matter.
  const long = (journal: string) => appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'words '.repeat(500) });
  const taken = setup([]);
  long(taken.journal);
  let asked = 0;
  const once: Provider = async () => { if (++asked === 1) throw tooLong; return { text: 'done', toolCalls: [] }; };
  expect(await runTurn({ ...taken.deps, provider: once, budget: decideBudget([], null, 10_000) })).toBe('done');
  expect(refusals(taken.journal)).toHaveLength(1);
  // Refused at every size: it was not the size, and the next start's budget is not made smaller for it.
  const both = setup([]);
  long(both.journal);
  await expect(runTurn({ ...both.deps, provider: async () => { throw tooLong; }, budget: decideBudget([], null, 10_000) })).rejects.toBe(tooLong);
  expect(refusals(both.journal)).toHaveLength(0);
  // A 400 about something else that happens to say "tokens" or "length" is not tried again at half at all.
  for (const body of ['{"error":{"message":"Unsupported parameter: \'max_output_tokens\'"}}', '{"error":{"message":"Invalid \'tools[3].name\': string too long. Expected a string with maximum length 64"}}']) {
    const other = setup([]);
    let calls = 0;
    const err = new ProviderError('refused', 400, body);
    await expect(runTurn({ ...other.deps, provider: async () => { calls += 1; throw err; }, budget: decideBudget([], null, 10_000) })).rejects.toBe(err);
    expect(calls).toBe(1);
    expect(refusals(other.journal)).toHaveLength(0);
  }
});

test('only consecutive matching typed refusals stop dispatch, including within a batch', async () => {
  const { ToolRefusal } = await import('../../brain/tool-refusal');
  for (const [seq, expected] of [['aab', 2], ['aba', 3], ['asa', 3], ['tta', 3]] as const) {
    let ran = 0;
    const tool: Tool = { ...echo, async run() {
      const op = seq[ran++];
      if (op === 's') return 'success';
      if (op === 't') throw new Error('a');
      throw new ToolRefusal(op);
    } };
    const call = (i: number) => ({ id: String(i), name: 'echo', args: { task: String(i) } });
    const s = setup([{ text: '', toolCalls: [call(0)] }, { text: '', toolCalls: [call(1), call(2)] }, { text: 'finished', toolCalls: [] }], [tool]);
    await runTurn(s.deps);
    expect(ran).toBe(expected);
    expect(s.seen.length).toBe(expected === 2 ? 2 : 3);
    expect(readEvents(s.journal).filter(e => e.type === 'tool.result')).toHaveLength(3);
  }
});

test('two invalid work wait retries stop without creating a commitment', async () => {
  const { work } = await import('../../body/work');
  for (const selectors of [{ check: 0 }, { ownerAsk: 'Which color?', check: 5 }, { ownerAsk: 'Which color?', after: 'I00000000' }, { after: 'I00000000' }]) {
    const reply = (id: string) => ({ text: '', toolCalls: [{ id, name: 'work', args: { status: 'waiting', task: 'Review', next: 'Wait', ...selectors } }] });
    const s = setup([reply('1'), reply('2')], [work]);
    await runTurn(s.deps);
    expect(s.seen).toHaveLength(2);
    const events = readEvents(s.journal);
    expect(events.filter(e => e.type === 'tool.result')).toHaveLength(2);
    expect(events.some(e => e.type === 'note' && e.kind === INTENTION_KIND)).toBe(false);
  }
});
for (const [rounds, close] of [[1, ROUND_LIMIT_REPLY], [2, NO_OP_REPLY]] as const) {
  test(`loop-generated close carries its request proof: ${close}`, async () => {
    const s = setup(Array.from({ length: rounds }, (_, i) => ({ text: '', toolCalls: [bash(String(i))] })));
    expect(await runTurn({ ...s.deps, maxRounds: rounds })).toBe('done');
    const events = readEvents(s.journal);
    const last = events.at(-1)!;
    expect(last).toMatchObject({ type: 'assistant', text: close, toolCalls: [] });
    const delay = rounds === 1 ? -1 : Date.parse(last.ts) - Date.parse(events[0]!.ts);
    checkWaits(events, [delay], events.length - 2);
    if (last.type !== "assistant") throw new Error("expected terminal close");
    const marker = events.findLast(e => e.type === "note" && e.kind === "brain.shown.v1");
    expect(marker).toBeDefined();
    expect(last.loopCloseFor).toBe(marker!.id);
    expect(events.slice(events.indexOf(marker!) + 1, -1).some(e => e.type === "assistant" && e.toolCalls.length > 0)).toBe(true);
    // Replay an arrival in the refresh/append gap. It was never in this request.
    const prefix = [...events.slice(0, -1), { ...events[0]!, id: 'late' }];
    checkWaits([...prefix, last], [delay, -2], prefix.length - 1);
    checkWaits([...prefix, { ...last, loopCloseFor: "unrelated" }], [-3, -3], prefix.length - 1);
    // Same words without loop provenance (including legacy journals) prove nothing.
    for (const text of [close, 'Done.']) {
      checkWaits([...prefix, { type: 'assistant', text, toolCalls: [], gen: last.gen, id: last.id, ts: last.ts, v: last.v }], [-3, -3], prefix.length - 1);
    }
  });
}

// A stand-in for the chat tools: delivered, or refused when its content says so.
const chatTool = (name: string): Tool => ({
  spec: { name, description: '', parameters: {} },
  async run(args) { if ((args as { content?: string }).content === 'refuse') throw new Error('not delivered'); return 'Message sent as zulip:9.'; },
});
const recordWork: Tool = { spec: { name: 'work', description: '', parameters: {} }, async run() { return 'recorded'; } };
const answer = (then?: string, content = 'Here it is.'): Reply['toolCalls'][number] => ({ id: `c${Math.random()}`, name: 'chat_reply', args: { message: 'zulip:1', content, ...(then === undefined ? {} : { then }) } });

test('a message sent with then: end ends the turn once delivered, with no request to say there is nothing to add', async () => {
  const s = setup([{ text: '', toolCalls: [answer('end'), { id: 'w', name: 'work', args: {} }] }], [chatTool('chat_reply'), recordWork]);
  expect(await runTurn(s.deps)).toBe('done');
  expect(s.seen).toHaveLength(1);
  const last = readEvents(s.journal).at(-1)!;
  expect(last).toMatchObject({ type: 'assistant', text: QUIET_REPLY, toolCalls: [] });
});

test('without then: end, or with anything else beside it, or when it was not delivered, the model is asked again', async () => {
  for (const calls of [[answer()], [answer('end'), { id: 'e', name: 'echo', args: {} }], [answer('end', 'refuse')]]) {
    const s = setup([{ text: '', toolCalls: calls }, { text: QUIET_REPLY, toolCalls: [] }], [chatTool('chat_reply'), echo]);
    expect(await runTurn(s.deps)).toBe('done');
    expect(s.seen).toHaveLength(2);
  }
});

test('work recorded with then: end ends a turn that owes nobody words; closed work, a failed record, another tool beside it, or the terminal keep it going', async () => {
  const failing: Tool = { ...recordWork, async run(args) { if ((args as { task?: string }).task === 'bad') throw new Error('refused'); return 'recorded'; } };
  const record = (args: Record<string, unknown>, id = 'w') => ({ id, name: 'work', args });
  const shown: EventBody = { type: 'note', kind: SHOWN_KIND, data: { through: 'the line' } }, reply: EventBody = { type: 'assistant', text: 'Going.', toolCalls: [] };
  const ended: EventBody[] = [shown, reply];
  // `before`: what came of the owner's line in the terminal (`setup`) before this wake.
  const requests = async (source: string, calls: Reply['toolCalls'], before: EventBody[] = ended): Promise<number> => {
    const s = setup([{ text: '', toolCalls: calls }, { text: QUIET_REPLY, toolCalls: [] }], [chatTool('chat_reply'), failing, echo, { ...recordWork, spec: { ...recordWork.spec, name: 'done' } }]);
    const [line] = readEvents(s.journal);
    for (const body of [...before, { type: 'stimulus', source, text: 'Resume a waiting commitment.' } as EventBody]) appendEvent(s.journal, 'g1', body === shown ? { ...shown, data: { through: line!.id } } as EventBody : body);
    // All of one millisecond, as on a fast machine: only the order of the journal tells them apart.
    writeFileSync(s.journal, readFileSync(s.journal, 'utf8').replace(/"ts":"[^"]+"/g, '"ts":"2026-12-30T10:00:00.000Z"'));
    expect(await runTurn(s.deps)).toBe('done');
    expect(readEvents(s.journal).at(-1)).toMatchObject({ type: 'assistant', toolCalls: [] });
    return s.seen.length;
  };
  const waiting = record({ status: 'waiting', then: 'end' });
  for (const source of ['work', 'clock', 'agent:kinetic-brain', 'owner:zulip']) expect(await requests(source, [waiting])).toBe(1);
  expect(await requests('work', [record({ status: 'queued', then: 'end' }), record({ status: 'waiting' }, 'x'), answer()])).toBe(1);
  expect(await requests('work', [record({ status: 'waiting' })])).toBe(2);
  expect(await requests('work', [record({ status: 'waiting', then: 'end', task: 'bad' })])).toBe(2);
  expect(await requests('work', [waiting, { id: 'e', name: 'echo', args: {} }])).toBe(2);
  // What closing answers is to be read, whichever of the two comes first; a message that ends the turn ends it all the same.
  const closed = record({ status: 'done', then: 'end' }, 'x'), done = { id: 'd', name: 'done', args: {} };
  for (const calls of [[closed], [closed, waiting], [waiting, closed], [waiting, done], [done, waiting]]) expect(await requests('work', calls)).toBe(2);
  expect(await requests('work', [answer('end'), closed])).toBe(1);
  // The owner's line in the terminal: answered now, not answered yet, or in a turn broken off after a step; stopped by the owner, it is owed nothing.
  const step: EventBody[] = [shown, { type: 'assistant', text: '', toolCalls: [{ id: 's', name: 'echo', args: {} }] }, { type: 'tool.intent', callId: 's', name: 'echo', args: {} }, { type: 'tool.result', callId: 's', ok: true, output: 'x' }];
  expect(await requests('terminal', [waiting])).toBe(2);
  expect(await requests('work', [waiting], [])).toBe(2);
  // A reply that was being written when the line came did not see it.
  expect(await requests('work', [waiting], [reply])).toBe(2);
  expect(await requests('work', [waiting], step)).toBe(2);
  expect(await requests('work', [waiting], [...step, ...ended])).toBe(1);
  expect(await requests('work', [waiting], [...step, { type: 'turn.interrupted' }])).toBe(1);
  // Cut off by the output limit it is half an answer, and the rest is owed; the rest, cut off or not, ends it.
  const half: EventBody = { type: 'assistant', text: 'The first half [this reply was cut off by the provider: length]', toolCalls: [] }, rest = { ...shown, data: { through: 'x', continued: true } } as EventBody;
  expect(stoppedAtLimit((half as { text: string }).text)).toBe(true);
  expect(await requests('work', [waiting], [shown, half])).toBe(2);
  expect(await requests('work', [waiting], [shown, half, rest])).toBe(2);
  expect(await requests('work', [waiting], [shown, half, rest, reply])).toBe(1);
  expect(await requests('work', [waiting], [shown, half, rest, half])).toBe(1);
});

test('an answer to the terminal cut off by the output limit is gone on with, though its rest begins with work recorded to end the turn', async () => {
  const half = 'The first half [this reply was cut off by the provider: length]';
  const s = setup([{ text: half, toolCalls: [], cutOff: true }, { text: '', toolCalls: [{ id: 'w', name: 'work', args: { status: 'waiting', then: 'end' } }] }, { text: 'and the second half.', toolCalls: [] }], [recordWork]);
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'work', text: 'Resume a waiting commitment.' });
  expect(await runTurn(s.deps)).toBe('done');
  expect(s.seen).toHaveLength(3);
  expect(readEvents(s.journal).at(-1)).toMatchObject({ type: 'assistant', text: 'and the second half.' });
});

test('what arrived while the message went out is not left unseen: the turn goes on', async () => {
  const s = setup([], [{ ...chatTool('chat_reply'), async run() {
    appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'one more thing' });
    return 'Message sent as zulip:9.';
  } }]);
  s.deps.provider = (() => { const replies: Reply[] = [{ text: '', toolCalls: [answer('end')] }, { text: 'and that too', toolCalls: [] }]; return async (m: ChatMessage[]) => { s.seen.push(m); return replies.shift()!; }; })();
  expect(await runTurn(s.deps)).toBe('done');
  expect(s.seen).toHaveLength(2);
  expect(JSON.stringify(s.seen[1])).toContain('one more thing');
});

test('a call that failed is not run again unchanged, and the same answer twice running is said to be the same', async () => {
  let ran = 0;
  const patch: Tool = { spec: { name: 'patch', description: '', parameters: {} }, async run(args) {
    ran++;
    if ((args as { avatar?: string }).avatar === 'big.png') throw new Error('Expected a local workspace PNG of at most 1,000,000 bytes');
    return 'patched';
  } };
  const count: Tool = { spec: { name: 'count', description: '', parameters: {} }, async run() { return '1'; } };
  const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, args });
  const s = setup([
    { text: '', toolCalls: [call('a', 'patch', { avatar: 'big.png', note: 'x' })] },
    { text: '', toolCalls: [call('b', 'patch', { note: 'x', avatar: 'big.png' })] },
    { text: '', toolCalls: [call('c', 'patch', { avatar: 'small.png' })] },
    { text: '', toolCalls: [call('d', 'count', { has: 'x' })] },
    { text: '', toolCalls: [call('e', 'count', { has: 'x' })] },
    { text: 'Done.', toolCalls: [] },
  ], [patch, count]);
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'set the avatar' });
  expect(await runTurn(s.deps)).toBe('done');
  // Run for the first and for the changed one; the unchanged repeat is answered without running.
  expect(ran).toBe(2);
  const results = readEvents(s.journal).filter(e => e.type === 'tool.result').map(e => e.type === 'tool.result' ? e.output : '');
  expect(results[0]).toBe('error: Expected a local workspace PNG of at most 1,000,000 bytes');
  expect(results[1]).toStartWith('error: not run: it is the call that just failed, with the same arguments');
  expect(results[1]).toContain('Expected a local workspace PNG of at most 1,000,000 bytes. Change what that names, or take another way');
  expect(results[2]).toBe('patched');
  expect(results[3]).toBe('1');
  expect(results[4]).toBe('1\n[The same call as the one just before, and the same answer: asking again gives nothing new.]');
});

test('a call that changes what the agent knows or a change made at rest, leaves the start of the next request as it was sent, across turns', async () => {
  const bodies: { messages: unknown[] }[] = [];
  const replies = [
    { content: null, tool_calls: [{ id: 'k1', type: 'function', function: { name: 'intend', arguments: '{}' } }] },
    { content: 'planned' }, { content: 'still here' }, { content: 'rested' },
  ];
  const send = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: replies.shift(), finish_reason: 'stop' }] });
  }) as typeof fetch;
  const intend = (journal: string, text: string) => appendEvent(journal, 'g1', { type: 'note', kind: INTENTION_KIND, data: { text } });
  const plan: Tool = { spec: { name: 'intend', description: '', parameters: {} }, async run(_args, ctx) { intend(ctx.journal, 'water the plants'); return 'Kept: water the plants'; } };
  const s = setup([], [plan]);
  const requests = steady();
  const provider = openAiProvider({ baseUrl: 'https://example.invalid/v1', apiKey: 'k', model: 'm', fetch: send });
  intend(s.journal, 'sweep the floor');
  await runTurn({ ...s.deps, provider, steady: requests });
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'and now?' });
  await runTurn({ ...s.deps, provider, steady: requests });
  const start = JSON.stringify(bodies[0]!.messages);
  for (const later of [bodies[1]!, bodies[2]!]) expect(JSON.stringify(later.messages.slice(0, bodies[0]!.messages.length))).toBe(start);
  expect(start).not.toContain('water the plants');
  // Set down with no call running: the conversation does not tell it, so a line at its end does.
  intend(s.journal, 'close the window');
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'good morning' });
  await runTurn({ ...s.deps, provider, steady: requests });
  expect(JSON.stringify(bodies[3]!.messages.slice(0, bodies[0]!.messages.length))).toBe(start);
  expect(JSON.stringify(bodies[3]!.messages.at(-1))).toContain('close the window');
});

test('a question the body sets down while a long call runs is in the next request', async () => {
  const bodies: { messages: unknown[] }[] = [];
  const replies = [{ content: null, tool_calls: [{ id: 'b1', type: 'function', function: { name: 'build', arguments: '{}' } }] }, { content: 'built' }];
  const send = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: replies.shift(), finish_reason: 'stop' }] });
  }) as typeof fetch;
  const intend = (journal: string, data: Record<string, unknown>) => appendEvent(journal, 'g1', { type: 'note', kind: INTENTION_KIND, data });
  const build: Tool = { spec: { name: 'build', description: '', parameters: {} }, async run(_args, ctx) { intend(ctx.journal, { text: 'Is Ann the same person as ann-gh?', origin: 'ask' }); return 'build ok'; } };
  const s = setup([], [build]);
  intend(s.journal, { text: 'sweep the floor' });
  await runTurn({ ...s.deps, provider: openAiProvider({ baseUrl: 'https://example.invalid/v1', apiKey: 'k', model: 'm', fetch: send }) });
  expect(JSON.stringify(bodies[0]!.messages)).not.toContain('ann-gh');
  expect(JSON.stringify(bodies[1]!.messages)).toContain('ann-gh');
});

test('a request refused as too long goes on from none, and the next turn is laid out anew', async () => {
  const s = setup([]);
  const requests = steady();
  let refuse = false;
  const seen: number[] = [];
  const provider: Provider = async (messages) => {
    const size = messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
    seen.push(size);
    if (refuse && size > 20_000) throw new ProviderError('too long', 400, '{"error":{"code":"context_length_exceeded"}}');
    return { text: 'ok', toolCalls: [] };
  };
  for (let i = 0; i < 4; i++) {
    appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: `${i} ${'x'.repeat(9_000)}` });
    expect(await runTurn({ ...s.deps, provider, steady: requests })).toBe('done');
  }
  expect(requests.layout()).toBeDefined();
  refuse = true;
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'and now?' });
  expect(await runTurn({ ...s.deps, provider, steady: requests })).toBe('done');
  expect(seen.at(-1)!).toBeLessThanOrEqual(20_000);
  expect(requests.layout()).toBeUndefined();
});

test('after a conversation is taken back, nothing of it stands in the next request', async () => {
  const s = setup([{ text: 'one', toolCalls: [] }, { text: 'two', toolCalls: [] }, { text: 'three', toolCalls: [] }]);
  const requests = steady();
  await runTurn({ ...s.deps, steady: requests });
  const said = appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'a word taken back' });
  await runTurn({ ...s.deps, steady: requests });
  expect(JSON.stringify(s.seen.at(-1))).toContain('a word taken back');
  appendEvent(s.journal, 'g1', { type: 'note', kind: BACK_KIND, data: { to: said.id } });
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'go on' });
  await runTurn({ ...s.deps, steady: requests });
  const stands = JSON.stringify(standing(readEvents(s.journal))).includes('a word taken back');
  expect(stands).toBe(false);
  expect(JSON.stringify(s.seen.at(-1))).not.toContain('a word taken back');
});

for (const remove of [true, 'true', false]) test(`late chat attachment before chat_edit delete=${JSON.stringify(remove)}`, async () => {
  let runs = 0;
  const s = setup([], [{spec: {name:'chat_edit', description:'', parameters:{type:'object',properties:{delete:{type:'boolean'}}}}, async run(){ runs++; return 'ok'; }}]);
  const provider: Provider = async messages => {
    if (!s.seen.length) {
      s.seen.push(messages);
      appendEvent(s.journal,'g1',{type:'stimulus',source:'owner:telegram',text:'synthetic photo attached'});
      return {text:'', toolCalls:[{id:'early',name:'chat_edit',args:{message:'telegram:1.2',delete:remove}}]};
    }
    expect(JSON.stringify(messages)).toContain('synthetic photo attached');
    return {text:'done',toolCalls:[]};
  };
  expect(await runTurn({...s.deps,provider})).toBe('done');
  expect(runs).toBe(remove ? 0 : 1);
  expect(readEvents(s.journal).some(e=>e.type==='tool.intent' && e.callId==='early')).toBe(!remove);
});

for (const source of ['owner:telegram', 'chat:telegram']) test(`delete after a new ${source} message`, async () => {
  const runs: number[] = [];
  let round = 0;
  const s = setup([], [{ ...chatTool('chat_edit'), async run() { runs.push(round); return 'ok'; } }]);
  const provider: Provider = async messages => {
    round++;
    if (round === 1) appendEvent(s.journal, 'g1', { type: 'stimulus', source, text: 'synthetic clarification' });
    else if (round === 2 && source === 'owner:telegram') {
      expect(JSON.stringify(messages)).toContain('synthetic clarification');
      expect(JSON.stringify(messages)).toContain('Not deleted');
    } else return { text: 'done', toolCalls: [] };
    return { text: '', toolCalls: [{ id: `try-${round}`, name: 'chat_edit', args: { message: 'telegram:1.2', delete: true } }] };
  };
  expect(await runTurn({ ...s.deps, provider })).toBe('done');
  expect(runs).toEqual([source === 'owner:telegram' ? 2 : 1]);
});

test('the round limit ends the turn with a note and notifies onText and onRoundLimit', async () => {
  const call = { text: '', toolCalls: [{ id: 'c', name: 'echo', args: {} }] };
  const s = setup([call, call, call], [echo]);
  const texts: string[] = [];
  let limited = 0;
  expect(await runTurn({
    ...s.deps, maxRounds: 2,
    onText: (t) => texts.push(t),
    onRoundLimit: () => { limited++; },
  })).toBe('done');
  const last = readEvents(s.journal).at(-1)!;
  expect(last).toMatchObject({ type: 'assistant', text: ROUND_LIMIT_REPLY, toolCalls: [] });
  expect(s.seen).toHaveLength(2);
  expect(texts).toEqual([ROUND_LIMIT_REPLY]);
  expect(limited).toBe(1);
});

test('consecutive no-op call sets are counted regardless of accompanying text, so progress plus `true` still stops', async () => {
  let ran = 0;
  const shell: Tool = { spec: { name: 'bash', description: '', parameters: {} }, async run() { ran++; return 'exit 0'; } };
  const s = setup([
    { text: 'progress', toolCalls: [bash('p1')] },
    { text: 'progress', toolCalls: [bash('p2')] },
    { text: 'more', toolCalls: [bash('p3')] },
    { text: 'never asked', toolCalls: [] },
  ], [shell]);
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'go' });
  expect(await runTurn(s.deps)).toBe('done');
  expect(ran).toBe(0);
  expect(s.seen.length).toBe(2);
  expect(readEvents(s.journal).at(-1)).toMatchObject({ type: 'assistant', text: NO_OP_REPLY, toolCalls: [] });
});

test('a question that arrives mid-turn keeps the feedback round even on a quiet-eligible wake; the shortcut does not cut it off', async () => {
  let round = 0;
  const asker: Tool = { spec: { name: 'ask', description: '', parameters: {} }, async run(_args, ctx) { appendEvent(ctx.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'a question arrived mid-turn' }); return 'asked'; } };
  const s = setup([
    { text: '', toolCalls: [{ id: 'a1', name: 'ask', args: {} }] },
    { text: '', toolCalls: [bash('pad')] },
    { text: 'answered the mid-turn question', toolCalls: [] },
  ], [asker]);
  const provider: Provider = async () => {
    round += 1;
    const next = [ { text: '', toolCalls: [{ id: 'a1', name: 'ask', args: {} }] }, { text: '', toolCalls: [bash('pad')] }, { text: 'answered the mid-turn question', toolCalls: [] } ][round - 1];
    return next;
  };
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'clock', text: 'tick' });
  const deps = { ...s.deps, provider };
  expect(await runTurn(deps)).toBe('done');
  expect(readEvents(s.journal).at(-1)).toMatchObject({ type: 'assistant', text: 'answered the mid-turn question', toolCalls: [] });
});

test('a single arrival does not disable the no-op limit: repeated padding after the question still stops', async () => {
  // Bug 1: pendingArrival was never cleared, so after one arrival every later no-op round took the
  // `continue` branch and the turn ran away to the round cap. After the feedback round the limit is
  // restored, so the padding stops. Provide many padding replies: a runaway would consume them all.
  let round = 0;
  const asker: Tool = { spec: { name: 'ask', description: '', parameters: {} }, async run(_args, ctx) { appendEvent(ctx.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'a question arrived mid-turn' }); return 'asked'; } };
  const padReplies = Array.from({ length: 30 }, (_, i) => ({ text: `pad ${i}`, toolCalls: [bash(`pad${i}`)] }));
  const replies = [ { text: '', toolCalls: [{ id: 'a1', name: 'ask', args: {} }] }, ...padReplies, { text: 'never asked', toolCalls: [] } ];
  const s = setup(replies, [asker]);
  const provider: Provider = async () => {
    round += 1;
    return replies[round - 1]!;
  };
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'clock', text: 'tick' });
  expect(await runTurn({ ...s.deps, provider })).toBe('done');
  // Round 1 = the real `ask`; round 2 = the arrival's feedback round; round 3 = padding that the restored
  // limit must stop. With the bug it kept going toward the cap. Well under it is the proof.
  expect(round).toBeLessThan(10);
  expect(readEvents(s.journal).at(-1)).toMatchObject({ type: 'assistant', toolCalls: [] });
});

for (const lookup of ['remind', 'offer'] as const)
test(`an arrival while the ${lookup} callback looks is not settled silently: padding gets the feedback round`, async () => {
  let looked = 0;
  const s = setup([
    { text: '', toolCalls: [bash('pad1')] },
    { text: 'answered what came during the lookup', toolCalls: [] },
  ]);
  const arrive = () => { looked++; appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'a question that came during the lookup' }); };
  // An owner's line in a chat: it may end quietly, and it is looked by.
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'owner:zulip', text: 'what did we decide about the parted average over symbols last month?' });
  const callback = lookup === 'remind'
    ? { remind: () => { arrive(); return { ids: ['m1'], text: '[memory] it was the group map' }; } }
    : { offer: () => { arrive(); return { hash: 'h1', id: 's1', text: '[skill] averages' }; } };
  expect(await runTurn({ ...s.deps, ...callback })).toBe('done');
  expect(looked).toBe(1);
  // The arrival was already in the first request, so the check after the provider call alone does not keep the turn open.
  expect(JSON.stringify(s.seen[0])).toContain('a question that came during the lookup');
  expect(s.seen.length).toBe(2);
  expect(JSON.stringify(s.seen[1])).toContain('A turn ends with a reply that has no tool call');
  expect(readEvents(s.journal).at(-1)).toMatchObject({ type: 'assistant', text: 'answered what came during the lookup', toolCalls: [] });
});

test('an arrival during the provider call gets a feedback round, not a silent close', async () => {
  // Bug 3: the settle path returned 'done' when an arrival landed during the provider call, dropping the
  // owed feedback round. It must continue so the model sees the arrival and answers.
  let round = 0;
  const s = setup([
    { text: '', toolCalls: [bash('pad1')] },
    { text: 'answered the during-call arrival', toolCalls: [] },
  ]);
  const provider: Provider = async () => {
    round += 1;
    if (round === 1) {
      // Simulate a stimulus arriving while the provider call is in flight.
      appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'arrival during the provider call' });
      return { text: '', toolCalls: [bash('pad1')] };
    }
    return { text: 'answered the during-call arrival', toolCalls: [] };
  };
  appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'clock', text: 'tick' });
  expect(await runTurn({ ...s.deps, provider })).toBe('done');
  expect(round).toBe(2);
  expect(readEvents(s.journal).at(-1)).toMatchObject({ type: 'assistant', text: 'answered the during-call arrival', toolCalls: [] });
});

test('adding then:end to the chat_send just delivered ends the turn without sending twice', async () => {
  const { chatSend, register } = await import('../../body/chat-tools');
  const deliveries: string[] = [];
  register({ name: 'receiptprobe', limit: 500, knows: () => true,
    reply: async () => { throw new Error('unexpected reply'); },
    send: async (_ctx, _to, content) => String(deliveries.push(content)),
  });
  const msg = { service: 'receiptprobe', user: 'u7', content: 'Ready.' };
  const s = setup([
    { text: '', toolCalls: [{ name: 'chat_send', id: 'a', args: msg }] },
    { text: '', toolCalls: [{ name: 'chat_send', id: 'b', args: { then: 'end', ...msg } }] },
  ], [chatSend]);
  expect(await runTurn(s.deps)).toBe('done');
  expect(deliveries).toEqual(['Ready.']);
  const events = readEvents(s.journal);
  expect(events.filter(e => e.type === "tool.intent")).toHaveLength(1);
  const state = { look: false, pulse: false };
  const { afterTurn } = await import("../../heart/coordinator");
  afterTurn(state, events);
  expect(state.look).toBe(false);
  expect(s.seen).toHaveLength(2);
});

test('closing send keeps distinct messages, retries without receipt, and ordinary repeats', async () => {
  const { chatSend, register, MaybeSent } = await import('../../body/chat-tools');
  for (const mode of ['failed', 'ambiguous', 'text', 'recipient', 'repeat', 'marked', 'file', 'arrival', 'next turn']) {
    let attempts = 0;
    register({ name: 'closeprobe', limit: 500, knows: () => true, carries: { file: { caption: 500 } },
      reply: async () => { throw new Error('unexpected reply'); },
      send: async (ctx) => {
        if (++attempts === 1) {
          if (mode === 'failed') throw new Error('failed');
          if (mode === 'ambiguous') throw new MaybeSent('unknown');
          if (mode === 'arrival') appendEvent(ctx.journal, ctx.gen, { type: 'stimulus', source: 'terminal', text: 'repeat that' });
        }
        return String(attempts);
      },
    });
    const msg = { service: 'closeprobe', user: 'u7', content: 'Ready.',
      ...(mode === 'marked' ? { marks: '' } : mode === 'file' ? { file: 'sample.txt' } : {}) };
    const first = { text: '', toolCalls: [{ name: 'chat_send', id: 'a', args: msg }] };
    const next = { text: '', toolCalls: [{ name: 'chat_send', id: 'b', args: { ...msg,
      ...(mode === 'repeat' ? {} : { then: 'end' }), ...(mode === 'text' ? { content: 'Done.' } : mode === 'recipient' ? { user: 'u8' } : {}) } }] };
    const finish = { text: 'done', toolCalls: [] };
    const s = setup(mode === 'next turn' ? [first, finish, next, finish] : [first, next, finish], [chatSend]);
    await runTurn(s.deps);
    if (mode === 'next turn') {
      appendEvent(s.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'repeat that' });
      await runTurn(s.deps);
    }
    expect({ mode, attempts }).toEqual({ mode, attempts: 2 });
  }
});
