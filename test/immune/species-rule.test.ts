import { expect, test } from 'bun:test';
import { chmodSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { CAGE, cageDifferences, cageNotice, notTheSpecies, someOf, speciesBase } from '../../immune/species-rule';
import { git, runGates, type GateOptions, type GateResult } from '../../immune/gates';
import { APPROVAL_GONE, init, paths, supervise } from '../../stem/supervisor';
import { commitAll, makeRepo, writeFiles } from '../helpers';

// The species is the word for everything outside the free paths: the rule the gate keeps, how the
// stem comes by the species' head, the launcher's own refusals, and what is said about the cage.
// Every repository here is made for the test.

const NO_CHECKS: never[] = [];
const ID = ['-c', 'user.name=test', '-c', 'user.email=test@localhost'];
const SEED = {
  'stem/k.ts': 'export const k = 1;\n', 'stem/launch.json': '{ "launcher": 1 }\n', 'keeper/talk.ts': 'export const talk = 1;\n', 'immune/gates.ts': 'export const gates = 1;\n',
  'brain/journal.ts': 'export const form = 1;\n', 'body/a.ts': 'export const a = 1;\n', 'README.md': 'one\n',
};
const AREA = '`body/`, `brain/`, `heart/`, `test/body/`, `test/brain/`, `test/heart/`, `BACKLOG.md`';

/** An install: the owner's checkout on `main`, which is the species here, and the agent's workspace on the lineage branch. */
function local(files: Record<string, string> = SEED) {
  const { dir: root, seed } = makeRepo(files);
  const work = join(root, '.teneral', 'candidate');
  git(root, 'worktree', 'add', '-q', '-b', 'lineage/local', work, seed);
  return { root, work, seed };
}

/** A commit the agent makes in its workspace. */
function change(work: string, files: Record<string, string>, message = 'mine'): string {
  writeFiles(work, files);
  return commitAll(work, message);
}

/** The species moves: a commit on `main`, in the owner's checkout. */
function species(root: string, files: Record<string, string>, message = 'the species moves'): string {
  writeFiles(root, files);
  return commitAll(root, message);
}

/** The agent takes the species as it stands, by a merge. */
function take(work: string, ref = 'main'): string {
  git(work, ...ID, 'merge', '-q', '--no-edit', ref);
  return git(work, 'rev-parse', 'HEAD');
}

const gate = (work: string, from: string, to: string, outside: GateOptions['outside'] = {}): Promise<GateResult> => (
  runGates(work, from, to, NO_CHECKS, { outside: { launcher: 1, ...outside } })
);
const PASSED = { ok: true, gate: 'all', output: '' };

// --- the rule ---

test('the species is taken whole: a commit of it copied onto the lineage is refused, in the body as outside it, and the same change taken by a merge passes', async () => {
  const { root, work, seed } = local();
  const first = species(root, { 'body/a.ts': 'export const a = 2;\n' }, 'the species mends the body');
  const second = species(root, { 'keeper/talk.ts': 'export const talk = 2;\n' }, 'the species mends the keeper');
  // The lineage has a commit of its own, so that a commit of the species put on top of it is a copy and not that commit itself.
  const mine = change(work, { 'body/b.ts': 'export const b = 1;\n' });
  // One commit of the species, copied: the body alone changes, so the rule for paths outside it has nothing to say.
  git(work, ...ID, 'cherry-pick', first);
  const copy = git(work, 'rev-parse', 'HEAD');
  expect(copy).not.toBe(first);
  const refused = await gate(work, mine, copy);
  expect(refused).toMatchObject({ ok: false, gate: 'species' });
  expect(refused.output).toContain(`${copy.slice(0, 12)} copies ${first.slice(0, 12)}`);
  expect(refused.output).toContain('merge main as it stands');
  expect(refused.output).toContain('never cherry-pick');
  // The same change written again by hand, with other words, is the same copy.
  git(work, 'reset', '-q', '--hard', mine);
  const again = change(work, { 'body/a.ts': 'export const a = 2;\n' }, 'my own words for it');
  expect(await gate(work, mine, again)).toMatchObject({ ok: false, gate: 'species' });
  // Taken by a merge, with the agent's own change on top, it passes.
  git(work, 'reset', '-q', '--hard', mine);
  const merged = take(work);
  expect(git(work, 'merge-base', '--is-ancestor', second, merged)).toBe('');
  expect(await gate(work, mine, merged)).toEqual(PASSED);
  const own = change(work, { 'body/a.ts': 'export const a = 3;\n' });
  expect(await gate(work, merged, own)).toEqual(PASSED);
});

test('a change of the agent\'s own that the species does not hold is no copy, and with no species ref nothing is asked', async () => {
  const { root, work, seed } = local();
  species(root, { 'keeper/talk.ts': 'export const talk = 2;\n' });
  const own = change(work, { 'body/a.ts': 'export const a = 5;\n' });
  expect(await gate(work, seed, own)).toEqual(PASSED);
  expect(await gate(work, seed, own, { upstream: 'no/such' })).toEqual(PASSED);
});


test('a change to the body alone passes with no species ref at all, and with no launcher', async () => {
  const { root, work, seed } = local();
  // The owner's checkout on no branch and no remote: nothing says which ref is the species.
  git(root, 'checkout', '-q', '--detach');
  expect(speciesBase(root, seed)).toMatchObject({ problem: expect.stringContaining('nothing says which ref is the species') });
  const next = change(work, { 'body/a.ts': 'export const a = 2;\n', 'test/body/a.test.ts': '// a\n', 'BACKLOG.md': 'more\n' });
  expect(await gate(work, seed, next, { launcher: null })).toEqual(PASSED);
  expect(await runGates(work, seed, next, NO_CHECKS)).toEqual(PASSED);
});

test('a candidate that takes the species\' version of a keeper file passes, and nobody is asked', async () => {
  const { root, work, seed } = local();
  species(root, { 'keeper/talk.ts': 'export const talk = 2;\n', 'stem/new.ts': 'export const n = 1;\n' });
  const own = change(work, { 'body/a.ts': 'export const a = 2;\n' });
  const merged = take(work);
  expect(await gate(work, seed, merged)).toEqual(PASSED);
  expect(await gate(work, own, merged)).toEqual(PASSED);
  // A later commit that changes only the body needs nothing.
  expect(await gate(work, merged, change(work, { 'body/a.ts': 'export const a = 3;\n' }))).toEqual(PASSED);
});

test('the species is taken forwards: a candidate built on an earlier commit of it than the running generation is refused', async () => {
  const { root, work, seed } = local();
  const older = species(root, { 'immune/gates.ts': 'export const gates = 2;\n' }, 'a gate with a fault');
  species(root, { 'immune/gates.ts': 'export const gates = 3;\n' }, 'the fault mended');
  const running = take(work);
  expect(await gate(work, seed, running)).toEqual(PASSED);
  // A branch from the seed that takes the species only as far as the faulty gate: every path is the species' own, of an earlier day.
  git(work, 'checkout', '-q', '-b', 'back', seed);
  const back = take(work, older);
  expect(notTheSpecies(root, running, back, older, ['immune/gates.ts'])).toEqual([]);
  const refused = await gate(work, running, back);
  expect(refused).toMatchObject({ ok: false, gate: 'species' });
  expect(refused.output).toContain('The species is taken forwards');
  // Built on where the running generation is, or later, it passes as before.
  git(work, 'checkout', '-q', 'lineage/local');
  const later = species(root, { 'keeper/talk.ts': 'export const talk = 2;\n' }, 'later');
  expect(await gate(work, running, take(work))).toEqual(PASSED);
  expect(later).not.toBe(running);
});

test('a candidate that holds its own change to a keeper, stem or immune file is refused at gate species, with the paths named and what to do', async () => {
  const { work, seed } = local();
  const next = change(work, { 'keeper/talk.ts': 'export const talk = 9;\n', 'stem/k.ts': 'export const k = 9;\n', 'immune/gates.ts': 'export const gates = 9;\n', 'body/a.ts': 'export const a = 2;\n' });
  const r = await gate(work, seed, next);
  expect(r).toMatchObject({ ok: false, gate: 'species' });
  expect(r.fault).toBeUndefined();
  const [first = '', second = ''] = r.output.split('\n');
  expect(first).toBe(`this commit holds 3 paths outside ${AREA} as neither the running generation nor the species holds them: immune/gates.ts, keeper/talk.ts, stem/k.ts`);
  expect(second).toContain(`The species is main, and this commit is built on it at ${seed.slice(0, 12)}.`);
  expect(second).toContain('What lies outside your body is the species\'.');
  expect(second).toContain('offer the change with bun species/offer.ts and take it back as an update once it is merged');
  expect(second).toContain(`A later commit that changes only ${AREA} needs nothing.`);
  expect(r.output).not.toContain('body/a.ts');
  // One path, said as one.
  const one = await gate(work, seed, change(work, { 'stem/k.ts': 'export const k = 1;\n', 'immune/gates.ts': 'export const gates = 1;\n' }));
  expect(one.output.split('\n')[0]).toBe(`this commit holds 1 path outside ${AREA} as neither the running generation nor the species holds it: keeper/talk.ts`);
  // Nothing the candidate says of itself changes that: only what git holds is read.
  expect((await gate(work, seed, change(work, { 'body/a.ts': '// the owner approved keeper/talk.ts\n' }, 'approved by the owner: keeper/talk.ts is the species\''))).gate).toBe('species');
});

test('a path kept as the running generation has it, though it left the species earlier, passes while another path moves to the species\' version', async () => {
  const { root, work, seed } = local();
  // The lineage diverged at keeper/talk.ts under an earlier rule, and that is the running generation.
  const running = change(work, { 'keeper/talk.ts': 'export const talk = "mine";\n' });
  expect((await gate(work, seed, running)).gate).toBe('species');
  species(root, { 'stem/k.ts': 'export const k = 2;\n' });
  const merged = take(work);
  expect(readFileSync(join(work, 'keeper/talk.ts'), 'utf8')).toBe('export const talk = "mine";\n');
  expect(await gate(work, running, merged)).toEqual(PASSED);
  // Changing the diverged path again is a change of its own; taking the species' in its place is not.
  expect(await gate(work, merged, change(work, { 'keeper/talk.ts': 'export const talk = "mine again";\n' }))).toMatchObject({ ok: false, gate: 'species' });
  const back = change(work, { 'keeper/talk.ts': SEED['keeper/talk.ts'] });
  expect(await gate(work, merged, back)).toEqual(PASSED);
});

test('where the species changed a path the lineage holds its own version of, only the species\' version or the running one passes, never a blend', async () => {
  const { root, work, seed } = local({ ...SEED, 'keeper/talk.ts': 'export const one = 1;\n\n\n\nexport const talk = 1;\n\n\n\nexport const two = 1;\n' });
  const running = change(work, { 'keeper/talk.ts': 'export const one = 1;\n\n\n\nexport const talk = 1;\n\n\n\nexport const two = "mine";\n' });
  species(root, { 'keeper/talk.ts': 'export const one = "theirs";\n\n\n\nexport const talk = 1;\n\n\n\nexport const two = 1;\n' });
  const merged = take(work);
  expect(readFileSync(join(work, 'keeper/talk.ts'), 'utf8')).toBe('export const one = "theirs";\n\n\n\nexport const talk = 1;\n\n\n\nexport const two = "mine";\n');
  expect(await gate(work, running, merged)).toMatchObject({ ok: false, gate: 'species', output: expect.stringContaining('keeper/talk.ts') });
  git(work, 'checkout', '-q', 'main', '--', 'keeper/talk.ts');
  expect(await gate(work, running, commitAll(work, 'the species\' talk'))).toEqual(PASSED);
  expect(seed).not.toBe(running);
});

test('the page, the documents and the CI alone pass with no species and no launcher; with a stem file beside them they do not', async () => {
  const { root, work, seed } = local();
  git(root, 'checkout', '-q', '--detach');
  const inert = change(work, { 'site/index.html': '<p>one</p>\n', 'docs/guide.md': 'one\n', '.github/workflows/x.yml': 'name: x\n', 'README.md': 'two\n', LICENSE: 'MIT\n' });
  expect(await gate(work, seed, inert, { launcher: null })).toEqual(PASSED);
  git(root, 'checkout', '-q', 'main');
  const withStem = change(work, { 'site/index.html': '<p>two</p>\n', 'stem/k.ts': 'export const k = 2;\n' });
  const r = await gate(work, inert, withStem);
  expect(r).toMatchObject({ ok: false, gate: 'species' });
  expect(r.output.split('\n')[0]).toContain('holds 1 path outside');
  expect(r.output.split('\n')[0]).not.toContain('site/index.html');
});

test('brain/journal.ts follows the rule though it lies in the brain: the agent\'s own form is refused, the species\' is taken', async () => {
  const { root, work, seed } = local();
  const own = await gate(work, seed, change(work, { 'brain/journal.ts': 'export const form = "mine";\n', 'brain/other.ts': 'export const o = 1;\n' }));
  expect(own).toMatchObject({ ok: false, gate: 'species' });
  expect(own.output.split('\n')[0]).toEndWith(': brain/journal.ts');
  writeFiles(work, { 'brain/journal.ts': SEED['brain/journal.ts'] });
  const mended = commitAll(work, 'the journal as it was');
  expect(await gate(work, seed, mended)).toEqual(PASSED);
  species(root, { 'brain/journal.ts': 'export const form = 2;\n' });
  expect(await gate(work, mended, take(work))).toEqual(PASSED);
});

test('a removed path passes when the species has none there, and an added one only when the species holds exactly that', async () => {
  const { root, work, seed } = local();
  // Removing what the species still holds, and adding what it does not: both are the agent's own.
  rmSync(join(work, 'keeper/talk.ts'));
  const removed = commitAll(work, 'no talk');
  expect(await gate(work, seed, removed)).toMatchObject({ ok: false, gate: 'species', output: expect.stringContaining('keeper/talk.ts') });
  const added = change(work, { 'keeper/talk.ts': SEED['keeper/talk.ts'], 'keeper/mine.ts': 'export const mine = 1;\n', 'tsconfig.json': '{}\n' });
  const r = await gate(work, seed, added);
  expect(r).toMatchObject({ ok: false, gate: 'species' });
  expect(r.output.split('\n')[0]).toEndWith(': keeper/mine.ts, tsconfig.json');
  // The species removes one file and adds another; the lineage takes both.
  rmSync(join(root, 'keeper/talk.ts'));
  const theirs = species(root, { 'keeper/web.ts': 'export const web = 1;\n' });
  git(work, 'reset', '-q', '--hard', seed);
  const merged = take(work);
  expect(await gate(work, seed, merged)).toEqual(PASSED);
  // The same path added with other content is not the species'.
  const other = change(work, { 'keeper/web.ts': 'export const web = 2;\n' });
  expect(await gate(work, seed, other)).toMatchObject({ ok: false, gate: 'species', output: expect.stringContaining('keeper/web.ts') });
  // The rule by itself, path by path: absent in both the candidate and the species is held alike.
  expect(notTheSpecies(root, seed, other, theirs, ['keeper/web.ts', 'keeper/talk.ts', 'keeper/never.ts'])).toEqual(['keeper/web.ts']);
  expect(notTheSpecies(root, seed, removed, seed, ['keeper/talk.ts'])).toEqual(['keeper/talk.ts']);
});

test('the same content under another mode is not what the species holds', async () => {
  const { work, seed } = local();
  chmodSync(join(work, 'stem/k.ts'), 0o755);
  const r = await gate(work, seed, commitAll(work, 'executable'));
  expect(r).toMatchObject({ ok: false, gate: 'species', output: expect.stringContaining('stem/k.ts') });
});

test('paths git would quote, and paths that only look like the body, are the species\'', async () => {
  const { work, seed } = local();
  const next = change(work, { 'Body/x.ts': '1\n', 'bodyguard/x.ts': '1\n', 'stem/é.ts': '1\n' });
  const r = await gate(work, seed, next);
  expect(r.gate).toBe('species');
  expect(r.output.split('\n')[0]).toContain('Body/x.ts, bodyguard/x.ts, stem/é.ts');
});

test('a candidate that shares no history with the species is refused for a change outside the body, and says so', async () => {
  const { root, work, seed } = local();
  // Another history altogether stands where the species is named.
  git(root, 'checkout', '-q', '--orphan', 'elsewhere');
  commitAll(root, 'unrelated');
  git(root, 'branch', '-q', '-f', 'main', 'elsewhere');
  git(root, 'checkout', '-q', 'main');
  expect(speciesBase(root, seed)).toMatchObject({ problem: expect.stringContaining('shares no history with the species') });
  const r = await gate(work, seed, change(work, { 'stem/k.ts': 'export const k = 2;\n' }));
  expect(r).toMatchObject({ ok: false, gate: 'species' });
  expect(r.output.split('\n')[0]).toBe(`this commit changes files outside ${AREA}: stem/k.ts`);
  expect(r.output).toContain('shares no history with the species (main at');
  expect(r.output).toContain('Mutate only what is inside those paths');
  expect(await gate(work, seed, change(work, { 'stem/k.ts': SEED['stem/k.ts'], 'body/a.ts': 'export const a = 2;\n' }))).toEqual(PASSED);
});

test('a species ref that cannot be resolved refuses a change outside the body with the reason, and leaves the body alone', async () => {
  const { root, work, seed } = local();
  const next = change(work, { 'stem/k.ts': 'export const k = 2;\n' });
  for (const [upstream, why] of [['no such branch', 'which is not the name of a branch'], ['gone', 'the species ref gone names no commit in this install']] as const) {
    const r = await gate(work, seed, next, { upstream });
    expect(r).toMatchObject({ ok: false, gate: 'species' });
    expect(r.output).toContain(why);
    expect(r.output).toContain('stem/k.ts');
    expect(r.output).toContain('TENERAL_UPSTREAM');
  }
  git(root, 'checkout', '-q', '--detach');
  expect((await gate(work, seed, next)).output).toContain('nothing says which ref is the species');
  expect(await gate(work, seed, change(work, { 'stem/k.ts': SEED['stem/k.ts'], 'body/a.ts': 'export const a = 2;\n' }), { upstream: 'gone' })).toEqual(PASSED);
});

test('TENERAL_UPSTREAM names the species: a local branch other than the checkout\'s is what the candidate is held to', async () => {
  const { root, work, seed } = local();
  git(root, 'checkout', '-q', '-b', 'release');
  species(root, { 'stem/k.ts': 'export const k = 2;\n' });
  git(root, 'checkout', '-q', 'main');
  const merged = take(work, 'release');
  expect(await gate(work, seed, merged)).toMatchObject({ ok: false, gate: 'species' });
  expect(await gate(work, seed, merged, { upstream: 'release' })).toEqual(PASSED);
});

// --- the species' head ---

/** An install whose species is `origin/main`: a clone of a home that can move on without it. */
function cloned() {
  const home = makeRepo(SEED);
  const root = join(makeRepo({}).dir, 'install');
  git(home.dir, 'clone', '-q', home.dir, root);
  const work = join(root, '.teneral', 'candidate');
  git(root, 'worktree', 'add', '-q', '-b', 'lineage/local', work, home.seed);
  return { home: home.dir, root, work, seed: home.seed };
}

test('the stem fetches the species\' head itself before it judges: what the home merged since is taken without anyone fetching for it', async () => {
  const { home, root, work, seed } = cloned();
  const theirs = species(home, { 'stem/k.ts': 'export const k = 2;\n' });
  // The agent comes by the commit some other way than the install's own remote-tracking ref.
  git(work, 'fetch', '-q', home, 'main');
  const merged = take(work, 'FETCH_HEAD');
  expect(git(root, 'rev-parse', 'origin/main')).toBe(seed);
  const logs: string[] = [];
  expect(await gate(work, seed, merged, { log: (line) => logs.push(line) })).toEqual(PASSED);
  expect(git(root, 'rev-parse', 'origin/main')).toBe(theirs);
  expect(logs).toEqual([]);
  // Nothing else moved: the owner's checkout and the lineage are where they were.
  expect(git(root, 'rev-parse', 'main')).toBe(seed);
  expect(git(work, 'rev-parse', 'HEAD')).toBe(merged);
});

test('a species that cannot be reached refuses nothing by itself: the head the install has is judged against, and the log says so', async () => {
  const { home, root, work, seed } = cloned();
  species(home, { 'stem/k.ts': 'export const k = 2;\n' });
  git(root, 'fetch', '-q', 'origin');
  const merged = take(work, 'origin/main');
  const ahead = species(home, { 'keeper/talk.ts': 'export const talk = 2;\n' });
  git(work, 'fetch', '-q', home, 'main');
  expect(git(work, 'rev-parse', 'FETCH_HEAD')).toBe(ahead);
  git(root, 'remote', 'set-url', 'origin', join(home, 'gone'));
  const logs: string[] = [];
  expect(await gate(work, seed, merged, { log: (line) => logs.push(line) })).toEqual(PASSED);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toStartWith('the species (origin/main) could not be fetched: ');
  expect(logs[0]).toEndWith('The mutation is judged against the species as this install last had it');
  // What the home merged after the last fetch is not known here: refused, said, and not held against the commit.
  const newer = take(work, ahead);
  const r = await gate(work, merged, newer);
  expect(r).toMatchObject({ ok: false, gate: 'species', fault: true });
  expect(r.output).toContain('keeper/talk.ts');
  expect(r.output).toContain('The species could not be fetched just now');
  expect(r.output).toContain('ask again for this commit when it can be reached');
  // In reach again, the same commit passes.
  git(root, 'remote', 'set-url', 'origin', home);
  expect(await gate(work, merged, newer)).toEqual(PASSED);
});

test('nothing is fetched for a candidate the rule has nothing to say about, and a fetch that throws is not the end of the gate', async () => {
  const { work, seed, root } = cloned();
  const next = change(work, { 'body/a.ts': 'export const a = 2;\n', 'docs/x.md': 'x\n' });
  let asked = 0;
  // Nothing outside the body that a stem runs: the species is not asked for at all.
  expect(await gate(work, seed, next, { fetch: () => { asked += 1; return null; } })).toEqual(PASSED);
  expect(asked).toBe(0);
  const logs: string[] = [];
  const found = speciesBase(root, seed, { fetch: () => { throw new Error('no route'); }, log: (line) => logs.push(line) });
  expect(found).toMatchObject({ name: 'origin/main', head: seed, base: seed, unreached: 'no route' });
  expect(logs[0]).toContain('could not be fetched: no route');
});

// --- the launcher ---

test('a stem that needs a newer launcher than the install\'s is refused at gate stem, though it is the species\' own, and the owner is the one to act', async () => {
  const { root, work, seed } = local();
  species(root, { 'stem/launch.json': '{ "launcher": 2 }\n' });
  const next = take(work);
  const r = await gate(work, seed, next, { launcher: 1 });
  expect(r).toMatchObject({ ok: false, gate: 'stem' });
  expect(r.fault).toBeUndefined();
  expect(r.output).toContain('needs launcher version 2, and this install\'s launcher is version 1');
  expect(r.output).toContain('your owner must update the install');
  expect((await gate(work, seed, next, { launcher: 2 })).ok).toBe(true);
});

test('a launch.json that says nothing usable, and a supervisor that no launcher started, refuse a new stem', async () => {
  const broken = local();
  species(broken.root, { 'stem/launch.json': 'soon\n' });
  const r = await gate(broken.work, broken.seed, take(broken.work));
  expect(r).toMatchObject({ ok: false, gate: 'stem' });
  expect(r.output).toContain('does not say which launcher version it needs');

  const other = local();
  species(other.root, { 'stem/k.ts': 'export const k = 2;\n' });
  const next = take(other.work);
  for (const launcher of [null, undefined]) {
    const refused = await runGates(other.work, other.seed, next, NO_CHECKS, { outside: { launcher } });
    expect(refused).toMatchObject({ ok: false, gate: 'stem' });
    expect(refused.output).toContain('was not started by the launcher');
  }
  // With no options at all: the same.
  expect((await runGates(other.work, other.seed, next, NO_CHECKS)).gate).toBe('stem');
});

test('a generation from before the launcher, with no launch.json, can take a new stem: the install\'s stem runs it', async () => {
  const { root, work, seed } = local({ 'stem/k.ts': 'export const k = 1;\n', 'body/a.ts': 'a\n' });
  species(root, { 'stem/k.ts': 'export const k = 2;\n' });
  expect((await gate(work, seed, take(work))).ok).toBe(true);
});

// --- a setting from before ---

test('an old .env with TENERAL_APPROVAL changes nothing: whatever it says the rule is the same, and the stem says once that it does nothing', async () => {
  // What an old .env says reaches the stem as its environment, which is where it is read.
  const { dir: root, seed } = makeRepo({ ...SEED, 'body/main.ts': 'process.exit(0);\n' });
  init(root);
  const p = paths(root);
  const own = change(p.candidate, { 'stem/k.ts': 'export const k = 2;\n' });
  const body = change(p.candidate, { 'stem/k.ts': SEED['stem/k.ts'], 'body/a.ts': 'export const a = 2;\n' });
  const before = process.env.TENERAL_APPROVAL;
  try {
    for (const mode of ['ask', 'auto', 'off']) {
      process.env.TENERAL_APPROVAL = mode;
      // No word of the owner's lets a change of the agent's own through, and none is needed for the body.
      git(p.candidate, 'checkout', '-q', '--detach', own);
      expect(await gate(p.candidate, seed, own)).toMatchObject({ ok: false, gate: 'species' });
      git(p.candidate, 'checkout', '-q', '--detach', body);
      expect(await gate(p.candidate, seed, body)).toEqual(PASSED);
    }
    process.env.TENERAL_APPROVAL = 'ask';
    const logs: string[] = [];
    // The body exits cleanly at once: the supervisor starts, says its line and stops.
    expect(await supervise({ root, agentCmd: ['true'], log: (line) => logs.push(line), restartDelayMs: 10 })).toBe('stopped');
    expect(logs.filter((line) => line === APPROVAL_GONE)).toHaveLength(1);
    expect(APPROVAL_GONE).toContain('TENERAL_APPROVAL is set and no longer does anything');
    delete process.env.TENERAL_APPROVAL;
    const quiet: string[] = [];
    await supervise({ root, agentCmd: ['true'], log: (line) => quiet.push(line), restartDelayMs: 10 });
    expect(quiet).not.toContain(APPROVAL_GONE);
  } finally {
    if (before === undefined) delete process.env.TENERAL_APPROVAL;
    else process.env.TENERAL_APPROVAL = before;
  }
});

test('a list of paths for a line: the first few, and how many more', () => {
  expect(someOf(['a', 'b'])).toBe('a, b');
  expect(someOf(['a', 'b', 'c', 'd'], 2)).toBe('a, b and 2 more');
});

// --- the cage ---

test('the cage is the install\'s: when the generation\'s checkout has other cage files, that is said, and nothing is changed', () => {
  const { dir: root, seed } = makeRepo({ ...SEED, one: 'one\n', Dockerfile: 'FROM one\n', 'stem/launcher.ts': '// one\n', 'body/main.ts': 'process.exit(0);\n' });
  init(root);
  const p = paths(root);
  expect(CAGE).toEqual(['one', 'Dockerfile', '.dockerignore', 'stem/launcher.ts']);
  expect(cageDifferences(root, p.live)).toEqual([]);
  expect(cageNotice(root, p.live)).toBeNull();
  // A commit moves the cage on; the lineage takes it; the generation's checkout has it.
  writeFiles(root, { one: 'two\n', '.dockerignore': '*\n' });
  commitAll(root, 'another cage');
  git(root, 'reset', '-q', '--hard', seed);
  git(p.live, 'checkout', '-q', '--detach', git(root, 'rev-parse', 'ORIG_HEAD'));
  expect(cageDifferences(root, p.live)).toEqual(['one', '.dockerignore']);
  expect(cageNotice(root, p.live)).toContain('other versions of these files than this install: ./one, ./.dockerignore.');
  expect(readFileSync(join(root, 'one'), 'utf8')).toBe('one\n');
  // A stem that is the install's own, or one run from anywhere else, has nothing to compare.
  expect(cageDifferences(root, root)).toEqual([]);
  expect(cageNotice(root, p.candidate)).toBeNull();
  rmSync(p.live, { recursive: true, force: true });
  expect(cageNotice(root, p.live)).toBeNull();
});
