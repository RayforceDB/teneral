import { expect, test } from 'bun:test';
import {
  existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { appendEvent, readEvents } from '../../brain/journal';
import { leaveApproval } from '../../keeper/owner';
import { readApproval } from '../../immune/approval';
import {
  CRASH_LIMIT, REJECTION_LIMIT, excused, init, installRoot, paths, supervise, type Options,
} from '../../stem/supervisor';
import { git, runGates, type GateResult } from '../../immune/gates';
import { commitAll, makeRepo, writeFiles } from '../helpers';

const JOURNAL_MODULE = join(import.meta.dir, '../../brain/journal.ts');

const V1 = `
import { appendEvent, readEvents } from ${JSON.stringify(JOURNAL_MODULE)};
const journal = process.env.TENERAL_JOURNAL;
const gen = process.env.TENERAL_GEN;
const before = readEvents(journal);
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
const answered = ['generation.promoted', 'generation.rolledback', 'mutation.rejected'];
if (before.some((e) => answered.includes(e.type))) process.exit(0);
appendEvent(journal, gen, { type: 'mutation.requested', commit: process.env.TEST_NEXT, motive: 'test' });
process.exit(75);
`;

const PASS: GateResult = { ok: true, gate: 'all', output: '' };

async function scenario(v2: string, gate: GateResult) {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': v2 });
  const next = commitAll(p.candidate, 'v2');
  process.env.TEST_NEXT = next;

  const outcome = await supervise({ root: dir, gates: () => gate, readyTimeoutMs: 5000, restartDelayMs: 0, log: () => {} });
  const state = JSON.parse(readFileSync(p.state, 'utf8')) as { current: string; previous: string | null };
  const types = readEvents(p.journal).map((e) => e.type);
  return { outcome, state, types, seed, next, dir };
}

test('a healthy candidate is promoted and stays', async () => {
  const r = await scenario(`${V1}\n// v2`, PASS);
  expect(r.outcome).toBe('stopped');
  expect(r.state).toEqual({ current: r.next, previous: r.seed });
  expect(r.types).toContain('generation.promoted');
  expect(r.types).not.toContain('generation.rolledback');
});

test('a candidate that dies before it is ready is rolled back', async () => {
  const r = await scenario('process.exit(1);\n', PASS);
  expect(r.outcome).toBe('stopped');
  expect(r.state).toEqual({ current: r.seed, previous: null });
  expect(r.types.indexOf('generation.promoted')).toBeGreaterThan(-1);
  expect(r.types.indexOf('generation.rolledback')).toBeGreaterThan(r.types.indexOf('generation.promoted'));
});

test('a candidate that hangs before it is ready is killed and rolled back', async () => {
  const { dir } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': 'await new Promise(() => {});\n' });
  process.env.TEST_NEXT = commitAll(p.candidate, 'hang');
  const outcome = await supervise({ root: dir, gates: () => PASS, readyTimeoutMs: 300, log: () => {} });
  expect(outcome).toBe('stopped');
  expect(readEvents(p.journal).map((e) => e.type)).toContain('generation.rolledback');
});

test('a candidate that fails the gates never runs', async () => {
  const r = await scenario('process.exit(1);\n', { ok: false, gate: 'tests', output: 'boom' });
  expect(r.outcome).toBe('stopped');
  expect(r.state).toEqual({ current: r.seed, previous: null });
  expect(r.types).toContain('mutation.rejected');
  expect(r.types).not.toContain('generation.promoted');
});

test('every event carries the generation that was running', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': `${V1}\n// v2` });
  const next = commitAll(p.candidate, 'v2');
  process.env.TEST_NEXT = next;
  await supervise({ root: dir, gates: () => PASS, readyTimeoutMs: 5000, restartDelayMs: 0, log: () => {} });
  const ready = readEvents(p.journal).filter((e) => e.type === 'generation.ready').map((e) => e.gen);
  expect(ready).toEqual([seed, next]);
});

const HEAD = `
import { appendEvent, readEvents } from ${JSON.stringify(JOURNAL_MODULE)};
const journal = process.env.TENERAL_JOURNAL;
const gen = process.env.TENERAL_GEN;
`;
/** Becomes ready, then exits with the given code, every time. */
const readyThenExit = (code: number) => `${HEAD}
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
process.exit(${code});
`;

/** Runs a seed-only repo (no previous generation) to the end. */
async function seedOnly(body: string, extra: Partial<Options> = {}) {
  const { dir, seed } = makeRepo({ 'body/main.ts': body });
  const p = paths(dir);
  const logs: string[] = [];
  const outcome = await supervise({
    root: dir, gates: () => PASS, readyTimeoutMs: 5000, restartDelayMs: 0, log: (line) => { logs.push(line); }, ...extra,
  });
  return { outcome, seed, dir, logs, events: readEvents(p.journal) };
}

test('a ready generation that crashes once is restarted, not rolled back', async () => {
  const r = await seedOnly(`${HEAD}
const before = readEvents(journal);
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
process.exit(before.some((e) => e.type === 'generation.ready') ? 0 : 1);
`);
  const types = r.events.map((e) => e.type);
  expect(r.outcome).toBe('stopped');
  expect(types.filter((t) => t === 'generation.started')).toHaveLength(2);
  expect(types).not.toContain('generation.rolledback');
});

test('a promoted generation that keeps crashing after it is ready is rolled back at the crash limit', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': readyThenExit(1) });
  const next = commitAll(p.candidate, 'v2');
  process.env.TEST_NEXT = next;

  const outcome = await supervise({ root: dir, gates: () => PASS, readyTimeoutMs: 5000, restartDelayMs: 0, log: () => {} });
  const events = readEvents(p.journal);
  expect(outcome).toBe('stopped');
  expect(events.filter((e) => e.type === 'generation.started' && e.gen === next)).toHaveLength(CRASH_LIMIT);
  const rollbacks = events.filter((e) => e.type === 'generation.rolledback');
  expect(rollbacks).toHaveLength(1);
  expect(rollbacks[0]).toMatchObject({ commit: next, to: seed, gen: seed });
  expect((rollbacks[0] as { reason: string }).reason).toContain(`crashed ${CRASH_LIMIT} times`);
  // The seed runs once before the mutation and once more after the rollback, where it exits cleanly.
  expect(events.filter((e) => e.type === 'generation.started' && e.gen === seed)).toHaveLength(2);
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: seed, previous: null });
});

test('with no previous generation, a ready one that keeps crashing halts the supervisor at the crash limit', async () => {
  const r = await seedOnly(readyThenExit(1));
  expect(r.outcome).toBe('halted');
  expect(r.events.filter((e) => e.type === 'generation.started')).toHaveLength(CRASH_LIMIT);
  expect(r.events.map((e) => e.type)).not.toContain('generation.rolledback');
});

// Exit 75 without a mutation.requested is handled as a crash (as if the code were 1).
// This body journals nothing, so it is never ready, and a generation that is not
// ready is given up on at once: with no previous generation that is a halt after
// ONE start, not CRASH_LIMIT. The crash limit only applies to ready generations.
test('exit 75 with no request from a generation that never became ready halts after one start', async () => {
  const r = await seedOnly('process.exit(75);\n');
  expect(r.outcome).toBe('halted');
  expect(r.events.map((e) => e.type)).toEqual(['generation.started']);
});

test('exit 75 with no request from a ready generation is counted as a crash and halts at the crash limit', async () => {
  const r = await seedOnly(readyThenExit(75));
  expect(r.outcome).toBe('halted');
  expect(r.events.filter((e) => e.type === 'generation.started')).toHaveLength(CRASH_LIMIT);
});

test('a promoted generation that asks to mutate before it is ready is rolled back, and its request is ignored', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': `${HEAD}
appendEvent(journal, gen, { type: 'mutation.requested', commit: process.env.TEST_V3, motive: 'not ready yet' });
process.exit(75);
` });
  const v2 = commitAll(p.candidate, 'v2');
  writeFiles(p.candidate, { 'body/main.ts': 'process.exit(0);\n' });
  const v3 = commitAll(p.candidate, 'v3');
  process.env.TEST_NEXT = v2;
  process.env.TEST_V3 = v3;

  const gated: string[] = [];
  const outcome = await supervise({
    root: dir, gates: (_dir, _from, to) => { gated.push(to); return PASS; }, readyTimeoutMs: 5000, restartDelayMs: 0, log: () => {},
  });
  const events = readEvents(p.journal);
  expect(outcome).toBe('stopped');
  expect(gated).toEqual([v2]);
  expect(events.flatMap((e) => (e.type === 'generation.promoted' ? [e.commit] : []))).toEqual([v2]);
  expect(events.filter((e) => e.type === 'generation.rolledback')).toHaveLength(1);
  expect(events.some((e) => e.gen === v3)).toBe(false);
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: seed, previous: null });
});

const QUIET = { gates: () => PASS, readyTimeoutMs: 5000, restartDelayMs: 0, log: () => {} };
const started = (events: { type: string }[]) => events.filter((e) => e.type === 'generation.started').length;

// --- state is written ahead and reconciled on start ---

test('each start forces live to the generation the state names, and cleans it', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': 'process.exit(7);\n' });
  const other = commitAll(p.candidate, 'other');
  git(p.live, 'checkout', '-q', '--detach', other);
  writeFiles(p.live, { 'body/main.ts': 'process.exit(9);\n', 'body/stray.ts': 'x\n' });

  expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  expect(git(p.live, 'rev-parse', 'HEAD')).toBe(seed);
  expect(git(p.live, 'status', '--porcelain', '--ignored')).toBe('');
});

test('a state file that does not hold a state halts the supervisor and names the file', async () => {
  for (const garbage of ['not json at all', '{"current":"not a commit","previous":null}', `{"current":"${'a'.repeat(40)}","previous":7}`]) {
    const { dir } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
    init(dir);
    const p = paths(dir);
    writeFileSync(p.state, garbage);
    const logs: string[] = [];
    expect(await supervise({ root: dir, ...QUIET, log: (line) => { logs.push(line); } })).toBe('halted');
    expect(logs.join('\n')).toContain(p.state);
    expect(readEvents(p.journal)).toEqual([]);
  }
});

test('a state naming a commit git cannot check out halts instead of throwing', async () => {
  const { dir } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  init(dir);
  const p = paths(dir);
  writeFileSync(p.state, JSON.stringify({ current: 'a'.repeat(40), previous: null }));
  const logs: string[] = [];
  expect(await supervise({ root: dir, ...QUIET, log: (line) => { logs.push(line); } })).toBe('halted');
  expect(logs.join('\n')).toContain('a'.repeat(40));
  expect(started(readEvents(p.journal))).toBe(0);
});

test('a promotion saved in the state but missing from the journal is journaled once, before the generation starts', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  init(dir);
  const p = paths(dir);
  // Ready before it goes: a generation promoted over another that ends before that is given up, however it ends.
  writeFiles(p.candidate, { 'body/main.ts': `${readyThenExit(0)}// v2\n` });
  const next = commitAll(p.candidate, 'v2');
  // What a supervisor killed right after saving the state leaves behind.
  writeFileSync(p.state, JSON.stringify({ current: next, previous: seed }));

  expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  const events = readEvents(p.journal).filter((e) => e.type !== 'generation.ready');
  expect(events.map((e) => e.type)).toEqual(['generation.promoted', 'generation.started', 'generation.started']);
  expect(events[0]).toMatchObject({ commit: next, previous: seed, gen: next });
  expect(git(p.live, 'rev-parse', 'HEAD')).toBe(next);
});

test('a rollback saved in the state but missing from the journal is journaled once', async () => {
  const r = await scenario(`${V1}\n// v2`, PASS);
  expect(r.state).toEqual({ current: r.next, previous: r.seed });
  const p = paths(r.dir);
  writeFileSync(p.state, JSON.stringify({ current: r.seed, previous: null }));

  expect(await supervise({ root: r.dir, ...QUIET })).toBe('stopped');
  expect(await supervise({ root: r.dir, ...QUIET })).toBe('stopped');
  const rollbacks = readEvents(p.journal).filter((e) => e.type === 'generation.rolledback');
  expect(rollbacks).toHaveLength(1);
  expect(rollbacks[0]).toMatchObject({ commit: r.next, to: r.seed, gen: r.seed });
  expect(git(p.live, 'rev-parse', 'HEAD')).toBe(r.seed);
});

// --- init can finish what an earlier init started ---

function expectInstalled(dir: string, seed: string) {
  const p = paths(dir);
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: seed, previous: null });
  expect(git(p.live, 'rev-parse', 'HEAD')).toBe(seed);
  expect(git(p.candidate, 'rev-parse', 'HEAD')).toBe(seed);
  expect(git(p.candidate, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('lineage/local');
}

test('init finishes after an init that only got as far as the live worktree', () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  mkdirSync(join(dir, '.teneral'));
  git(dir, 'worktree', 'add', '--detach', paths(dir).live, seed);
  expect(init(dir)).toEqual({ current: seed, previous: null });
  expectInstalled(dir, seed);
});

test('init reuses the lineage branch when it exists without its worktree', () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  git(dir, 'branch', 'lineage/local', seed);
  expect(init(dir)).toEqual({ current: seed, previous: null });
  expectInstalled(dir, seed);
});

test('init puts what a reset set aside for the new life into its workspace, replaces nothing there, and clears the place it waited in', () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  const kept = join(dir, '.teneral', 'kept');
  mkdirSync(kept, { recursive: true });
  writeFileSync(join(kept, 'zulip.json'), '{"api_key":"kept"}\n');
  writeFileSync(join(kept, 'board-token'), 'kept token\n');
  expect(init(dir)).toEqual({ current: seed, previous: null });
  expectInstalled(dir, seed);
  const home = join(paths(dir).candidate, '.teneral');
  expect(readFileSync(join(home, 'zulip.json'), 'utf8')).toBe('{"api_key":"kept"}\n');
  expect(readFileSync(join(home, 'board-token'), 'utf8')).toBe('kept token\n');
  expect(statSync(join(home, 'zulip.json')).mode & 0o777).toBe(0o600);
  expect(existsSync(kept)).toBe(false);
  // A second reset's leavings never replace what the new life has since been given.
  mkdirSync(kept);
  writeFileSync(join(kept, 'zulip.json'), '{"api_key":"older"}\n');
  init(dir);
  expect(readFileSync(join(home, 'zulip.json'), 'utf8')).toBe('{"api_key":"kept"}\n');
  expect(existsSync(kept)).toBe(false);
});

test('init puts back a worktree that was deleted after a complete init', () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  init(dir);
  rmSync(paths(dir).live, { recursive: true });
  rmSync(paths(dir).candidate, { recursive: true });
  expect(init(dir)).toEqual({ current: seed, previous: null });
  expectInstalled(dir, seed);
});

test('a prune run where the individual\'s worktrees cannot be seen, as on the host of a container, does not forget them: they are locked', () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  init(dir);
  const p = paths(dir);
  const listed = git(dir, 'worktree', 'list', '--porcelain');
  expect(listed.match(/^locked /gm)).toHaveLength(2);
  // From the host the paths are not there. Stood in for by moving both aside while the prune runs.
  const aside = `${dir}-aside`;
  mkdirSync(aside);
  renameSync(p.live, join(aside, 'live'));
  renameSync(p.candidate, join(aside, 'candidate'));
  git(dir, 'worktree', 'prune');
  renameSync(join(aside, 'live'), p.live);
  renameSync(join(aside, 'candidate'), p.candidate);
  expect(git(p.live, 'rev-parse', 'HEAD')).toBe(seed);
  expect(git(p.candidate, 'status', '--porcelain')).toBe('');
  // And starting again finds nothing to mend, and leaves them locked.
  expect(init(dir)).toEqual({ current: seed, previous: null });
  expect(git(dir, 'worktree', 'list', '--porcelain').match(/^locked /gm)).toHaveLength(2);
});

// --- signals, stopping and the lock ---

/**
 * Gates that behave as the real ones do when the supervisor is told to stop while they run: the
 * signal arrives, the supervisor aborts the run, and the run ends without a verdict.
 * supervise has its handler installed while this runs, so the signal does not end the test run.
 */
const interruptedBy = (signal: 'SIGTERM' | 'SIGHUP') => async (_dir: string, _from: string, _to: string, stop?: AbortSignal): Promise<GateResult> => {
  process.kill(process.pid, signal);
  await new Promise<void>((resolve) => { stop!.addEventListener('abort', () => resolve(), { once: true }); });
  return { ok: false, gate: 'interrupted', output: 'stopped' };
};

test('a stop signal that arrives while the gates run stops the supervisor before anything else starts', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': `${V1}\n// v2` });
  const next = commitAll(p.candidate, 'v2');
  process.env.TEST_NEXT = next;

  const outcome = await supervise({
    root: dir, ...QUIET,
    gates: interruptedBy('SIGTERM'),
  });
  const events = readEvents(p.journal);
  expect(outcome).toBe('stopped');
  expect(started(events)).toBe(1);
  expect(events.map((e) => e.type)).not.toContain('generation.promoted');
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: seed, previous: null });
});

test('a generation that ignores SIGTERM and never becomes ready is still killed', async () => {
  const r = await seedOnly("process.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n", { readyTimeoutMs: 400, killGraceMs: 100 });
  expect(r.outcome).toBe('halted');
  expect(started(r.events)).toBe(1);
});

const WAITS_FOR_STIMULUS = `${HEAD}
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
setInterval(() => { if (readEvents(journal).some((e) => e.type === 'stimulus')) process.exit(0); }, 20);
`;

test('a second supervisor on the same install does not start while the first runs', async () => {
  const { dir } = makeRepo({ 'body/main.ts': WAITS_FOR_STIMULUS });
  const p = paths(dir);
  const lock = join(dir, '.teneral', 'lock');
  const first = supervise({ root: dir, ...QUIET });
  for (let i = 0; i < 400 && !readEvents(p.journal).some((e) => e.type === 'generation.ready'); i++) await Bun.sleep(10);
  expect(existsSync(lock)).toBe(true);

  const logs: string[] = [];
  expect(await supervise({ root: dir, ...QUIET, log: (line) => { logs.push(line); } })).toBe('halted');
  expect(logs.join('\n')).toContain('another supervisor');
  expect(started(readEvents(p.journal))).toBe(1);
  // The refused supervisor must not have taken the first one's lock away with it.
  expect(existsSync(lock)).toBe(true);

  appendEvent(p.journal, 'test', { type: 'stimulus', source: 'test', text: 'stop' });
  expect(await first).toBe('stopped');
  expect(existsSync(lock)).toBe(false);
});

test('a lock left by a supervisor that is no longer alive is taken over', async () => {
  const { dir } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  const lock = join(dir, '.teneral', 'lock');
  mkdirSync(join(dir, '.teneral'));
  const dead = Bun.spawnSync(['true']).pid;
  writeFileSync(lock, `${dead}\n`);

  expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  expect(started(readEvents(paths(dir).journal))).toBe(1);
  expect(existsSync(lock)).toBe(false);
});

// --- restart pacing ---

test('a generation that replies and then crashes every time is given up on when its restart budget is spent', async () => {
  const r = await seedOnly(`${HEAD}
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
appendEvent(journal, gen, { type: 'assistant', text: 'hello', toolCalls: [] });
process.exit(1);
`, { restartBudget: 4 });
  expect(r.outcome).toBe('halted');
  // The first start plus four restarts.
  expect(started(r.events)).toBe(5);
});

test('restarts wait longer each time', async () => {
  const t = Date.now();
  const r = await seedOnly(readyThenExit(1), { restartDelayMs: 60 });
  expect(r.outcome).toBe('halted');
  // CRASH_LIMIT starts means two restarts: 60 ms after the first crash, 120 ms after the second.
  expect(started(r.events)).toBe(CRASH_LIMIT);
  expect(Date.now() - t).toBeGreaterThanOrEqual(180);
});

// --- rejected mutations ---

test('a generation that keeps asking for the same rejected commit is paced, then halted, never rolled back, reply or not', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  // v2 becomes ready, speaks, and asks for v3 on every start, whatever the stem answered. The reply is
  // there because a real mutation request always sits inside one, so a reply must not reset the count.
  writeFiles(p.candidate, { 'body/main.ts': `${HEAD}
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
appendEvent(journal, gen, { type: 'assistant', text: 'mutating', toolCalls: [] });
appendEvent(journal, gen, { type: 'mutation.requested', commit: process.env.TEST_V3, motive: 'again' });
process.exit(75);
` });
  const v2 = commitAll(p.candidate, 'v2');
  writeFiles(p.candidate, { 'body/main.ts': 'process.exit(0);\n' });
  const v3 = commitAll(p.candidate, 'v3');
  process.env.TEST_NEXT = v2;
  process.env.TEST_V3 = v3;

  const logs: string[] = [];
  const t = Date.now();
  const outcome = await supervise({
    root: dir, ...QUIET, restartDelayMs: 40, log: (line) => { logs.push(line); },
    gates: (_dir, _from, to) => (to === v2 ? PASS : { ok: false, gate: 'tests-body', output: 'boom' }),
  });
  const events = readEvents(p.journal);
  expect(outcome).toBe('halted');
  expect(logs.join('\n')).toContain('the same commit keeps being requested and rejected');
  // Every rejection is journaled, the one that reaches the limit included.
  expect(events.filter((e) => e.type === 'mutation.rejected')).toHaveLength(REJECTION_LIMIT);
  expect(events.filter((e) => e.type === 'generation.started' && e.gen === v2)).toHaveLength(REJECTION_LIMIT);
  expect(events.map((e) => e.type)).not.toContain('generation.rolledback');
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: v2, previous: seed });
  // Waits of 40 and 80 ms follow the first two rejections; the third ends it.
  expect(REJECTION_LIMIT).toBe(3);
  expect(Date.now() - t).toBeGreaterThanOrEqual(120);
});

/** Asks for a mutation that will be rejected, `rounds` times, then stops by itself. `commit` is an expression over `rejected`, the count so far. */
const asksFor = (commit: string, rounds: number) => `${HEAD}
const rejected = readEvents(journal).filter((e) => e.type === 'mutation.rejected').length;
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
if (rejected >= ${rounds}) process.exit(0);
appendEvent(journal, gen, { type: 'mutation.requested', commit: ${commit}, motive: 'attempt ' + rejected });
process.exit(75);
`;
const REJECT = { gates: () => ({ ok: false, gate: 'tests-body', output: 'boom' }), restartBudget: 2, restartDelayMs: 30 };

test('a generation whose every rejected mutation names a new commit is iterating, and is never halted or slowed for it', async () => {
  const rounds = 6;
  expect(rounds).toBeGreaterThan(REJECTION_LIMIT);
  expect(rounds).toBeGreaterThan(REJECT.restartBudget);
  const r = await seedOnly(asksFor("rejected.toString(16).padStart(40, 'c')", rounds), REJECT);
  expect(r.outcome).toBe('stopped');
  expect(r.events.filter((e) => e.type === 'mutation.rejected')).toHaveLength(rounds);
  expect(started(r.events)).toBe(rounds + 1);
  // Each wait is one unit: the count starts again with every new commit.
  const waits = r.logs.filter((line) => line.includes('rejected at gate'));
  expect(waits).toHaveLength(rounds);
  for (const line of waits) expect(line).toContain('restarting in 30 ms');
});

test('alternating between two rejected commits is never halted', async () => {
  const rounds = 8;
  const r = await seedOnly(asksFor("(rejected % 2 === 0 ? 'a' : 'b').repeat(40)", rounds), REJECT);
  expect(r.outcome).toBe('stopped');
  expect(r.events.flatMap((e) => (e.type === 'mutation.rejected' ? [e.commit[0]] : []))).toEqual(['a', 'b', 'a', 'b', 'a', 'b', 'a', 'b']);
  for (const line of r.logs.filter((l) => l.includes('rejected at gate'))) expect(line).toContain('restarting in 30 ms');
});

test('asking again and again for the commit already running is limited the same way', async () => {
  const gated: string[] = [];
  const r = await seedOnly(`${HEAD}
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
appendEvent(journal, gen, { type: 'mutation.requested', commit: gen, motive: 'nothing changed' });
process.exit(75);
`, { gates: (_dir, _from, to) => { gated.push(to); return PASS; } });
  expect(r.outcome).toBe('halted');
  expect(gated).toEqual([]);
  expect(r.logs.join('\n')).toContain('the same commit keeps being requested and rejected');
  expect(r.events.flatMap((e) => (e.type === 'mutation.rejected' ? [e.gate] : []))).toEqual(Array(REJECTION_LIMIT).fill('same'));
  expect(started(r.events)).toBe(REJECTION_LIMIT);
});

test('a mutation to the commit that is already running is refused without running the gates', async () => {
  const gated: string[] = [];
  const r = await seedOnly(`${HEAD}
const before = readEvents(journal);
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
if (before.some((e) => e.type === 'mutation.rejected')) process.exit(0);
appendEvent(journal, gen, { type: 'mutation.requested', commit: gen, motive: 'nothing changed' });
process.exit(75);
`, { gates: (_dir, _from, to) => { gated.push(to); return PASS; } });
  expect(r.outcome).toBe('stopped');
  expect(gated).toEqual([]);
  const rejected = r.events.filter((e) => e.type === 'mutation.rejected');
  expect(rejected).toHaveLength(1);
  expect(rejected[0]).toMatchObject({ commit: r.seed, gate: 'same' });
  expect(r.events.map((e) => e.type)).not.toContain('generation.promoted');
  expect(JSON.parse(readFileSync(paths(r.dir).state, 'utf8'))).toEqual({ current: r.seed, previous: null });
});

// --- what an earlier supervisor left behind ---

test('a body left running by a supervisor that died is stopped before a new one starts', async () => {
  // The new body exits 0 only if the old one is gone by the time it starts.
  const { dir } = makeRepo({ 'body/main.ts': `
try { process.kill(Number(process.env.TEST_ORPHAN), 0); process.exit(9); } catch { process.exit(0); }
` });
  const state = init(dir);
  const p = paths(dir);
  const cmd = ['sleep', '300'];
  const orphan = Bun.spawn(cmd, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  const logs: string[] = [];
  try {
    writeFileSync(p.child, JSON.stringify({ pid: orphan.pid, gen: state.current, cmd }));
    process.env.TEST_ORPHAN = String(orphan.pid);
    expect(await supervise({ root: dir, ...QUIET, killGraceMs: 200, log: (line) => { logs.push(line); } })).toBe('stopped');
    expect(logs.join('\n')).toContain(String(orphan.pid));
    expect(orphan.killed || orphan.exitCode !== null || orphan.signalCode !== null).toBe(true);
    expect(existsSync(p.child)).toBe(false);
  } finally {
    orphan.kill('SIGKILL');
  }
});

test('the body of a crashed supervisor is stopped before a replacement takes over', async () => {
  const { dir } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  const state = init(dir);
  const p = paths(dir);
  const cmd = ['bun', 'body/main.ts'];
  const orphan = Bun.spawn([process.execPath, process.execPath, 'body/main.ts'], {
    cwd: p.live, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
    env: { ...process.env, TEST_ORPHAN_BODY: '1' },
  });
  // Wait for exec so the identity check sees the same argv a normal body start records.
  for (let i = 0; i < 100; i++) {
    try {
      const argv = readFileSync(`/proc/${orphan.pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      if (argv[1] === 'body/main.ts') break;
    } catch { /* it has not execed yet */ }
    await Bun.sleep(5);
  }
  try {
    // A killed writer can leave a valid pid/generation line without its trailing command list.
    // When /proc cannot identify it, a live recorded pid is kept and the supervisor refuses to
    // start another writer beside it. On Linux, an identified former body is stopped normally.
    const result = await supervise({ root: dir, ...QUIET, killGraceMs: 200 });
    expect(result).toBe('stopped');
    expect(orphan.killed || orphan.exitCode !== null || orphan.signalCode !== null).toBe(true);
    expect(existsSync(p.child)).toBe(false);
  } finally {
    orphan.kill('SIGKILL');
  }
});

test('a recorded child whose pid now belongs to some other program is left alone', async () => {
  const { dir } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  const state = init(dir);
  const p = paths(dir);
  const other = Bun.spawn(['sleep', '300'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  try {
    writeFileSync(p.child, JSON.stringify({ pid: other.pid, gen: state.current, cmd: ['bun', 'body/main.ts'] }));
    expect(await supervise({ root: dir, ...QUIET, killGraceMs: 200 })).toBe('stopped');
    expect(() => process.kill(other.pid, 0)).not.toThrow();
    expect(other.exitCode).toBeNull();
    expect(existsSync(p.child)).toBe(false);
  } finally {
    other.kill('SIGKILL');
  }
});

test('the record of the running child exists while it runs and is gone when it has exited', async () => {
  const { dir } = makeRepo({ 'body/main.ts': WAITS_FOR_STIMULUS });
  const p = paths(dir);
  const first = supervise({ root: dir, ...QUIET });
  for (let i = 0; i < 400 && !readEvents(p.journal).some((e) => e.type === 'generation.ready'); i++) await Bun.sleep(10);
  const record = JSON.parse(readFileSync(p.child, 'utf8')) as { pid: number; gen: string; cmd: string[] };
  expect(() => process.kill(record.pid, 0)).not.toThrow();
  expect(record.cmd).toEqual(['bun', 'body/main.ts']);
  // The check that guards against pid reuse must recognise a real body.
  if (existsSync(`/proc/${record.pid}/cmdline`)) {
    expect(readFileSync(`/proc/${record.pid}/cmdline`, 'utf8').split('\0').filter(Boolean)).toEqual(record.cmd);
  }
  appendEvent(p.journal, 'test', { type: 'stimulus', source: 'test', text: 'stop' });
  expect(await first).toBe('stopped');
  expect(existsSync(p.child)).toBe(false);
});

test('gate checkouts left by a gate run that was killed are removed before anything starts', async () => {
  // The body exits 0 only if no gate checkout is left next to its own worktree.
  const { dir, seed } = makeRepo({ 'body/main.ts': `
import { readdirSync } from 'node:fs';
process.exit(readdirSync('..').some((name) => name.startsWith('gate-')) ? 9 : 0);
` });
  init(dir);
  git(dir, 'worktree', 'add', '--detach', join(dir, '.teneral', 'gate-0123456789ab'), seed);
  mkdirSync(join(dir, '.teneral', 'gate-not-even-a-worktree'));

  expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  const worktrees = git(dir, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree '));
  expect(worktrees).toHaveLength(3);
});

// --- living in the background ---

test('SIGHUP, which a closing terminal sends, stops a running generation like SIGTERM does', async () => {
  const { dir } = makeRepo({ 'body/main.ts': `${HEAD}
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
setInterval(() => {}, 1000);
` });
  const p = paths(dir);
  const running = supervise({ root: dir, ...QUIET });
  for (let i = 0; i < 400 && !readEvents(p.journal).some((e) => e.type === 'generation.ready'); i++) await Bun.sleep(10);
  const { pid } = JSON.parse(readFileSync(p.child, 'utf8')) as { pid: number };
  // supervise has its handler installed while it runs, so the signal does not end the test run.
  process.kill(process.pid, 'SIGHUP');
  expect(await running).toBe('stopped');
  expect(() => process.kill(pid, 0)).toThrow();
  expect(started(readEvents(p.journal))).toBe(1);
  expect(existsSync(p.lock)).toBe(false);
});

test('SIGHUP that arrives while the gates run stops the supervisor before anything else starts', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': `${V1}\n// v2` });
  process.env.TEST_NEXT = commitAll(p.candidate, 'v2');
  const outcome = await supervise({ root: dir, ...QUIET, gates: interruptedBy('SIGHUP') });
  expect(outcome).toBe('stopped');
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: seed, previous: null });
});

test('the body is told where its owner leaves lines, beside the stem\'s other files', async () => {
  const { dir } = makeRepo({ 'body/main.ts': `${HEAD}
appendEvent(journal, gen, { type: 'stimulus', source: 'test', text: String(process.env.TENERAL_OWNER) });
process.exit(0);
` });
  const p = paths(dir);
  expect(p.owner).toBe(join(dir, '.teneral', 'owner'));
  expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  expect(readEvents(p.journal).find((e) => e.type === 'stimulus')).toMatchObject({ text: p.owner });
});

test('the body is told which provider is configured and where sign-ins are kept, and gets no token of the stem\'s making', async () => {
  const { dir } = makeRepo({ 'body/main.ts': `${HEAD}
const names = Object.keys(process.env).filter((name) => name.startsWith('TENERAL_')).sort().join(' ');
appendEvent(journal, gen, { type: 'stimulus', source: 'test', text: [process.env.TENERAL_PROVIDER, process.env.TENERAL_AUTH, names, process.env.TENERAL_RAYBOARD_OWNER_ID].join('|') });
process.exit(0);
` });
  const p = paths(dir);
  expect(p.auth).toBe(join(dir, '.teneral', 'auth'));
  const before = process.env.TENERAL_PROVIDER;
  const ownerBefore = process.env.TENERAL_RAYBOARD_OWNER_ID;
  process.env.TENERAL_PROVIDER = 'chatgpt';
  process.env.TENERAL_RAYBOARD_OWNER_ID = 'u_configured_owner';
  try {
    expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  } finally {
    if (before === undefined) delete process.env.TENERAL_PROVIDER; else process.env.TENERAL_PROVIDER = before;
    if (ownerBefore === undefined) delete process.env.TENERAL_RAYBOARD_OWNER_ID; else process.env.TENERAL_RAYBOARD_OWNER_ID = ownerBefore;
  }
  const [provider, auth, names, rayboardOwner] = (readEvents(p.journal).find((e) => e.type === 'stimulus') as { text: string }).text.split('|');
  expect(rayboardOwner).toBe('u_configured_owner');
  expect(provider).toBe('chatgpt');
  expect(auth).toBe(p.auth);
  // The whole list of what the stem itself sets: one place, bodyEnv, decides it. The names left out are the owner's
  // settings: where these tests are run in an install, Bun reads them from its .env and the body inherits them. The last names the database's library for these tests themselves (test/brain/rayforce.ts).
  const owners = ['TENERAL_API_KEY', 'TENERAL_BASE_URL', 'TENERAL_MODEL', 'TENERAL_HEARTBEAT_MINUTES', 'TENERAL_CONTEXT_CHARS', 'TENERAL_TAIL_CHARS', 'TENERAL_UPSTREAM', 'TENERAL_SPECIES', 'TENERAL_PUBLISH', 'TENERAL_CHECK_MINUTES', 'TENERAL_SMOKE_SECONDS', 'TENERAL_ZULIP_OWNER_ID', 'TENERAL_MAIL_CONFIG_FILE', 'TENERAL_LEGACY_WORK_FILE', 'TENERAL_RAYBOARD_URL', 'TENERAL_RAYBOARD_TOKEN_FILE', 'TENERAL_RAYBOARD_CA_FILE', 'TENERAL_RAYBOARD_OWNER_ID', 'TENERAL_ZULIP_CREDENTIALS_FILE', 'TENERAL_TEST_RAYFORCE'];
  expect(names!.split(' ').filter((name) => !owners.includes(name))).toEqual([
    'TENERAL_AUTH', 'TENERAL_GEN', 'TENERAL_ID', 'TENERAL_INBOX', 'TENERAL_JOURNAL', 'TENERAL_OWNER', 'TENERAL_PEERS', 'TENERAL_PROVIDER', 'TENERAL_PULSE',
    'TENERAL_SOUL', 'TENERAL_WORKSPACE',
  ]);
});

test('init tells git never to forget worktrees during gc, once however often it runs', () => {
  const { dir } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  init(dir);
  expect(git(dir, 'config', '--local', '--get-all', 'gc.worktreePruneExpire')).toBe('never');
  init(dir);
  expect(git(dir, 'config', '--local', '--get-all', 'gc.worktreePruneExpire')).toBe('never');
  // gc then leaves alone a worktree whose directory it cannot see, as on the host of a container,
  // however long ago it was made. Without the setting, one older than three months is forgotten.
  const p = paths(dir);
  rmSync(p.live, { recursive: true });
  const record = join(dir, '.git', 'worktrees', 'live');
  const longAgo = new Date(Date.now() - 365 * 24 * 3600 * 1000);
  for (const name of readdirSync(record)) utimesSync(join(record, name), longAgo, longAgo);
  git(dir, 'gc', '--quiet');
  expect(git(dir, 'worktree', 'list', '--porcelain')).toContain(p.live);
});

// --- a mutation always gets an answer ---

const interruptions = (events: ReturnType<typeof readEvents>) => events.flatMap((e) => (e.type === 'mutation.rejected' && e.gate === 'interrupted' ? [e] : []));

test('a mutation request the stem never answered is answered at the next start, once', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  const p = paths(dir);
  const asked = 'd'.repeat(40);
  // What a supervisor killed in the middle of a gate run leaves behind.
  appendEvent(p.journal, seed, { type: 'generation.ready', commit: seed });
  appendEvent(p.journal, seed, { type: 'mutation.requested', commit: asked, motive: 'before the kill' });

  expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  const events = readEvents(p.journal);
  expect(interruptions(events)).toHaveLength(1);
  expect(interruptions(events)[0]).toMatchObject({ commit: asked, gen: seed });
  expect(interruptions(events)[0]!.output).toContain('Ask for it again');
  // The answer is there before the generation starts, so it finds it.
  expect(events.findIndex((e) => e.type === 'mutation.rejected')).toBeLessThan(events.findIndex((e) => e.type === 'generation.started'));
});

test('a mutation request that was already answered is left alone at start', async () => {
  const r = await scenario('process.exit(1);\n', { ok: false, gate: 'tests', output: 'boom' });
  expect(await supervise({ root: r.dir, ...QUIET })).toBe('stopped');
  expect(readEvents(paths(r.dir).journal).filter((e) => e.type === 'mutation.rejected')).toHaveLength(1);
});

test('a body that dies between asking for a mutation and exiting with 75 has its request answered', async () => {
  const r = await seedOnly(`${HEAD}
const before = readEvents(journal);
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
if (before.some((e) => e.type === 'mutation.rejected')) process.exit(0);
appendEvent(journal, gen, { type: 'mutation.requested', commit: '${'e'.repeat(40)}', motive: 'then it died' });
process.exit(1);
`);
  expect(r.outcome).toBe('stopped');
  expect(interruptions(r.events)).toHaveLength(1);
  expect(interruptions(r.events)[0]).toMatchObject({ commit: 'e'.repeat(40) });
  expect(started(r.events)).toBe(2);
});

test('a stop signal during a long check returns at once, kills the check, leaves no gate checkout, and the mutation is answered at the next start', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': `${V1}\n// v2` });
  const next = commitAll(p.candidate, 'v2');
  process.env.TEST_NEXT = next;
  const pidFile = join(dir, '.teneral', 'child-of-the-check.pid');
  let signalled = 0;

  const outcome = await supervise({
    root: dir, ...QUIET, killGraceMs: 200,
    // The real gates, with one check that would run for minutes.
    gates: (candidate, from, to, stop) => {
      // supervise has its handler installed while the gates run, so the signal does not end the test run.
      setTimeout(() => { signalled = Date.now(); process.kill(process.pid, 'SIGTERM'); }, 500);
      return runGates(candidate, from, to, [
        { gate: 'slow', cmd: ['bash', '-c', `sleep 300 & echo $! > ${JSON.stringify(pidFile)}; wait`] },
      ], { signal: stop, killGraceMs: 200 });
    },
  });
  expect(outcome).toBe('stopped');
  expect(Date.now() - signalled).toBeLessThan(1500);
  const checkChild = Number(readFileSync(pidFile, 'utf8'));
  for (let i = 0; i < 100 && existsSync(`/proc/${checkChild}`); i++) await Bun.sleep(20);
  expect(() => process.kill(checkChild, 0)).toThrow();
  expect(readdirSync(join(dir, '.teneral')).filter((name) => name.startsWith('gate-'))).toEqual([]);
  expect(readEvents(p.journal).map((e) => e.type)).not.toContain('mutation.rejected');
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: seed, previous: null });

  // The next start tells the agent what became of its request; V1 exits cleanly once it has an answer.
  expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  const answers = interruptions(readEvents(p.journal));
  expect(answers).toHaveLength(1);
  expect(answers[0]).toMatchObject({ commit: next });
});

// --- a generation that is alive but useless ---

const READY_THEN = (rest: string) => `${HEAD}
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
${rest}
`;

test('a newly promoted generation that starts but never replies is killed and rolled back, saying so', async () => {
  for (const useless of ['for (;;) { /* spins */ }', 'setInterval(() => {}, 1000);']) {
    const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
    init(dir);
    const p = paths(dir);
    writeFiles(p.candidate, { 'body/main.ts': READY_THEN(useless) });
    const next = commitAll(p.candidate, 'v2');
    process.env.TEST_NEXT = next;

    expect(await supervise({ root: dir, ...QUIET, probationMs: 400, killGraceMs: 200 })).toBe('stopped');
    const rollbacks = readEvents(p.journal).flatMap((e) => (e.type === 'generation.rolledback' ? [e] : []));
    expect(rollbacks).toHaveLength(1);
    expect(rollbacks[0]).toMatchObject({ commit: next, to: seed });
    expect(rollbacks[0]!.reason).toContain('started but did not reply');
    expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: seed, previous: null });
  }
});

test('a generation with nothing before it is not on probation', async () => {
  const r = await seedOnly(READY_THEN('setTimeout(() => process.exit(0), 500);'), { probationMs: 100 });
  expect(r.outcome).toBe('stopped');
  expect(started(r.events)).toBe(1);
});

test('a promoted generation that has replied once is established: later silence does not roll it back', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  // First run: replies, then crashes. Second run: silent for longer than the probation, then exits cleanly.
  writeFiles(p.candidate, { 'body/main.ts': `${HEAD}
const mine = readEvents(journal).filter((e) => e.type === 'generation.ready' && e.gen === gen).length;
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
if (mine === 0) {
  appendEvent(journal, gen, { type: 'assistant', text: 'here', toolCalls: [] });
  process.exit(1);
}
setTimeout(() => process.exit(0), 1600);
` });
  const next = commitAll(p.candidate, 'v2');
  process.env.TEST_NEXT = next;

  // The probation is long enough for a body to start and say its one word on a slow machine, and the silence after it longer still.
  expect(await supervise({ root: dir, ...QUIET, probationMs: 800 })).toBe('stopped');
  expect(readEvents(p.journal).map((e) => e.type)).not.toContain('generation.rolledback');
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: next, previous: seed });
});

test('probation is remembered across a restart of the supervisor: a promoted generation that has not replied yet is still on it', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': READY_THEN('setInterval(() => {}, 1000);') });
  const next = commitAll(p.candidate, 'v2');
  // A supervisor stopped right after promoting: the state and the journal both say so, and nothing was said since.
  writeFileSync(p.state, JSON.stringify({ current: next, previous: seed }));
  appendEvent(p.journal, next, { type: 'generation.promoted', commit: next, previous: seed });

  expect(await supervise({ root: dir, ...QUIET, probationMs: 300, killGraceMs: 200 })).toBe('stopped');
  expect(readEvents(p.journal).map((e) => e.type)).toContain('generation.rolledback');
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: seed, previous: null });
});

// --- probation, and a turn the owner interrupted ---

test('a promoted generation whose owner interrupted its first turn is not taken for silent, however long it then waits; it stays on probation', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  // Ready, stopped by the owner before it had replied, then at rest for several times the probation.
  writeFiles(p.candidate, { 'body/main.ts': READY_THEN(`setTimeout(() => appendEvent(journal, gen, { type: 'turn.interrupted' }), 100);
setTimeout(() => process.exit(0), 1500);`) });
  const next = commitAll(p.candidate, 'v2');
  process.env.TEST_NEXT = next;

  expect(await supervise({ root: dir, ...QUIET, probationMs: 300, killGraceMs: 200 })).toBe('stopped');
  const events = readEvents(p.journal);
  expect(events.map((e) => e.type)).not.toContain('generation.rolledback');
  expect(events.filter((e) => e.type === 'generation.started' && e.gen === next)).toHaveLength(1);
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: next, previous: seed });

  // The supervisor starts again: the generation has still not replied, and is still at rest because its owner stopped it.
  writeFiles(p.live, { 'body/main.ts': READY_THEN('setTimeout(() => process.exit(0), 1000);') });
  const again = commitAll(p.live, 'the same, for a second run');
  writeFileSync(p.state, JSON.stringify({ current: again, previous: seed }));
  appendEvent(p.journal, again, { type: 'generation.promoted', commit: again, previous: seed });
  appendEvent(p.journal, again, { type: 'turn.interrupted' });
  expect(await supervise({ root: dir, ...QUIET, probationMs: 300, killGraceMs: 200 })).toBe('stopped');
  expect(readEvents(p.journal).map((e) => e.type)).not.toContain('generation.rolledback');
});

test('an interruption is not a reply: a promoted generation that is spoken to after it and stays silent is rolled back, with its full time first', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': READY_THEN(`setTimeout(() => appendEvent(journal, gen, { type: 'turn.interrupted' }), 100);
setTimeout(() => appendEvent(journal, gen, { type: 'stimulus', source: 'terminal', text: 'and now?' }), 600);
setInterval(() => {}, 1000);`) });
  const next = commitAll(p.candidate, 'v2');
  process.env.TEST_NEXT = next;

  expect(await supervise({ root: dir, ...QUIET, probationMs: 400, killGraceMs: 200 })).toBe('stopped');
  const rollbacks = readEvents(p.journal).flatMap((e) => (e.type === 'generation.rolledback' ? [e] : []));
  expect(rollbacks).toHaveLength(1);
  expect(rollbacks[0]).toMatchObject({ commit: next, to: seed });
  expect(rollbacks[0]!.reason).toContain('started but did not reply');
  // Not at the end of the measure in which it was spoken to again, a moment after that, but at the end of the next: it had its whole time.
  const spoken = readEvents(p.journal).find((e) => e.type === 'stimulus' && e.gen === next)!;
  expect(Date.parse(rollbacks[0]!.ts) - Date.parse(spoken.ts)).toBeGreaterThanOrEqual(400);
});

test('excused: the owner stopped this generation lately, or nothing was said to it since; never for another generation, a reply or a note', () => {
  let n = 0;
  const ev = (type: string, gen = 'new', more: object = {}) => ({ type, gen, v: 1, id: `e${n += 1}`, ts: '2027-01-01T00:00:00.000Z', ...more }) as ReturnType<typeof readEvents>[number];
  const promoted = ev('generation.promoted', 'new', { commit: 'new', previous: 'old' });
  const stopped = ev('turn.interrupted');
  const said = ev('stimulus', 'new', { source: 'terminal', text: 'hi' });
  expect(excused('new', [promoted], [])).toBe(false);
  expect(excused('new', [promoted, ev('generation.started'), ev('generation.ready')], [])).toBe(false);
  // Stopped, and nothing since: also when that was long ago, before this run began.
  expect(excused('new', [promoted, stopped, ev('generation.started'), ev('generation.ready'), ev('tool.result')], [])).toBe(true);
  // Spoken to since: a reply is owed again. Excused once more only if that was within the time just measured.
  expect(excused('new', [promoted, stopped, said], [])).toBe(false);
  expect(excused('new', [promoted, stopped, said], [said])).toBe(true);
  expect(excused('new', [promoted, stopped, said], [stopped, said])).toBe(true);
  expect(excused('new', [promoted, stopped, said, ev('stimulus', 'new', { source: 'clock', text: 'tick' })], [ev('stimulus', 'new', { source: 'clock', text: 'tick' })])).toBe(false);
  expect(excused('new', [promoted, stopped, ev('mutation.rejected')], [])).toBe(false);
  // Under its former name a rejection owes a reply all the same.
  expect(excused('new', [promoted, stopped, ev('molt.rejected')], [])).toBe(false);
  expect(excused('new', [promoted, stopped, ev('molt.rejected')], [stopped])).toBe(false);
  // Another generation's interruption says nothing of this one.
  expect(excused('new', [ev('turn.interrupted', 'old'), promoted], [ev('turn.interrupted', 'old')])).toBe(false);
  expect(excused('new', [], [])).toBe(false);
});

test('an interrupted turn is no crash: a generation that is interrupted and later exits abnormally is counted from one, as any other', async () => {
  const r = await seedOnly(`${HEAD}
const mine = readEvents(journal).filter((e) => e.type === 'generation.ready' && e.gen === gen).length;
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
appendEvent(journal, gen, { type: 'turn.interrupted' });
process.exit(mine < 1 ? 1 : 0);
`);
  expect(r.outcome).toBe('stopped');
  expect(started(r.events)).toBe(2);
  expect(r.events.map((e) => e.type)).not.toContain('generation.rolledback');
});

// --- a rollback says why ---

test('a rollback note and the log carry the end of what the failed generation wrote to stderr, which is still shown live', async () => {
  const { dir } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': "console.error('x'.repeat(10000));\nconsole.error('RECOGNISABLE-LAST-WORDS-42');\nprocess.exit(1);\n" });
  process.env.TEST_NEXT = commitAll(p.candidate, 'v2');

  const logs: string[] = [];
  let shown = '';
  const outcome = await supervise({
    root: dir, ...QUIET, log: (line) => { logs.push(line); }, stderr: (chunk) => { shown += Buffer.from(chunk).toString(); },
  });
  expect(outcome).toBe('stopped');
  const rollback = readEvents(p.journal).flatMap((e) => (e.type === 'generation.rolledback' ? [e] : []))[0]!;
  expect(rollback.reason).toContain('exited with 1 before it was ready');
  expect(rollback.reason).toContain('RECOGNISABLE-LAST-WORDS-42');
  // The tail, not all of it.
  expect(rollback.reason.length).toBeLessThan(5000);
  expect(logs.join('\n')).toContain('RECOGNISABLE-LAST-WORDS-42');
  // Nothing was dropped on the way to the terminal.
  expect(shown).toContain('x'.repeat(10000));
  expect(shown).toContain('RECOGNISABLE-LAST-WORDS-42');
});

// --- the restart budget is for a generation that keeps failing, not for one that ran long ---

test('a run that lasted long enough before it crashed gives the generation its restart budget back', async () => {
  const rounds = 6;
  // Replies (so the crash limit never applies), stays up a while, crashes; stops by itself after `rounds` starts.
  const r = await seedOnly(`${HEAD}
const starts = readEvents(journal).filter((e) => e.type === 'generation.started').length;
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
appendEvent(journal, gen, { type: 'assistant', text: 'working', toolCalls: [] });
setTimeout(() => process.exit(starts >= ${rounds} ? 0 : 1), 150);
`, { restartBudget: 2, stableRunMs: 100 });
  expect(r.outcome).toBe('stopped');
  expect(started(r.events)).toBe(rounds);
});

test('short runs do not give the budget back', async () => {
  const r = await seedOnly(`${HEAD}
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
appendEvent(journal, gen, { type: 'assistant', text: 'working', toolCalls: [] });
process.exit(1);
`, { restartBudget: 2, stableRunMs: 60_000 });
  expect(r.outcome).toBe('halted');
  expect(started(r.events)).toBe(3);
});

// --- the lock names a supervisor, not just a pid ---

test('a lock whose pid now belongs to some other program is taken over, and that program is left alone', async () => {
  if (!existsSync('/proc/self/cmdline')) return;
  const { dir } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  const p = paths(dir);
  mkdirSync(join(dir, '.teneral'));
  const other = Bun.spawn(['sleep', '300'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  try {
    // As after a reboot: the lock names a supervisor, and its pid has since been given to something else.
    writeFileSync(p.lock, `${other.pid}\n${JSON.stringify(['bun', 'stem/main.ts'])}\n`);
    expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
    expect(started(readEvents(p.journal))).toBe(1);
    expect(other.exitCode).toBeNull();
  } finally {
    other.kill('SIGKILL');
  }
});

test('a lock whose pid is alive and is the program the lock names still keeps a second supervisor out', async () => {
  const { dir } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  const p = paths(dir);
  mkdirSync(join(dir, '.teneral'));
  const cmd = ['sleep', '300'];
  const holder = Bun.spawn(cmd, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  try {
    // On Linux the lock check compares argv. Wait for exec before claiming this process is sleep.
    if (existsSync('/proc/self/cmdline')) {
      let argv: string[] = [];
      const deadline = performance.now() + 1000;
      do {
        argv = readFileSync(`/proc/${holder.pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
        if (argv.join('\0') === cmd.join('\0')) break;
        await Bun.sleep(5);
      } while (performance.now() < deadline);
      expect(argv).toEqual(cmd);
    }
    for (const lock of [`${holder.pid}\n${JSON.stringify(cmd)}\n`, `${holder.pid}\n`]) {
      writeFileSync(p.lock, lock);
      expect(await supervise({ root: dir, ...QUIET })).toBe('halted');
      expect(started(readEvents(p.journal))).toBe(0);
    }
  } finally {
    holder.kill('SIGKILL');
  }
});

// --- an install that was moved ---

test('an install moved to another directory starts again there', async () => {
  // The body exits 0 only if its dependencies are reachable from where it runs.
  const made = makeRepo({ 'body/main.ts': "process.exit(require('node:fs').existsSync('node_modules/marker') ? 0 : 9);\n" });
  writeFiles(made.dir, { 'node_modules/marker': 'x\n' });
  expect(await supervise({ root: made.dir, ...QUIET })).toBe('stopped');
  writeFiles(paths(made.dir).candidate, { 'body/notes.ts': '// work in progress, not committed\n' });

  const moved = `${made.dir}-moved`;
  renameSync(made.dir, moved);
  const p = paths(moved);
  const logs: string[] = [];
  expect(await supervise({ root: moved, ...QUIET, log: (line) => { logs.push(line); } })).toBe('stopped');
  expect(logs).toEqual([]);
  expect(started(readEvents(p.journal))).toBe(2);
  expect(git(p.live, 'rev-parse', 'HEAD')).toBe(made.seed);
  expect(git(p.candidate, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('lineage/local');
  // The agent's uncommitted work came along.
  expect(git(p.candidate, 'status', '--porcelain')).toContain('body/notes.ts');
  for (const tree of [p.live, p.candidate]) {
    expect(realpathSync(join(tree, 'node_modules'))).toBe(realpathSync(join(moved, 'node_modules')));
  }
  expect(git(moved, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree '))).toHaveLength(3);
});

// --- notes are the body's own; the stem decides nothing by them ---

test('a note is not a reply: a promoted generation that only journals notes is still rolled back as silent', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': READY_THEN(`
appendEvent(journal, gen, { type: 'note', kind: 'memory.fact', data: { n: 0 } });
setInterval(() => appendEvent(journal, gen, { type: 'note', kind: 'memory.fact', data: { at: Date.now() } }), 50);
`) });
  const next = commitAll(p.candidate, 'v2');
  process.env.TEST_NEXT = next;

  expect(await supervise({ root: dir, ...QUIET, probationMs: 400, killGraceMs: 200 })).toBe('stopped');
  const events = readEvents(p.journal);
  expect(events.some((e) => e.type === 'note' && e.gen === next)).toBe(true);
  const rollbacks = events.flatMap((e) => (e.type === 'generation.rolledback' ? [e] : []));
  expect(rollbacks).toHaveLength(1);
  expect(rollbacks[0]!.reason).toContain('started but did not reply');
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: seed, previous: null });
});

test('notes between crashes do not count as replies, and notes after a mutation request do not hide it', async () => {
  // Ready, a note, a crash, every time: given up on at the crash limit exactly as without the notes.
  const crashing = await seedOnly(`${HEAD}
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
appendEvent(journal, gen, { type: 'note', kind: 'memory.fact', data: 'still here' });
process.exit(1);
`);
  expect(crashing.outcome).toBe('halted');
  expect(started(crashing.events)).toBe(CRASH_LIMIT);

  // The request is found behind the notes journaled after it, and the generation it asks for is promoted.
  const { dir, seed } = makeRepo({ 'body/main.ts': `${V1.replace("process.exit(75);", `
appendEvent(journal, gen, { type: 'note', kind: 'memory.fact', data: 1 });
appendEvent(journal, gen, { type: 'note', kind: 'memory.fact', data: 2 });
process.exit(75);`)}` });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': `${V1}\n// v2` });
  const next = commitAll(p.candidate, 'v2');
  process.env.TEST_NEXT = next;
  expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: next, previous: seed });
  expect(readEvents(p.journal).filter((e) => e.type === 'note')).toHaveLength(2);
});

// --- outside the body: a generation with another stem, the owner's approval, a mutation that was not judged ---

/** An install on a first generation with a stem file, and a second in the workspace that changes `files` as well as its body. */
function withStem(files: Record<string, string>, body = `${V1}\n// v2`) {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1, 'stem/k.ts': 'export const k = 1;\n' });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': body, ...files });
  const next = commitAll(p.candidate, 'v2');
  process.env.TEST_NEXT = next;
  return { dir, p, seed, next };
}

test('promoting a generation with another stem ends the supervisor, which asks for that stem: the trial is named, the state and the journal are written, and its own checkout is left as it is', async () => {
  const { dir, p, seed, next } = withStem({ 'stem/k.ts': 'export const k = 2;\n' });
  const logs: string[] = [];
  expect(await supervise({ root: dir, ...QUIET, log: (line) => { logs.push(line); } })).toBe('relaunch');
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: next, previous: seed });
  expect(JSON.parse(readFileSync(p.trial, 'utf8'))).toEqual({ generation: next, previous: seed });
  const events = readEvents(p.journal);
  expect(events.at(-1)).toMatchObject({ type: 'generation.promoted', commit: next, previous: seed, gen: next });
  expect(started(events)).toBe(1);
  // The stem that judged it may be running from that checkout; the launcher makes it the new generation's.
  expect(git(p.live, 'rev-parse', 'HEAD')).toBe(seed);
  expect(logs.at(-1)).toContain('has a stem of its own; handing over to it');
  expect(existsSync(p.lock)).toBe(false);
});

test('a generation that hands over while its child is stopping cannot leave two bodies answering', async () => {
  const { dir, p } = withStem({ 'stem/k.ts': 'export const k = 2;\n' }, `${READY_THEN('')}
process.on('SIGTERM', () => { appendEvent(journal, gen, { type: 'note', kind: 'test.stop.v1', data: 'stopping' }); setTimeout(() => process.exit(0), 150); });
setInterval(() => {}, 1000);
`);
  // Make the slow-to-stop child observable after the old supervisor has handed over.
  const original = readFileSync(p.candidate + '/body/main.ts', 'utf8');
  expect(original).toContain("process.on('SIGTERM'");
  const running = supervise({ root: dir, ...QUIET, killGraceMs: 2_000 });
  let child: { pid: number } | null = null;
  for (let i = 0; i < 400; i++) {
    const events = readEvents(p.journal);
    if (events.some(e => e.type === 'note' && e.kind === 'test.stop.v1')) break;
    if (existsSync(p.child)) child = JSON.parse(readFileSync(p.child, 'utf8')) as { pid: number };
    if (events.some(e => e.type === 'generation.promoted')) break;
    await Bun.sleep(10);
  }
  // The handoff must not return while the body it was responsible for can still write.
  expect(await running).toBe('relaunch');
  expect(child).not.toBeNull();
  expect(() => process.kill(child!.pid, 0)).toThrow();
});

test('a generation that changes its body alone is run by the stem that promoted it, with no trial', async () => {
  const { dir, p, seed, next } = withStem({ 'BACKLOG.md': 'more\n', 'test/body/a.test.ts': 'x\n' });
  expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: next, previous: seed });
  expect(existsSync(p.trial)).toBe(false);
  expect(git(p.live, 'rev-parse', 'HEAD')).toBe(next);
});

test('rolling back to a generation with another stem ends the supervisor the same way, and the next one runs that generation', async () => {
  const { dir, p, seed, next } = withStem({ 'stem/k.ts': 'export const k = 2;\n' }, 'process.exit(1);\n');
  expect(await supervise({ root: dir, ...QUIET })).toBe('relaunch');
  // What the launcher does next: the new generation's stem, here the same code, runs it. Its body cannot start.
  const logs: string[] = [];
  expect(await supervise({ root: dir, ...QUIET, log: (line) => { logs.push(line); } })).toBe('relaunch');
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: seed, previous: null });
  const events = readEvents(p.journal);
  expect(events.at(-1)).toMatchObject({ type: 'generation.rolledback', commit: next, to: seed, gen: seed });
  expect(logs.at(-1)).toContain(`generation ${seed} has a stem of its own, which is not this one`);
  // And the old one, told of the rollback, runs to its end.
  expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  expect(git(p.live, 'rev-parse', 'HEAD')).toBe(seed);
});

test('a mutation that was refused without a verdict may be asked for again, any number of times: the owner\'s word is what is waited for', async () => {
  const rounds = REJECTION_LIMIT + 3;
  const r = await seedOnly(asksFor("'c'.repeat(40)", rounds), {
    gates: () => ({ ok: false, gate: 'approval', output: 'ask your owner', undecided: true }), restartDelayMs: 20,
  });
  expect(r.outcome).toBe('stopped');
  expect(r.events.filter((e) => e.type === 'mutation.rejected')).toHaveLength(rounds);
  for (const line of r.logs.filter((l) => l.includes('rejected at gate'))) expect(line).toContain('restarting in 20 ms');
  // The same answer with a verdict in it is counted as ever.
  const counted = await seedOnly(asksFor("'c'.repeat(40)", rounds), { gates: () => ({ ok: false, gate: 'stem', output: 'switched off' }) });
  expect(counted.outcome).toBe('halted');
});

test('what the owner approved from a talk client is taken in at the start and before the gates judge: written down, journaled, and the file gone', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  // The second generation is asked for by a first whose owner approves that very commit while it runs.
  const saying = V1.replace("appendEvent(journal, gen, { type: 'mutation.requested'", `
require('node:fs').writeFileSync(require('node:path').join(process.env.TENERAL_OWNER, '.said-while-running.mutation'), process.env.TEST_NEXT);
appendEvent(journal, gen, { type: 'mutation.requested'`);
  expect(saying).not.toBe(V1);
  writeFiles(dir, { 'body/main.ts': saying });
  const first = commitAll(dir, 'the owner speaks while it runs');
  writeFileSync(p.state, JSON.stringify({ current: first, previous: null }));
  writeFiles(p.candidate, { 'body/main.ts': `${V1}\n// v2` });
  const next = commitAll(p.candidate, 'v2');
  process.env.TEST_NEXT = next;
  // And one that was said before anything ran.
  leaveApproval(p.owner, seed);
  const seen: (string | undefined)[] = [];
  const logs: string[] = [];
  expect(await supervise({
    root: dir, ...QUIET, log: (line) => { logs.push(line); },
    gates: () => {
      seen.push(readApproval(dir).approved);
      return PASS;
    },
  })).toBe('stopped');
  expect(seen).toEqual([next]);
  expect(readdirSync(p.owner)).toEqual([]);
  expect(logs).toContain(`the owner approved the mutation to ${seed}`);
  expect(logs).toContain(`the owner approved the mutation to ${next}`);
  expect(readEvents(p.journal).filter((e) => e.type === 'mutation.approved')).toMatchObject([
    { commit: seed, route: 'talk', gen: first }, { commit: next, route: 'talk', gen: first },
  ]);
  expect(readApproval(dir)).toMatchObject({ approved: next, route: 'talk' });
});

test('what the launcher tells a stem about itself is not handed on to the body', async () => {
  const saved = { root: process.env.TENERAL_ROOT, launcher: process.env.TENERAL_LAUNCHER };
  const { dir } = makeRepo({ 'body/main.ts': `${HEAD}
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
appendEvent(journal, gen, { type: 'stimulus', source: 'env', text: String(process.env.TENERAL_ROOT) + ' ' + String(process.env.TENERAL_LAUNCHER) });
process.exit(0);
` });
  process.env.TENERAL_ROOT = dir;
  process.env.TENERAL_LAUNCHER = '1';
  try {
    expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  } finally {
    if (saved.root === undefined) delete process.env.TENERAL_ROOT; else process.env.TENERAL_ROOT = saved.root;
    if (saved.launcher === undefined) delete process.env.TENERAL_LAUNCHER; else process.env.TENERAL_LAUNCHER = saved.launcher;
  }
  expect(readEvents(paths(dir).journal).find((e) => e.type === 'stimulus')).toMatchObject({ text: 'undefined undefined' });
});

test('a stem entry point acts on the install the launcher names, or the one its checkout belongs to', () => {
  expect(installRoot('/srv/agent/stem', {})).toBe('/srv/agent');
  expect(installRoot('/srv/agent/.teneral/live/stem', {})).toBe('/srv/agent');
  expect(installRoot('/srv/agent/.teneral/candidate/stem', {})).toBe('/srv/agent/.teneral/candidate');
  expect(installRoot('/srv/agent/.teneral/live/stem', { TENERAL_ROOT: '/elsewhere' })).toBe('/elsewhere');
});

// --- a body from before a mutation was called one: it asks with molt.requested and hears only molt.rejected ---

/** V1 as such a body would be: the same protocol under the former names, and deaf to the new ones. */
const FORMER = V1.replaceAll('mutation.requested', 'molt.requested').replaceAll('mutation.rejected', 'molt.rejected');
/** Asks under the former name, `rounds` times, counting only the answers it can hear. */
const formerAsksFor = (commit: string, rounds: number) => asksFor(commit, rounds).replaceAll('mutation.requested', 'molt.requested').replaceAll('mutation.rejected', 'molt.rejected');

test('the stand-ins for a former body really speak only the former names', () => {
  for (const body of [FORMER, formerAsksFor("'c'.repeat(40)", 1)]) {
    expect(body).toContain("'molt.requested'");
    expect(body).toContain("'molt.rejected'");
    expect(body).not.toContain('mutation.');
  }
});

test('a request under the former name is judged like any other and promoted', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': FORMER });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': `${FORMER}\n// v2` });
  const next = commitAll(p.candidate, 'v2');
  process.env.TEST_NEXT = next;
  const judged: string[] = [];
  const outcome = await supervise({ root: dir, ...QUIET, gates: (_dir, from, to) => { judged.push(`${from}>${to}`); return PASS; } });
  expect(outcome).toBe('stopped');
  expect(judged).toEqual([`${seed}>${next}`]);
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: next, previous: seed });
  const types = readEvents(p.journal).map((e) => e.type);
  expect(types).toContain('generation.promoted');
  expect(types.filter((t) => t.startsWith('mutation.') || t === 'molt.rejected')).toEqual([]);
});

test('a request under the former name is rejected under the former name, so the body that made it hears the answer', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': FORMER });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': 'process.exit(1);\n' });
  process.env.TEST_NEXT = commitAll(p.candidate, 'v2');
  const logs: string[] = [];
  // FORMER stops by itself only once it finds molt.rejected; answered any other way it would ask until the limit halts it.
  expect(await supervise({ root: dir, ...QUIET, gates: () => ({ ok: false, gate: 'tests', output: 'boom' }), log: (line) => { logs.push(line); } })).toBe('stopped');
  const events = readEvents(p.journal);
  expect(events.filter((e) => e.type === 'molt.requested')).toHaveLength(1);
  expect(events.filter((e) => e.type === 'molt.rejected')).toHaveLength(1);
  expect(events.find((e) => e.type === 'molt.rejected')).toMatchObject({ commit: process.env.TEST_NEXT!, gate: 'tests', output: 'boom', gen: seed });
  expect(events.map((e) => e.type).filter((t) => t.startsWith('mutation.'))).toEqual([]);
  expect(logs.join('\n')).toContain(`mutation to ${process.env.TEST_NEXT} rejected at gate tests`);
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: seed, previous: null });
});

test('a request under today\'s name is rejected under today\'s name', async () => {
  const r = await scenario('process.exit(1);\n', { ok: false, gate: 'tests', output: 'boom' });
  expect(r.types.filter((t) => t.includes('.re'))).toEqual(['generation.ready', 'mutation.requested', 'mutation.rejected', 'generation.ready']);
});

test('a request under the former name that was never answered is answered at the next start under the former name, once; one already answered under either name is left alone', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
  const p = paths(dir);
  const asked = 'd'.repeat(40);
  appendEvent(p.journal, seed, { type: 'generation.ready', commit: seed });
  appendEvent(p.journal, seed, { type: 'molt.requested', commit: asked, motive: 'before the kill' });
  expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
  const answers = readEvents(p.journal).filter((e) => e.type === 'molt.rejected' || e.type === 'mutation.rejected');
  expect(answers).toHaveLength(1);
  expect(answers[0]).toMatchObject({ type: 'molt.rejected', commit: asked, gate: 'interrupted', gen: seed });
  // The text names no tool: the body that reads it may call it `molt` or `mutate`.
  expect((answers[0] as { output: string }).output).toContain('Ask for it again');
  expect((answers[0] as { output: string }).output).not.toMatch(/molt|mutate/);

  for (const [requested, rejected] of [['molt.requested', 'mutation.rejected'], ['mutation.requested', 'molt.rejected'], ['molt.requested', 'molt.rejected']] as const) {
    const other = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
    const q = paths(other.dir);
    appendEvent(q.journal, other.seed, { type: requested, commit: asked, motive: 'm' });
    appendEvent(q.journal, other.seed, { type: rejected, commit: asked, gate: 'tests', output: 'no' });
    expect(await supervise({ root: other.dir, ...QUIET })).toBe('stopped');
    expect(readEvents(q.journal).filter((e) => (e as { gate?: string }).gate === 'interrupted')).toEqual([]);
  }
});

test('a journal with both names: the pending request is the last one, whatever its name, and it is answered in kind', async () => {
  const asked = (n: string) => n.repeat(40);
  for (const [first, firstAnswer, last, lastAnswer] of [
    ['molt.requested', 'molt.rejected', 'mutation.requested', 'mutation.rejected'],
    ['mutation.requested', 'mutation.rejected', 'molt.requested', 'molt.rejected'],
  ] as const) {
    const { dir, seed } = makeRepo({ 'body/main.ts': 'process.exit(0);\n' });
    const p = paths(dir);
    appendEvent(p.journal, seed, { type: first, commit: asked('1'), motive: 'answered long ago' });
    appendEvent(p.journal, seed, { type: firstAnswer, commit: asked('1'), gate: 'tests', output: 'no' });
    appendEvent(p.journal, seed, { type: last, commit: asked('2'), motive: 'never answered' });
    expect(await supervise({ root: dir, ...QUIET })).toBe('stopped');
    const events = readEvents(p.journal);
    const answers = events.filter((e) => e.type === 'molt.rejected' || e.type === 'mutation.rejected');
    expect(answers.map((e) => [e.type, e.commit, e.gate])).toEqual([[firstAnswer, asked('1'), 'tests'], [lastAnswer, asked('2'), 'interrupted']]);
  }
});

test('a former body that dies between asking and exiting with 75 has its request answered under the former name', async () => {
  const r = await seedOnly(`${HEAD}
const before = readEvents(journal);
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
if (before.some((e) => e.type === 'molt.rejected')) process.exit(0);
appendEvent(journal, gen, { type: 'molt.requested', commit: '${'e'.repeat(40)}', motive: 'then it died' });
process.exit(1);
`);
  expect(r.outcome).toBe('stopped');
  expect(r.events.flatMap((e) => (e.type === 'molt.rejected' ? [[e.commit, e.gate]] : []))).toEqual([['e'.repeat(40), 'interrupted']]);
  expect(r.events.map((e) => e.type)).not.toContain('mutation.rejected');
  expect(started(r.events)).toBe(2);
});

test('rejections are counted the same under the former name: the same commit three times halts, a new commit each time never does', async () => {
  const same = await seedOnly(formerAsksFor("'c'.repeat(40)", 10), REJECT);
  expect(same.outcome).toBe('halted');
  expect(same.logs.join('\n')).toContain('the same commit keeps being requested and rejected');
  expect(same.events.filter((e) => e.type === 'molt.rejected')).toHaveLength(REJECTION_LIMIT);
  const rounds = 6;
  const iterating = await seedOnly(formerAsksFor("rejected.toString(16).padStart(40, 'c')", rounds), REJECT);
  expect(iterating.outcome).toBe('stopped');
  expect(iterating.events.filter((e) => e.type === 'molt.rejected')).toHaveLength(rounds);
  expect(iterating.events.map((e) => e.type).filter((t) => t.startsWith('mutation.'))).toEqual([]);
});

test('a lineage whose body changed its names on the way: the former body asks and is promoted, the new one asks and is answered under the new name', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': FORMER });
  init(dir);
  const p = paths(dir);
  // v2 is a body of today: it asks once for a commit that is refused, hears mutation.rejected, and stops.
  writeFiles(p.candidate, { 'body/main.ts': `${HEAD}
const before = readEvents(journal);
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
appendEvent(journal, gen, { type: 'assistant', text: 'here', toolCalls: [] });
if (before.some((e) => e.type === 'mutation.rejected')) process.exit(0);
appendEvent(journal, gen, { type: 'mutation.requested', commit: '${'f'.repeat(40)}', motive: 'under the new name' });
process.exit(75);
` });
  const v2 = commitAll(p.candidate, 'v2');
  process.env.TEST_NEXT = v2;
  const outcome = await supervise({ root: dir, ...QUIET, gates: (_dir, _from, to) => (to === v2 ? PASS : { ok: false, gate: 'head', output: 'no such commit' }) });
  expect(outcome).toBe('stopped');
  const story = readEvents(p.journal).filter((e) => !e.type.startsWith('generation.s') && e.type !== 'assistant').map((e) => `${e.type} ${e.gen === seed ? 'seed' : 'v2'}`);
  expect(story).toEqual([
    'generation.ready seed', 'molt.requested seed', 'generation.promoted v2',
    'generation.ready v2', 'mutation.requested v2', 'mutation.rejected v2', 'generation.ready v2',
  ]);
});

test('the owner sets how long a gate may take: minutes or seconds, nothing usable leaves the default, and 0 is no limit', async () => {
  const { allowance } = await import('../../stem/supervisor');
  expect(allowance('30', 60_000)).toBe(1_800_000);
  expect(allowance(' 90 ', 1000)).toBe(90_000);
  expect(allowance('0.5', 60_000)).toBe(30_000);
  expect(allowance('0', 60_000)).toBe(2_147_483_647);
  expect(allowance('99999999', 60_000)).toBe(2_147_483_647);
  for (const none of [undefined, '', 'many', '-1']) expect(allowance(none, 60_000)).toBeUndefined();
});

// --- the owner changes the model while the agent runs ---

test('a model changed in .env reaches the running agent: its body is started again with it, and no crash is counted', async () => {
  // Says which model it was started with, and stays up until it is the second one.
  const { dir } = makeRepo({ 'body/main.ts': `${HEAD}
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
appendEvent(journal, gen, { type: 'stimulus', source: 'test', text: [process.env.TENERAL_PROVIDER, process.env.TENERAL_MODEL, process.env.TENERAL_API_KEY].join('|') });
if (process.env.TENERAL_MODEL === 'second') process.exit(0);
setInterval(() => {}, 1000);
` });
  const p = paths(dir);
  const env = (model: string): string => `TENERAL_PROVIDER=openai\nTENERAL_BASE_URL=https://api.test/v1\nTENERAL_API_KEY=k\nTENERAL_MODEL=${model}\n`;
  writeFileSync(join(dir, '.env'), env('first'));
  const names = ['TENERAL_PROVIDER', 'TENERAL_BASE_URL', 'TENERAL_API_KEY', 'TENERAL_MODEL'] as const;
  const before = names.map((name) => process.env[name]);
  Object.assign(process.env, { TENERAL_PROVIDER: 'openai', TENERAL_BASE_URL: 'https://api.test/v1', TENERAL_API_KEY: 'k', TENERAL_MODEL: 'first' });
  const said: string[] = [];
  const told = (): string[] => (existsSync(p.journal) ? readEvents(p.journal) : []).flatMap((e) => (e.type === 'stimulus' ? [e.text] : []));
  // The owner, once the first body is up.
  const owner = setInterval(() => {
    if (told().length === 0) return;
    clearInterval(owner);
    writeFileSync(join(dir, '.env'), env('second'));
  }, 20);
  try {
    expect(await supervise({ root: dir, ...QUIET, configPollMs: 20, log: (line) => said.push(line) })).toBe('stopped');
    expect(process.env.TENERAL_MODEL).toBe('second');
  } finally {
    clearInterval(owner);
    names.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; });
  }
  expect(told()).toEqual(['openai|first|k', 'openai|second|k']);
  const events = readEvents(p.journal);
  expect(started(events)).toBe(2);
  expect(events.find((e) => e.type === 'note' && e.kind === 'provider.changed')).toMatchObject({ data: { provider: 'openai', model: 'second' } });
  expect(events.map((e) => e.type)).not.toContain('generation.rolledback');
  expect(said.filter((line) => /second/.test(line))).toEqual(['the owner changed the model to second (OpenAI API key); starting the agent again with it']);
  expect(said.join('\n')).not.toMatch(/restarting in|crash|api\.test/);
});

test('a generation is started with the packages its own commit takes, linked for its body and for the workspace', async () => {
  const { PACKAGES_FILE, PACKAGES_LOCK, packagesCache, packagesId } = await import('../../immune/packages');
  const { readlinkSync } = await import('node:fs');
  const manifest = JSON.stringify({ name: 'body', private: true, type: 'module', dependencies: { 'hello-tool': '1.0.0' } });
  const lock = '{\n  "lockfileVersion": 2,\n  "packages": {\n    "hello-tool": ["hello-tool@1.0.0", "", {}, "sha512-abc=="],\n  }\n}\n';
  const body = `${HEAD}
import { version } from 'hello-tool';
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
appendEvent(journal, gen, { type: 'note', kind: 'took', data: { version } });
process.exit(0);
`;
  const { dir } = makeRepo({ 'body/main.ts': body, [PACKAGES_FILE]: manifest, [PACKAGES_LOCK]: lock });
  // The tree the gate would have installed for these two files; found, it is taken as it is.
  const tree = join(packagesCache(dir), packagesId({ manifest, lock }));
  writeFiles(join(tree, 'node_modules', 'hello-tool'), { 'package.json': JSON.stringify({ name: 'hello-tool', version: '1.0.0', exports: './index.js' }), 'index.js': "export const version = '1.0.0';\n" });
  const logs: string[] = [];
  const outcome = await supervise({ root: dir, gates: () => PASS, readyTimeoutMs: 5000, restartDelayMs: 0, log: (line) => { logs.push(line); } });
  const p = paths(dir);
  expect(logs.filter((line) => line.includes('cannot'))).toEqual([]);
  expect(outcome).toBe('stopped');
  expect(readEvents(p.journal).find((e) => e.type === 'note')).toMatchObject({ kind: 'took', data: { version: '1.0.0' } });
  for (const worktree of [p.live, p.candidate]) {
    expect(readlinkSync(join(worktree, 'body', 'node_modules'))).toBe(`../../packages/${packagesId({ manifest, lock })}/node_modules`);
  }
  // The link is not something git sees in either checkout.
  expect(git(p.candidate, 'status', '--porcelain')).toBe('');
});

test('a generation whose packages cannot be had is not started, and none is given up for it', async () => {
  const { PACKAGES_FILE } = await import('../../immune/packages');
  const { dir } = makeRepo({ 'body/main.ts': readyThenExit(0), [PACKAGES_FILE]: JSON.stringify({ dependencies: { 'hello-tool': '1.0.0' } }) });
  const logs: string[] = [];
  const outcome = await supervise({ root: dir, gates: () => PASS, readyTimeoutMs: 5000, restartDelayMs: 0, log: (line) => { logs.push(line); } });
  expect(outcome).toBe('halted');
  expect(logs.join('\n')).toContain('body/bun.lock is missing');
  expect(readEvents(paths(dir).journal).map((e) => e.type)).not.toContain('generation.started');
});

// --- a generation its provider would not answer; a body that answers the stem's signal with 0; a commit that keeps being rolled back ---

/** A note as the body writes one when a turn failed in a way that may pass (body/main.ts, brain/retry.ts). */
const FAILED = (kind: string, retryAt: string) => `appendEvent(journal, gen, { type: 'note', kind: 'turn.failed', data: { kind: '${kind}', failures: 1, message: 'provider answered 429: the limit of the plan is reached', retryAt: ${retryAt} } });`;

test('a promoted generation whose provider would not answer is not rolled back as silent: it is measured again while its body says it will ask again', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  // Ready, refused by its provider at once, and waiting to ask again for several times the probation.
  writeFiles(p.candidate, { 'body/main.ts': READY_THEN(`${FAILED('passing', 'new Date(Date.now() + 60_000).toISOString()')}
setTimeout(() => process.exit(0), 1500);`) });
  const next = commitAll(p.candidate, 'v2');
  process.env.TEST_NEXT = next;

  expect(await supervise({ root: dir, ...QUIET, probationMs: 300, killGraceMs: 200 })).toBe('stopped');
  const events = readEvents(p.journal);
  expect(events.map((e) => e.type)).not.toContain('generation.rolledback');
  expect(events.filter((e) => e.type === 'generation.started' && e.gen === next)).toHaveLength(1);
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: next, previous: seed });
});

test('a promoted generation whose turn failed in a way no waiting mends, or that said it would ask again and then did nothing, is still found silent', async () => {
  for (const said of [FAILED('refused', 'null'), FAILED('passing', 'new Date(Date.now() + 100).toISOString()')]) {
    const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
    init(dir);
    const p = paths(dir);
    writeFiles(p.candidate, { 'body/main.ts': READY_THEN(`${said}\nsetInterval(() => {}, 1000);`) });
    const next = commitAll(p.candidate, 'v2');
    process.env.TEST_NEXT = next;

    expect(await supervise({ root: dir, ...QUIET, probationMs: 400, killGraceMs: 200 })).toBe('stopped');
    const rollbacks = readEvents(p.journal).flatMap((e) => (e.type === 'generation.rolledback' ? [e] : []));
    expect(rollbacks).toHaveLength(1);
    expect(rollbacks[0]).toMatchObject({ commit: next, to: seed });
    expect(rollbacks[0]!.reason).toContain('started but did not reply');
  }
});

test('unanswered: the last word of this generation about a turn is that its provider may answer later, and that is not long ago', async () => {
  const { unanswered } = await import('../../stem/supervisor');
  let n = 0;
  const at = (ms: number): string => new Date(Date.parse('2027-01-01T00:00:00.000Z') + ms).toISOString();
  const ev = (type: string, ms: number, more: object = {}, gen = 'new') => ({ type, gen, v: 1, id: `u${n += 1}`, ts: at(ms), ...more }) as ReturnType<typeof readEvents>[number];
  const failed = (ms: number, kind: string, retryAt: string | null, gen = 'new') => ev('note', ms, { kind: 'turn.failed', data: { kind, failures: 1, message: 'm', retryAt } }, gen);
  const now = (ms: number): number => Date.parse(at(ms));
  expect(unanswered('new', [], now(0), 600)).toBe(false);
  // Within the time from the note, and from when it said it would ask again if that is later.
  expect(unanswered('new', [failed(0, 'passing', null)], now(500), 600)).toBe(true);
  expect(unanswered('new', [failed(0, 'passing', null)], now(700), 600)).toBe(false);
  expect(unanswered('new', [failed(0, 'passing', at(900))], now(1400), 600)).toBe(true);
  expect(unanswered('new', [failed(0, 'passing', at(900))], now(1600), 600)).toBe(false);
  // Only what may pass: a request the provider will never take, or a fault of the body's own, is the generation's.
  for (const kind of ['refused', 'long', 'own']) expect(unanswered('new', [failed(0, kind, null)], now(100), 600)).toBe(false);
  // A reply after it is a reply; another generation's trouble says nothing of this one; other notes are passed over.
  expect(unanswered('new', [failed(0, 'passing', null), ev('assistant', 50, { text: 'here', toolCalls: [] })], now(100), 600)).toBe(false);
  expect(unanswered('new', [failed(0, 'passing', null, 'old')], now(100), 600)).toBe(false);
  expect(unanswered('new', [failed(0, 'passing', null), ev('note', 50, { kind: 'memory.fact.v1', data: {} })], now(100), 600)).toBe(true);
  expect(unanswered('new', [ev('note', 0, { kind: 'turn.failed', data: 'not an object' })], now(100), 600)).toBe(false);
});

/** A body that answers the stem's own signal to stop by leaving with 0, as one with a handler of its own for it does. */
const LEAVES_WITH_0 = "process.on('SIGTERM', () => process.exit(0));";

test('a promoted generation that is not ready in time and answers the stem\'s signal with 0 is rolled back, not taken for one its owner stopped', async () => {
  const { dir, seed } = makeRepo({ 'body/main.ts': V1 });
  init(dir);
  const p = paths(dir);
  writeFiles(p.candidate, { 'body/main.ts': `${LEAVES_WITH_0}\nsetInterval(() => {}, 1000);\n` });
  const next = commitAll(p.candidate, 'never ready');
  process.env.TEST_NEXT = next;
  expect(await supervise({ root: dir, gates: () => PASS, readyTimeoutMs: 300, restartDelayMs: 0, log: () => {} })).toBe('stopped');
  const rollback = readEvents(p.journal).find((e) => e.type === 'generation.rolledback');
  expect(rollback).toMatchObject({ commit: next, to: seed });
  expect((rollback as { reason: string }).reason).toContain('was not ready within 0.3 s and was stopped');
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: seed, previous: null });
});

test('a promoted generation that leaves with 0 by itself before it is ready is given up like one that fell over', async () => {
  const r = await scenario('process.exit(0);\n', PASS);
  expect(r.state).toEqual({ current: r.seed, previous: null });
  expect(r.types).toContain('generation.rolledback');
});

test('with nothing to go back to, a generation that is not ready in time and leaves with 0 halts the supervisor, and it says why', async () => {
  const r = await seedOnly(`${LEAVES_WITH_0}\nsetInterval(() => {}, 1000);\n`, { readyTimeoutMs: 300 });
  expect(r.outcome).toBe('halted');
  expect(r.logs.join('\n')).toContain('was not ready within 0.3 s and there is nothing to roll back to');
});

test('a model changed in .env starts the body again also when the body answers the stem\'s signal with 0', async () => {
  const { dir } = makeRepo({ 'body/main.ts': `${HEAD}
${LEAVES_WITH_0}
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
appendEvent(journal, gen, { type: 'stimulus', source: 'test', text: String(process.env.TENERAL_MODEL) });
if (process.env.TENERAL_MODEL === 'second') setTimeout(() => process.exit(0), 50);
else setInterval(() => {}, 1000);
` });
  const p = paths(dir);
  const env = (model: string): string => `TENERAL_PROVIDER=openai\nTENERAL_BASE_URL=https://api.test/v1\nTENERAL_API_KEY=k\nTENERAL_MODEL=${model}\n`;
  writeFileSync(join(dir, '.env'), env('first'));
  const names = ['TENERAL_PROVIDER', 'TENERAL_BASE_URL', 'TENERAL_API_KEY', 'TENERAL_MODEL'] as const;
  const before = names.map((name) => process.env[name]);
  Object.assign(process.env, { TENERAL_PROVIDER: 'openai', TENERAL_BASE_URL: 'https://api.test/v1', TENERAL_API_KEY: 'k', TENERAL_MODEL: 'first' });
  const told = (): string[] => (existsSync(p.journal) ? readEvents(p.journal) : []).flatMap((e) => (e.type === 'stimulus' ? [e.text] : []));
  const owner = setInterval(() => {
    if (told().length === 0) return;
    clearInterval(owner);
    writeFileSync(join(dir, '.env'), env('second'));
  }, 20);
  try {
    expect(await supervise({ root: dir, ...QUIET, configPollMs: 20 })).toBe('stopped');
  } finally {
    clearInterval(owner);
    names.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; });
  }
  expect(told()).toEqual(['first', 'second']);
});

test('a commit that was promoted and rolled back twice is not tried a third time as it is; one the owner set aside is', async () => {
  const { ROLLBACK_LIMIT, SET_ASIDE, rolledBack } = await import('../../stem/supervisor');
  const { OWNER_REASON } = await import('../../keeper/back');
  expect(SET_ASIDE).toBe(OWNER_REASON);
  expect(ROLLBACK_LIMIT).toBe(2);
  const { dir, seed } = makeRepo({ 'body/main.ts': `${HEAD}
const before = readEvents(journal);
appendEvent(journal, gen, { type: 'generation.ready', commit: gen });
if (before.some((e) => e.type === 'mutation.rejected')) process.exit(0);
appendEvent(journal, gen, { type: 'mutation.requested', commit: process.env.TEST_NEXT, motive: 'again' });
process.exit(75);
` });
  init(dir);
  const p = paths(dir);
  // Passes whatever judges it, and never runs.
  writeFiles(p.candidate, { 'body/main.ts': 'process.exit(1);\n' });
  const next = commitAll(p.candidate, 'does not start');
  process.env.TEST_NEXT = next;
  let judged = 0;
  const logs: string[] = [];
  expect(await supervise({ root: dir, ...QUIET, gates: () => { judged += 1; return PASS; }, log: (line) => { logs.push(line); } })).toBe('stopped');
  const events = readEvents(p.journal);
  expect(rolledBack(next, events)).toBe(2);
  expect(judged).toBe(2);
  const refusal = events.find((e) => e.type === 'mutation.rejected');
  expect(refusal).toMatchObject({ commit: next, gate: 'rolledback' });
  expect((refusal as { output: string }).output).toContain('was promoted and rolled back 2 times');
  expect(JSON.parse(readFileSync(p.state, 'utf8'))).toEqual({ current: seed, previous: null });
  // The owner's own sending back is no fault of the commit's.
  const ev = (reason: string) => ({ type: 'generation.rolledback', commit: 'c', to: 'b', reason, gen: 'b', v: 1, id: reason, ts: '2027-01-01T00:00:00.000Z' }) as ReturnType<typeof readEvents>[number];
  expect(rolledBack('c', [ev(OWNER_REASON), ev(OWNER_REASON), ev('exited with 1 before it was ready')])).toBe(1);
});

// --- a gate run that could not be made ---

test('a gate run that could not be made is not held against the commit: asked again any number of times, slower each time, and never the reason to stop', async () => {
  const rounds = REJECTION_LIMIT + 2;
  const r = await seedOnly(asksFor("'c'.repeat(40)", rounds), {
    gates: () => ({ ok: false, gate: 'packages', output: 'the registry could not be reached', fault: true }), restartDelayMs: 10,
  });
  expect(r.outcome).toBe('stopped');
  expect(r.events.filter((e) => e.type === 'mutation.rejected')).toHaveLength(rounds);
  const waits = r.logs.filter((l) => l.includes('rejected at gate')).map((l) => Number(/restarting in (\d+) ms/.exec(l)![1]));
  expect(waits).toEqual([10, 20, 30, 40, 50]);
});

// --- what the stem itself loads of the agent's own code ---

test('a mutation of the agent\'s own code that the stem loads is handed over like another stem and put on trial, with no word of the owner needed; one the stem does not load is not', async () => {
  const stem = {
    'stem/main.ts': "import { provider } from '../brain/providers';\nimport type { Past } from '../brain/past';\nexport const stem = provider;\n",
    'brain/providers.ts': "import { text } from '../body/text';\nexport const provider = text;\n",
    'body/text.ts': 'export const text = 1;\n',
    'brain/past.ts': 'export interface Past { at: number }\n',
  };
  const install = (change: Record<string, string>) => {
    const { dir, seed } = makeRepo({ 'body/main.ts': V1, ...stem });
    init(dir);
    const p = paths(dir);
    writeFiles(p.candidate, { 'body/main.ts': `${V1}\n// v2`, ...change });
    const next = commitAll(p.candidate, 'v2');
    process.env.TEST_NEXT = next;
    return { dir, p, seed, next };
  };
  // Two steps away from where the stem starts, and a file the agent changes on its own word.
  const loaded = install({ 'body/text.ts': 'export const text = 2;\n' });
  const { protectedDiff, stemDiff } = await import('../../immune/gates');
  expect(protectedDiff(loaded.dir, loaded.seed, loaded.next)).toEqual([]);
  expect(stemDiff(loaded.dir, loaded.seed, loaded.next)).toEqual(['body/text.ts']);
  expect(await supervise({ root: loaded.dir, ...QUIET })).toBe('relaunch');
  expect(JSON.parse(readFileSync(loaded.p.trial, 'utf8'))).toEqual({ generation: loaded.next, previous: loaded.seed });
  expect(JSON.parse(readFileSync(loaded.p.state, 'utf8'))).toEqual({ current: loaded.next, previous: loaded.seed });
  // Named only as a type, which loads nothing when the stem runs; and the body's own start, which the stem never loads.
  const apart = install({ 'brain/past.ts': 'export interface Past { at: string }\n' });
  expect(stemDiff(apart.dir, apart.seed, apart.next)).toEqual([]);
  expect(await supervise({ root: apart.dir, ...QUIET })).toBe('stopped');
  expect(existsSync(apart.p.trial)).toBe(false);
});

// --- what is not in a commit does not stay in live ---

test('each start removes from live a repository of its own left there, a real node_modules anywhere, and a directory where the packages are linked', async () => {
  const { dir } = makeRepo({ 'body/main.ts': readyThenExit(0) });
  init(dir);
  const p = paths(dir);
  writeFiles(join(p.live, 'cloned'), { 'README.md': 'something cloned here\n' });
  git(join(p.live, 'cloned'), 'init', '-q');
  writeFiles(p.live, { 'tools/node_modules/stray/index.js': 'x\n', 'body/node_modules/unpinned/index.js': 'x\n' });
  const logs: string[] = [];
  expect(await supervise({ root: dir, ...QUIET, log: (line) => { logs.push(line); } })).toBe('stopped');
  expect(existsSync(join(p.live, 'cloned'))).toBe(false);
  expect(existsSync(join(p.live, 'tools'))).toBe(false);
  expect(existsSync(join(p.live, 'body', 'node_modules'))).toBe(false);
  expect(logs.join('\n')).toContain('is a directory nobody pinned');
});

test('the install is told of packages in its node_modules that its lock does not name', async () => {
  const { strayModules } = await import('../../immune/gates');
  const { dir } = makeRepo({ 'body/main.ts': readyThenExit(0) });
  writeFiles(dir, {
    'bun.lock': '{\n  "lockfileVersion": 1,\n  "packages": {\n    "typescript": ["typescript@7.0.2", "", {}, "sha512-a=="],\n    "@types/bun": ["@types/bun@1.4.4", "", {}, "sha512-b=="],\n    "typescript/inner": ["inner@1.0.0", "", {}, "sha512-c=="],\n  }\n}\n',
    'node_modules/typescript/package.json': '{}', 'node_modules/@types/bun/package.json': '{}', 'node_modules/.bin/tsc': '',
  });
  expect(strayModules(dir)).toEqual({ names: [], more: 0 });
  writeFiles(dir, { 'node_modules/left-pad/package.json': '{}', 'node_modules/@types/react/package.json': '{}', 'node_modules/inner/package.json': '{}' });
  expect(strayModules(dir)).toEqual({ names: ['@types/react', 'inner', 'left-pad'], more: 0 });
  expect(strayModules(dir, 2)).toEqual({ names: ['@types/react', 'inner'], more: 1 });
  const logs: string[] = [];
  expect(await supervise({ root: dir, ...QUIET, log: (line) => { logs.push(line); } })).toBe('stopped');
  expect(logs.join('\n')).toContain('holds packages the install\'s lock does not name: @types/react, inner, left-pad');
  // Without a lock nothing can be said, and nothing is.
  expect(strayModules(makeRepo({ 'body/main.ts': 'x' }).dir)).toEqual({ names: [], more: 0 });
});

// --- what must be on the disk ---

test('the state and the trial are written whole or not at all, and nothing is left beside them', async () => {
  const { writeDurably } = await import('../../stem/supervisor');
  const { dir } = makeRepo({ 'body/main.ts': 'x' });
  const file = join(dir, '.teneral', 'deep', 'state.json');
  writeDurably(file, 'one\n');
  writeDurably(file, 'two\n');
  expect(readFileSync(file, 'utf8')).toBe('two\n');
  expect(readdirSync(join(dir, '.teneral', 'deep'))).toEqual(['state.json']);
});

test('a body that cannot be recorded for a later supervisor is not left running', async () => {
  const pidFile = join(realpathSync(require('node:os').tmpdir()), `teneral-unrecorded-${process.pid}-${Date.now()}`);
  const { dir } = makeRepo({ 'body/main.ts': `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n` });
  init(dir);
  const p = paths(dir);
  // Where the record is written aside there is a directory: the write fails.
  mkdirSync(`${p.child}.tmp`);
  const logs: string[] = [];
  expect(await supervise({ root: dir, ...QUIET, log: (line) => { logs.push(line); } })).toBe('halted');
  expect(logs.join('\n')).toContain('cannot record the body of generation');
  // It may not have got as far as saying who it was; when it did, it is gone.
  if (existsSync(pidFile)) expect(() => process.kill(Number(readFileSync(pidFile, 'utf8')), 0)).toThrow();
  expect(existsSync(p.child)).toBe(false);
});
