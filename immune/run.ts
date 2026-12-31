// The one way a program is run here and waited for, git with it, and how one is ended with all it started. This file loads nothing of the
// project, so that anything may load it: the gates, the stem, the species' code, the owner's commands.

import { readFileSync, readdirSync } from 'node:fs';

export interface Ran { code: number; stdout: Buffer; stderr: string; timedOut?: boolean }

/** One program, with what it is given on stdin, in this process's environment unless `env` gives another. */
export function run(cmd: string[], o: { cwd?: string; stdin?: Buffer | string; env?: Record<string, string | undefined>; timeoutMs?: number } = {}): Ran {
  let p: ReturnType<typeof Bun.spawnSync>;
  try {
    p = Bun.spawnSync(cmd, {
      cwd: o.cwd, stdin: o.stdin === undefined ? 'ignore' : Buffer.from(o.stdin), stdout: 'pipe', stderr: 'pipe',
      // `timeoutMs: 0` is no limit.
      timeout: o.timeoutMs ?? 600_000, ...(o.env ? { env: o.env } : {}),
    });
  } catch (err) {
    // A program that is not installed: said as a failure of the command, not thrown from the middle of something.
    return { code: 127, stdout: Buffer.alloc(0), stderr: `could not run ${cmd[0]}: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { code: p.exitCode ?? 1, stdout: Buffer.from(p.stdout ?? ''), stderr: (p.stderr ?? '').toString(), ...(p.exitedDueToTimeout ? { timedOut: true } : {}) };
}

/** Why something failed, from whatever was thrown. */
export const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** A commit's full name. */
export const COMMIT = /^[0-9a-f]{40}$/;
/** Resolves after `ms`. */
export const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** What a program that failed said, for a reader: its stderr, or its stdout when it said nothing there. */
export const saidBy = (r: Ran): string => (r.stderr || r.stdout.toString()).trim();

/** git in `dir`, as it ended. */
export const gitRun = (dir: string, ...args: string[]): Ran => run(['git', ...args], { cwd: dir });

/** git's stdout as it gave it, a warning on stderr never among it; throws with git's own words when it fails. */
export function gitRaw(dir: string, ...args: string[]): string {
  const r = gitRun(dir, ...args);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${saidBy(r)}`);
  return r.stdout.toString();
}

/** The same without the blanks around it. */
export const git = (dir: string, ...args: string[]): string => gitRaw(dir, ...args).trim();

/** Whether git in `dir` ended well. */
export const gitOk = (dir: string, ...args: string[]): boolean => gitRun(dir, ...args).code === 0;

/** What git in `dir` printed, without the blanks around it, or null when it failed. */
export function gitOut(dir: string, ...args: string[]): string | null {
  const r = gitRun(dir, ...args);
  return r.code === 0 ? r.stdout.toString().trim() : null;
}

/** The branch an individual's own commits are on. */
export const LINEAGE_BRANCH = 'lineage/local';

/** A commit's id as it is shown to a reader. */
export const short = (commit: string): string => commit.slice(0, 12);

/** The group and the session of a process that runs, as Linux tells them; null when it is gone, has ended, or cannot be read. */
export function placeOf(pid: number): { group: number; session: number } | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // After the command's name, which may hold anything: state, parent, group, session.
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return f[0] === 'Z' ? null : { group: Number(f[2]), session: Number(f[3]) };
  } catch { return null; }
}

/**
 * Kills a program that was started in a session of its own (`detached`), with everything it started.
 *
 * Its group alone is not all of it: `bun test --parallel` puts each of its workers in a group of its own, and what a test
 * had started went on for good when a run was ended outright. 36 stand-in servers of such tests were running in one
 * individual's container on 31 December 2026, up to 22 days old, with 0.9 GB between them. The session holds them all:
 * a program leaves it only by asking for one of its own. Looked through again until nothing is found, for what was
 * started meanwhile. This process itself is never killed here.
 */
export function endSession(leader: number): void {
  if (!Number.isSafeInteger(leader) || leader <= 1) return;
  // By the group and never by the bare number: where the group is gone, that number may be another's by now.
  if (leader !== process.pid) { try { process.kill(-leader, 'SIGKILL'); } catch { /* gone */ } }
  for (let pass = 0; pass < 5; pass++) {
    let names: string[], found = 0;
    try { names = readdirSync('/proc'); } catch { return; }
    for (const name of names) {
      const pid = Number(name);
      if (!Number.isSafeInteger(pid) || pid === process.pid || placeOf(pid)?.session !== leader) continue;
      try { process.kill(pid, 'SIGKILL'); found += 1; } catch { /* it ended meanwhile */ }
    }
    if (found === 0) return;
  }
}

/**
 * What waits beside such a program for its starter to be gone, however it went, and then does the same: to be run with a
 * pipe as its input whose other end only the starter holds. In `sh`, since one is started for every command.
 * No `--` before the group: dash, which is `sh` in the image, takes it for a number and kills nothing.
 */
export const watchSession = (leader: number): string[] => ['sh', '-c', `read _
kill -9 "-$1" 2>/dev/null
for pass in 1 2 3; do for f in /proc/[0-9]*/stat; do
  read -r l 2>/dev/null <"$f" || continue
  set -- "$1" \${l##*) }
  [ "$5" = "$1" ] && { p=\${f#/proc/}; kill -9 "\${p%/stat}" 2>/dev/null; }
done; done`, 'sh', String(leader)];
