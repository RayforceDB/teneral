import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { git } from '../../immune/run';
import { ownChanges, speciesRef, standing } from '../../species/species';
import { commitAll, makeRepo, writeFiles } from '../helpers';

// The species: which ref it is. What a mutation that merges it must pass is the same as for any
// change outside the body, and is in test/immune/species-rule.test.ts.

const SEED = { 'stem/k.ts': 'export const k = 1;\n', 'stem/launch.json': '{ "launcher": 1 }\n', 'body/a.ts': 'export const a = 1;\n', 'README.md': 'one\n' };

/** An install whose species is the local branch `main`: the owner's checkout on it, and the agent's workspace on the lineage branch. */
function local(files: Record<string, string> = SEED) {
  const { dir: root, seed } = makeRepo(files);
  const work = join(root, '.teneral', 'candidate');
  git(root, 'worktree', 'add', '-q', '-b', 'lineage/local', work, seed);
  return { root, work, seed };
}

test('the species is TENERAL_UPSTREAM: a branch of a remote when its first part names one, else a local branch', () => {
  const { root } = local();
  expect(speciesRef(root, 'main')).toEqual({ name: 'main', ref: 'refs/heads/main', remote: null });
  expect(speciesRef(root, 'origin/main')).toEqual({ name: 'origin/main', ref: 'refs/heads/origin/main', remote: null });
  git(root, 'remote', 'add', 'origin', '/nowhere');
  git(root, 'remote', 'add', 'fork', '/nowhere-else');
  expect(speciesRef(root, 'origin/main')).toEqual({ name: 'origin/main', ref: 'refs/remotes/origin/main', remote: { name: 'origin', branch: 'main' } });
  expect(speciesRef(root, ' fork/release/v2 ')).toEqual({ name: 'fork/release/v2', ref: 'refs/remotes/fork/release/v2', remote: { name: 'fork', branch: 'release/v2' } });
  expect(speciesRef(root, 'feature/x')).toEqual({ name: 'feature/x', ref: 'refs/heads/feature/x', remote: null });
  for (const bad of ['--upload-pack=x', 'a b', 'a..b', 'x;rm']) expect(speciesRef(root, bad)).toHaveProperty('problem');
});

test('unset, it is origin/main when there is a remote origin, else the branch the owner\'s checkout is on, and never the lineage\'s own', () => {
  const { root } = local();
  expect(speciesRef(root)).toEqual({ name: 'main', ref: 'refs/heads/main', remote: null });
  expect(speciesRef(root, '')).toEqual({ name: 'main', ref: 'refs/heads/main', remote: null });
  git(root, 'remote', 'add', 'origin', '/nowhere');
  expect(speciesRef(root)).toEqual({ name: 'origin/main', ref: 'refs/remotes/origin/main', remote: { name: 'origin', branch: 'main' } });
  git(root, 'remote', 'remove', 'origin');
  git(root, 'checkout', '-q', '--detach');
  expect(speciesRef(root)).toHaveProperty('problem');
  const own = makeRepo(SEED);
  git(own.dir, 'checkout', '-q', '-b', 'lineage/local');
  expect(speciesRef(own.dir)).toHaveProperty('problem');
});

test('where a lineage stands with its species: what it has not taken, and which of its own files hold changes the species lacks', () => {
  const { root, work } = local();
  const commit = (dir: string, file: string, text: string) => { writeFiles(dir, { [file]: text }); commitAll(dir, `change ${file}`); };
  expect(standing(work, 'main')).toEqual({ name: 'main', behind: 0, own: [] });
  // The species moves on, in a file of the body too: that is not a change of the lineage's own.
  commit(root, 'README.md', 'two\n');
  commit(root, 'body/a.ts', 'export const a = 2;\n');
  expect(standing(work, 'main')).toEqual({ name: 'main', behind: 2, own: [] });
  // The lineage changes its brain, and something outside its own paths, which is not counted here.
  commit(work, 'brain/b.ts', 'export const b = 1;\n');
  commit(work, 'stem/k.ts', 'export const k = 2;\n');
  expect(standing(work, 'main')).toEqual({ name: 'main', behind: 2, own: ['brain/b.ts'] });
  expect(standing(work, 'a..b')).toBeNull();
});

test('each file of its own that the species lacks comes with the last commit of its own that changed it, and a merge is not one', () => {
  const { root, work } = local();
  const commit = (dir: string, file: string, text: string, subject: string, at: string) => {
    writeFiles(dir, { [file]: text });
    git(dir, 'add', '-A');
    git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', subject, '--date', at);
    return Number(git(dir, 'log', '-1', '--format=%ct').trim()) * 1000;
  };
  expect(ownChanges(work, 'main')).toEqual([]);
  commit(work, 'brain/b.ts', 'export const b = 1;\n', 'First thought', '2026-06-01T00:00:00Z');
  const second = commit(work, 'brain/b.ts', 'export const b = 2;\n', 'Second thought', '2026-06-02T00:00:00Z');
  const body = commit(work, 'body/a.ts', 'export const a = 5;\n', 'A change of the body', '2026-06-03T00:00:00Z');
  commit(work, 'stem/k.ts', 'export const k = 2;\n', 'Outside its own paths', '2026-06-04T00:00:00Z');
  // A change made and then undone leaves the file as the species holds it: it is not named.
  commit(work, 'heart/h.ts', 'export const h = 1;\n', 'Tried', '2026-06-05T00:00:00Z');
  git(work, 'rm', '-q', 'heart/h.ts');
  git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'Undone');
  // The species moves on and the lineage takes it: the merge changes nothing of its own.
  commit(root, 'README.md', 'two\n', 'The species moves', '2026-06-06T00:00:00Z');
  git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-ff', '-m', 'Take the species', 'main');
  const found = ownChanges(work, 'main')!;
  expect(found.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
    { path: 'body/a.ts', at: body, subject: 'A change of the body' },
    { path: 'brain/b.ts', at: second, subject: 'Second thought' },
  ]);
  expect(ownChanges(work, 'a..b')).toBeNull();
});
