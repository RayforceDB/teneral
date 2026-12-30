import { tmpdir } from 'node:os';

// By what a piece of code is known again: its runs of three words, with what differs from one writing to the next taken out.

export const TEMP_ROOTS = [...new Set(['/tmp', '/var/tmp', tmpdir().replace(/\/+$/, '')])].filter((p) => p !== '');
/** Code shorter than this many words is a command, not a program: `git status` typed every day is not written again. */
const LEAST_WORDS = 20;
const TEMP = new RegExp(`(?:${TEMP_ROOTS.map((r) => r.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})/[^\\s"'\`;|&)]*`, 'g');

/** A cheap hash of a run of words (FNV-1a), by which the same runs of a long piece are always the ones kept. */
const runHash = (run: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < run.length; i++) h = Math.imul(h ^ run.charCodeAt(i), 0x01000193);
  return h >>> 0;
};

/**
 * The hashes of the runs of three words of a piece of code, without its numbers, hashes, long strings and temporary
 * paths: of a long piece the `most` least, so that two writings of the same code keep the same ones. None for one too
 * short to be a program.
 */
export function runsOf(code: string, most: number): number[] {
  const plain = code
    .replace(/(["'`])[^\s"'`]{40,}\1/g, '""')
    .replace(TEMP, '<tmp>')
    .replace(/\b[0-9a-f]{7,}\b/gi, '#').replace(/\d+/g, '#');
  const words = plain.match(/[A-Za-z_<][\w.<>-]*|[^\s\w]/g) ?? [];
  if (words.length < LEAST_WORDS) return [];
  const runs = new Set<number>();
  for (let i = 0; i + 2 < words.length; i++) runs.add(runHash(`${words[i]} ${words[i + 1]} ${words[i + 2]}`));
  return [...runs].sort((a, b) => a - b).slice(0, most);
}
