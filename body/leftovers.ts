import { readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import type { Leftovers } from '../brain/measures';
import { DAY_MS } from '../brain/journal';

/** The kinds of program that are named. */
const KINDS = 5;
/** Programs that run another file: named first, that file is what they are. */
const RUNNERS = /^(?:bun|node|sh|bash|dash|python[\d.]*|perl|ruby)$/;
/** The processor's ticks in a second, as Linux counts them. */
const TICKS = 100;

interface One { pid: number; parent: number; group: number; session: number; bornMs: number; bytes: number }

/**
 * About what memory a program holds of its own, also what of it is swapped out. What it has resident would count the pages of
 * its program file too, which all that run the same one share: 36 test servers of 5 MB each were told as 0.9 GB. It stays an
 * estimate: what a forked child has not yet written to is still shared with its parent, and is counted with both.
 */
function ownBytes(status: string): number {
  return ['RssAnon', 'VmSwap'].reduce((sum, name) => sum + Number(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(status)?.[1] ?? 0) * 1024, 0);
}

/**
 * What a program is, without what it was given: arguments may hold keys. The file a runner runs is told only where it is
 * the very first word after it. Behind an option it could as well be the option's value, a piece of code or a module's argument.
 */
function nameOf(words: string[]): string {
  const program = basename(words[0] ?? '');
  if (!RUNNERS.test(program)) return program;
  const file = words[1];
  return file === undefined || !/^[\w@./+][\w@./+-]{0,199}$/.test(file) ? program : `${program} ${basename(file)}`;
}

/**
 * The programs that were started from the agent's places, whose starter is long gone and which nobody waits for: a day and
 * older, the child of the first process, none of the body's own line and none of a job that is kept (body/jobs.ts), which the
 * agent sees listed. With each goes the memory of what it started. Null where the system does not say (no `/proc`).
 */
export function leftoversOf(places: readonly string[], jobs: readonly number[], o: { proc?: string; self?: number } = {}): Leftovers | null {
  const proc = o.proc ?? '/proc', self = o.self ?? process.pid;
  const all = new Map<number, One>();
  let upMs: number, mine: number;
  try {
    upMs = Number(readFileSync(`${proc}/uptime`, 'utf8').split(' ')[0]) * 1000;
    mine = statSync(`${proc}/${self}`).uid;
    for (const name of readdirSync(proc)) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`${proc}/${name}/stat`, 'utf8');
        const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (f[0] !== 'Z') all.set(Number(name), { pid: Number(name), parent: Number(f[1]), group: Number(f[2]), session: Number(f[3]), bornMs: (Number(f[19]) / TICKS) * 1000, bytes: ownBytes(readFileSync(`${proc}/${name}/status`, 'utf8')) });
      } catch { /* it ended while it was read */ }
    }
  } catch { return null; }
  const line = new Set<number>();
  for (let at: number | undefined = self; at !== undefined && at > 0 && !line.has(at); at = all.get(at)?.parent) line.add(at);
  const under = new Map<number, number[]>();
  for (const p of all.values()) under.set(p.parent, [...(under.get(p.parent) ?? []), p.pid]);
  const bytesOf = (pid: number, seen = new Set<number>()): number => (seen.has(pid) ? 0 : (seen.add(pid), (all.get(pid)?.bytes ?? 0) + (under.get(pid) ?? []).reduce((sum, child) => sum + bytesOf(child, seen), 0)));
  const kept = new Set(jobs), kinds = new Map<string, number>();
  const v = { count: 0, bytes: 0, days: 0 };
  for (const p of all.values()) {
    const age = upMs - p.bornMs;
    if (p.parent !== 1 || age < DAY_MS || line.has(p.pid) || kept.has(p.group) || kept.has(p.session)) continue;
    try {
      if (statSync(`${proc}/${p.pid}`).uid !== mine) continue;
      const words = readFileSync(`${proc}/${p.pid}/cmdline`, 'utf8').split('\0').filter((w) => w !== '');
      const cwd = readlinkSync(`${proc}/${p.pid}/cwd`);
      if (!places.some((place) => [cwd, ...words].some((w) => w === place || w.startsWith(`${place}/`)))) continue;
      const what = nameOf(words);
      kinds.set(what, (kinds.get(what) ?? 0) + 1);
    } catch { continue; /* it ended, or is not to be read */ }
    v.count += 1; v.bytes += bytesOf(p.pid); v.days = Math.max(v.days, Math.floor(age / DAY_MS));
  }
  return { ...v, kinds: [...kinds].map(([what, times]) => ({ what, times })).sort((a, b) => b.times - a.times || a.what.localeCompare(b.what)).slice(0, KINDS) };
}
