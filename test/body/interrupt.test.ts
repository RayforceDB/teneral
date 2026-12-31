import { KIT_API, kitHash, writeInstalled } from '../../body/kits';
import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { owes } from '../../brain/memory';
import { QUIET_REPLY } from '../../brain/quiet';
import { clockMayTick, clockText } from '../../body/sensors';
import { known } from '../../brain/known';
import { standing } from '../../brain/owned';
import { appendEvent, readEvents, type JournalEvent } from '../../brain/journal';
import { deliver, ENVELOPE_VERSION } from '../../body/envelope';
import { interrupt, leaveWord, tell } from '../../keeper/owner';

// The body as the stem starts it, `bun body/main.ts`, with a stand-in for the model on a local
// port. What is typed and the interrupt go in through the real owner channel (keeper/owner.ts),
// and what happened is read from the journal: these are the paths the owner's Esc takes.

const ROOT = join(import.meta.dir, '..', '..');
// A fresh journal seeds the built-in skill (register, verify, enable) before ready.
// Each of the two skills the body comes with is registered, verified and enabled at its first start.
const READY = ['note', 'note', 'note', 'note', 'note', 'note', 'generation.ready'];

interface Asked { messages: { role: string; content: unknown }[]; aborted: boolean }
type Answer = (n: number, asked: Asked) => Response | Promise<Response>;

const reply = (message: Record<string, unknown>): Response => Response.json({ choices: [{ message }] });
const tool = (id: string, name: string, args: Record<string, unknown>) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

const says = (text: string, calls: { id: string; command: string }[] = []): Response => reply({
  content: text, tool_calls: calls.map(c => tool(c.id, 'bash', { command: c.command })),
});
/** An answer that never comes. */
const never = (): Promise<Response> => new Promise(() => {});

const ends: (() => void)[] = [];
afterEach(() => {
  for (const end of ends.splice(0)) end();
});

/** A life that has already said its first words and is at rest, unless `seed` says otherwise. */
function life(answer: Answer, seedOrLook?: ((journal: string, owner: string) => void) | boolean, lookAfterEveryTurn = false, hold = false, more: Record<string, string> = {}) {
  const seed = typeof seedOrLook === 'function' ? seedOrLook : undefined;
  if (typeof seedOrLook === 'boolean') lookAfterEveryTurn = seedOrLook;
  // Do not add an `undefined` argument before the flag: Bun's TS transform can drop the last one.
  const dir = mkdtempSync(join(tmpdir(), 'teneral-interrupt-'));
  const journal = join(dir, 'memory', 'journal.jsonl');
  const owner = join(dir, 'owner');
  const workspace = join(dir, 'workspace');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(dir, 'soul'), { recursive: true });
  writeFileSync(join(dir, 'soul', 'identity.md'), '# Test agent\n');
  // mutate requires a real commit descending from the running generation, even in this fixture.
  for (const args of [
    ['init', '-q'], ['config', 'user.name', 'test'], ['config', 'user.email', 'test@localhost'],
    ['commit', '--allow-empty', '-q', '-m', 'running generation'],
    ['commit', '--allow-empty', '-q', '-m', 'candidate'],
  ]) {
    const run = Bun.spawnSync(['git', ...args], { cwd: workspace });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  }
  const history = Bun.spawnSync(['git', 'log', '--format=%H', '--reverse'], { cwd: workspace }).stdout.toString().trim().split('\n');
  const commit = history[0]!;
  appendEvent(journal, commit, { type: 'stimulus', source: 'birth', text: 'Hello.' });
  appendEvent(journal, commit, { type: 'assistant', text: 'Hello. I am here.', toolCalls: [] });
  seed?.(journal, owner);
  const asked: Asked[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    async fetch(req) {
      const entry: Asked = { messages: ((await req.json()) as { messages: Asked['messages'] }).messages, aborted: false };
      req.signal.addEventListener('abort', () => { entry.aborted = true; });
      asked.push(entry);
      return answer(asked.length, entry);
    },
  });
  // Run from the scratch directory, by the full path: Bun reads a `.env` from where it is started, and the
  // repository's own may name another provider.
  const body = Bun.spawn([process.execPath, join(ROOT, 'body', 'main.ts')], {
    cwd: dir,
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      TENERAL_GEN: commit, TENERAL_JOURNAL: journal, TENERAL_WORKSPACE: workspace, TENERAL_SOUL: join(dir, 'soul'), TENERAL_PEERS: join(dir, 'soul', 'peers.json'),
      TENERAL_INBOX: join(dir, 'inbox'), TENERAL_OWNER: owner, TENERAL_ID: 'test', TENERAL_HEARTBEAT_MINUTES: '0',
      ...(lookAfterEveryTurn ? { TENERAL_REFLECT_AFTER_TURN: '1' } : { TENERAL_REFLECT_AFTER_TURN: '0' }),
      // A test of something else counts the requests it caused itself: only the tests of the held trouble let it think.
      ...(hold ? {} : { TENERAL_HOLD: '0' }),
      TENERAL_BASE_URL: `http://127.0.0.1:${server.port}/v1`, TENERAL_API_KEY: 'none', TENERAL_MODEL: 'none',
      // This test is about interruption, not trimming. Keep enough room after the real composed
      // prompt and tool specifications to show the interrupted exchange on the next request.
      TENERAL_CONTEXT_CHARS: '140000',
      ...more,
    },
    // Keep the foreground terminal channel available: these tests also type /quit into it.
    stdin: process.env.MICA_TEST_BACKGROUND === '1' ? 'ignore' : 'pipe', stdout: 'ignore', stderr: 'pipe',
  });
  let stderr = '';
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of body.stderr) stderr += decoder.decode(chunk, { stream: true });
  })().catch(() => {});
  // Close the input as well as killing: a foreground stdin reader may own the PTY/pipe.
  ends.push(() => { body.stdin?.end(); body.kill('SIGKILL'); void server.stop(true); });
  const events = (): JournalEvent[] => readEvents(journal);
  const types = (): string[] => events().slice(2).map((e) => e.type);
  /** Wait until `seen` holds, or fail saying what there was instead. */
  const until = async (what: string, seen: () => boolean, ms = 7_000): Promise<void> => {
    for (const began = Date.now(); Date.now() - began < ms;) {
      if (seen()) return;
      await Bun.sleep(15);
    }
    throw new Error(`never happened: ${what}\njournal: ${JSON.stringify(events().slice(-12).map(e => ({ type: e.type, source: (e as { source?: unknown }).source, text: (e as { text?: unknown }).text, kind: (e as { kind?: unknown }).kind, data: (e as { data?: unknown }).data })))}\nasked: ${asked.length}\nexit: ${body.exitCode}\nstderr: ${stderr}`);
  };
  return { dir, journal, owner, workspace, asked, body, events, types, until, lookAfterEveryTurn, stderr: () => stderr };
}

/** A journal in which one stretch is over and has no memory yet: the owner spoke long ago, so the agent is at rest. */
const anOldStretch = (journal: string): void => {
  const lines = readFileSync(journal, 'utf8').trim().split('\n').map(line => JSON.parse(line) as JournalEvent);
  const gen = lines[0]!.gen;
  const at = (ms: number): string => new Date(Date.now() - ms).toISOString();
  const more = [
    { type: 'stimulus', source: 'terminal', text: 'please set up the mail, use the work address', ts: at(30 * 3_600_000) },
    { type: 'assistant', text: 'It is set up and a test message arrived.', toolCalls: [], ts: at(30 * 3_600_000 - 1000) },
    { type: 'stimulus', source: 'terminal', text: 'thanks', ts: at(3_600_000) },
    { type: 'assistant', text: 'Any time.', toolCalls: [], ts: at(3_600_000 - 1000) },
  ].map((e, i) => ({ ...e, v: 1, id: `old-${i}`, gen }));
  writeFileSync(journal, [...lines.map(l => ({ ...l, ts: at(40 * 3_600_000) })), ...more].map(e => `${JSON.stringify(e)}\n`).join(''));
};
const MEMORY = 'Title: Setting up the mail\nOutcome: done\n\nMy owner asked me to set up the mail and said "use the work address". I did, and a test message arrived.';
const memoryAsked = (entry: Asked): boolean => String(entry.messages.at(-1)?.content ?? '').includes('It is time to form a memory');

test('a memory being formed goes on beside the turn that answers what arrived, and is journaled when that turn is over', async () => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let memoryDone = false;
  const l = life(async (_n, entry) => {
    if (memoryAsked(entry)) { await hold; memoryDone = true; return reply({ content: MEMORY }); }
    // The turn calls a tool, so it is still running when the memory comes back.
    if (entry.messages.some(m => m.role === 'tool')) { await Bun.sleep(400); return says('The file is there.'); }
    return reply({ content: '', tool_calls: [tool('b1', 'bash', { command: 'ls' })] });
  }, anOldStretch);
  ends.push(release);
  await l.until('ready', () => l.types().includes('generation.ready'));
  await l.until('the memory is asked for at rest', () => l.asked.some(memoryAsked));
  tell(l.owner, 'is the file there?');
  // The local no-op guard completes a zero-effect tool call without `tool.intent`: either a
  // real tool result or that guard's settled reply proves the answering turn began beside it.
  await l.until('the turn begins beside it', () => l.events().some(e => e.type === 'tool.intent' || e.type === 'tool.result'));
  // The memory request was not thrown away for the owner's line.
  expect(l.asked.find(memoryAsked)!.aborted).toBe(false);
  release();
  await l.until('the memory has come back', () => memoryDone);
  await l.until('the owner is answered', () => l.events().some(e => e.type === 'assistant' && e.text === 'The file is there.'));
  const titled = (e: JournalEvent): boolean => e.type === 'note' && e.kind === 'memory.episode.v1' && (e.data as { title?: unknown }).title === 'Setting up the mail';
  await l.until('the memory is journaled', () => l.events().some(titled));
  // Written after the turn's last word, never into the middle of it.
  expect(l.events().findIndex(titled)).toBeGreaterThan(l.events().findIndex(e => e.type === 'assistant' && e.text === 'The file is there.'));
  expect(l.asked.filter(memoryAsked)).toHaveLength(1);
}, 15_000);

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a clock tick with nothing to say stores only the internal no-reply marker', async () => {
  const l = life((n) => n === 1 ? says(QUIET_REPLY) : never());
  await l.until('ready', () => l.types().includes('generation.ready'));
  appendEvent(l.journal, l.events()[0]!.gen, { type: 'stimulus', source: 'clock', text: clockText(new Date()) });
  await l.until('the quiet marker', () => l.events().some(e => e.type === 'assistant' && e.text === QUIET_REPLY));
  const idle = l.events().findLast(e => e.type === 'assistant')!;
  expect(idle.toolCalls).toEqual([]);
  expect(owes(standing(l.events()))).toBe(false);
  expect(clockMayTick(l.events(), join(l.dir, 'soul'))).toBe(true);
  expect(l.asked).toHaveLength(1);
}, 10_000);

test('a terminal line read during a mutation turn is answered before generation hand-off', async () => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const l = life(async (n, asked) => {
    if (n === 1) return reply({ content: '', tool_calls: [tool('m1', 'mutate', { motive: 'test hand-off' })] });
    if (n === 2) { await hold; return says('Mutation requested.'); }
    expect(asked.messages.some(m => m.role === 'user' && typeof m.content === 'string' && m.content.endsWith('keep my late line'))).toBe(true);
    return says('Kept.');
  });
  // Never release the provider if an assertion or timeout fails.
  ends.push(release);
  await l.until('ready', () => l.types().includes('generation.ready'));
  l.body.stdin!.write('start\n');
  await l.until('mutation requested', () => l.asked.length === 2);
  l.body.stdin!.write('keep my late line\n');
  await l.until('the line is journaled', () => l.events().some(e => e.type === 'stimulus' && e.source === 'terminal' && e.text === 'keep my late line'));
  release();
  await l.until('the late-line answer', () => l.events().some(e => e.type === 'assistant' && e.text === 'Kept.'));
  const exit = await Promise.race([l.body.exited, Bun.sleep(1000).then(() => 'still running' as const)]);
  expect(exit).toBe(75);
  expect(l.events().filter(e => e.type === 'mutation.requested')).toHaveLength(1);
  expect(owes(standing(l.events()))).toBe(false);
}, 10_000);

test('a turn that stops half-way is settled at once, and the step it names wakes the agent with no tick and no reflection', async () => {
  const l = life((n) => {
    if (n === 1) return says('The first half is done; I will finish the rest.');
    // Settling: the turn's own request with one question after it.
    if (n === 2) return reply({ content: 'Next:\n- Finish the second half of the job => Run the second step and check its output' });
    if (n === 3) return reply({ content: '', tool_calls: [tool('w1', 'work', { task: 'Finish the second half of the job', status: 'done', next: 'Both halves ran and the output was checked.' })] });
    if (n === 4) return says('All of it is done now.');
    return never();
  }, undefined, true);
  await l.until('ready', () => l.types().includes('generation.ready'));
  tell(l.owner, 'do the whole job');
  await l.until('the turn is settled', () => l.events().some(e => e.type === 'note' && e.kind === 'memory.settle.v1'));
  expect(l.asked[1]!.messages.at(-1)!.content).toContain('Your turn has just ended');
  // Read from what was journaled, not from how things stand now: the heart takes the queued step up at once, and may have by the time this looks.
  const journaled = (): string[] => l.events().flatMap(e => (e.type === 'note' ? [JSON.stringify(e.data)] : []));
  await l.until('the step is queued', () => journaled().some(data => data.includes('"status":"queued"') && data.includes('Run the second step and check its output')));
  expect(journaled().some(data => data.includes('Finish the second half of the job'))).toBe(true);
  // The heart wakes it for the queued step; nothing else does.
  await l.until('the queued step is taken', () => l.events().some(e => e.type === 'assistant' && e.text === 'All of it is done now.'), 12_000);
  expect(l.events().filter(e => e.type === 'stimulus' && e.source === 'work')).toHaveLength(1);
  expect(l.events().filter(e => e.type === 'stimulus' && e.source === 'clock')).toHaveLength(0);
  expect(l.events().filter(e => e.type === 'note' && e.kind === 'memory.reflection.v1')).toHaveLength(0);
  expect(known(standing(readEvents(l.journal))).intentions).toEqual([]);
  await Bun.sleep(300);
  // A turn woken for its own work is not settled again: four requests, and then it rests.
  expect(l.asked).toHaveLength(4);
  expect(l.events().filter(e => e.type === 'note' && e.kind === 'memory.settle.v1')).toHaveLength(1);
}, 20_000);

const TROUBLE = 'TROUBLE new\nBADLY: The report comes out short.\nDIFFERENT: The report can be relied on.\nKNOWN:\n- concluded: two queries\nUNTRIED:\n- run it beside a writer\nOVER: no\nPUSH: Run it while something writes.';
/** What the owner brought and the agent looked into, long enough ago that they no longer talk about it (`TALK_MS` in heart/hold.ts). */
const broughtBefore = (journal: string): void => {
  const put = (e: Record<string, unknown>, i: number) => appendFileSync(journal, `${JSON.stringify({ v: 1, id: `before${i}`, gen: 'g', ts: new Date(Date.now() - 600_000 + i).toISOString(), ...e })}\n`);
  [{ type: 'stimulus', source: 'terminal', text: 'the report has started to lie, have a look' },
    { type: 'assistant', text: '', toolCalls: [{ id: 'b1', name: 'bash', args: { command: 'echo looked' } }] },
    { type: 'tool.intent', callId: 'b1', name: 'bash', args: { command: 'echo looked' } },
    { type: 'tool.result', callId: 'b1', ok: true, output: 'looked' },
    { type: 'assistant', text: 'It is the two queries. Done.', toolCalls: [] }].forEach(put);
};
const ofHold = (asked: Asked): boolean => String(asked.messages[0]?.content).startsWith('You are the part of an agent that does not let go');

test('a trouble the owner brought wakes the agent with its next step after the agent thought it was done', async () => {
  let turns = 0;
  const l = life((_n, asked) => {
    if (ofHold(asked)) return says(turns === 0 ? TROUBLE : 'NONE');
    turns += 1;
    return turns === 1 ? says('I ran it beside a writer.') : never();
  }, broughtBefore, false, true);
  await l.until('the step is taken', () => l.events().some(e => e.type === 'assistant' && e.text === 'I ran it beside a writer.'), 18_000);
  const woken = l.events().filter(e => e.type === 'stimulus' && e.source === 'work');
  expect(woken).toHaveLength(1);
  expect((woken[0] as { text: string }).text).toContain('Next: Run it while something writes.');
}, 30_000);

test('a thought about a held trouble is given up for the owner, who is answered at once', async () => {
  const l = life((_n, asked) => {
    if (ofHold(asked)) return never();
    return says('It is settled then.');
  }, broughtBefore, false, true);
  await l.until('the thought is asked for', () => l.asked.some(ofHold), 18_000);
  tell(l.owner, 'leave it, it is settled');
  await l.until('the owner is answered', () => l.events().some(e => e.type === 'assistant' && e.text === 'It is settled then.'));
  await l.until('the first thought is dropped', () => l.asked.find(ofHold)!.aborted);
  expect(l.events().some(e => e.type === 'stimulus' && e.source === 'work')).toBe(false);
}, 30_000);

test('a turn in which the agent recorded what it waits for is not asked again, and nothing goes to look at what waits', async () => {
  const l = life((n) => {
    if (n === 1) return reply({ content: '', tool_calls: [tool('w1', 'work', {
      goal: 'Complete repository integration',
      task: 'Finish the repository change', status: 'waiting', next: 'The existing check, which reports by itself.',
      outcome: 'The change is merged.', evidence: 'The check is running.',
    })] });
    if (n === 2) return says('Waiting for the check.');
    return never();
  }, undefined, true);
  await l.until('ready', () => l.types().includes('generation.ready'));
  tell(l.owner, 'finish the repository change');
  await l.until('the dependency answer', () => l.events().some(e => e.type === 'assistant' && e.text === 'Waiting for the check.'));
  await Bun.sleep(1500);
  expect(l.asked).toHaveLength(2);
  expect(l.events().filter(e => e.type === 'stimulus' && (e.source === 'clock' || e.source === 'work'))).toHaveLength(0);
  expect(l.events().filter(e => e.type === 'note' && (e.kind === 'memory.settle.v1' || e.kind === 'memory.reflection.v1'))).toHaveLength(0);
  const { intentions } = known(standing(readEvents(l.journal)));
  expect(intentions).toHaveLength(2);
  expect(intentions[0]!).toMatchObject({ text: 'Finish the repository change', work: { status: 'waiting' } });
  expect(intentions[1]!).toMatchObject({
    text: 'Complete repository integration', work: { status: 'waiting', after: intentions[0]!.id },
  });
}, 10_000);

test('a record nobody has to answer does not end a request of the agent\'s own; something that calls for a turn does', async () => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const l = life(async (n) => {
    if (n === 1) return says('I will look into it.');
    if (n === 2) { await hold; return reply({ content: 'Waiting:\n- [arrives] Look into the report => The numbers my owner promised to send' }); }
    if (n === 3) return says('I will look into that as well.');
    // The second settling is given up for the owner's next line.
    if (n === 4) return never();
    if (n === 5) return says('Here.');
    return never();
  }, undefined, true);
  ends.push(release);
  await l.until('ready', () => l.types().includes('generation.ready'));
  tell(l.owner, 'look into the report');
  await l.until('settling is under way', () => l.asked.length === 2);
  // A sensor's checkpoint grows the journal while the request is out. The watcher sees it within a second.
  appendEvent(l.journal, l.events()[0]!.gen, { type: 'note', kind: 'github.cursor.v1', data: { repository: 'a/b' } });
  await Bun.sleep(1400);
  expect(l.asked[1]!.aborted).toBe(false);
  release();
  await l.until('the turn is settled all the same', () => l.events().some(e => e.type === 'note' && e.kind === 'memory.settle.v1'));
  expect(known(standing(readEvents(l.journal))).intentions[0]).toMatchObject({ text: 'Look into the report', work: { status: 'waiting' } });

  tell(l.owner, 'and the other report');
  await l.until('the second settling is under way', () => l.asked.length === 4);
  tell(l.owner, 'are you there?');
  await l.until('the owner is answered first', () => l.events().some(e => e.type === 'assistant' && e.text === 'Here.'));
  expect(l.asked[3]!.aborted).toBe(true);
  expect(l.events().filter(e => e.type === 'note' && e.kind === 'memory.settle.v1')).toHaveLength(1);
}, 15_000);

test('a /heart line during a turn waits for its reply and then takes the agenda turn', async () => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const l = life(async n => {
    if (n === 1) { await hold; return says('Finished first.'); }
    if (n === 2) return says('Pulse answered.');
    return never();
  });
  ends.push(release);
  await l.until('ready', () => l.types().includes('generation.ready'));
  tell(l.owner, 'start');
  await l.until('the running request', () => l.asked.length === 1);
  tell(l.owner, '/heart');
  await Bun.sleep(80);
  expect(l.asked).toHaveLength(1);
  expect(l.asked[0]!.aborted).toBe(false);
  expect(l.events().some(e => e.type === 'stimulus' && e.text === '/heart')).toBe(false);
  release();
  await l.until('the pulse reply', () => l.events().some(e => e.type === 'assistant' && e.text === 'Pulse answered.'));
  expect(l.events().filter(e => e.type === 'stimulus' && e.source === 'clock')).toHaveLength(1);
  expect(l.asked).toHaveLength(2);
}, 10_000);

test('foreground /quit aborts the running turn and exits with its interruption journaled', async () => {
  const l = life(() => never());
  await l.until('ready', () => l.types().includes('generation.ready'));
  l.body.stdin!.write('think for a long time\n');
  await l.until('the request', () => l.asked.length === 1);
  const pressed = Date.now();
  l.body.stdin!.write('/quit\n');
  const exited = await l.body.exited;
  expect(exited).toBe(0);
  expect(Date.now() - pressed).toBeLessThan(2000);
  expect(l.types()).toContain('turn.interrupted');
  expect(l.asked[0]!.aborted).toBe(true);
  expect(owes(standing(l.events()))).toBe(false);
}, 10_000);

test('foreground /quit while bash runs reports every tool call, kills its tree and exits', async () => {
  const command = 'echo begun; sleep 303 & echo $! > quit-child.pid; wait';
  const l = life(() => says('I will wait.', [{ id: 'q1', command }, { id: 'q2', command: 'touch quit-second-ran' }]));
  await l.until('ready', () => l.types().includes('generation.ready'));
  l.body.stdin!.write('sleep\n');
  // Redirection can create an empty file before echo writes. PID 0 probes our own group.
  const file = join(l.workspace, "quit-child.pid");
  let child = 0;
  await l.until("the child PID", () => {
    if (!existsSync(file)) return false;
    const line = readFileSync(file, "utf8");
    if (!/^[1-9]\d*\n$/.test(line)) return false;
    child = Number(line);
    return Number.isSafeInteger(child) && alive(child);
  });
  const pressed = Date.now();
  l.body.stdin!.write('/quit\n');
  expect(await l.body.exited).toBe(0);
  expect(Date.now() - pressed).toBeLessThan(2000);
  expect(alive(child)).toBe(false);
  const results = l.events().flatMap(e => e.type === 'tool.result' ? [e] : []);
  expect(results).toHaveLength(2);
  expect(results[0]).toMatchObject({ callId: 'q1', ok: false });
  expect(results[0]!.output).toContain('[interrupted]');
  expect(results[1]).toMatchObject({ callId: 'q2', ok: false, output: '[not started] Your owner interrupted this turn before this tool ran.' });
  expect(l.types().at(-1)).toBe('turn.interrupted');
  expect(existsSync(join(l.workspace, 'quit-second-ran'))).toBe(false);
}, 10_000);

test('interrupted while it waits for the model: the request is dropped at the provider, the journal says so, and the body waits without asking again', async () => {
  const l = life((n) => (n === 1 ? never() : says('Stopped before I had begun. What now?')));
  await l.until('ready', () => l.types().includes('generation.ready'));
  tell(l.owner, 'think about this for a long time');
  await l.until('the request', () => l.asked.length === 1);
  interrupt(l.owner);
  await l.until('the interruption', () => l.types().includes('turn.interrupted'));
  expect(l.types()).toEqual([...READY, 'stimulus', 'note', 'turn.interrupted']);
  await l.until('the provider seeing the request dropped', () => l.asked[0]!.aborted);
  // No turn of its own after that: nothing is asked and nothing is journaled, and the process is there.
  await Bun.sleep(700);
  expect(l.asked).toHaveLength(1);
  expect(l.types()).toEqual([...READY, 'stimulus', 'note', 'turn.interrupted']);
  expect(owes(standing(l.events()))).toBe(false);
  expect(l.body.exitCode).toBeNull();
  expect(existsSync(l.owner) ? readdirSync(l.owner) : []).toEqual([]);
  // The next thing said starts a turn, and the model is shown where it was stopped.
  tell(l.owner, 'never mind, say hello');
  await l.until('the reply', () => l.types().at(-1) === 'assistant');
  expect(l.asked).toHaveLength(2);
  const shown = l.asked[1]!.messages.map((m) => String(m.content));
  expect(shown.at(-1)?.startsWith('think about this for a long time\n\n[next stimulus]\n\n[interrupted] Your owner interrupted your turn here.')).toBe(true);
  expect(shown.at(-1)?.endsWith('\n\n[next stimulus]\n\nnever mind, say hello')).toBe(true);
  expect(l.stderr()).toContain('[interrupted]');
  expect(l.stderr()).not.toContain('[turn failed]');
  expect(l.stderr()).not.toContain('[retry]');
}, 30_000);

test('interrupted while bash runs: the command, its child and its grandchild are dead, every call has its result, and the body waits', async () => {
  const command = 'echo begun; (sleep 303 & echo $! > grandchild.pid; wait) & echo $! > child.pid; echo $$ > bash.pid; wait';
  const l = life((n) => (n === 1 ? says('I will wait a while.', [{ id: 'c1', command }, { id: 'c2', command: 'touch second-ran' }]) : says('It was stopped while sleeping.')));
  await l.until('ready', () => l.types().includes('generation.ready'));
  tell(l.owner, 'sleep for five minutes');
  const pid = (name: string): number => {
    try {
      return Number(readFileSync(join(l.workspace, name), 'utf8')) || 0;
    } catch {
      return 0;
    }
  };
  await l.until('the command under way', () => pid('bash.pid') > 0 && pid('child.pid') > 0 && pid('grandchild.pid') > 0);
  const pids = [pid('bash.pid'), pid('child.pid'), pid('grandchild.pid')];
  expect(pids.map(alive)).toEqual([true, true, true]);
  const pressed = Date.now();
  interrupt(l.owner);
  await l.until('the interruption', () => l.types().includes('turn.interrupted'));
  expect(Date.now() - pressed).toBeLessThan(3000);
  await l.until('the processes gone', () => pids.every((p) => !alive(p)), 3000);
  expect(l.types()).toEqual([...READY, 'stimulus', 'note', 'note', 'assistant', 'tool.intent', 'tool.result', 'tool.result', 'turn.interrupted']);
  const results = l.events().flatMap((e) => (e.type === 'tool.result' ? [e] : []));
  expect(results[0]).toMatchObject({ callId: 'c1', ok: false });
  expect(results[0]!.output).toMatch(/^\[interrupted\] Your owner interrupted this turn while this tool was running\..*\ninterrupted by your owner; recording shell exited; descendant exit not verified\nbegun\n$/s);
  expect(results[1]).toMatchObject({ callId: 'c2', ok: false, output: '[not started] Your owner interrupted this turn before this tool ran.' });
  expect(existsSync(join(l.workspace, 'second-ran'))).toBe(false);
  await Bun.sleep(700);
  expect(l.asked).toHaveLength(1);
  expect(l.types().at(-1)).toBe('turn.interrupted');
  expect(l.body.exitCode).toBeNull();
  // And it goes on from there when spoken to: both calls are shown answered, then the interruption.
  tell(l.owner, 'what happened?');
  await l.until('the reply', () => l.types().at(-1) === 'assistant');
  expect(l.asked[1]!.messages.map((m) => m.role).slice(-4)).toEqual(['assistant', 'tool', 'tool', 'user']);
}, 30_000);

test('an interrupt while nothing is owed is dropped, also one left from before this process: neither stops the turn that comes after', async () => {
  const l = life(() => says('Hello again.'), (_journal, owner) => {
    // Left behind for a process that is gone, with a line typed after it.
    interrupt(owner);
    tell(owner, 'are you there?');
  });
  await l.until('the reply to the line that waited', () => l.types().at(-1) === 'assistant');
  expect(l.types()).toEqual([...READY, 'stimulus', 'note', 'note', 'assistant']);
  // At rest now.
  interrupt(l.owner);
  await l.until('the interrupt taken', () => readdirSync(l.owner).length === 0);
  await Bun.sleep(400);
  expect(l.types()).toEqual([...READY, 'stimulus', 'note', 'note', 'assistant']);
  tell(l.owner, 'and now?');
  await l.until('the second reply', () => l.types().length === READY.length + 8 && l.types().at(-1) === 'assistant');
  expect(l.types()).not.toContain('turn.interrupted');
  expect(l.asked).toHaveLength(2);
  expect(l.asked.some((a) => a.aborted)).toBe(false);
}, 30_000);

test('anything said to the agent while a failed turn waits gets its try at once, whoever said it: the agent has no other way to learn that a limit is over', async () => {
  const l = life((n) => (n <= 2 ? new Response('upstream is down', { status: 503 }) : says(' answered once it was spoken to')));
  await l.until('ready', () => l.types().includes('generation.ready'));
  tell(l.owner, 'hello?');
  await l.until('the failed turn is waiting', () => l.stderr().includes('[retry] 1 in a row; trying again in'));
  const failure = l.events().findLast(e => e.type === 'note' && e.kind === 'turn.failed');
  expect(failure?.type).toBe('note');
  if (failure?.type === 'note') expect(typeof (failure.data as {retryAt?: unknown}).retryAt).toBe('string');
  expect(l.asked).toHaveLength(1);
  // Somebody who is not the owner writes: the wait ends there, and the provider is asked once.
  deliver(join(l.dir, 'inbox'), {
    v: ENVELOPE_VERSION, id: 'said-1', from: 'other', to: 'test', replyTo: null,
    ts: new Date().toISOString(), hops: 0, text: 'your provider answers again',
  });
  await l.until('the try the message gets', () => l.asked.length === 2);
  // It failed too, and the wait is on again, longer: nothing asks the provider until the next thing is said.
  await l.until('the second wait', () => l.stderr().includes('[retry] 2 in a row; trying again in'));
  await Bun.sleep(500);
  expect(l.asked).toHaveLength(2);
  deliver(join(l.dir, 'inbox'), {
    v: ENVELOPE_VERSION, id: 'said-2', from: 'other', to: 'test', replyTo: null,
    ts: new Date().toISOString(), hops: 0, text: 'and now?',
  });
  await l.until('the next try', () => l.asked.length === 3);
  await l.until('the reply', () => l.types().at(-1) === 'assistant');
  expect(l.body.exitCode).toBeNull();
}, 30_000);

test('interrupted while it waits to try a failed turn again: the turn is given up, and the body neither retries nor exits', async () => {
  const l = life(() => new Response('upstream is down', { status: 503 }));
  await l.until('ready', () => l.types().includes('generation.ready'));
  tell(l.owner, 'hello?');
  await l.until('the failed turn waiting', () => l.stderr().includes('[retry] 1 in a row'));
  expect(owes(standing(l.events()))).toBe(true);
  interrupt(l.owner);
  await l.until('the interruption', () => l.types().includes('turn.interrupted'));
  // The failed turn is also set down as a trouble of the body's own working (brain/trouble.ts).
  expect(l.types()).toEqual([...READY, 'stimulus', 'note', 'note', 'note', 'turn.interrupted']);
  expect(owes(standing(l.events()))).toBe(false);
  await Bun.sleep(500);
  expect(l.asked).toHaveLength(1);
  expect(l.body.exitCode).toBeNull();
}, 30_000);

test('the owner takes back the line a failed turn is owed for while it waits to be tried again: the word is applied at once', async () => {
  const l = life(() => new Response('upstream is down', { status: 503 }));
  await l.until('ready', () => l.types().includes('generation.ready'));
  tell(l.owner, 'hello?');
  await l.until('the failed turn waiting', () => l.stderr().includes('[retry] 1 in a row'));
  const line = l.events().findLast(e => e.type === 'stimulus' && e.source === 'terminal')!;
  leaveWord(l.owner, { do: 'back', to: line.id });
  // Not when the wait is over, which is ten seconds at the least: now.
  await l.until('the word is journaled', () => l.events().some(e => e.type === 'note' && e.kind === 'memory.back.v1'), 3_000);
  expect(owes(standing(standing(l.events())))).toBe(false);
  await Bun.sleep(300);
  expect(l.asked).toHaveLength(1);
  expect(l.body.exitCode).toBeNull();
}, 30_000);

test('told to stop in the middle of a command, the body ends as one that was stopped, never as one that ended well, and the command ends with it', async () => {
  const marker = `300.${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const running = (): boolean => Bun.spawnSync(['pgrep', '-f', `sleep ${marker}`]).stdout.toString().trim() !== '';
  const l = life(() => says('', [{ id: 'b1', command: `sleep ${marker}` }]));
  try {
    await l.until('ready', () => l.types().includes('generation.ready'));
    tell(l.owner, 'run it');
    await l.until('the command runs', running);
    l.body.kill('SIGTERM');
    expect(await l.body.exited).toBe(143);
    for (let i = 0; i < 100 && running(); i++) await Bun.sleep(25);
    expect(running()).toBe(false);
    // The call is left as it was, for the next body to find unfinished: nothing here says the owner interrupted it.
    expect(l.types()).not.toContain('turn.interrupted');
    expect(owes(standing(l.events()))).toBe(true);
  } finally {
    Bun.spawnSync(['pkill', '-f', `sleep ${marker}`]);
  }
}, 30_000);

test('a command that never ends does not hold the turn once something arrives: it is let go as a job, the turn goes on, and nothing is killed', async () => {
  const marker = `300.${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const l = life(async (_n, entry) => {
    const results = entry.messages.filter(m => m.role === 'tool');
    if (results.length === 0) return reply({ content: '', tool_calls: [tool('hang', 'bash', { command: `echo begun; sleep ${marker}`, name: 'hung' })] });
    return says('It runs on; I am here.');
  });
  try {
    await l.until('ready', () => l.types().includes('generation.ready'));
    tell(l.owner, 'run it');
    await l.until('the command runs', () => Bun.spawnSync(['pgrep', '-f', `sleep ${marker}`]).stdout.toString().trim() !== '');
    tell(l.owner, 'are you there?');
    await l.until('the turn goes on', () => l.events().some(e => e.type === 'assistant' && e.text === 'It runs on; I am here.'));
    const result = l.events().find(e => e.type === 'tool.result' && e.callId === 'hang') as { output: string };
    expect(result.output).toStartWith('still running\nbegun\n');
    expect(result.output).toContain('it goes on as the job hung');
    expect(Bun.spawnSync(['pgrep', '-f', `sleep ${marker}`]).stdout.toString().trim()).not.toBe('');
    expect(l.types()).not.toContain('turn.interrupted');
  } finally {
    Bun.spawnSync(['pkill', '-f', `sleep ${marker}`]);
  }
}, 20_000);

test('what is said while a third refusal is on its way is tried itself, not answered by the record of that refusal', async () => {
  const refused = (): Response => new Response('{"error": {"code": "cyber_policy", "message": "flagged"}}', { status: 400 });
  let third: (r: Response) => void = () => {};
  const one = life((n) => (n < 3 ? refused() : n === 3 ? new Promise<Response>((done) => { third = done; }) : says('Heard the last one.')));
  const failed = () => one.events().filter((e) => e.type === 'note' && e.kind === 'turn.failed').length;
  await one.until('ready', () => one.types().includes('generation.ready'));
  for (const [i, line] of ['first', 'second'].entries()) {
    tell(one.owner, line);
    await one.until(`refused ${i + 1}`, () => failed() === i + 1);
  }
  tell(one.owner, 'third');
  await one.until('the third request', () => one.asked.length === 3);
  tell(one.owner, 'last');
  await one.until('the last line is journaled', () => one.events().some((e) => e.type === 'stimulus' && e.text === 'last'));
  third(refused());
  await one.until('an answer', () => one.events().some((e) => e.type === 'assistant' && e.text === 'Heard the last one.'));
  expect(one.events().some((e) => e.type === 'assistant' && e.text.startsWith('[not from the model]'))).toBe(false);
});

test('an owner known on a chat is told there, by the body, that the provider refuses the agent: once, and again when it answers', async () => {
  let refusing = true, hanging = false;
  const one = life((n) => (hanging ? never() : refusing ? new Response('{"error": {"code": "cyber_policy", "message": "flagged: words of the conversation"}}', { status: 400 }) : says(`Answer ${n}.`)), (journal) => {
    const dir = join(dirname(journal), '..', 'kits', 'parley');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'kit.json'), JSON.stringify({ name: 'parley', version: '1.0.0', api: KIT_API, entry: 'index.ts', description: 'A chat of the test.' }));
    writeFileSync(join(dir, 'index.ts'), `import { appendFileSync } from 'node:fs';
      export default ({ core }) => { core.chat({ title: 'Parley', kinds: { direct: 'd', mention: 'm', channel: 'c', edit: 'e' }, channels: 'rooms', service: { limit: 2000, reply: async () => '1',
        send: async (_ctx, to, text) => { appendFileSync(${JSON.stringify(join(dirname(journal), '..', 'sent'))}, JSON.stringify({ to, text }) + '\\n'); return '1'; } } }); return {}; };`);
    writeInstalled(join(dir, '..'), { parley: { source: 'test', commit: 'c', sha256: kitHash(dir) } } as never);
    appendEvent(journal, 'g', { type: 'stimulus', source: 'terminal', text: 'parley user 7 is me' });
    appendEvent(journal, 'g', { type: 'assistant', text: 'I know you there.', toolCalls: [] });
  });
  const sent = (): { to: { user: string }; text: string }[] => { try { return readFileSync(join(one.owner, '..', 'sent'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)); } catch { return []; } };
  const refused = (): number => one.events().filter((e) => (e.type === 'note' && e.kind === 'turn.failed') || (e.type === 'assistant' && e.text.startsWith('[not from the model]'))).length;
  await one.until('ready', () => one.types().includes('generation.ready'));
  for (const [i, line] of ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'].entries()) {
    // The third is put on the record, and the owner is told; the next three fail like it, and that is no news.
    if (i === 3) await one.until('told', () => sent().length === 1);
    tell(one.owner, line);
    await one.until(`refused ${i + 1}`, () => refused() === i + 1);
  }
  await Bun.sleep(300);
  expect(sent()).toHaveLength(1);
  expect(sent()[0]!.to).toEqual({ user: '7' });
  expect(sent()[0]!.text).toContain('I cannot answer now: my provider\'s safety filter refuses our conversation');
  // What the provider said may quote the conversation: it stays in the terminal.
  expect(sent()[0]!.text).not.toContain('flagged');
  // Stopped while the model says nothing: that is no answer, and the owner is not told that it answers.
  hanging = true;
  const asked = one.asked.length;
  tell(one.owner, 'seventh');
  await one.until('the request that hangs', () => one.asked.length === asked + 1);
  interrupt(one.owner);
  await one.until('stopped', () => one.types().includes('turn.interrupted'));
  await Bun.sleep(300);
  expect(sent()).toHaveLength(1);
  hanging = false; refusing = false;
  tell(one.owner, 'eighth');
  await one.until('told that it is over', () => sent().length === 2);
  expect(sent()[1]!.text).toBe('My model answers again.');
  const answers = (): number => one.events().filter((e) => e.type === 'assistant' && e.text.startsWith('Answer ')).length;
  const before = answers();
  tell(one.owner, 'ninth');
  await one.until('one more answer', () => answers() > before);
  await Bun.sleep(300);
  expect(sent()).toHaveLength(2);
}, 30_000);

test('a tick answered with nothing is not given again while nothing changes: the look ahead comes instead, and a word of the owner brings the next tick', async () => {
  const aheadAsked = (a: Asked): boolean => String(a.messages.at(-1)?.content ?? '').includes('Under Agenda put what leads to a goal first');
  const l = life((_n, a) => reply({ content: aheadAsked(a) ? 'Nothing' : QUIET_REPLY }), undefined, false, false, { TENERAL_HEARTBEAT_MINUTES: '0.01', TENERAL_REST_MINUTES: '0' });
  const ticks = (): number => l.events().filter((e) => e.type === 'stimulus' && e.source === 'clock').length;
  await l.until('the first tick', () => ticks() === 1, 15_000);
  await l.until('the look ahead in place of the ticks held back', () => l.asked.some(aheadAsked), 15_000);
  // A new agent has news of itself, so it is asked of itself as well, right after.
  await l.until('the look at itself', () => l.asked.some((a) => String(a.messages.at(-1)?.content ?? '').includes('This is about you yourself')), 15_000);
  // The silence goes on: more is held back and written down, and no tick is given.
  const held = (): number => l.events().filter((e) => e.type === 'note' && e.kind === 'clock.held.v1').length;
  await l.until('more held back', () => held() >= 4, 15_000);
  expect(ticks()).toBe(1);
  tell(l.owner, 'I am back');
  await l.until('the next tick', () => ticks() === 2, 15_000);
}, 60_000);
