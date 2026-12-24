import { expect, test } from 'bun:test';
import { connect, cutReason, openAiProvider, ProviderError, toChatMessages, type ChatMessage } from '../../brain/provider';

function fakeFetch(status: number, body: unknown, seen: { url?: string; init?: RequestInit } = {}) {
  return (async (url: string, init?: RequestInit) => {
    seen.url = url;
    seen.init = init;
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

const cfg = { baseUrl: 'https://llm.test/v1/', apiKey: 'k', model: 'm' };

test('sends the model, messages and tools, and returns the text', async () => {
  const seen: { url?: string; init?: RequestInit } = {};
  const provider = openAiProvider({ ...cfg, fetch: fakeFetch(200, { choices: [{ message: { content: 'hello' } }] }, seen) });

  const reply = await provider(
    [{ role: 'user', content: 'hi' }],
    [{ name: 'read', description: 'd', parameters: { type: 'object' } }],
  );

  expect(reply).toEqual({ text: 'hello', toolCalls: [] });
  expect(seen.url).toBe('https://llm.test/v1/chat/completions');
  expect((seen.init!.headers as Record<string, string>).authorization).toBe('Bearer k');
  const sent = JSON.parse(seen.init!.body as string);
  expect(sent.model).toBe('m');
  expect(sent.messages).toEqual([{ role: 'user', content: 'hi' }]);
  expect(sent.tools).toEqual([{ type: 'function', function: { name: 'read', description: 'd', parameters: { type: 'object' } } }]);
});

test('adjacent user messages are joined without losing their order or boundaries', () => {
  expect(toChatMessages([
    { role: 'user', content: 'first' },
    { role: 'user', content: 'second' },
    { role: 'user', content: 'third' },
    { role: 'assistant', content: 'answer' },
  ])).toEqual([
    { role: 'user', content: 'first\n\n[next stimulus]\n\nsecond\n\n[next stimulus]\n\nthird' },
    { role: 'assistant', content: 'answer' },
  ]);
});

test('a length finish is marked and a partial tool call is not returned for execution', async () => {
  const provider = openAiProvider({
    ...cfg,
    fetch: fakeFetch(200, { choices: [{ finish_reason: 'length', message: { content: 'half', tool_calls: [{ id: 'c', function: { name: 'bash', arguments: '{"command":' } }] } }] }),
  });
  const reply = await provider([], []);
  expect(reply.cutOff).toBe(true);
  expect(reply.text).toContain('half');
  expect(reply.text).toContain('cut off by the provider: length');
  expect(reply.toolCalls).toEqual([]);
});

test('a reply a filter stopped, and a refusal, are said as what they are and not continued', async () => {
  const filtered = await openAiProvider({ ...cfg, fetch: fakeFetch(200, { choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }) })([], []);
  expect(filtered.text).toBe('[this reply was cut off by the provider: content_filter]');
  expect(filtered.cutOff).toBeUndefined();
  expect(cutReason(filtered)).toBe('content_filter');
  const refused = await openAiProvider({ ...cfg, fetch: fakeFetch(200, { choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'I cannot help with that.' } }] }) })([], []);
  expect(refused.text).toBe('I cannot help with that.');
  expect(cutReason(refused)).toBeNull();
  expect(cutReason({ text: 'half\n[this reply was cut off by the provider: length]', cutOff: true })).toBe('length');
});

test('stop and tool_calls finishes do not request a continuation', async () => {
  for (const finish_reason of ['stop', 'tool_calls']) {
    const provider = openAiProvider({ ...cfg, fetch: fakeFetch(200, { choices: [{ finish_reason, message: { content: 'done' } }] }) });
    expect((await provider([], [])).cutOff).toBeUndefined();
  }
});

test('parses tool calls and their JSON arguments', async () => {
  const provider = openAiProvider({
    ...cfg,
    fetch: fakeFetch(200, {
      choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a.ts"}' } }] } }],
    }),
  });
  expect(await provider([], [])).toEqual({ text: '', toolCalls: [{ id: 'c1', name: 'read', args: { path: 'a.ts' } }] });
});

test('arguments that are not JSON are passed on as text for the tool to refuse', async () => {
  const provider = openAiProvider({
    ...cfg,
    fetch: fakeFetch(200, { choices: [{ message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{oops' } }] } }] }),
  });
  expect((await provider([], [])).toolCalls[0]!.args).toBe('{oops');
});

test('a failed request throws with the status and the body', async () => {
  const provider = openAiProvider({ ...cfg, fetch: fakeFetch(429, { error: 'slow down' }) });
  await expect(provider([], [])).rejects.toThrow(/429.*slow down/);
});

test('a reply with no choices throws', async () => {
  const provider = openAiProvider({ ...cfg, fetch: fakeFetch(200, { choices: [] }) });
  await expect(provider([], [])).rejects.toThrow(/no message/);
});

test('every tool call leaves with an id of its own, whatever the model sent', async () => {
  const call = (id: unknown) => ({ id, type: 'function', function: { name: 'read', arguments: '{}' } });
  const provider = openAiProvider({
    ...cfg,
    fetch: fakeFetch(200, { choices: [{ message: { tool_calls: [call('a'), call('a'), call(''), call(undefined), call('a_1')] } }] }),
  });
  const ids = (await provider([], [])).toolCalls.map((c) => c.id);
  expect(ids[0]).toBe('a');
  expect(ids.every((id) => typeof id === 'string' && id !== '')).toBe(true);
  expect(new Set(ids).size).toBe(5);
});

test('a request that gets no answer in time fails saying it timed out', async () => {
  let signal: AbortSignal | undefined;
  const hung = ((_url: string, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal!.reason)));
  }) as unknown as typeof fetch;
  const started = Date.now();
  await expect(openAiProvider({ ...cfg, fetch: hung, timeoutMs: 30 })([], [])).rejects.toThrow(/timed out after 0\.03s/);
  expect(Date.now() - started).toBeLessThan(2000);
  expect(signal?.aborted).toBe(true);
});

test('a body that stops arriving also counts as timed out', async () => {
  const stalled = (async (_url: string, init?: RequestInit) => ({
    ok: true,
    status: 200,
    text: () => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))),
  })) as unknown as typeof fetch;
  await expect(openAiProvider({ ...cfg, fetch: stalled, timeoutMs: 30 })([], [])).rejects.toThrow(/timed out/);
});

test('an error that is not a timeout is passed on as it is', async () => {
  const down = (async () => { throw new Error('connection refused'); }) as unknown as typeof fetch;
  await expect(openAiProvider({ ...cfg, fetch: down })([], [])).rejects.toThrow('connection refused');
});

test('a 200 that is not JSON throws with the start of the body', async () => {
  const html = (async () => new Response('<html>Bad gateway</html>', { status: 200 })) as unknown as typeof fetch;
  await expect(openAiProvider({ ...cfg, fetch: html })([], [])).rejects.toThrow(/not JSON.*<html>Bad gateway/);
});

test('content given as parts is joined from its text parts', async () => {
  const provider = openAiProvider({
    ...cfg,
    fetch: fakeFetch(200, {
      choices: [{ message: { content: [{ type: 'text', text: 'hel' }, { type: 'image_url', image_url: { url: 'x' } }, { type: 'text', text: 'lo' }, 'junk', null] } }],
    }),
  });
  expect(await provider([], [])).toEqual({ text: 'hello', toolCalls: [] });
});

const withCalls = (tool_calls: unknown) => openAiProvider({ ...cfg, fetch: fakeFetch(200, { choices: [{ message: { content: 'x', tool_calls } }] }) })([], []);

test('malformed tool calls become calls to `unknown` carrying what was sent, never a thrown TypeError', async () => {
  const good = { id: 'ok', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } };
  const noFunction = { id: 'a', type: 'function' };
  const badName = { id: 'b', type: 'function', function: { name: 7, arguments: '{}' } };
  const reply = await withCalls([null, noFunction, badName, 'text', good]);
  expect(reply.toolCalls.map((c) => c.name)).toEqual(['unknown', 'unknown', 'unknown', 'unknown', 'read']);
  expect(reply.toolCalls.map((c) => c.args)).toEqual([null, noFunction, badName, 'text', { path: 'a' }]);
  expect(reply.toolCalls.map((c) => c.id)).toEqual(['call_0', 'a', 'b', 'call_3', 'ok']);
});

test('tool_calls that is not a list is one call to `unknown`; null means none', async () => {
  expect((await withCalls({ name: 'read' })).toolCalls).toEqual([{ id: 'call_0', name: 'unknown', args: { name: 'read' } }]);
  expect((await withCalls('read')).toolCalls).toEqual([{ id: 'call_0', name: 'unknown', args: 'read' }]);
  expect((await withCalls(null)).toolCalls).toEqual([]);
});

test('arguments already given as an object are taken as they are, and missing ones are an empty object', async () => {
  const call = (args: unknown) => ({ id: 'c', type: 'function', function: { name: 'read', arguments: args } });
  expect((await withCalls([call({ path: 'a' })])).toolCalls[0]!.args).toEqual({ path: 'a' });
  expect((await withCalls([call(undefined)])).toolCalls[0]!.args).toEqual({});
  expect((await withCalls([call('')])).toolCalls[0]!.args).toBe('');
});

const caught = async (run: Promise<unknown>): Promise<unknown> => run.then(() => null, (err: unknown) => err);

test('every way a request can fail is a ProviderError that carries the status and the body', async () => {
  const refused = await caught(openAiProvider({ ...cfg, fetch: fakeFetch(422, { error: 'no such tool' }) })([], []));
  expect(refused).toBeInstanceOf(ProviderError);
  expect(refused).toMatchObject({ status: 422, body: '{"error":"no such tool"}' });

  const down = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
  const unreachable = await caught(openAiProvider({ ...cfg, fetch: down })([], []));
  expect(unreachable).toBeInstanceOf(ProviderError);
  expect(unreachable).toMatchObject({ status: null });
  expect((unreachable as Error).message).toContain('fetch failed');

  const hung = ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))) as unknown as typeof fetch;
  const late = await caught(openAiProvider({ ...cfg, fetch: hung, timeoutMs: 20 })([], []));
  expect(late).toBeInstanceOf(ProviderError);
  expect(late).toMatchObject({ status: null });

  const html = (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch;
  expect(await caught(openAiProvider({ ...cfg, fetch: html })([], []))).toBeInstanceOf(ProviderError);
  expect(await caught(openAiProvider({ ...cfg, fetch: fakeFetch(200, { choices: [] }) })([], []))).toBeInstanceOf(ProviderError);
});

test('both adapters propagate caller cancellation to fetch', async () => {
 const { responsesProvider } = await import('../../brain/provider');
 for (const responses of [false, true]) {
  const controller = new AbortController();
  let entered!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  const send = (async (_url: unknown, init?: RequestInit) => {
   entered();
   return await new Promise<Response>((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(new Error('aborted')), {once:true});
   });
  }) as unknown as typeof fetch;
  const provider = responses
   ? responsesProvider({baseUrl:()=>cfg.baseUrl, token:async()=> 'k', model:'m', fetch:send})
   : openAiProvider({...cfg, fetch:send});
  const pending = provider([], [], {signal:controller.signal});
  await started; controller.abort();
  await expect(pending).rejects.toThrow('cancelled');
 }
});

test('Responses never posts after cancellation during token acquisition or refresh', async () => {
 const { responsesProvider } = await import('../../brain/provider');
 for (const refresh of [false,true]) {
  const controller = new AbortController(); let posts=0;
  const provider = responsesProvider({baseUrl:()=>cfg.baseUrl, model:'m',
   token:async rejected => { if (!refresh || rejected) controller.abort(); return rejected ? 'new' : 'old'; },
   fetch:(async()=> {posts++; return new Response('{}',{status:401});}) as unknown as typeof fetch});
  await expect(provider([],[],{signal:controller.signal})).rejects.toThrow();
  expect(posts).toBe(refresh ? 1 : 0);
 }
});

test('pre-aborted calls do not acquire credentials or fetch', async () => {
 const { responsesProvider } = await import('../../brain/provider');
 let calls=0; const controller=new AbortController(); controller.abort();
 const send=(async()=>{calls++;return new Response('{}');}) as unknown as typeof fetch;
 const providers=[openAiProvider({...cfg,fetch:send}), responsesProvider({baseUrl:()=>cfg.baseUrl,model:'m',token:async()=>{calls++;return 'k';},fetch:send})];
 for(const provider of providers) await expect(provider([],[],{signal:controller.signal})).rejects.toThrow();
 expect(calls).toBe(0);
});

// --- images, usage and reasoning ---

const PICTURE = { name: `${'a'.repeat(64)}.png`, mime: 'image/png', data: 'AAAA' };

test('a message without images goes on the wire as it is; one with images becomes text and image_url parts', async () => {
  const seen: { init?: RequestInit } = {};
  const provider = openAiProvider({ ...cfg, fetch: fakeFetch(200, { choices: [{ message: { content: 'ok' } }] }, seen) });
  await provider([
    { role: 'system', content: 'S' },
    { role: 'user', content: 'what is this?', images: [PICTURE, { ...PICTURE, mime: 'image/webp', data: 'BBBB' }] },
    { role: 'user', content: null, images: [PICTURE] },
  ], []);
  expect((JSON.parse(seen.init!.body as string) as { messages: unknown }).messages).toEqual([
    { role: 'system', content: 'S' },
    { role: 'user', content: [
      { type: 'text', text: 'what is this?' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      { type: 'image_url', image_url: { url: 'data:image/webp;base64,BBBB' } },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ] },
  ]);
  expect(seen.init!.body as string).not.toContain('"images"');
});

test('a tool message takes only text on this protocol: what look returned follows as a user message, after every result of that reply', () => {
  const messages: ChatMessage[] = [
    { role: 'user', content: 'compare them' },
    { role: 'assistant', content: null, tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'look', arguments: '{}' } },
      { id: 'c2', type: 'function', function: { name: 'bash', arguments: '{}' } },
    ] },
    { role: 'tool', tool_call_id: 'c1', content: 'a.png: image/png, 3 bytes', images: [PICTURE] },
    { role: 'tool', tool_call_id: 'c2', content: 'exit 0' },
    { role: 'assistant', content: 'so' },
  ];
  expect(toChatMessages(messages)).toEqual([
    messages[0], messages[1],
    { role: 'tool', tool_call_id: 'c1', content: 'a.png: image/png, 3 bytes' },
    { role: 'tool', tool_call_id: 'c2', content: 'exit 0' },
    { role: 'user', content: [
      { type: 'text', text: `[the result of look, as an image: ${PICTURE.name}]` },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ] },
    messages[4],
  ]);
  // At the very end of the list too.
  expect(toChatMessages(messages.slice(0, 4)).at(-1)).toMatchObject({ role: 'user' });
});

test('the usage the endpoint reports is returned, with the cached part of the prompt when it says', async () => {
  const answer = (usage: unknown) => openAiProvider({ ...cfg, fetch: fakeFetch(200, { choices: [{ message: { content: 'ok' } }], usage }) })([], []);
  expect(await answer({ prompt_tokens: 900, completion_tokens: 30, total_tokens: 930, prompt_tokens_details: { cached_tokens: 512 } }))
    .toEqual({ text: 'ok', toolCalls: [], usage: { input: 900, output: 30, cached: 512 } });
  expect((await answer({ prompt_tokens: 900, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 512, image_tokens: 85 } })).usage).toEqual({ input: 900, output: 30, cached: 512, images: 85 });
  expect((await answer({ prompt_tokens: 900, completion_tokens: 30 })).usage).toEqual({ input: 900, output: 30 });
  expect((await answer({ prompt_tokens: 900, completion_tokens: 30, prompt_tokens_details: null })).usage).toEqual({ input: 900, output: 30 });
  for (const odd of [undefined, null, 'x', {}, { prompt_tokens: 'many', completion_tokens: 1 }, { prompt_tokens: NaN, completion_tokens: 1 }]) {
    expect('usage' in await answer(odd)).toBe(false);
  }
});

test('reasoning the endpoint shows with the message is returned, under either of the names in use, made safe and clipped', async () => {
  const answer = (message: unknown) => openAiProvider({ ...cfg, fetch: fakeFetch(200, { choices: [{ message }] }) })([], []);
  expect((await answer({ content: 'ok', reasoning_content: 'I thought\u001b[2J about it.' })).reasoning).toBe('I thought[2J about it.');
  expect((await answer({ content: 'ok', reasoning: 'Another name.' })).reasoning).toBe('Another name.');
  expect((await answer({ content: 'ok', reasoning: 'x'.repeat(30_000) })).reasoning!.length).toBeLessThan(4100);
  for (const none of [{ content: 'ok' }, { content: 'ok', reasoning: '' }, { content: 'ok', reasoning_content: { effort: 'high' } }]) {
    expect('reasoning' in await answer(none)).toBe(false);
  }
});

// --- cancelled by the caller ---

test('a cancelled call is always a ProviderError saying so, with no status: before it began, and while it waited', async () => {
  const { responsesProvider } = await import('../../brain/provider');
  const hung = ((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))) as unknown as typeof fetch;
  const make = [
    () => openAiProvider({ ...cfg, fetch: hung }),
    () => responsesProvider({ baseUrl: () => cfg.baseUrl, token: async () => 'k', model: 'm', fetch: hung }),
  ];
  for (const provider of make) {
    const before = new AbortController();
    before.abort();
    const during = new AbortController();
    setTimeout(() => during.abort(), 20);
    for (const controller of [before, during]) {
      const err = await caught(provider()([], [], { signal: controller.signal }));
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).message).toBe('provider request cancelled');
      expect((err as ProviderError).status).toBeNull();
    }
  }
});

test('a body that stops arriving is cancelled as well, and a cancellation is not reported as a timeout', async () => {
  const stalled = (async (_url: string, init?: RequestInit) => ({
    ok: true,
    status: 200,
    text: () => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))),
  })) as unknown as typeof fetch;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  await expect(openAiProvider({ ...cfg, fetch: stalled, timeoutMs: 5000 })([], [], { signal: controller.signal })).rejects.toThrow('provider request cancelled');
});

test('a call that is not cancelled is as it was: the option changes nothing, and a timeout is still a timeout', async () => {
  const controller = new AbortController();
  const ok = openAiProvider({ ...cfg, fetch: fakeFetch(200, { choices: [{ message: { content: 'hi' } }] }) });
  expect(await ok([], [], { signal: controller.signal })).toEqual({ text: 'hi', toolCalls: [] });
  expect(await ok([], [], {})).toEqual({ text: 'hi', toolCalls: [] });
  const hung = ((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))) as unknown as typeof fetch;
  await expect(openAiProvider({ ...cfg, fetch: hung, timeoutMs: 30 })([], [], { signal: controller.signal })).rejects.toThrow(/timed out after 0\.03s/);
});

test('a request that carries images is cancelled like any other', async () => {
  const { responsesProvider } = await import('../../brain/provider');
  const picture = { name: `${'a'.repeat(64)}.png`, mime: 'image/png', data: 'AAAA' };
  const messages = [{ role: 'user' as const, content: 'look', images: [picture] }, { role: 'tool' as const, tool_call_id: 'c1', content: 'seen', images: [picture] }];
  for (const responses of [false, true]) {
    const controller = new AbortController();
    const bodies: string[] = [];
    const send = ((_url: unknown, init?: RequestInit) => {
      bodies.push(String(init!.body));
      setTimeout(() => controller.abort(), 5);
      return new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('aborted'))));
    }) as unknown as typeof fetch;
    const provider = responses ? responsesProvider({ baseUrl: () => cfg.baseUrl, token: async () => 'k', model: 'm', fetch: send }) : openAiProvider({ ...cfg, fetch: send });
    await expect(provider(messages, [], { signal: controller.signal })).rejects.toThrow('cancelled');
    // The images were on their way: it is that request which was cancelled.
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('data:image/png;base64,AAAA');
  }
});

test('Responses, refused a reasoning summary and then cancelled, does not ask again without one', async () => {
  const { responsesProvider } = await import('../../brain/provider');
  const controller = new AbortController();
  let posts = 0;
  const refusal = (): Response => new Response(JSON.stringify({ error: { message: 'reasoning.summary is not supported', param: 'reasoning.summary' } }), { status: 400 });
  const send = (async () => {
    posts += 1;
    // Cancelled while the refusal was on its way back.
    controller.abort();
    return refusal();
  }) as unknown as typeof fetch;
  const provider = responsesProvider({ baseUrl: () => cfg.baseUrl, token: async () => 'k', model: 'm', fetch: send });
  await expect(provider([], [], { signal: controller.signal })).rejects.toThrow('provider request cancelled');
  expect(posts).toBe(1);
  // Uncancelled, the same refusal is answered by asking once more without the field.
  const again = responsesProvider({ baseUrl: () => cfg.baseUrl, token: async () => 'k', model: 'm', fetch: (async () => { posts += 1; return refusal(); }) as unknown as typeof fetch });
  await expect(again([], [], { signal: new AbortController().signal })).rejects.toThrow(/answered 400/);
  expect(posts).toBe(3);
});

test('optional output bounds map to each protocol and invalid values never acquire token or send', async () => {
 const {responsesProvider}=await import('../../brain/provider');
 for(const responses of [false,true]) {
  let sends=0, tokens=0; const bodies: Record<string,unknown>[]=[];
  const send=(async (_u:unknown, init?:RequestInit)=>{
   sends++; bodies.push(JSON.parse(init!.body as string));
   return new Response('limit unsupported',{status:400});
  }) as typeof fetch;
  const p=responses?responsesProvider({baseUrl:()=>cfg.baseUrl,model:'m',token:async()=>{tokens++;return 'k';},fetch:send}):openAiProvider({...cfg,fetch:send});
  for(const limit of [0,-1,1.5,NaN,Infinity,32769]) await expect(p([],[],{maxOutputTokens:limit})).rejects.toThrow('maxOutputTokens');
  expect(sends).toBe(0); expect(tokens).toBe(0);
  await expect(p([],[],{maxOutputTokens:512})).rejects.toThrow();
  expect(sends).toBe(1); // Unsupported bound must not be dropped and retried.
  expect(bodies[0]![responses?'max_output_tokens':'max_completion_tokens']).toBe(512);
  await expect(p([],[])).rejects.toThrow();
  expect(bodies[1]).not.toHaveProperty('max_output_tokens');
  expect(bodies[1]).not.toHaveProperty('max_completion_tokens');
 }
});

test('Responses sends a stable explicit prompt cache routing key', async () => {
 const {responsesProvider}=await import('../../brain/provider');
 const bodies: Record<string, unknown>[]=[];
 const send=(async (_url: unknown, init: RequestInit) => {
   bodies.push(JSON.parse(String(init.body)));
   return new Response('refused', {status:400});
 }) as typeof fetch;
 const provider=responsesProvider({baseUrl:()=>cfg.baseUrl,model:'m',token:async()=> 'k',cacheKey:'individual-test',summaries:false,fetch:send});
 await expect(provider([{role:'system',content:'fixed'},{role:'user',content:'one'}],[])).rejects.toThrow();
 await expect(provider([{role:'system',content:'fixed'},{role:'user',content:'two'}],[])).rejects.toThrow();
 expect(bodies.map(b=>b.prompt_cache_key)).toEqual(['individual-test','individual-test']);
 expect(bodies.map(b=>(b.input as unknown[])[0])).toEqual([{role:'developer',content:'fixed'},{role:'developer',content:'fixed'}]);
});

test('plan affinity uses our session identity and retains cache key and byte-stable static fields', async () => {
 const {responsesProvider,connect}=await import('../../brain/provider');
 const bodies: Record<string,unknown>[]=[]; const headers: Headers[]=[];
 const send=(async (_url:unknown,init:RequestInit)=>{
  bodies.push(JSON.parse(String(init.body))); headers.push(new Headers(init.headers));
  return new Response('refused',{status:400});
 }) as typeof fetch;
 const p=responsesProvider({baseUrl:()=>cfg.baseUrl,model:'m',token:async()=> 'test-only',cacheKey:'our-id',sessionId:'our-id',summaries:false,fetch:send});
 const tools=[{name:'test',description:'fixed',parameters:{type:'object'}}];
 for(const text of ['one','two']) await expect(p([{role:'system',content:'fixed'},{role:'user',content:text}],tools)).rejects.toThrow();
 expect(headers.map(h=>h.get('session-id'))).toEqual(['our-id','our-id']);
 expect(headers[0]!.get('user-agent')).toContain('teneral');
 expect(headers[0]!.has('originator')).toBe(false);
 expect(bodies.map(b=>b.prompt_cache_key)).toEqual(['our-id','our-id']);
 expect(JSON.stringify(bodies[0]!.tools)).toBe(JSON.stringify(bodies[1]!.tools));
 expect((bodies[0]!.input as unknown[])[0]).toEqual((bodies[1]!.input as unknown[])[0]);
 const api=connect({TENERAL_PROVIDER:'chatgpt',TENERAL_MODEL:'m',TENERAL_API_KEY:'test-only',TENERAL_BASE_URL:cfg.baseUrl,TENERAL_ID:'our-id'},send);
 await expect(api([],[])).rejects.toThrow();
 expect(headers.at(-1)!.has('session-id')).toBe(false);
});

test('Anthropic honors bounded replies using max_tokens, and bounds an unbounded one itself', async () => {
  const seen: { url?: string; init?: RequestInit } = {};
  const provider = connect({ TENERAL_PROVIDER: 'anthropic', TENERAL_BASE_URL: 'https://api.anthropic.com/v1', TENERAL_API_KEY: 'test-only', TENERAL_MODEL: 'claude-test' },
    fakeFetch(200, { content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } }, seen));
  await provider([{ role: 'user', content: 'hi' }], [], { maxOutputTokens: 512 });
  expect(seen.url).toBe('https://api.anthropic.com/v1/messages');
  expect(JSON.parse(seen.init!.body as string).max_tokens).toBe(512);
  await provider([{ role: 'user', content: 'hi' }], []);
  expect(JSON.parse(seen.init!.body as string).max_tokens).toBe(16_000);
});
