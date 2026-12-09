import { readFileSync, readdirSync } from 'node:fs';

// Whether a program that says nothing is still at work. What may take long is judged by its silence
// and never by a term, and a program that prints nothing while it works (an install, a download)
// would be silent by its words alone. So its work is read where the system counts it: the time its
// processes have computed and the bytes they have read and written.

/**
 * What the process `pid` and everything it started have done so far, as one number that only grows while any of
 * them computes, reads or writes: the processor's ticks and the bytes through every read and write, of each
 * process alive in that tree and of the children each has already seen end. Null where the system does not
 * say (no `/proc`): then nothing can be told of a silent program, and it is not judged.
 */
export function workOf(pid: number): number | null {
  const d = doneBy(pid);
  return d === null ? null : d.ticks + d.bytes;
}

/** The processor's ticks in a second, as Linux counts them for every program. */
const TICKS_A_SECOND = 100;

/** How long the process `pid` and everything it started have computed, in ms of the processor's time: null where the system does not say. */
export function computedMs(pid: number): number | null {
  const d = doneBy(pid);
  return d === null ? null : (d.ticks * 1000) / TICKS_A_SECOND;
}

function doneBy(pid: number): { ticks: number; bytes: number } | null {
  let names: string[];
  try { names = readdirSync('/proc'); } catch { return null; }
  const parent = new Map<number, number>(), done = new Map<number, { ticks: number; bytes: number }>();
  for (const name of names) {
    if (!/^[0-9]+$/.test(name)) continue;
    try {
      // After the command's name, which may hold anything: state, parent, then the counters by their place.
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ticks = Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14]);
      let bytes = 0;
      try {
        const io = readFileSync(`/proc/${name}/io`, 'utf8');
        bytes = Number(/^rchar: (\d+)/m.exec(io)?.[1] ?? 0) + Number(/^wchar: (\d+)/m.exec(io)?.[1] ?? 0);
      } catch { /* another's process, or one that has just ended: its ticks are counted all the same */ }
      parent.set(Number(name), Number(f[1]));
      done.set(Number(name), { ticks: Number.isFinite(ticks) ? ticks : 0, bytes });
    } catch { /* it ended while it was read */ }
  }
  const sum = { ticks: 0, bytes: 0 };
  if (!done.has(pid)) return sum;
  for (const [one, did] of done) {
    for (let at = one, steps = 0; steps < 64; at = parent.get(at) ?? 0, steps++) {
      if (at === pid) { sum.ticks += did.ticks; sum.bytes += did.bytes; break; }
      if (at <= 1) break;
    }
  }
  return sum;
}

/**
 * Watches the program `pid` for silence: `silent` is called, once, when for `silenceMs` it has neither been
 * heard (`heard`, for whatever it says) nor done any work. It is looked at three times in that stretch, and
 * `atWork` is told each time it was found working without a word. Where its work cannot be read it is never
 * called silent. Returns `heard`, and `end`, which ends the watching.
 *
 * `most` bounds what silence cannot: a program that computes for ever is never silent. `over` is called, once,
 * when it and everything it started have computed for more than `computeMs` of the processor's time. That is
 * not a term for how long it may take: time spent waiting, for a disk or for other programs, is not counted.
 */
export function watchSilence(
  pid: number, silenceMs: number, silent: () => void, atWork: () => void = () => {}, most?: { computeMs: number; over: () => void },
): { heard: () => void; end: () => void } {
  let last = Date.now();
  let work = workOf(pid);
  const timer = setInterval(() => {
    const now = workOf(pid);
    if (now === null) return;
    if (most !== undefined && (computedMs(pid) ?? 0) > most.computeMs) { clearInterval(timer); most.over(); return; }
    if (now !== work) { work = now; last = Date.now(); atWork(); return; }
    if (Date.now() - last >= silenceMs) { clearInterval(timer); silent(); }
  }, Math.max(1, Math.ceil(silenceMs / 3)));
  return { heard: () => { last = Date.now(); }, end: () => clearInterval(timer) };
}

/** What a command run under `underSilence` ends with when it was stopped for its silence. */
export const SILENT_EXIT = 124;

/**
 * The beginning of a command line that runs what follows it and stops it when it has gone silent for `silenceMs`:
 * for a caller that waits for a command without being able to look at it meanwhile. The command has this
 * process's input and output; what it writes is work it has done, so it need not be heard.
 */
export const underSilence = (silenceMs: number): string[] => [process.execPath, import.meta.path, String(silenceMs)];

if (import.meta.main) {
  const [ms, cmd, ...args] = process.argv.slice(2);
  if (cmd === undefined || !(Number(ms) > 0)) {
    console.error('usage: bun immune/silence.ts <ms of silence> <command> [arguments]');
    process.exit(2);
  }
  const { spawn } = await import('node:child_process');
  const child = spawn(cmd, args, { stdio: 'inherit' });
  let watched: ReturnType<typeof watchSilence> | undefined;
  child.on('error', (err) => { console.error(`could not run ${cmd}: ${err.message}`); process.exit(127); });
  child.on('exit', (code, signal) => { watched?.end(); process.exit(code ?? (signal === null ? 1 : 128)); });
  if (child.pid !== undefined) {
    watched = watchSilence(child.pid, Number(ms), () => {
      console.error(`[stopped: for ${Number(ms) / 1000} s it printed nothing, computed nothing and read and wrote nothing]`);
      child.kill('SIGKILL');
      process.exit(SILENT_EXIT);
    });
  }
}
