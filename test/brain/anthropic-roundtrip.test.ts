import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCommunity } from '../../body/community';
import type { Tool } from '../../body/tools';
import { appendEvent } from '../../brain/journal';
import { runTurn } from '../../brain/loop';
import { journalPast } from '../../brain/past';
import { connect, type ChatMessage } from '../../brain/provider';
import { findProvider } from '../../brain/providers';
import { startFakeOpenAi } from './fakeopenai';

// Unknown ids fall back to compatible: a passing chat turn alone would not prove registration.
test('anthropic is a registered chat-completions provider with key auth', () => {
  expect(findProvider('anthropic')).toMatchObject({ id: 'anthropic', wire: 'chat', auth: 'key' });
});

test('anthropic returns a tool result to the model before showing its final text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'anthropic-turn-'));
  const fake = await startFakeOpenAi({ hostname: '127.0.0.1' });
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
    fake.replies.push({ calls: [{ name: 'echo', args }] }, { text: final });
    const endpoint = `${fake.api}/chat/completions`;
    const localFetch: typeof fetch = Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
      if ((input instanceof Request ? input.url : String(input)) !== endpoint) {
        return Promise.resolve(new Response('offline test: unexpected endpoint', { status: 400 }));
      }
      return fetch(endpoint, { ...init, redirect: 'error', proxy: '' });
    }, { preconnect: () => {} });
    const provider = connect({ TENERAL_PROVIDER: 'anthropic', TENERAL_BASE_URL: fake.api,
      TENERAL_MODEL: 'fake-model', TENERAL_API_KEY: 'sk-fake-key' }, localFetch);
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
    for (const request of fake.seen) expect(request).toMatchObject({ method: 'POST', path: '/v1/chat/completions',
      headers: { authorization: 'Bearer sk-fake-key' }, body: { model: 'fake-model' } });
    expect(fake.seen[0]!.body).toMatchObject({ tools: [{ type: 'function', function: tool.spec }] });
    const { messages } = fake.seen[1]!.body as { messages: ChatMessage[] };
    // The fake assigns call_fake_1_0 to the first response's first call.
    expect(messages.slice(-2)).toMatchObject([
      { role: 'assistant', tool_calls: [{ id: 'call_fake_1_0', type: 'function', function: { name: 'echo', arguments: JSON.stringify(args) } }] },
      { role: 'tool', tool_call_id: 'call_fake_1_0', content: 'echo:{"word":"hello"}' },
    ]);
    expect(shown).toEqual([final]);
  } finally { fake.stop(); rmSync(dir, { recursive: true, force: true }); }
});
