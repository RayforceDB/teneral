import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { HTTPS_INSTEAD, overHttps, updateTool, type Check, type Remote } from '../../body/update-tool';
import type { ToolContext } from '../../body/tools';
import { git, gitRun } from '../../immune/run';

// The species at its home (a bare repository), a maintainer who commits to it, and the agent's
// workspace cloned from it, which `update` takes the species into.

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];

function put(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

function commit(dir: string, files: Record<string, string>, subject: string): void {
  put(dir, files);
  git(dir, 'add', '-A');
  git(dir, ...ID, 'commit', '-q', '-m', subject);
}

function world() {
  const root = mkdtempSync(join(tmpdir(), 'teneral-update-'));
  const home = join(root, 'home.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', home);
  const maintainer = join(root, 'maintainer');
  git(root, 'clone', '-q', home, maintainer);
  git(maintainer, 'checkout', '-q', '-b', 'main');
  commit(maintainer, { 'stem/x.ts': 'one\ntwo\nthree\n', 'body/a.ts': 'one\ntwo\nthree\n', '.gitignore': 'scratch/\n' }, 'species: start');
  git(maintainer, 'push', '-q', 'origin', 'main');
  const workspace = join(root, 'workspace');
  git(root, 'clone', '-q', home, workspace);
  git(workspace, 'checkout', '-q', '-b', 'lineage/local');
  const species = (files: Record<string, string>, subject: string) => { commit(maintainer, files, subject); git(maintainer, 'push', '-q', 'origin', 'main'); };
  return { root, home, maintainer, workspace, species };
}

const ctxOf = (workspace: string) => ({ workspace, journal: join(workspace, '..', 'journal.jsonl'), gen: 'g', mutationCommit: null }) as unknown as ToolContext;

/** A check that passes and counts its runs, and a remote that is plain git. */
function parts(code = 0) {
  const ran: string[] = [];
  const check: Check = async (dir) => { ran.push(dir); return { code, out: code === 0 ? '' : 'error TS2322: wrong\nfound 1 error' }; };
  return { ran, check };
}

test('a workspace that holds the species head is told there is nothing new', async () => {
  const w = world();
  const { ran, check } = parts();
  const out = await updateTool({ upstream: () => undefined, check }).run({}, ctxOf(w.workspace));
  expect(out).toBe(`nothing new: you hold origin/main at ${git(w.workspace, 'rev-parse', 'HEAD').slice(0, 12)}`);
  expect(ran).toEqual([]);
});

test('uncommitted changes are refused and named, and what .gitignore covers is not among them', async () => {
  const w = world();
  w.species({ 'stem/y.ts': 'new\n' }, 'species: y');
  put(w.workspace, { 'body/a.ts': 'mine\n', 'body/new.ts': 'new\n', 'scratch/tmp': 'ignored\n' });
  const before = git(w.workspace, 'rev-parse', 'HEAD');
  const out = await updateTool({ upstream: () => undefined, check: parts().check }).run({}, ctxOf(w.workspace));
  expect(out).toContain('Nothing was merged: the workspace has 2 uncommitted changes. Commit them or put them away first.');
  expect(out).toContain('body/a.ts');
  expect(out).toContain('body/new.ts');
  expect(out).not.toContain('scratch');
  expect(out).not.toContain('expectedCommit');
  expect(git(w.workspace, 'rev-parse', 'HEAD')).toBe(before);
});

test('a clean merge is committed and checked, and the answer names what came, the own files both changed, and the next step', async () => {
  const w = world();
  commit(w.workspace, { 'body/a.ts': 'one\ntwo\nthree\nmine\n' }, 'mutation: mine');
  w.species({ 'body/a.ts': 'species\ntwo\nthree\n' }, 'species: change a');
  w.species({ 'stem/y.ts': 'new\n' }, 'species: add y');
  const { ran, check } = parts();
  const out = await updateTool({ upstream: () => undefined, check }).run({}, ctxOf(w.workspace));
  const head = git(w.workspace, 'rev-parse', 'origin/main');
  expect(out).toContain(`Merged origin/main at ${head.slice(0, 12)}: 2 changes came.`);
  expect(out).toMatch(/ {2}[0-9a-f]{7,} species: add y\n {2}[0-9a-f]{7,} species: change a/);
  expect(out).toContain('Files of your own the species also changed:\n  body/a.ts');
  expect(out).toContain('`bun run check` passed.');
  expect(out).toContain('Workspace changes:\n  M\tbody/a.ts\n  A\tstem/y.ts');
  expect(out).toContain(`expectedCommit: ${git(w.workspace, 'rev-parse', '--verify', 'HEAD')}`);
  expect(ran).toEqual([w.workspace]);
  expect(git(w.workspace, 'rev-parse', 'HEAD^2')).toBe(head);
  expect(readFileSync(join(w.workspace, 'body/a.ts'), 'utf8')).toBe('species\ntwo\nthree\nmine\n');
  expect(git(w.workspace, 'status', '--porcelain')).toBe('');
});

test('a check that fails is shown by the tail of what it said', async () => {
  const w = world();
  w.species({ 'stem/y.ts': 'new\n' }, 'species: add y');
  const out = await updateTool({ upstream: () => undefined, check: parts(2).check }).run({}, ctxOf(w.workspace));
  expect(out).toContain('`bun run check` failed (exit 2):\nerror TS2322: wrong\nfound 1 error');
  expect(out).not.toContain('ask to mutate');
  expect(out).not.toContain('expectedCommit');
});

test('a conflict outside the body is resolved to the species\' file and the merge is committed', async () => {
  const w = world();
  commit(w.workspace, { 'stem/x.ts': 'lineage\ntwo\nthree\n' }, 'mutation: before the rule');
  w.species({ 'stem/x.ts': 'species\ntwo\nthree\n' }, 'species: change x');
  const out = await updateTool({ upstream: () => undefined, check: parts().check }).run({}, ctxOf(w.workspace));
  expect(out).toContain('Merged origin/main');
  expect(out).toContain('Outside your body the species\' files were taken as it has them (1).');
  expect(readFileSync(join(w.workspace, 'stem/x.ts'), 'utf8')).toBe('species\ntwo\nthree\n');
  expect(gitRun(w.workspace, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD').code).not.toBe(0);
  expect(git(w.workspace, 'rev-parse', 'HEAD^2')).toBe(git(w.workspace, 'rev-parse', 'origin/main'));
});

test('a file outside the body that merges cleanly into neither side\'s is taken as the species has it', async () => {
  const w = world();
  commit(w.workspace, { 'stem/x.ts': 'one\ntwo\nthree\nlineage\n' }, 'mutation: before the rule');
  w.species({ 'stem/x.ts': 'species\ntwo\nthree\n' }, 'species: change x');
  await updateTool({ upstream: () => undefined, check: parts().check }).run({}, ctxOf(w.workspace));
  expect(readFileSync(join(w.workspace, 'stem/x.ts'), 'utf8')).toBe('species\ntwo\nthree\n');
});

test('a conflict in the body stops with the merge in progress and the path named', async () => {
  const w = world();
  commit(w.workspace, { 'body/a.ts': 'mine\ntwo\nthree\n', 'stem/x.ts': 'lineage\ntwo\nthree\n' }, 'mutation: mine');
  w.species({ 'body/a.ts': 'species\ntwo\nthree\n', 'stem/x.ts': 'species\ntwo\nthree\n' }, 'species: both');
  const { ran, check } = parts();
  const out = await updateTool({ upstream: () => undefined, check }).run({}, ctxOf(w.workspace));
  expect(out).toContain('is in progress and stopped on a conflict in your own files:\n  body/a.ts');
  expect(out).not.toContain('stem/x.ts');
  expect(out).not.toContain('expectedCommit');
  expect(out).toContain('keeping your own behaviour');
  expect(out).toContain('commit the merge, then ask to mutate');
  expect(gitRun(w.workspace, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD').code).toBe(0);
  expect(readFileSync(join(w.workspace, 'stem/x.ts'), 'utf8')).toBe('species\ntwo\nthree\n');
  expect(ran).toEqual([]);
});

test('a fetch that fails from github.com over ssh is tried again over HTTPS, and anything else is not', async () => {
  expect(overHttps('git@github.com:RayforceDB/teneral.git')).toBe(true);
  expect(overHttps('https://github.com/RayforceDB/teneral.git')).toBe(false);
  expect(overHttps('git@gitlab.com:x/y.git')).toBe(false);

  const w = world();
  w.species({ 'stem/y.ts': 'new\n' }, 'species: add y');
  git(w.workspace, 'remote', 'set-url', 'origin', 'git@github.com:nobody/nothing.git');
  const calls: string[][] = [];
  // The first try fails as ssh would; the second, given the mapping, fetches from the real home.
  const remote: Remote = (dir, args) => {
    calls.push(args);
    if (args[0] !== '-c') return { code: 128, stdout: Buffer.alloc(0), stderr: 'ssh: not found' };
    return gitRun(dir, 'fetch', '--quiet', w.home, 'main:refs/remotes/origin/main');
  };
  const out = await updateTool({ upstream: () => undefined, check: parts().check, remote }).run({}, ctxOf(w.workspace));
  expect(calls).toEqual([['fetch', '--quiet', 'origin', 'main'], [...HTTPS_INSTEAD, 'fetch', '--quiet', 'origin', 'main']]);
  expect(out).toContain('species: add y');
  expect(out).not.toContain('failed');
});

test('a fetch that fails elsewhere is said, and the species as last fetched is taken', async () => {
  const w = world();
  const calls: string[][] = [];
  const remote: Remote = (_dir, args) => { calls.push(args); return { code: 128, stdout: Buffer.alloc(0), stderr: 'could not resolve host' }; };
  const out = await updateTool({ upstream: () => undefined, check: parts().check, remote }).run({}, ctxOf(w.workspace));
  expect(calls).toHaveLength(1);
  expect(out).toContain('The fetch of origin/main failed, so this is the species as last fetched: could not resolve host');
  expect(out).toContain('nothing new');
  expect(existsSync(join(w.workspace, '.git'))).toBe(true);
});

for (const state of ['unstaged', 'staged', 'untracked', 'moved', 'threw'] as const) {
  test(`no validated revision if the check left the workspace ${state} or did not finish`, async () => {
    const w = world();
    w.species({ 'stem/y.ts': 'new\n' }, 'species: add y');
    const check: Check = async (dir) => {
      if (state === 'threw') throw new Error('cannot check');
      if (state === 'moved') commit(dir, { 'body/b.ts': 'new' }, 'concurrent commit');
      else {
        put(dir, { [state === 'untracked' ? 'body/new.ts' : 'body/a.ts']: 'changed' });
        if (state === 'staged') git(dir, 'add', '-A');
      }
      return { code: 0, out: '' };
    };
    const out = await updateTool({ upstream: () => undefined, check }).run({}, ctxOf(w.workspace));
    expect(out).not.toContain('expectedCommit');
    expect(out).not.toContain('check` passed');
    expect(out).toContain(state === 'threw' ? 'cannot check' : state === 'moved' ? 'HEAD moved' : 'dirty');
  });
}

test('an update says whose work came, and `community` shows the same individual with no chat ever heard', async () => {
  const w = world();
  const her = '11111111-1111-4111-8111-111111111111';
  git(w.maintainer, 'checkout', '-q', '-b', 'offer');
  commit(w.maintainer, { 'body/b.ts': 'hers\n' }, 'work');
  git(w.maintainer, 'checkout', '-q', 'main');
  git(w.maintainer, ...ID, 'merge', '-q', '--no-ff', 'offer', '-m', `Merge pull request #7 from ann-bot/contrib/${her}/waits`, '-m', 'Keep waits open');
  git(w.maintainer, 'push', '-q', 'origin', 'main');
  const ctx = { ...ctxOf(w.workspace), id: '33333333-3333-4333-8333-333333333333' } as ToolContext;
  const out = await updateTool({ upstream: () => undefined, check: parts().check }).run({}, ctx);
  expect(out).toContain('Made by others of your kind, and part of you from now on:\n  @ann-bot: #7 Keep waits open\n');
  const { communityTool } = await import('../../body/chat-tools');
  expect(String(await communityTool.run({ question: 'kin' }, ctx))).toContain('@ann-bot (11111111): gave the species 1 change');
});
