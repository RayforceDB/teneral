import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCommunity } from '../../body/community';
import type { Tool } from '../../body/tools';
import { appendEvent, readEvents } from '../../brain/journal';
import { runTurn } from '../../brain/loop';
import { journalPast } from '../../brain/past';
import { connect, messagesProvider, toMessagesInput, type ChatMessage } from '../../brain/provider';
import { findProvider } from '../../brain/providers';

// Unknown ids fall back to compatible: a passing turn alone would not prove registration.
test('anthropic is registered on its own Messages protocol, with key auth', () => {
  expect(findProvider('anthropic')).toMatchObject({ id: 'anthropic', wire: 'messages', auth: 'key' });
});

/** A stand-in for the Messages API: it answers with the replies queued, in order, and keeps what it was sent. */
function fakeMessages(replies: Record<string, unknown>[]) {
  const seen: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const send = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    const reply = replies.shift();
    return reply === undefined ? new Response('no reply queued', { status: 500 }) : Response.json(reply);
  }) as typeof fetch;
  return { seen, send };
}

test('anthropic returns a tool result to the model before showing its final text, and says what was read from the cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'anthropic-turn-'));
  try {
    const args = { word: 'hello' };
    const called: unknown[] = [];
    const tool: Tool = {
      spec: { name: 'echo', description: 'Echo a word', parameters: {
        type: 'object', properties: { word: { type: 'string' } }, required: ['word'],
      } },
      async run(input) { called.push(input); return `echo:${JSON.stringify(input)}`; },
    };
    const final = 'The echo is complete.';
    const fake = fakeMessages([
      { content: [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'tool_use', id: 'toolu_1', name: 'echo', input: args }], stop_reason: 'tool_use',
        usage: { input_tokens: 40, cache_creation_input_tokens: 900, cache_read_input_tokens: 0, output_tokens: 12 } },
      { content: [{ type: 'text', text: final }], stop_reason: 'end_turn',
        usage: { input_tokens: 30, cache_creation_input_tokens: 20, cache_read_input_tokens: 900, output_tokens: 6 } },
    ]);
    const provider = connect({ TENERAL_PROVIDER: 'anthropic', TENERAL_BASE_URL: 'https://api.anthropic.com/v1',
      TENERAL_MODEL: 'claude-sonnet-5-5', TENERAL_API_KEY: 'sk-fake-key' }, fake.send);
    const journal = join(dir, 'journal.jsonl');
    appendEvent(journal, 'g', { type: 'stimulus', source: 'terminal', text: 'Echo hello.' });
    const shown: string[] = [];
    expect(await runTurn({ journal, gen: 'g', provider, tools: [tool], system: () => 'Use echo.', budgetChars: 200_000,
      onText: text => shown.push(text), ctx: { journal, gen: 'g', workspace: dir, soul: dir, id: 'test',
        mutationCommit: null, inbox: join(dir, 'inbox'), peers: join(dir, 'peers.json'), past: journalPast(journal),
        community: openCommunity(null, []), toolNames: ['echo'] },
    })).toBe('done');

    expect(called).toEqual([args]);
    expect(fake.seen).toHaveLength(2);
    for (const request of fake.seen) {
      expect(request.url).toBe('https://api.anthropic.com/v1/messages');
      expect(request.headers.get('x-api-key')).toBe('sk-fake-key');
      expect(request.body).toMatchObject({ model: 'claude-sonnet-5-5', system: [{ type: 'text', text: 'Use echo.', cache_control: { type: 'ephemeral' } }] });
    }
    expect(fake.seen[0]!.body.tools).toEqual([{ name: 'echo', description: 'Echo a word', input_schema: tool.spec.parameters }]);
    const turns = fake.seen[1]!.body.messages as { role: string; content: Record<string, unknown>[] }[];
    // The thinking block is not sent back; the call and its result are, paired by id.
    expect(turns.slice(-2)).toMatchObject([
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'echo', input: args }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'echo:{"word":"hello"}' }] }] },
    ]);
    expect(JSON.stringify(turns)).not.toContain('thinking');
    expect(shown).toEqual([final]);
    // All that was read counts as input, and what came from the cache as cached.
    const usage = readEvents(journal).flatMap(e => e.type === 'assistant' && e.usage ? [e.usage] : []);
    expect(usage).toEqual([{ input: 940, output: 12, cached: 0 }, { input: 950, output: 6, cached: 900 }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the cache breakpoint stands before the last message, so a change to what is known leaves the rest cached', () => {
  const known = (text: string): ChatMessage => ({ role: 'user', content: `[memory] ${text}` });
  const conversation: ChatMessage[] = [
    { role: 'system', content: 'S' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'echo', arguments: '{"word":"x"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'x' },
  ];
  const first = toMessagesInput([...conversation, known('one')]);
  const second = toMessagesInput([...conversation, known('two')]);
  // The tool's result and what is known are one user turn; the mark is on the result, before what is known.
  expect(first.messages.at(-1)).toEqual({ role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'x' }], cache_control: { type: 'ephemeral' } },
    { type: 'text', text: '[memory] one' },
  ] });
  expect(JSON.stringify(second.messages).replace('two', 'one')).toBe(JSON.stringify(first.messages));
  // Exactly one mark in the conversation, and one on the system prompt: within the API's four.
  expect(JSON.stringify(first).match(/cache_control/g)).toHaveLength(2);
});

test('a conversation is opened and closed by something said to the model, and empty text is not sent', () => {
  const { messages } = toMessagesInput([
    { role: 'assistant', content: 'I was saying' },
    { role: 'user', content: '   ' },
    { role: 'assistant', content: 'and so on' },
  ]);
  expect(messages[0]!.role).toBe('user');
  expect(messages.at(-1)!.role).toBe('user');
  expect(JSON.stringify(messages)).not.toContain('"   "');
});

test('a reply the output bound stopped is marked and its calls are held; a refusal is marked', async () => {
  const cut = fakeMessages([{ content: [{ type: 'text', text: 'part' }, { type: 'tool_use', id: 't', name: 'echo', input: {} }], stop_reason: 'max_tokens', usage: { input_tokens: 1, output_tokens: 1 } }]);
  const reply = await connect({ TENERAL_PROVIDER: 'anthropic', TENERAL_BASE_URL: 'https://api.anthropic.com/v1', TENERAL_MODEL: 'm', TENERAL_API_KEY: 'k' }, cut.send)([{ role: 'user', content: 'go' }], []);
  expect(reply).toMatchObject({ cutOff: true, toolCalls: [], partialCalls: [{ id: 't', name: 'echo' }] });
  expect(reply.text).toStartWith('part\n');
  const refused = fakeMessages([{ content: [], stop_reason: 'refusal', usage: { input_tokens: 1, output_tokens: 0 } }]);
  const no = await connect({ TENERAL_PROVIDER: 'anthropic', TENERAL_BASE_URL: 'https://api.anthropic.com/v1', TENERAL_MODEL: 'm', TENERAL_API_KEY: 'k' }, refused.send)([{ role: 'user', content: 'go' }], []);
  expect(no.text).toContain('refusal]');
});

test('what is known goes back before the conversation on the chat and Responses wires, and stays last on Messages', async () => {
  const { knownFirst, toResponsesInput, toChatMessages } = await import('../../brain/provider');
  const messages: ChatMessage[] = [
    { role: 'system', content: 'S' },
    { role: 'user', content: 'an old memory', place: 'memory' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
    { role: 'user', content: 'and now?' },
    { role: 'user', content: '[memory] known', place: 'known' },
  ];
  expect(knownFirst(messages).map((m) => m.content)).toEqual(['S', 'an old memory', '[memory] known', 'hello', 'hi', 'and now?']);
  // With no memories, right after the system prompt.
  expect(knownFirst(messages.filter((m) => m.place !== 'memory')).map((m) => m.content)).toEqual(['S', '[memory] known', 'hello', 'hi', 'and now?']);
  // The marker never goes on the wire.
  expect(JSON.stringify(toChatMessages(knownFirst(messages)))).not.toContain('place');
  expect(JSON.stringify(toResponsesInput(knownFirst(messages)))).not.toContain('place');
  expect(toMessagesInput(messages).messages.at(-1)!.content.at(-1)).toEqual({ type: 'text', text: '[memory] known' });
});

test('the chat and Responses providers send what is known before the conversation', async () => {
  const bodies: Record<string, unknown>[] = [];
  const send = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  }) as typeof fetch;
  const chat = connect({ TENERAL_PROVIDER: 'compatible', TENERAL_BASE_URL: 'https://example.invalid/v1', TENERAL_MODEL: 'm', TENERAL_API_KEY: 'k' }, send);
  await chat([{ role: 'system', content: 'S' }, { role: 'user', content: 'hello' }, { role: 'user', content: '[memory] known', place: 'known' }], []);
  // Adjacent user messages are one on this wire, as before #223: what is known comes first in it.
  const sent = (bodies[0]!.messages as { content: string }[]).map((m) => m.content);
  expect(sent[0]).toBe('S');
  expect(sent[1]!.indexOf('[memory] known')).toBe(0);
  expect(sent[1]!.indexOf('hello')).toBeGreaterThan(0);
});

test('after a reply the conversation is sent again with no output, so its cache outlives a pause between turns', async () => {
  const usage = { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 900, output_tokens: 0 };
  const fake = fakeMessages([
    { content: [{ type: 'text', text: 'first' }], stop_reason: 'end_turn', usage: { ...usage, output_tokens: 3 } },
    ...Array.from({ length: 20 }, () => ({ content: [], stop_reason: 'max_tokens', usage })),
  ]);
  const provider = messagesProvider({ baseUrl: 'https://api.anthropic.com/v1', apiKey: 'sk-fake-key', model: 'claude-sonnet-5-5', fetch: fake.send, warm: { everyMs: 15, forMs: 70 } });
  const kept: unknown[] = [];
  const said: ChatMessage[] = [{ role: 'system', content: 'S' }, { role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }];
  await provider(said, [], { keepWarm: u => kept.push(u) });
  // Beside it, a glance neither stops the keeping nor is kept itself.
  await provider([{ role: 'system', content: 'G' }, { role: 'user', content: 'g' }], []);
  await Bun.sleep(150);
  const pings = fake.seen.filter(r => r.body.max_tokens === 0);
  expect(pings.length).toBeGreaterThanOrEqual(2);
  expect(pings.length).toBeLessThanOrEqual(4);
  expect(kept).toHaveLength(pings.length);
  expect(kept[0]).toEqual({ input: 905, output: 0, cached: 900 });
  for (const ping of pings) {
    expect(ping.body.system).toEqual(fake.seen[0]!.body.system);
    const turns = ping.body.messages as { content: Record<string, unknown>[] }[];
    // The last message is cached as well, so it is not paid in full at each keeping.
    expect(turns.at(-1)!.content.at(-1)).toMatchObject({ text: 'c', cache_control: { type: 'ephemeral' } });
    expect(JSON.stringify(ping.body).match(/cache_control/g)).toHaveLength(3);
  }
  // The first request went out with its own two breakpoints only.
  expect(JSON.stringify(fake.seen[0]!.body).match(/cache_control/g)).toHaveLength(2);
});

test('the keeping reaches a next wake that is near, and not one that is far', async () => {
  const usage = { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 900, output_tokens: 0 };
  const pings = async (wake: number): Promise<number> => {
    const fake = fakeMessages([
      { content: [{ type: 'text', text: 'first' }], stop_reason: 'end_turn', usage: { ...usage, output_tokens: 3 } },
      ...Array.from({ length: 40 }, () => ({ content: [], stop_reason: 'max_tokens', usage })),
    ]);
    // The wake is a minute out in real time: the keeping goes a minute past it, so here the pings stop at the sleep's end, not at forMs.
    const provider = messagesProvider({ baseUrl: 'https://api.anthropic.com/v1', apiKey: 'sk-fake-key', model: 'claude-sonnet-5-5', fetch: fake.send, warm: { everyMs: 15, forMs: 40, reachMs: wake } });
    await provider([{ role: 'user', content: 'a' }], [], { keepWarm: () => {}, nextWake: () => Date.now() + 60_000 });
    await Bun.sleep(200);
    return fake.seen.filter(r => r.body.max_tokens === 0).length;
  };
  // Within reach: kept past forMs, for as long as the test waits.
  expect(await pings(120_000)).toBeGreaterThanOrEqual(6);
  // Beyond reach: kept for forMs only, as with no wake known.
  expect(await pings(30_000)).toBeLessThanOrEqual(3);
});

test('a new turn takes the keeping over, and a failed keeping stops it', async () => {
  const usage = { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 900, output_tokens: 1 };
  const fake = fakeMessages([
    { content: [{ type: 'text', text: 'one' }], stop_reason: 'end_turn', usage },
    { content: [{ type: 'text', text: 'two' }], stop_reason: 'end_turn', usage },
  ]);
  const provider = messagesProvider({ baseUrl: 'https://api.anthropic.com/v1', apiKey: 'sk-fake-key', model: 'claude-sonnet-5-5', fetch: fake.send, warm: { everyMs: 20, forMs: 1000 } });
  await provider([{ role: 'user', content: 'first' }], [], { keepWarm: () => {} });
  await provider([{ role: 'user', content: 'second' }], [], { keepWarm: () => {} });
  await Bun.sleep(120);
  // One keeping was sent, for the second turn; the fake had no reply for it, and nothing followed.
  const pings = fake.seen.filter(r => r.body.max_tokens === 0);
  expect(pings).toHaveLength(1);
  expect(JSON.stringify(pings[0]!.body.messages)).toContain('second');
});
