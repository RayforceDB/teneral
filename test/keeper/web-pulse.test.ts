import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, readEvents } from '../../brain/journal';
import { web } from '../../keeper/web/server';
import { Session, type Frame } from '../../keeper/web/state';
import { dropLock, paths, takeLock } from '../../stem/supervisor';

function profile() {
  const root = mkdtempSync(join(tmpdir(), 'teneral-web-pulse-'));
  const p = paths(root);
  takeLock(p.lock);
  appendEvent(p.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'Hello.' });
  appendEvent(p.journal, 'g1', { type: 'assistant', text: 'Hello. I am here.', toolCalls: [] });
  return { ...p, close: () => { dropLock(p.lock); rmSync(root, { recursive: true, force: true }); } };
}

test('pulse changes are independent of journal changes, and only current safe activity is sent', async () => {
  const p = profile();
  try {
    writeFileSync(p.child, JSON.stringify({ pid: process.pid }));
    const turn = appendEvent(p.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'Go on.' });
    const asked = Date.parse(turn.ts) + 1;
    let now = asked + 400;
    const s = new Session(p.root, {}, () => now);
    const frame = () => s.frame(new Map());
    const write = (at = now, tail = 'private stream content', step = 'reasoning', start = asked) => {
      writeFileSync(p.pulse, JSON.stringify({ at: new Date(at).toISOString(), asked: new Date(start).toISOString(), step, received: 123, tail }));
    };
    expect(frame()).toMatchObject({ word: 'thinking', busy: true, activity: null });
    write();
    expect(s.poll()).toBe(true);
    expect(frame().activity).toEqual({ step: 'reasoning', asked, received: 123 });
    expect(JSON.stringify(frame())).not.toContain('private stream content');
    const version = s.version;
    now += 400;
    write(now, 'different private stream content');
    expect(s.poll()).toBe(false);
    expect(s.version).toBe(version);
    now += 120_000;
    expect(s.poll()).toBe(true);
    expect(frame()).toMatchObject({ word: 'thinking', busy: true, activity: null });
    expect(s.poll()).toBe(false);

    write(now, '', 'secret-unknown-stage');
    expect(s.poll()).toBe(false);
    write();
    expect(s.poll()).toBe(true);
    writeFileSync(p.pulse, 'torn');
    expect(s.poll()).toBe(true);
    expect(frame().activity).toBeNull();
    write();
    expect(s.poll()).toBe(true);
    rmSync(p.pulse);
    expect(s.poll()).toBe(true);
    expect(frame()).toMatchObject({ word: 'thinking', busy: true, activity: null });

    // A reply invalidates a request even when its pulse file was left behind.
    write();
    const reply = appendEvent(p.journal, 'g1', { type: 'assistant', text: 'Done.', toolCalls: [] });
    write(now, '', 'writing', Date.parse(reply.ts));
    expect(s.poll()).toBe(true);
    expect(frame()).toMatchObject({ word: 'resting', busy: false, activity: null });

    // A fresh request can run in the background. Losing either process invalidates it.
    write(now, '', 'writing', Date.parse(reply.ts) + 1);
    expect(s.poll()).toBe(true);
    expect(frame()).toMatchObject({ word: 'resting', busy: false, activity: { step: 'writing' } });
    const exited = Bun.spawn([process.execPath, '--no-env-file', '-e', ''], { env: {}, stdout: 'ignore', stderr: 'ignore' });
    await exited.exited;
    writeFileSync(p.child, JSON.stringify({ pid: exited.pid }));
    expect(s.poll()).toBe(true);
    expect(frame()).toMatchObject({ word: 'starting', busy: false, activity: null });
    writeFileSync(p.child, JSON.stringify({ pid: process.pid }));
    expect(s.poll()).toBe(true);
    dropLock(p.lock);
    expect(s.poll()).toBe(true);
    expect(frame()).toMatchObject({ word: 'not running', busy: false, activity: null });
  } finally { p.close(); }
});

test('a real Responses request advances a live web SSE stream and clears it on reply', async () => {
  const p = profile();
  const tail = 'private-pulse-sentinel';
  const reply = 'The stream completed.';
  const requests: { path: string; body: unknown }[] = [];
  const ready = Promise.withResolvers<ReadableStreamDefaultController<string>>();
  const provider = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 0,
    async fetch(request) {
      requests.push({ path: new URL(request.url).pathname, body: await request.json() });
      return new Response(new ReadableStream<string>({ start: ready.resolve }), {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 0,
    fetch: async (request) => (await page).fetch(request),
  });
  const page = web({ root: p.root, host: '127.0.0.1', port: server.port!, env: {}, pollMs: 20 });
  mkdirSync(p.candidate, { recursive: true });
  const cmd = [process.execPath, '--no-env-file', join(import.meta.dir, '../../body/main.ts')];
  const body = Bun.spawn(cmd, {
    cwd: p.root,
    env: {
      PATH: process.env.PATH, HOME: p.root, XDG_CONFIG_HOME: p.root,
      TENERAL_GEN: 'g1', TENERAL_JOURNAL: p.journal, TENERAL_WORKSPACE: p.candidate,
      TENERAL_SOUL: p.soul, TENERAL_PEERS: p.peers, TENERAL_OWNER: p.owner, TENERAL_INBOX: p.inbox,
      TENERAL_ID: 'web-pulse-test', TENERAL_HEARTBEAT_MINUTES: '0', TENERAL_REST_MINUTES: '60',
      TENERAL_PULSE: p.pulse, TENERAL_PROVIDER: 'chatgpt', TENERAL_MODEL: 'local-model', TENERAL_CONTEXT_CHARS: '200000',
      TENERAL_API_KEY: 'test-key', TENERAL_BASE_URL: `http://127.0.0.1:${provider.port}/v1`,
    },
    stdin: 'ignore', stdout: 'ignore', stderr: 'pipe',
  });
  const stderr = new Response(body.stderr).text();
  writeFileSync(p.child, JSON.stringify({ pid: body.pid, gen: 'g1', cmd }));
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(8_000)]);
  try {
    const address = (await page).address;
    const first = await fetch(address, { redirect: 'manual', signal });
    const cookie = first.headers.get('set-cookie')!.split(';', 1)[0]!;
    const events = await fetch(new URL('/events', address), { headers: { cookie }, signal });
    expect(events.headers.get('content-type')).toContain('text/event-stream');
    const reader = events.body!.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    const next = async (matches: (f: Frame) => boolean): Promise<Frame> => {
      for (;;) {
        const end = pending.indexOf('\n\n');
        if (end === -1) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error('web SSE closed');
          pending += decoder.decode(chunk.value, { stream: true });
          continue;
        }
        const data = pending.slice(0, end);
        pending = pending.slice(end + 2);
        expect(data).not.toContain(tail);
        const frame = JSON.parse(data.slice('data: '.length)) as Frame;
        if (matches(frame)) return frame;
      }
    };
    expect(await next(() => true)).toMatchObject({ word: 'resting', activity: null });
    const sent = await fetch(new URL('/say', address), {
      method: 'POST', headers: { cookie, origin: new URL(address).origin, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Stream a reply.' }), signal,
    });
    expect(sent.ok).toBe(true);
    const asked = await next(f => f.activity?.step === 'asked');
    expect(asked).toMatchObject({ word: 'thinking', busy: true, activity: { received: 0 } });
    signal.throwIfAborted();
    const stream = await Promise.race([
      ready.promise,
      new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
    ]);
    const event = (type: string, fields: Record<string, unknown> = {}) => {
      const data = `data: ${JSON.stringify({ type, ...fields })}\n\n`;
      stream.enqueue(data);
      return data.length;
    };
    let received = event('response.created');
    expect((await next(f => f.activity?.step === 'receiving')).activity).toEqual({ step: 'receiving', asked: asked.activity!.asked, received });
    received += event('response.reasoning_summary_text.delta', { delta: tail });
    expect((await next(f => f.activity?.step === 'reasoning')).activity).toEqual({ step: 'reasoning', asked: asked.activity!.asked, received });
    expect(JSON.parse(readFileSync(p.pulse, 'utf8')).tail).toBe(tail);
    received += event('response.output_text.delta', { delta: tail });
    expect((await next(f => f.activity?.step === 'writing')).activity).toEqual({ step: 'writing', asked: asked.activity!.asked, received });
    received += event('response.function_call_arguments.delta', { delta: tail });
    expect((await next(f => f.activity?.step === 'calling')).activity).toEqual({ step: 'calling', asked: asked.activity!.asked, received });
    event('response.completed', { response: { output: [{ type: 'message', content: [{ type: 'output_text', text: reply }] }] } });
    stream.close();
    expect(await next(f => f.word === 'resting' && f.activity === null)).toMatchObject({ busy: false, since: null });
    expect(existsSync(p.pulse)).toBe(false);
    expect(readEvents(p.journal).findLast(e => e.type === 'assistant')).toMatchObject({ text: reply });
    expect(requests).toEqual([{ path: '/v1/responses', body: expect.objectContaining({ model: 'local-model', stream: true }) }]);
  } catch (error) {
    if (body.exitCode !== null) throw new Error(`body exited ${body.exitCode}: ${await stderr}`, { cause: error });
    throw error;
  } finally {
    abort.abort();
    body.kill();
    await body.exited;
    await server.stop(true);
    await provider.stop(true);
    (await page).stop();
    p.close();
  }
}, 12_000);
