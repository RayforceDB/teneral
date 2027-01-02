import { expect, test } from 'bun:test';
import { openCommunity } from '../../body/community';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ARG_CHARS, journaled, scriptTool } from '../../body/script';
import { TOOLS, type Tool, type ToolContext } from '../../body/tools';
import { eventChars, ruleStart, ruleStep, slimOf } from '../../brain/episodes';
import { appendEvent, readEvents, type JournalEvent } from '../../brain/journal';
import { runTurn } from '../../brain/loop';
import { buildMessages } from '../../brain/memory';
import type { ChatMessage, Provider, Reply } from '../../brain/provider';
import { journalPast } from '../../brain/past';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-script-'));
  const ctx: ToolContext = { workspace: dir, journal: join(dir, 'journal.jsonl'), past: journalPast(join(dir, 'journal.jsonl')), gen: 'g1', mutationCommit: null, community: openCommunity(null, []), toolNames: ['bash'], id: 'me', inbox: join(dir, 'inbox'), peers: join(dir, 'peers.json'), soul: dir };
  return { dir, ctx };
}

test('a failed script identifies journal receipts without repeating tool data', async () => {
  const { ctx } = setup();
  const code = 'await tools.write({path:"saved",content:"private text"}); await tools.read({path:"missing"})';
  const failure = await scriptTool(tools).run({ code }, ctx, undefined, { id: 'batch' }).catch((err: Error) => err.message);
  expect(failure).toContain('journal batch: 1 write returned; 2 read failed');
  expect(failure).not.toContain('private text');
  expect(inner(ctx.journal).filter(e => e.type === 'tool.result').map(e => [e.callId, e.ok])).toEqual([['batch/1', true], ['batch/2', false]]);
});

test('a failed script shows its reason within the first 400 characters, after many receipts, and keeps the receipts whole', async () => {
  const { dir, ctx } = setup();
  writeFileSync(join(dir, 'f'), 'x');
  const code = 'for (let i = 0; i < 30; i++) await tools.read({path:"f"}); throw new Error("REASON " + "a".repeat(185) + "🧩" + "z".repeat(3000))';
  const failure = await scriptTool(tools).run({ code }, ctx, undefined, { id: 'many' }).catch((err: Error) => err.message);
  expect(failure.slice(0, 400)).toContain('REASON');
  expect(failure.startsWith('failed; it made 30 calls\n')).toBe(true);
  const receipts = Array.from({ length: 30 }, (_, i) => `${i + 1} read returned`).join('; ');
  expect(failure).toContain(`journal many: ${receipts}`);
  expect(failure.indexOf('journal many:')).toBeLessThan(failure.indexOf('[failure continued]'));
  expect(failure.split('REASON').length).toBe(2);
  expect(failure.split('z').length - 1).toBe(3000);
  expect(failure).toContain("🧩");
  const plain = await scriptTool(tools).run({ code: `throw new Error("x".repeat(250))` }, ctx).catch((err: Error) => err.message);
  expect(plain).toContain("x".repeat(250));
  expect(plain).not.toContain("[failure continued]");
});

const spoke: string[] = [];
/** A tool that speaks to someone: no script may call it. */
const speak: Tool = { spec: { name: 'speak', description: '', parameters: {} }, async run(args) { spoke.push(JSON.stringify(args)); return 'said'; } };
const tools = [...TOOLS, speak];
const inner = (journal: string): JournalEvent[] => readEvents(journal).filter((e) => (e as { within?: unknown }).within !== undefined);

test('a script calls the tools as functions and the agent is shown only what it returns', { timeout: 30_000 }, async () => {
  const { dir, ctx } = setup();
  for (const [name, text] of [['a.txt', 'nothing here'], ['b.txt', 'the needle is in this one, among much else '.repeat(40)], ['c.txt', 'nothing here either']] as const) writeFileSync(join(dir, name), text);
  const out = await scriptTool(tools).run({ code: `
    const found = [];
    for (const path of ['a.txt', 'b.txt', 'c.txt']) if ((await tools.read({ path })).includes('needle')) found.push(path);
    return found;
  ` }, ctx, undefined, { id: 'call-7' });
  expect(out).toBe('returned; it made 3 calls\n[\n  "b.txt"\n]');
  // Each call is in the journal under the tool's own name, with what it returned, marked with the call that ran the script.
  const events = inner(ctx.journal) as (JournalEvent & { callId: string; name?: string; within: string; output?: string; ok?: boolean })[];
  expect(events.map((e) => `${e.type} ${e.callId} ${e.name ?? e.ok}`)).toEqual([
    'tool.intent call-7/1 read', 'tool.result call-7/1 true', 'tool.intent call-7/2 read', 'tool.result call-7/2 true', 'tool.intent call-7/3 read', 'tool.result call-7/3 true',
  ]);
  expect(events.every((e) => e.within === 'call-7')).toBe(true);
  expect(events[3]!.output).toContain('needle');
});

test('one expression comes to its value, what is printed is shown, and a script that throws has failed', { timeout: 30_000 }, async () => {
  const { ctx } = setup();
  const script = scriptTool(tools);
  expect(await script.run({ code: '6 * 7' }, ctx)).toBe('returned; it made 0 calls\n42');
  expect(await script.run({ code: 'console.log("on the way"); return "there";' }, ctx)).toBe('returned; it made 0 calls\nthere\n[printed]\non the way\n');
  expect(await script.run({ code: 'const nothing = 1;' }, ctx)).toBe('returned; it made 0 calls');
  // An expression with a semicolon after it is an expression still; and `tools` itself can be returned without anything waiting on it.
  expect(await script.run({ code: '6 * 7;\n' }, ctx)).toBe('returned; it made 0 calls\n42');
  expect(await script.run({ code: 'return typeof tools.read' }, ctx)).toBe('returned; it made 0 calls\nfunction');
  expect(await script.run({ code: 'return tools' }, ctx)).toBe('returned; it made 0 calls\n{}');
  // What is written without a line's end, and much of it, is whole when the script has returned.
  const much = await script.run({ code: 'process.stdout.write("A" + "x".repeat(300_000) + "ENDMARK"); return 1' }, ctx);
  expect(much.endsWith('ENDMARK')).toBe(true);
  // Anything can come down the channel: it is passed by.
  expect(await script.run({ code: 'process.send(null); process.send("x"); process.send([1]); return "still here"' }, ctx)).toBe('returned; it made 0 calls\nstill here');
  await expect(script.run({ code: 'throw new Error("it went wrong")' }, ctx)).rejects.toThrow(/failed; it made 0 calls\nError: it went wrong/);
  await expect(script.run({ code: 'this is not (' }, ctx)).rejects.toThrow(/it is not JavaScript that can be run/);
  await expect(script.run({ code: '  ' }, ctx)).rejects.toThrow('code is required');
  // A tool that fails throws in the script, which may catch it and go on.
  expect(await script.run({ code: 'try { await tools.read({ path: "no-such-file" }); return "read"; } catch (err) { return "caught: " + (err.message.length > 0); }' }, ctx)).toBe('returned; it made 1 call\ncaught: true');
  expect((inner(ctx.journal).at(-1) as { ok?: boolean }).ok).toBe(false);
});

test('a script cannot call what speaks to anyone or cannot be taken back: nothing runs and nothing is journaled', { timeout: 30_000 }, async () => {
  const { ctx } = setup();
  const script = scriptTool(tools);
  expect(script.spec.description).toContain('It can call: read, write, edit, bash, recall, open, timeline, about, events.');
  for (const name of ['speak', 'mutate', 'send', 'done', 'script']) {
    const out = await script.run({ code: `try { await tools.${name}({ text: 'hello' }); return 'called'; } catch (err) { return err.message; }` }, ctx);
    expect(out).toBe(`returned; it made 0 calls\n${name === 'script' ? 'unknown tool: script' : `${name} cannot be called from a script: call it yourself`}`);
  }
  expect(spoke).toEqual([]);
  expect(ctx.mutationCommit).toBeNull();
  expect(inner(ctx.journal)).toEqual([]);
  // None of the tools that may be scripted speaks or mutates: the list is short, and is this one.
  expect(tools.filter((t) => t.scripted).map((t) => t.spec.name)).toEqual(['read', 'write', 'edit', 'bash', 'recall', 'open', 'timeline', 'about', 'events']);
});

test('a script is stopped by its owner and at its limit of calls, with what it started', { timeout: 60_000 }, async () => {
  const { dir, ctx } = setup();
  // By its owner, while a tool it called runs: the tool is stopped too, and its result is journaled before the script's.
  const began = Date.now();
  const first = new AbortController();
  setTimeout(() => first.abort(), 1_500);
  const slow = await scriptTool(tools).run({ code: 'await tools.bash({ command: "echo $$ > pid; sleep 60" }); return "never";' }, ctx, first.signal, { id: 'slow' });
  expect(Date.now() - began).toBeLessThan(15_000);
  expect(slow).toStartWith('interrupted by your owner and killed, with everything it started; it made 1 call');
  expect(slow).toContain('journal slow: 1 bash returned');
  const last = inner(ctx.journal).at(-1) as { type: string; callId: string; output: string };
  expect(`${last.type} ${last.callId}`).toBe('tool.result slow/1');
  expect(last.output).toStartWith('interrupted by your owner; recording shell exited; descendant exit not verified');
  const pid = Number(await Bun.file(join(dir, 'pid')).text());
  await Bun.sleep(200);
  expect(() => process.kill(pid, 0)).toThrow();
  // By the owner, with no call under way.
  const owner = new AbortController();
  setTimeout(() => owner.abort(), 500);
  expect(await scriptTool(tools).run({ code: 'await new Promise(() => {});' }, ctx, owner.signal)).toStartWith('interrupted by your owner and killed');
  // A script that ends its own process has returned nothing.
  expect(await scriptTool(tools).run({ code: 'process.exit(3)' }, ctx)).toBe('ended without returning (exit 3); it made 0 calls');
  // At the limit of calls the next is refused, and the script may still return.
  writeFileSync(join(dir, 'a.txt'), 'a');
  const many = await scriptTool(tools, { calls: 2 }).run({ code: 'let n = 0; try { for (;;) { await tools.read({ path: "a.txt" }); n += 1; } } catch (err) { return n + ": " + err.message; }' }, ctx, undefined, { id: 'many' });
  expect(many).toBe('returned; it made 2 calls\n2: not run: a script may make 2 calls');
  expect(inner(ctx.journal).filter((e) => (e as { within?: string }).within === 'many').length).toBe(4);
});

test('in a turn, a script is one call of the reply: what its calls returned is in the journal and in no request', { timeout: 30_000 }, async () => {
  const { dir, ctx } = setup();
  writeFileSync(join(dir, 'long.txt'), 'SECRET-OF-THE-FILE '.repeat(200));
  const replies: Reply[] = [
    { text: '', toolCalls: [{ id: 'c1', name: 'script', args: { code: 'return (await tools.read({ path: "long.txt" })).length > 1000 ? "long" : "short";' } }] },
    { text: 'It is long.', toolCalls: [] },
  ];
  const seen: ChatMessage[][] = [];
  const provider: Provider = async (messages) => { seen.push(messages); return replies.shift()!; };
  appendEvent(ctx.journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'how long is it' });
  expect(await runTurn({ budgetChars: 200_000, journal: ctx.journal, gen: 'g1', provider, tools: [...tools, scriptTool(tools)], system: () => 'SYS', ctx })).toBe('done');
  // The notes a turn keeps of its requests are beside the point here.
  const events = readEvents(ctx.journal).filter((e) => e.type !== 'note');
  expect(events.map((e) => `${e.type}${(e as { within?: string }).within ? ' in ' + (e as { within?: string }).within : ''}`)).toEqual([
    'stimulus', 'assistant', 'tool.intent', 'tool.intent in c1', 'tool.result in c1', 'tool.result', 'assistant',
  ]);
  // The second request carries the script's answer and nothing of what the script read.
  const second = JSON.stringify(seen[1]);
  expect(second).toContain('returned; it made 1 call\\nlong');
  expect(second).not.toContain('SECRET-OF-THE-FILE');
  expect(JSON.stringify(buildMessages(events, 'SYS', 200_000))).not.toContain('SECRET-OF-THE-FILE');
  // What nobody is shown counts for nothing, and is no answer to a call of the reply: one call was owed, and one result answers it.
  const read = events[4]!;
  expect(eventChars(read)).toBe(0);
  expect(slimOf(read).type).toBe('tool.result.inner');
  const state = ruleStart();
  const pending: number[] = [];
  for (const e of events.slice(0, 6)) { ruleStep(state, slimOf(e)); pending.push(state.pending); }
  expect(pending).toEqual([0, 1, 1, 1, 1, 0]);
});

test('a script does not outlive the body that ran it', { timeout: 30_000 }, async () => {
  const { dir, ctx } = setup();
  // A body of its own, killed while its script is in the middle of its own work and of something it started.
  const body = join(dir, 'body.ts');
  writeFileSync(body, `
    import { scriptTool } from ${JSON.stringify(join(import.meta.dir, '..', '..', 'body', 'script.ts'))};
    const ctx = ${JSON.stringify(ctx)};
    void scriptTool([]).run({ code: 'await Bun.write("script.pid", String(process.pid)); Bun.spawn(["sleep", "300"]); await Bun.sleep(300000);' }, ctx);
  `);
  const p = Bun.spawn([process.execPath, body], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  const pidFile = Bun.file(join(dir, 'script.pid'));
  let pid = 0;
  const alive = (): boolean => { try { process.kill(-pid, 0); return true; } catch { return false; } };
  try {
    for (let i = 0; i < 400 && !(pid > 1); i++) { await Bun.sleep(25); pid = Number(await pidFile.text().catch(() => '')); }
    expect(pid).toBeGreaterThan(1);
    // A moment for what it starts to be started.
    await Bun.sleep(200);
    expect(alive()).toBe(true);
    p.kill('SIGKILL');
    await p.exited;
    for (let i = 0; i < 100 && alive(); i++) await Bun.sleep(25);
    // The whole group: the script and what it started.
    expect(alive()).toBe(false);
  } finally {
    p.kill('SIGKILL');
    if (pid > 1) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone, as it should be */ } }
  }
});

test('a script that hears nothing, in a loop of its own, does not outlive the body either', { timeout: 30_000 }, async () => {
  const { dir, ctx } = setup();
  const body = join(dir, 'body.ts');
  writeFileSync(body, `
    import { scriptTool } from ${JSON.stringify(join(import.meta.dir, '..', '..', 'body', 'script.ts'))};
    const ctx = ${JSON.stringify(ctx)};
    void scriptTool([]).run({ code: 'Bun.spawn(["sleep", "300"]); await Bun.write("loop.pid", String(process.pid)); for (;;) {}' }, ctx);
  `);
  const p = Bun.spawn([process.execPath, body], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  const pidFile = Bun.file(join(dir, 'loop.pid'));
  let pid = 0;
  const alive = (): boolean => { try { process.kill(-pid, 0); return true; } catch { return false; } };
  try {
    for (let i = 0; i < 400 && !(pid > 1); i++) { await Bun.sleep(25); pid = Number(await pidFile.text().catch(() => '')); }
    expect(pid).toBeGreaterThan(1);
    await Bun.sleep(200);
    expect(alive()).toBe(true);
    p.kill('SIGKILL');
    await p.exited;
    // Only what waits beside it on the body's pipe can end it: the script itself never comes back to hear its channel close.
    for (let i = 0; i < 200 && alive(); i++) await Bun.sleep(25);
    expect(alive()).toBe(false);
  } finally {
    p.kill('SIGKILL');
    if (pid > 1) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone, as it should be */ } }
  }
});

test('a scripted call is given its arguments whole, and the journal keeps the beginning of a long one with its length and hash', { timeout: 30_000 }, async () => {
  const { dir, ctx } = setup();
  await scriptTool(tools).run({ code: `await tools.write({ path: 'big.txt', content: 'A' + 'x'.repeat(50_000) + 'Z' }); await tools.write({ path: 'small.txt', content: 'short' });` }, ctx, undefined, { id: 'call-9' });
  const written = await Bun.file(join(dir, 'big.txt')).text();
  expect(written.length).toBe(50_002);
  expect(written.endsWith('Z')).toBe(true);
  const intents = inner(ctx.journal).filter((e) => e.type === 'tool.intent') as unknown as { args: { path: string; content: string } }[];
  expect(intents[0]!.args.path).toBe('big.txt');
  expect(intents[0]!.args.content.length).toBeLessThan(ARG_CHARS + 200);
  expect(intents[0]!.args.content).toContain(`[50002 characters in all, sha256 ${new Bun.CryptoHasher('sha256').update(written).digest('hex')}`);
  expect(intents[1]!.args).toEqual({ path: 'small.txt', content: 'short' });
  // Texts wherever they lie, and nothing else changed.
  expect(journaled({ n: 1, list: ['a', 'y'.repeat(ARG_CHARS + 1)], deep: { ok: true, none: null } })).toMatchObject({ n: 1, list: ['a', expect.stringContaining('characters in all')], deep: { ok: true, none: null } });
});

test('print works without shadowing a script-local print', async () => {
  const {ctx} = setup();
  const run = (code:string) => scriptTool(tools).run({code},ctx);
  expect(await run('print("count", 7)')).toContain('count 7');
  expect(await run('const print = () => "mine"; return print()')).toContain('mine');
});

test('strict open rejects clipped documents and clipped windows, not literal markers', async () => {
  const {ctx} = setup();
  const add = (output:string) => appendEvent(ctx.journal, ctx.gen, {type:'tool.result',callId:'test',ok:true,output}).id;
  const large = add('a'.repeat(3100));
  const first = add('[3 characters dropped here]');
  for(let i=0;i<8;i++) add('x'.repeat(2900));
  const run = (event:string, after='0', strict=true) => scriptTool(tools).run({code:`return tools.open(${JSON.stringify({event,after,before:'0',strict})})`},ctx);
  expect(await run(large,'0',false)).toContain('characters dropped here');
  expect(await run(first)).toContain('[3 characters dropped here]');
  await expect(run(large)).rejects.toThrow('clipped event');
  await expect(run(first,'8')).rejects.toThrow('clipped window');
  const whole = (event:string) => scriptTool(tools).run({code:`return tools.open({event:'${event}',whole:true})`},ctx);
  const payload = JSON.stringify({instructions:'é…'.repeat(6200)});
  const id = add(payload);
  const huge = add('z'.repeat(21000));
  const result = await whole(id);
  expect(result.endsWith(payload)).toBe(true);
  expect(result).not.toContain('x'.repeat(100));
  await expect(whole(huge)).rejects.toThrow('clipped event');
  await expect(whole(add("y".repeat(19999)))).rejects.toThrow("including header");
});

test('a search made by a script asks no model, and the agent\'s own asks one', { timeout: 30_000 }, async () => {
  const { ctx } = setup();
  for (let i = 0; i < 9; i++) {
    const at = '2026-11-11T08:00:00.000Z';
    const [a, b] = [appendEvent(ctx.journal, 'g1', { type: 'stimulus', source: 'terminal', text: `matter ${i}` }), appendEvent(ctx.journal, 'g1', { type: 'assistant', text: 'noted', toolCalls: [] })];
    appendEvent(ctx.journal, 'g1', { type: 'note', kind: 'memory.episode.v1', data: { from: a.id, to: b.id, start: at, end: at, title: `Heron ${i}`, text: `The heron nest ${i}.`, outcome: 'done' } });
  }
  let asked = 0;
  ctx.chooser = { provider: async () => { asked += 1; return { text: '9', toolCalls: [] } as unknown as Reply; }, note: () => {} };
  expect(await scriptTool(tools).run({ code: 'return await tools.recall({ query: "heron nest", limit: "2" })' }, ctx)).toContain('The heron nest');
  expect(asked).toBe(0);
  await TOOLS.find((t) => t.spec.name === 'recall')!.run({ query: 'heron nest', limit: '2' }, ctx);
  expect(asked).toBe(1);
});

test('declared tools and destinations are checked before the first of eleven reads', async () => {
  const { ctx, dir } = setup();
  const script = scriptTool(tools);
  writeFileSync(join(dir, 'part'), 'a');
  const code = `let text = ''; for (let i=0; i<11; i++) text += await tools.read({path:'part'});
    await tools.write({path:'joined',content:text}); return text;`;
  const needs = ['read', 'write'];
  ctx.soul = mkdtempSync(join(tmpdir(), 'script-soul-'));
  for (const invalid of [{ needs: ['speak'] }, { needs: 'read' }, { paths: 'part' }, { paths: [''] }, { paths: ['bad\0path'] }]) {
    await expect(script.run({ code, ...invalid }, ctx)).rejects.toThrow('not started:');
  }
  await expect(script.run({code, needs: [...needs, 'kit_read']}, ctx)).rejects.toThrow('not started: needs');
  await expect(script.run({code, paths: ['part', '../outside']}, ctx)).rejects.toThrow('not started: paths[1]');
  expect(inner(ctx.journal)).toHaveLength(0);
  expect(await script.run({code, needs, paths: ['part', 'joined', join(ctx.soul, 'note.md')]}, ctx)).toContain('aaaaaaaaaaa');
  await expect(script.run({code: `await tools.read({path:'../outside'})`, paths:['part']}, ctx)).rejects.toThrow('outside the workspace');
});
