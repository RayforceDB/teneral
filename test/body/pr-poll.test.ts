import { test, expect, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { journalPast } from '../../brain/past';
import { followUps } from '../../brain/agenda';
import { work, dueWorkOf, workDueAtOf } from '../../body/work';
import type { Tool, ToolContext } from '../../body/tools';
import { prPoll, withReviewedHash } from '../../body/pr-poll';
import { prDigest } from '../../body/pr-digest';

const repo = 'example/project', pr = 12;
const value = { repo, pr, head: 'a'.repeat(40), state: 'OPEN', mergedAt: null, decision: null, ci: 'SUCCESS',
  checks: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  reviews: [], threads: [], comments: [], incomplete: [], status: 'read' };
const prWatch = { repo, pr, reviewedHash: prDigest(value, repo, pr)! };
const update = { status: 'waiting', task: 'Review https://github.com/example/project/pull/12', next: 'CI', check: 7, prWatch };
const tool = (run: Tool['run']) => ({ spec: { name: 'pr_monitor' }, run }) as Tool;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true }); });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'pr-poll-'));
  dirs.push(dir);
  const journal = join(dir, 'journal.jsonl');
  const ctx = { journal, gen: 'g', past: journalPast(journal) } as ToolContext;
  const held = () => ctx.past.known();
  const due = () => workDueAtOf(held())!;
  const look = (poll: ReturnType<typeof prPoll>, now = due()) => dueWorkOf(journal, 'g', now, held(), poll);
  return { journal, ctx, held, due, look };
}

test('only an explicit independent timer can watch, never a URL', async () => {
  const { ctx, look } = setup();
  for (const extra of [{ check: undefined }, { status: 'queued' }, { ownerAsk: 'approve' }, { after: 'other' },
    ...[{ repo: '../x' }, { pr: -2 }, { reviewedHash: 'no' }, { command: 'anything' }].map(x => ({ prWatch: { ...prWatch, ...x } }))]) {
    await expect(work.run({ ...update, ...extra }, ctx)).rejects.toThrow();
  }
  await work.run(update, ctx);
  await work.run({ ...update, prWatch: undefined }, ctx);
  expect(look(() => { throw Error('unexpected poll'); })?.source).toBe('work');
});

test('model sees a recomputed hash, and no purported hash for an incomplete result', async () => {
  const { ctx } = setup();
  for (const incomplete of [[], ['reviews']]) {
    const wrapped = withReviewedHash(tool(async () => JSON.stringify({ ...value, incomplete, reviewedHash: 'untrusted' })));
    const out = JSON.parse(await wrapped.run({ repo, pr }, ctx));
    expect(out.reviewedHash).toBe(incomplete.length ? undefined : prWatch.reviewedHash);
  }
});

test('a complete unchanged read checkpoints the interval across process restarts without a turn', async () => {
  const { journal, ctx, due, look, held } = setup();
  await work.run(update, ctx);
  const at = due();
  let calls = 0;
  const monitor = tool(async args => { calls++; expect(args).toEqual({ repo, pr }); return JSON.stringify(value); });
  const poll = prPoll(() => monitor, ctx);
  expect(look(poll, at - 1)).toBeNull();
  expect(calls).toBe(0);
  expect(followUps(held(), at)).toHaveLength(0);
  expect(look(poll)).toBeNull();
  expect(look(poll)).toBeNull();
  await Bun.sleep(1);
  expect(look(poll, at + 1000)).toBeNull();
  expect(calls).toBe(1);
  const next = at + 1000 + 420000;
  expect(due()).toBe(next);
  // New process, no in-memory state: replay the same journal twice.
  const script = `
    import { journalPast } from './brain/past';
    import { dueWorkOf, workDueAtOf } from './body/work';
    import { prPoll } from './body/pr-poll';
    const journal = ${JSON.stringify(journal)}, past = journalPast(journal);
    const at = workDueAtOf(past.known());
    let calls = 0;
    const monitor = { spec: { name: 'pr_monitor' }, run: async () => { calls++; return ${JSON.stringify(JSON.stringify(value))}; } };
    const poll = prPoll(() => monitor, { past });
    const look = now => dueWorkOf(journal, 'restart', now, past.known(), poll);
    if (look(at - 1) || calls || look(at)) throw Error('premature');
    await Bun.sleep(1);
    if (look(at) || calls !== 1) throw Error('unexpected wake or read count');
    console.log(workDueAtOf(past.known()));`;
  for (let n = 1; n <= 2; n++) {
    const child = Bun.spawnSync([process.execPath, '-e', script]);
    expect(child.stderr.toString()).toBe('');
    expect(child.exitCode).toBe(0);
    expect(Number(child.stdout.toString())).toBe(next + n * 420000);
  }
});

test('fail open on changed, incomplete, invalid, unavailable and failed reads', async () => {
  for (const monitor of [undefined, tool(async () => { throw Error('offline'); }), tool(async () => 'bad'),
    ...[{ head: 'b'.repeat(40) }, { incomplete: ['threads'] }, { pr: 13 }].map(change => tool(async () => JSON.stringify({ ...value, ...change })))]) {
    const { ctx, look, held } = setup();
    await work.run(update, ctx);
    const poll = prPoll(() => monitor, ctx);
    if (monitor) { expect(look(poll)).toBeNull(); await Bun.sleep(1); }
    expect(look(poll)?.source).toBe('work');
    expect(held().intentions[0]!.work!.prWatch).toBeUndefined();
  }
});

test('late success cannot suppress after timeout or after a same-target revision', async () => {
  for (const timeout of [true, false]) {
    const { ctx, look } = setup();
    const late = Promise.withResolvers<string>();
    let calls = 0;
    let signal: AbortSignal | undefined;
    const monitor = tool(async (_, __, stop) => { signal = stop; return ++calls === 1 ? late.promise : 'invalid'; });
    const poll = prPoll(() => monitor, ctx, timeout ? 5 : 15000);
    await work.run(update, ctx);
    expect(look(poll)).toBeNull();
    if (timeout) { await Bun.sleep(20); expect(signal?.aborted).toBe(true); }
    else await work.run(update, ctx);
    late.resolve(JSON.stringify(value));
    await Bun.sleep(1);
    if (!timeout) { expect(look(poll)).toBeNull(); await Bun.sleep(1); }
    expect(look(poll)?.source).toBe('work');
    expect(calls).toBe(timeout ? 1 : 2);
  }
});

test('same due times: only opted-in identical reads avoid a work turn', async () => {
  for (const watched of [false, true]) {
    const { ctx, look, due } = setup();
    let calls = 0, wakes = 0;
    const monitor = tool(async () => { calls++; return JSON.stringify(value); });
    const poll = prPoll(() => monitor, ctx);
    const request = { ...update, prWatch: watched ? prWatch : undefined };
    await work.run(request, ctx);
    const at = due();
    for (let i = 0; i < 4; i++) {
      const now = at + i * 420000;
      const result = look(poll, now);
      if (watched) {
        expect(result).toBeNull();
        await Bun.sleep(1);
        expect(look(poll, now)).toBeNull();
        expect(due()).toBe(now + 420000);
      } else {
        expect(result?.source).toBe('work');
        wakes++;
        await monitor.run({repo,pr},ctx);
        await work.run(request, ctx);
      }
    }
    expect(calls).toBe(4);
    expect(wakes).toBe(watched ? 0 : 4);
  }
});

test('backlog starts at most two kit calls and resumes when a slot opens', async () => {
  const { ctx, held } = setup();
  await work.run(update, ctx);
  const item = held().intentions[0]!;
  const gate = Promise.withResolvers<string>();
  let calls = 0;
  const monitor = tool(async () => { calls++; return gate.promise; });
  const poll = prPoll(() => monitor, ctx);
  const items = Array.from({length: 9}, (_, n) => ({...item, id: String(n), work: {...item.work!, prWatch: {...prWatch, pr: n + 1}}}));
  for (const i of items) expect(poll(i)).toBe('pending');
  gate.resolve('invalid');
  expect(calls).toBe(2);
  await Bun.sleep(1);
  expect(poll(items[2]!)).toBe('pending');
  expect(calls).toBe(3);
});

test('a timely result survives a delayed scheduler beat', async () => {
  const { ctx, look, due } = setup();
  await work.run(update, ctx);
  const at = due();
  const monitor = tool(async () => JSON.stringify(value));
  const poll = prPoll(() => monitor, ctx, 10);
  expect(look(poll)).toBeNull();
  await Bun.sleep(30);
  expect(look(poll, at + 30)).toBeNull();
  expect(due()).toBe(at + 30 + 420000);
});
