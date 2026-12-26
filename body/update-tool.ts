import { isProtected } from '../immune/protected';
import { COMMIT, gitRun, reasonOf, saidBy, short, type Ran } from '../immune/run';
import { gitRemote } from '../species/github';
import { speciesRef } from '../species/species';
import { kinBrought, kinIn, speciesAccount } from './kin';
import { bashEnv, withCommands } from './path';
import type { Tool } from './tools';

// The `update` tool: taking what the species brings into the workspace, as "The species" in the
// prompt describes it. Every agent did the same by hand at each update, in about five requests:
// fetch, see that the workspace is clean, merge, take the species' files outside the body, check.
// This does those in one call and stops where only the agent can decide: a conflict in its own
// body, brain or heart. It never mutates; the agent asks for that, and the gates run the suite.

/** The longest `bun run check` may take before it counts as failed. */
const CHECK_MS = 5 * 60_000;
/** How many paths or subjects an answer names before it says how many more there are. */
const SHOWN = 10;
/** How much of a failed check's output the answer ends with. */
const TAIL_CHARS = 2000;

/** How the type check is run in the workspace: how it ended and what it said. */
export type Check = (dir: string, signal?: AbortSignal) => Promise<{ code: number; out: string }>;

/** How git speaks to the species' remote: `args` follow `git`, in `dir`. */
export type Remote = (dir: string, args: string[]) => Ran;

export const runCheck: Check = async (dir, signal) => {
  // With what any command of the agent's is given and no more (body/path.ts).
  const p = Bun.spawn([process.execPath, 'run', 'check'], { cwd: dir, env: withCommands(bashEnv(process.env)), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const stop = () => p.kill('SIGKILL');
  const timer = setTimeout(stop, CHECK_MS);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out: `${out}\n${err}`.trim() };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
};

/** Through the owner's sign-in to GitHub when there is one, and never with a prompt for a password (species/github.ts). */
const remoteGit: Remote = (dir, args) => gitRemote(dir, process.env.TENERAL_AUTH ?? '', args);

/**
 * Whether a fetch that failed from `url` is tried again over HTTPS: a remote on github.com spelled for ssh,
 * which a container without ssh or its keys cannot reach, while the same repository is public over HTTPS.
 */
export function overHttps(url: string): boolean {
  return url.startsWith('git@github.com:');
}

/** The configuration that has git read `git@github.com:` as `https://github.com/` for one command. */
export const HTTPS_INSTEAD = ['-c', 'url.https://github.com/.insteadOf=git@github.com:'];

/** Up to SHOWN of `items`, each on its own line, and how many more there are. */
function listed(items: string[], indent = '  '): string[] {
  return [...items.slice(0, SHOWN).map((item) => `${indent}${item}`), ...(items.length > SHOWN ? [`${indent}and ${items.length - SHOWN} more`] : [])];
}

/** git's answer as lines, or none. */
const lines = (r: Ran): string[] => (r.code === 0 ? r.stdout.toString().split('\n').map((line) => line.trim()).filter(Boolean) : []);

/** git in `dir`, throwing with its own words when it fails. */
function must(dir: string, ...args: string[]): string {
  const r = gitRun(dir, ...args);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${saidBy(r)}`);
  return r.stdout.toString().trim();
}

/** The identity and settings a commit of the agent's is made with: the owner's hooks and signing are not the agent's to satisfy (as `mutate` commits). */
const AS_AGENT = ['-c', 'user.name=teneral', '-c', 'user.email=teneral@localhost', '-c', 'commit.gpgsign=false'];

const STATUS = ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'];
const workspaceHead = (dir: string) => must(dir, 'rev-parse', '--verify', 'HEAD^{commit}');

export interface UpdateOptions {
  /** TENERAL_UPSTREAM, read when the tool is called. */
  upstream?: () => string | undefined;
  check?: Check;
  remote?: Remote;
}

export function updateTool(o: UpdateOptions = {}): Tool {
  const upstream = o.upstream ?? (() => process.env.TENERAL_UPSTREAM);
  const check = o.check ?? runCheck;
  const remote = o.remote ?? remoteGit;
  return {
    spec: {
      name: 'update',
      description:
        'Take what the species brings into your workspace: fetch it, merge it, take its files outside your body, brain and heart as it has them, and run `bun run check`. '
        + 'It stops on a conflict in your own files and on uncommitted changes, and never mutates: a clean checked update returns the expectedCommit to pass to mutate.',
      parameters: { type: 'object', properties: {} },
    },
    async run(_args, ctx, signal) {
      const dir = ctx.workspace;
      const species = speciesRef(dir, upstream());
      if ('problem' in species) throw new Error(species.problem);
      const notes: string[] = [];
      if (species.remote !== null) {
        const fetch = ['fetch', '--quiet', species.remote.name, species.remote.branch];
        let r = remote(dir, fetch);
        if (r.code !== 0) {
          const url = gitRun(dir, 'remote', 'get-url', species.remote.name).stdout.toString().trim();
          if (overHttps(url)) r = remote(dir, [...HTTPS_INSTEAD, ...fetch]);
        }
        // What was fetched before is still the species as last heard: it is taken, and the answer says so.
        if (r.code !== 0) notes.push(`The fetch of ${species.name} failed, so this is the species as last fetched: ${saidBy(r).slice(-400)}`);
      }
      const head = gitRun(dir, 'rev-parse', '--verify', '--quiet', `${species.ref}^{commit}`).stdout.toString().trim();
      if (head === '') throw new Error(`${species.name} names no commit here${notes.length > 0 ? `. ${notes[0]}` : ''}`);
      if (gitRun(dir, 'merge-base', '--is-ancestor', head, 'HEAD').code === 0) return [...notes, `nothing new: you hold ${species.name} at ${short(head)}`].join('\n');

      // What .gitignore covers is not listed by git status, and is not in the way.
      // Read untrimmed: each line begins with two columns of status, the first of which may be a blank.
      const status = gitRun(dir, ...STATUS);
      if (status.code !== 0) throw new Error(`git status failed: ${saidBy(status)}`);
      const dirty = status.stdout.toString().split('\n').filter(Boolean).map((line) => line.slice(3));
      if (dirty.length > 0) {
        return [...notes, `Nothing was merged: the workspace has ${dirty.length} uncommitted ${dirty.length === 1 ? 'change' : 'changes'}. Commit them or put them away first.`, ...listed(dirty)].join('\n');
      }

      const before = must(dir, 'rev-parse', 'HEAD');
      const base = must(dir, 'merge-base', before, head);
      const theirs = lines(gitRun(dir, 'diff', '--name-only', '--no-renames', base, head));
      const ours = lines(gitRun(dir, 'diff', '--name-only', '--no-renames', base, before));
      // By the ref's name, which the merge commit's message then names.
      const merged = gitRun(dir, ...AS_AGENT, 'merge', '--no-edit', '--no-commit', species.ref);
      const merging = gitRun(dir, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD').code === 0;
      if (merged.code !== 0 && !merging) throw new Error(`git merge ${species.name} failed, and nothing was merged: ${saidBy(merged)}`);

      // Outside the body every file is the species', conflicted or not: a clean merge of a file the lineage changed
      // before that was the rule would hold neither side's, which gate `species` refuses.
      const conflicted = lines(gitRun(dir, 'diff', '--name-only', '--diff-filter=U'));
      const taken: string[] = [];
      // A step of git that fails in the middle leaves no merge half done: the workspace goes back to where it was.
      const undo = (err: unknown): never => {
        if (gitRun(dir, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD').code === 0) gitRun(dir, 'merge', '--abort');
        else gitRun(dir, 'reset', '--hard', '--quiet', before);
        throw new Error(`the update was taken back, and the workspace is as it was: ${reasonOf(err)}`);
      };
      try {
      for (const path of new Set([...conflicted, ...theirs])) {
        if (!isProtected(path)) continue;
        if (!conflicted.includes(path) && gitRun(dir, 'diff', '--quiet', head, '--', path).code === 0) continue;
        if (gitRun(dir, 'cat-file', '-e', `${head}:${path}`).code === 0) must(dir, 'checkout', head, '--', path);
        else must(dir, 'rm', '-q', '--force', '--ignore-unmatch', '--', path);
        must(dir, 'add', '-A', '--', path);
        taken.push(path);
      }
      const left = conflicted.filter((path) => !isProtected(path));
      if (left.length > 0) {
        return [
          ...notes,
          `The merge of ${species.name} at ${short(head)} is in progress and stopped on ${left.length === 1 ? 'a conflict' : 'conflicts'} in your own files:`,
          ...listed(left),
          ...(taken.length > 0 ? [`Outside your body the species' files were taken as it has them (${taken.length}).`] : []),
          'Resolve them keeping your own behaviour and taking from the species what yours now needs; `git add` them, commit the merge, then ask to mutate.',
        ].join('\n');
      }
      if (merging) must(dir, ...AS_AGENT, 'commit', '-q', '--no-verify', '--no-edit');
      else if (taken.length > 0) must(dir, ...AS_AGENT, 'commit', '-q', '--no-verify', '-m', `take ${species.name}'s files outside the body`);
      } catch (err) { undo(err); }

      const came = lines(gitRun(dir, 'log', '--first-parent', '--no-decorate', '--format=%h %s', `${before}..${head}`));
      const both = ours.filter((path) => !isProtected(path) && theirs.includes(path));
      const candidate = workspaceHead(dir);
      if (candidate === before) return [...notes, 'No new workspace commit to validate.'].join('\n');
      if (!COMMIT.test(candidate)) throw new Error('workspace HEAD is not a full SHA supported by mutate');
      const changes = must(dir, 'diff', '--name-status', before, candidate).split('\n').filter(Boolean);
      return [
        ...notes,
        `Merged ${species.name} at ${short(head)}: ${came.length} ${came.length === 1 ? 'change' : 'changes'} came.`,
        ...listed(came),
        ...kinBrought(kinIn(dir, `${before}..${head}`), ctx.id, speciesAccount(dir, species.remote?.name)),
        ...(both.length > 0 ? ['Files of your own the species also changed:', ...listed(both)] : []),
        ...(taken.length > 0 ? [`Outside your body the species' files were taken as it has them (${taken.length}).`] : []),
        ...(changes.length ? ['Workspace changes:', ...listed(changes)] : ['No net file changes.']),
        await validate(dir, candidate, check, signal),
      ].join('\n');
    },
  };
}

/** A successful check alone does not identify a revision: it ran against the working tree. */
async function validate(dir: string, candidate: string, check: Check, signal?: AbortSignal): Promise<string> {
  const stateProblem = () => {
    if (must(dir, ...STATUS) !== '') return 'the workspace or index is dirty';
    if (workspaceHead(dir) !== candidate) return 'HEAD moved';
    return null;
  };
  const before = stateProblem();
  if (before) return `Not validated: ${before} before the check.`;
  try {
    const c = await check(dir, signal);
    if (c.code !== 0) return `\`bun run check\` failed (exit ${c.code}):\n${c.out.slice(-TAIL_CHARS)}`;
  } catch (err) {
    return `\`bun run check\` could not be run: ${reasonOf(err)}`;
  }
  const after = stateProblem();
  if (after) return `Not validated: ${after} during the check.`;
  return `\`bun run check\` passed. At the checks before and after the run, HEAD was unchanged and the workspace was clean. The check did not use an isolated checkout. Next: ask to mutate with expectedCommit: ${candidate}`;
}
