import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { appendEvent, readEvents } from '../brain/journal';
import type { Outcome, TurnEnd, TurnSpec } from './driver';
import { bashEnv, withCommands } from './path';

// What the drivers of programs somebody else makes have in common (the kits `codex`, `claude`
// and `kimi`, through body/kit-core.ts): one turn of such a worker is one run of its program in the worker's copy,
// with what it does printed as one JSON object a line. Here is the running of it, and nothing of
// what any one program prints.
//
// The program runs in a process group of its own with a watcher beside it, as a `bash` command
// does (body/tools.ts): when the body is gone, however it went, so is the program and all it
// started. It is given the environment a command of the agent's is given: nothing named as a key
// or a token, and no path to the agent's sign-ins, so the agent's `git` and `gh` are signed in to
// nothing in its hands. It has every permission its program can be given: the point of trust is
// the agent that started it.

/** Nothing printed for this long, and the program is taken for hung. */
export const IDLE_MS = 10 * 60_000;
/** The most of one line that is read: a program that prints no line break does not fill the body's memory. */
const LINE_MAX = 4 * 1024 * 1024;
const ERR_KEEP = 4000;

/** What a turn of this kind is to say: the stimuli in the worker's journal since it last spoke, the task first of all. */
export function promptOf(journal: string, fresh = false): string {
  const events = readEvents(journal);
  // A session that begins knows nothing: it is told everything said to the worker, the task first. One gone on with is told what was said since.
  const from = fresh ? 0 : events.findLastIndex((e) => e.type === 'assistant') + 1;
  return events.slice(from).flatMap((e) => (e.type === 'stimulus' ? [e.text] : [])).join('\n\n');
}

/** What the worker did, set down in its own journal in the journal's own form, so that the agent looks at it as at a subagent's (`peek`). */
export interface Scribe {
  said(text: string): void;
  did(name: string, args: Record<string, unknown>, ok: boolean, output: string): void;
}
export function scribe(journal: string, gen: string): Scribe {
  let n = 0;
  return {
    said: (text) => { if (text.trim() !== '') appendEvent(journal, gen, { type: 'assistant', text, toolCalls: [] }); },
    did: (name, args, ok, output) => {
      const callId = `w${Date.now().toString(36)}-${n++}`;
      appendEvent(journal, gen, { type: 'tool.intent', callId, name, args });
      appendEvent(journal, gen, { type: 'tool.result', callId, ok, output: output.slice(0, 2000) });
    },
  };
}

export interface Ran {
  /** The program's exit status, or null when it was killed. */
  code: number | null;
  /** The end of what it wrote to stderr. */
  err: string;
  /** Why the run was ended from here, when it was: the keeper's signal, or nothing printed for too long. */
  killed: 'signal' | 'idle' | null;
}

// Keep Bun's PATH selection, but don't turn a permission failure into a missing program.
function workerPath(name: string, cwd: string, PATH: string | undefined): string {
  const executable = Bun.which(name, { cwd, PATH });
  if (executable) return executable;
  const dirs = name.includes('/') ? [''] : (PATH ?? process.env.PATH ?? '').split(':');
  for (const dir of dirs) {
    const path = resolve(cwd, dir, name);
    try {
      accessSync(path, constants.X_OK);
      if (!statSync(path).isFile()) throw Object.assign(new Error('Not an executable file'), { code: 'EACCES' });
    } catch (error: any) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }
  throw Object.assign(new Error('Worker executable not found'), { code: 'ENOENT' });
}

// Only send the launch data after registration. EOF alone never authorizes a start.
// execve keeps the group leader and passes argv and env without shell reinterpretation.
const gate = `
  const fs = require('node:fs');
  const request = fs.readFileSync(0, 'utf8');
  if (!request) process.exit(125);
  const { executable, argv, env } = JSON.parse(request);
  fs.closeSync(0);
  if (fs.openSync("/dev/null", "r") !== 0) process.exit(125);
  process.execve(executable, argv, env);
`;

/**
 * Runs `argv` in `cwd` and hands each line it prints that is a JSON object to `line`. A line that is
 * none is passed over. Ends when the program does, or when `signal` aborts, or when it has printed
 * nothing for `idleMs`: its whole process group is killed then.
 */
export async function runLines(
  argv: string[], cwd: string, env: Record<string, string | undefined>, signal: AbortSignal,
  line: (event: Record<string, unknown>) => void, idleMs = IDLE_MS,
): Promise<Ran> {
  if (!argv[0]) throw new TypeError('Expected a worker executable');
  const workerEnv = withCommands(bashEnv(env));
  cwd = resolve(cwd);
  const executable = workerPath(argv[0], cwd, workerEnv.PATH);
  const p = Bun.spawn([process.execPath, '--no-env-file', '--config=/dev/null', '-e', gate], {
    cwd, env: {}, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', detached: true,
  });
  const killGroup = (): void => { try { process.kill(-p.pid, 'SIGKILL'); } catch { p.kill('SIGKILL'); } };
  // No `--` before the group: dash, which is `sh` in the image, takes it for a number and kills nothing.
  const startWatch = () => Bun.spawn(['/bin/sh', '-c', 'read _; kill -9 "-$1" 2>/dev/null', 'sh', String(p.pid)], { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' });
  let watch: ReturnType<typeof startWatch> | undefined;
  try {
    watch = startWatch();
    if (!signal.aborted) p.stdin.write(JSON.stringify({ executable, argv, env: workerEnv }));
    await p.stdin.end();
  } catch (error) {
    killGroup();
    watch?.kill('SIGKILL');
    await Promise.allSettled([p.exited, watch?.exited]);
    throw error;
  }
  let killed: Ran['killed'] = null;
  const onAbort = (): void => { killed ??= 'signal'; killGroup(); };
  if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
  let idle = setTimeout(() => { killed ??= 'idle'; killGroup(); }, idleMs);
  const heard = (): void => { clearTimeout(idle); idle = setTimeout(() => { killed ??= 'idle'; killGroup(); }, idleMs); };

  let err = '';
  const errDone = (async () => {
    const decoder = new TextDecoder();
    for await (const piece of p.stderr as unknown as AsyncIterable<Uint8Array>) err = (err + decoder.decode(piece, { stream: true })).slice(-ERR_KEEP);
  })().catch(() => {});
  const take = (text: string): void => {
    const trimmed = text.trim();
    if (trimmed === '' || trimmed[0] !== '{') return;
    let event: unknown;
    try { event = JSON.parse(trimmed); } catch { return; }
    if (typeof event === 'object' && event !== null && !Array.isArray(event)) {
      try { line(event as Record<string, unknown>); } catch { /* what one line is made of does not end the turn */ }
    }
  };
  try {
    const decoder = new TextDecoder();
    let held = '';
    for await (const piece of p.stdout as unknown as AsyncIterable<Uint8Array>) {
      heard();
      held += decoder.decode(piece, { stream: true });
      for (let at = held.indexOf('\n'); at !== -1; at = held.indexOf('\n')) { take(held.slice(0, at)); held = held.slice(at + 1); }
      if (held.length > LINE_MAX) held = '';
    }
    take(held + decoder.decode());
  } catch { /* the pipe broke: the program's end says the rest */ }
  const code = await p.exited;
  clearTimeout(idle);
  signal.removeEventListener('abort', onAbort);
  // Whatever it left running in its group has nobody to report to.
  killGroup();
  try { watch.kill('SIGKILL'); } catch { /* gone */ }
  await errDone;
  return { code: killed === null ? code : null, err: err.trim(), killed };
}

/** How a run that was ended from here is told: the keeper's reason when it gave one, a failure when the program hung. */
export function endedFromHere(ran: Ran, spec: TurnSpec, said: string, session: string | undefined): TurnEnd | null {
  if (ran.killed === 'signal') {
    const outcome: Outcome = spec.why() ?? 'stopped';
    return { outcome, report: said, ...(session === undefined ? {} : { session }) };
  }
  if (ran.killed === 'idle') return { outcome: 'failed', report: [said, 'It printed nothing for ten minutes and was taken for hung.'].filter((part) => part !== '').join('\n\n'), ...(session === undefined ? {} : { session }) };
  return null;
}

/** Whether what a program said went wrong is a limit of the plan that pays for it: told apart from a failure, because waiting mends it. */
export function saysLimit(message: string): boolean {
  return /usage limit|rate limit|quota|too many requests|limit (?:was |has been )?reached|\b429\b/i.test(message);
}

/** Whether the program is there to be run. */
export const there = (program: string): boolean => existsSync(program);
