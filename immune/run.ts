// The one way a program is run here and waited for, and git with it. This file loads nothing of the
// project, so that anything may load it: the gates, the stem, the species' code, the owner's commands.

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
