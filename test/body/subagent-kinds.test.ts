import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Driver, TurnEnd, TurnSpec } from '../../body/driver';
import { Subagents, endedSubagent, subagentTool, subagents, tiersFrom } from '../../body/subagents';
import { TOOLS } from '../../body/tools';
import { appendEvent, readEvents } from '../../brain/journal';
import type { Provider } from '../../brain/provider';

const git = (dir: string, ...args: string[]): string => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const repo = (dir: string): string => {
  spawnSync('git', ['init', '--quiet', '-b', 'main', dir]);
  writeFileSync(join(dir, 'kept.txt'), 'committed\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'first');
  return dir;
};
/** What was said to the worker in its own journal, in order. */
const toldTo = (spec: TurnSpec): string[] => readEvents(spec.journal).flatMap((e) => (e.type === 'stimulus' ? [e.text] : []));

/** An agent with a kind of worker beside its own, `other`, whose turns are `turn`. */
function life(turn: (spec: TurnSpec, n: number) => Promise<TurnEnd> | TurnEnd, ready: () => ReturnType<Driver['ready']> = () => ({ ok: true })) {
  const root = mkdtempSync(join(tmpdir(), 'teneral-kinds-'));
  const workspace = repo(join(root, 'candidate'));
  const journal = join(root, 'journal.jsonl');
  appendEvent(journal, 'g1', { type: 'stimulus', source: 'terminal', text: 'go' });
  const seen: TurnSpec[] = [];
  const never: Provider = async () => { throw new Error('no subagent of its own is started here'); };
  const other: Driver = { name: 'other', ready, turn: async (spec) => { seen.push(spec); return turn(spec, seen.length); } };
  const body = (gen = 'g1'): Subagents => new Subagents({
    notes: () => readEvents(journal), budgetChars: 200_000,
    journal, gen, workspace, dir: join(root, 'subagents'), provider: never, tools: TOOLS, id: 'me', more: [other],
    tiers: tiersFrom({ other: { light: { model: 'small', effort: 'low' }, heavy: { model: 'big', effort: 'high' } } }),
  });
  const all = body();
  const record = (name: string) => subagents(readEvents(journal)).get(name);
  const until = async (what: string, done: () => boolean): Promise<void> => {
    for (let i = 0; i < 500; i++) { if (done()) return; await Bun.sleep(10); }
    throw new Error(`never: ${what}`);
  };
  const rests = (name: string, turns: number) => until(`${name} rests after ${turns}`, () => record(name)?.resting === true && record(name)?.turns === turns && record(name)?.state === 'ended');
  /** The agent is told of what ended, as the heart does it. */
  const told = (): string => endedSubagent(journal, 'g1', readEvents(journal))?.text ?? '';
  return { root, workspace, journal, all, body, seen, record, until, rests, told };
}

/** A worker that commits one thing, leaves another uncommitted, and answers. */
const works = (spec: TurnSpec, n: number): TurnEnd => {
  writeFileSync(join(spec.work!, `made${n}.txt`), `turn ${n}\n`);
  git(spec.work!, 'add', '-A');
  git(spec.work!, 'commit', '--quiet', '-m', `turn ${n}: its own commit`);
  writeFileSync(join(spec.work!, `left${n}.txt`), 'not committed\n');
  spec.spent.input += 100; spec.spent.output += 10; spec.spent.requests += 1;
  return { outcome: 'returned', report: `did turn ${n}`, session: 'session-1' };
};

test('a worker of another kind works in a copy at a tier, comes back as its own commits, and rests with its copy and its session', async () => {
  const l = life(works);
  writeFileSync(join(l.workspace, 'draft.txt'), 'the agent\'s work in progress\n');
  expect(l.all.start('coder', 'Make things.', { who: 'other', tier: 'heavy' })).toContain('Started coder. It is other at the tier heavy, in a copy of your workspace');
  await l.rests('coder', 1);
  const spec = l.seen[0]!;
  expect([spec.model, spec.effort, spec.session]).toEqual(['big', 'high', undefined]);
  expect(toldTo(spec)).toEqual(['Make things.']);
  expect(existsSync(join(spec.work!, 'draft.txt'))).toBe(true);
  expect(existsSync(join(l.workspace, 'made1.txt'))).toBe(false);
  const r = l.record('coder')!;
  expect(r).toMatchObject({ who: 'other', tier: 'heavy', state: 'ended', resting: true, outcome: 'returned', turns: 1, session: 'session-1', branch: 'subagent/coder', report: 'did turn 1', charged: { input: 100, output: 10, cached: 0, requests: 1 } });
  // Another plan pays: nothing of it is the agent's own tokens.
  expect(r.usage).toBeUndefined();
  // Its own commit as it made it, and one more for what it left uncommitted, on top of where the copy began.
  expect(git(l.workspace, 'log', '--format=%s', `${r.base}..${r.head}`).split('\n')).toEqual(['What was left uncommitted at the end of the turn', 'turn 1: its own commit']);
  expect(git(l.workspace, 'rev-parse', 'subagent/coder')).toBe(r.head!);
  // The copy stays: its session belongs to that directory.
  expect(existsSync(join(spec.work!, '.git'))).toBe(true);
  const told = l.told();
  expect(told).toContain('A turn of your worker coder (other, heavy) has finished.');
  expect(told).toContain(`the commits ${r.base!.slice(0, 12)}..${r.head!.slice(0, 12)}, which is this result exactly`);
  expect(told).toContain('It rests, with its copy and its session: subagent message coder goes on with it');
  expect(told).toContain('--- report ---\ndid turn 1');
  expect(l.all.list()).toContain('coder (other, heavy): rests after 1 turn (returned), branch subagent/coder');
});

test('a message to one that rests is its next turn, in the same copy and session, at another tier when one is named', async () => {
  const l = life(works);
  l.all.start('coder', 'Make things.', { who: 'other' });
  await l.rests('coder', 1);
  l.told();
  const first = l.record('coder')!;
  expect(l.all.message('coder', 'Now the second thing.', 'light')).toBe('coder goes on, at the tier light. You are woken when its turn ends.');
  await l.rests('coder', 2);
  const [one, two] = l.seen;
  // No tier was named at the start, so it began at the standard one, for which this kind names no model.
  expect([one!.model, one!.session]).toEqual([undefined, undefined]);
  expect([two!.model, two!.effort, two!.session, two!.work]).toEqual(['small', 'low', 'session-1', one!.work]);
  expect(toldTo(two!)).toEqual(['Make things.', 'Now the second thing.']);
  const r = l.record('coder')!;
  expect(r).toMatchObject({ turns: 2, tier: 'light', report: 'did turn 2', charged: { input: 200, output: 20, cached: 0, requests: 2 } });
  // The same beginning, a later head: the branch moved with the turn.
  expect(r.base).toBe(first.base!);
  expect(r.head).not.toBe(first.head!);
  expect(git(l.workspace, 'show', 'subagent/coder:made2.txt')).toBe('turn 2');
  expect(l.told()).toContain('A turn of your worker coder (other, light) has finished.');
});

test('what is said to one in the middle of a turn is kept and is its next turn at once; a stop ends the turn and it rests', async () => {
  let release: () => void = () => {};
  const l = life(async (spec, n) => {
    if (n === 1) await new Promise<void>((resolve) => { release = resolve; });
    if (n === 3) await new Promise<void>((resolve) => { spec.signal.addEventListener('abort', () => resolve(), { once: true }); });
    return { outcome: spec.signal.aborted ? spec.why() ?? 'stopped' : 'returned', report: `turn ${n}`, session: 's' };
  });
  l.all.start('coder', 'First.', { who: 'other' });
  await l.until('it runs', () => l.seen.length === 1);
  expect(l.all.message('coder', 'And this too.')).toBe('Kept for coder: it is in the middle of a turn, and this is its next turn when that one ends.');
  expect(() => l.all.message('coder', 'x', 'heavy')).toThrow('change the tier with a message when it rests');
  release();
  await l.rests('coder', 2);
  expect(toldTo(l.seen[1]!)).toEqual(['First.', 'And this too.']);
  expect(l.seen[1]!.session).toBe('s');
  // One result for the agent, of the turn that answered what it said last.
  expect(l.record('coder')!.report).toBe('turn 2');

  expect(l.told()).toContain('turn 2');
  l.all.message('coder', 'Go on for a long time.');
  await l.until('the third turn runs', () => l.seen.length === 3);
  expect(l.all.stop('coder')).toContain("Stopping coder's turn");
  await l.rests('coder', 3);
  expect(l.record('coder')).toMatchObject({ outcome: 'stopped', resting: true });
  expect(() => l.all.stop('coder')).toThrow('coder rests, and is in no turn to stop: close it when you are done with it');
});

test('close ends a worker that rests, with whether its work was taken; its copy goes, its branch stays, and it is not gone on with', async () => {
  const l = life(works);
  l.all.start('coder', 'Make things.', { who: 'other' });
  await l.rests('coder', 1);
  const copy = l.seen[0]!.work!;
  expect(() => l.all.close('coder', 'maybe', 'x')).toThrow('outcome is taken');
  expect(() => l.all.close('coder', 'taken', '')).toThrow('why is a line');
  expect(l.told()).toContain('did turn 1');
  expect(l.all.close('coder', 'taken', 'It did what was asked and the tests pass.')).toContain('Closed coder as taken. Its branch subagent/coder');
  await l.until('the copy is gone', () => !existsSync(copy));
  expect(l.record('coder')).toMatchObject({ state: 'told', closed: 'taken', why: 'It did what was asked and the tests pass.' });
  expect(l.record('coder')!.resting).toBeUndefined();
  expect(git(l.workspace, 'rev-parse', '--verify', 'subagent/coder')).not.toBe('');
  expect(l.all.list()).not.toContain('coder');
  expect(l.all.list(true)).toContain('coder (other, standard): closed as taken');
  expect(() => l.all.message('coder', 'more')).toThrow('coder was closed: start another, with from: coder');
  expect(() => l.all.close('coder', 'dropped', 'again')).toThrow('coder is closed already');
  // Its branch is never written over by another of its name.
  expect(() => l.all.start('coder', 'Again.', { who: 'other' })).toThrow('the branch subagent/coder');
});

test('a worker takes over from another: it begins where that one\'s branch stands, in the same repository, and is told what the other reported', async () => {
  const l = life(works);
  const elsewhere = repo(join(l.root, 'another-project'));
  expect(() => l.all.start('a', 'x', { who: 'other', where: join(l.root, 'nowhere') })).toThrow('is not the top of a git checkout');
  l.all.start('writer', 'Write it.', { who: 'other', where: elsewhere });
  await l.rests('writer', 1);
  const writer = l.record('writer')!;
  expect(writer.where).toBe(elsewhere);
  // Its branch came back to the repository it was copied from, not to the agent's workspace.
  expect(git(elsewhere, 'rev-parse', 'subagent/writer')).toBe(writer.head!);
  expect(spawnSync('git', ['rev-parse', '--verify', '--quiet', 'subagent/writer'], { cwd: l.workspace }).status).not.toBe(0);

  expect(l.all.start('reviewer', 'Review it.', { who: 'other', from: 'writer' })).toContain("begun where writer's branch stands");
  await l.rests('reviewer', 1);
  const spec = l.seen[1]!;
  expect(toldTo(spec)[0]).toContain('--- what the worker before you reported; it is a worker\'s word, checked by nobody ---\ndid turn 1\n--- your task ---\nReview it.');
  // What the writer made is there, and the reviewer's work stands on it.
  expect(existsSync(join(spec.work!, 'made1.txt'))).toBe(true);
  const reviewer = l.record('reviewer')!;
  expect(reviewer).toMatchObject({ where: elsewhere, base: writer.head! });
  // The writer is not closed by it: it is told what the reviewer found.
  expect(l.record('writer')!.resting).toBe(true);
  expect(l.told()).toContain('did turn 1');
  expect(l.all.message('writer', 'The reviewer found this.')).toContain('writer goes on');
  await l.rests('writer', 2);
});

test('a body that ends in the middle of a turn leaves a worker that rests, cut off, and a message goes on with its session', async () => {
  const l = life(async (spec, n) => {
    if (n === 1) {
      writeFileSync(join(spec.dir, 'session'), 'session-9\n');
      writeFileSync(join(spec.work!, 'half.txt'), 'half done\n');
      await new Promise<void>((resolve) => { spec.signal.addEventListener('abort', () => resolve(), { once: true }); });
      return { outcome: spec.why() ?? 'stopped', report: '' };
    }
    return { outcome: 'returned', report: 'went on', session: spec.session! };
  });
  l.all.start('coder', 'Long work.', { who: 'other' });
  await l.until('it runs', () => l.seen.length === 1);
  l.all.stopAll();
  await Bun.sleep(50);
  expect(l.record('coder')!.state).toBe('running');
  // Another body, of another generation: the worker's program is not the body's code.
  const next = l.body('g2');
  expect(next.recover()).toEqual({ resumed: [], closed: ['coder'] });
  const r = l.record('coder')!;
  expect(r).toMatchObject({ state: 'ended', resting: true, outcome: 'cut_off', session: 'session-9', branch: 'subagent/coder' });
  expect(git(l.workspace, 'show', 'subagent/coder:half.txt')).toBe('half done');
  expect(l.told()).not.toBe('');
  expect(next.message('coder', 'Go on.')).toContain('coder goes on');
  await l.rests('coder', 2);
  expect(l.seen[1]!.session).toBe('session-9');
  expect(l.record('coder')!.report).toBe('went on');
});

test('what is not for another kind is refused in words, and a kind that is not ready says why', async () => {
  let ready: ReturnType<Driver['ready']> = { ok: false, why: 'It is not signed in: your owner signs it in with ./one setup codex' };
  const l = life(works, () => ready);
  const start = (kind: Record<string, unknown>) => l.all.start('w', 'Task.', kind);
  expect(() => start({ who: 'other' })).toThrow('It is not signed in');
  ready = { ok: true };
  expect(() => start({ who: 'nobody' })).toThrow('who is one of: own, other');
  expect(() => start({ who: 'other', tier: 'huge' })).toThrow('tier is one of: light, standard, heavy');
  expect(() => start({ where: '/other' })).toThrow('where is for a worker of another kind');
  expect(() => start({ who: 'other', from: 'ghost' })).toThrow('no subagent named ghost to take over from');
  expect(() => l.all.close('ghost', 'taken', 'x')).toThrow('no subagent named ghost');
  // The tool hands all of it through.
  const tool = subagentTool(l.all);
  expect(await tool.run({ action: 'start', name: 'viatool', task: 'Task.', who: 'other', tier: 'light' }, {} as never)).toContain('Started viatool. It is other at the tier light');
  await l.rests('viatool', 1);
  l.told();
  expect(await tool.run({ action: 'close', name: 'viatool', outcome: 'dropped', why: 'Only a trial.' }, {} as never)).toContain('Closed viatool as dropped');
});

test('neither kind can take a resting name before or after report delivery', async () => {
  const l = life(() => ({ outcome: 'returned', report: 'Saved.' }));
  l.all.start('reader', 'Read.', { who: 'other' });
  await l.rests('reader', 1);
  for (const who of ['other', 'own']) expect(() => l.all.start('reader', 'Replace.', { who })).toThrow('pending report');
  expect(l.told()).toContain('Saved.');
  for (const who of ['other', 'own']) expect(() => l.all.start('reader', 'Replace.', { who })).toThrow('rests');
  l.all.close('reader', 'taken', 'Read.');
});

for (const action of ['close', 'message'] as const) {
  test(`${action} preserves a resting worker's pending report across restart`, async () => {
    const l = life((_, n) => ({ outcome: 'returned', report: `answer ${n}` }));
    l.all.start('reader', 'Read.', { who: 'other' });
    await l.rests('reader', 1);
    const next = l.body('g2');
    const act = () => action === 'close' ? next.close('reader', 'taken', 'Read.') : next.message('reader', 'More.');
    expect(() => act()).toThrow('pending report');
    expect(l.told()).toContain('answer 1');
    expect(l.told()).toBe('');
    act();
    if (action === 'message') {
      await l.rests('reader', 2);
      expect(toldTo(l.seen[1]!)).toEqual(['Read.', 'More.']);
      expect(l.told()).toContain('answer 2');
    } else expect(l.record('reader')?.closed).toBe('taken');
    expect(l.told()).toBe('');
  });
}
