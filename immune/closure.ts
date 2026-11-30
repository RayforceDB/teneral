import { posix } from 'node:path';

// Which files a program is made of: the file it is started from and every file of the repository
// that one loads, directly or through another. Read from a commit, never from a worktree, and by
// the words of the files alone: nothing is run. It answers two questions the gates ask. Which
// files, changed, change the stem that is started (stem/main.ts loads some of the agent's own
// code); and which files, changed, change how the agent remembers (brain/exam.ts).

/**
 * The files a file names as modules to load, as written. A type-only import or export loads
 * nothing when the program runs and is passed over; `import { type A, b }` loads its module.
 */
export function specifiers(source: string): string[] {
  const found: string[] = [];
  // import ... from '...', export ... from '...': what stands between the word and `from` holds no quote.
  for (const m of source.matchAll(/(?:^|[\n;])\s*(?:import|export)\s+(type\s+(?![,=]|from\s*['"]))?(?:[^'"`;]*?)\bfrom\s*(['"])([^'"\n]+)\2/g)) {
    if (m[1] === undefined) found.push(m[3]!);
  }
  // import '...': a module loaded for what it does.
  for (const m of source.matchAll(/(?:^|[\n;])\s*import\s*(['"])([^'"\n]+)\1/g)) found.push(m[2]!);
  // import('...') and require('...'), wherever they stand.
  for (const m of source.matchAll(/\b(?:import|require)\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g)) found.push(m[2]!);
  return found;
}

/** The endings a specifier without one is tried with, in the order a runtime tries them. */
const ENDINGS = ['', '.ts', '.tsx', '.js', '.mjs', '.json', '/index.ts', '/index.js'];

/**
 * Every file reachable from `entries` by relative imports, the entries included, sorted. `read`
 * gives a file's text, or null for one that is not there; a file that is not there, a package and
 * a builtin are no part of it.
 */
export function importClosure(entries: readonly string[], read: (path: string) => string | null): string[] {
  const texts = new Map<string, string | null>();
  const textOf = (path: string): string | null => {
    if (!texts.has(path)) texts.set(path, read(path));
    return texts.get(path)!;
  };
  const seen = new Set<string>();
  const queue = entries.filter((entry) => textOf(entry) !== null);
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    // Only source is read for what it loads: a JSON file loads nothing.
    if (!/\.(ts|tsx|js|mjs)$/.test(file)) continue;
    for (const spec of specifiers(textOf(file) ?? '')) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const base = posix.normalize(posix.join(posix.dirname(file), spec));
      if (base.startsWith('../')) continue;
      const hit = ENDINGS.map((ending) => base + ending).find((path) => textOf(path) !== null);
      if (hit !== undefined && !seen.has(hit)) queue.push(hit);
    }
  }
  return [...seen].sort();
}
