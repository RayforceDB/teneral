import { expect } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git } from '../immune/run';

const IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@localhost'];

export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/** The process's file-creation mask, learned by creating a file rather than by calling umask(), which would change it for a moment. */
export function creationMask(): number {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-mask-'));
  try {
    writeFileSync(join(dir, 'probe'), '', { mode: 0o777 });
    return ~statSync(join(dir, 'probe')).mode & 0o777;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * An unpacked file has the permissions its archive gives it, plus read and write for its owner, less
 * the creation mask; setuid, setgid and sticky are never kept. A program stays one for its owner.
 * `archiveMode` is the mode the unpacker is meant to start from: the entry's, or 0o644 where it has none.
 */
export function expectUnpackedMode(path: string, archiveMode: number): void {
  const mode = statSync(path).mode & 0o7777;
  const allowed = (archiveMode & 0o777) | 0o600;
  expect(mode & 0o7000).toBe(0);
  expect(mode & ~allowed).toBe(0);
  expect(mode & 0o600).toBe(0o600);
  if (archiveMode & 0o100) expect(mode & 0o700).toBe(0o700);
  expect(mode).toBe(allowed & ~creationMask());
}

/** Stage everything, commit, return the new commit. */
export function commitAll(dir: string, message: string): string {
  git(dir, 'add', '-A');
  git(dir, ...IDENTITY, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

/** A fresh repo on `main` with one commit holding `files`. */
/** A stem that shows it loads when the gates ask (`--check`), and does nothing else: no test here supervises with it. */
export const LOADS_STEM = "if (process.argv[2] === '--check') process.exit(0);\nthrow new Error('this test never supervises');\n";

export function makeRepo(files: Record<string, string>): { dir: string; seed: string } {
  const dir = mkdtempSync(join(tmpdir(), 'teneral-repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  writeFiles(dir, { '.gitignore': 'node_modules\nsoul\nmemory\ninbox\n.teneral\n', 'stem/main.ts': LOADS_STEM, ...files });
  return { dir, seed: commitAll(dir, 'seed') };
}

/**
 * The same, left on a branch of its own, as an agent's workspace is: what is committed next is then
 * a lineage's commit, and `main` stays behind as the species it grew from (species/species.ts).
 */
export function makeLineage(files: Record<string, string>): { dir: string; seed: string } {
  const repo = makeRepo(files);
  git(repo.dir, 'checkout', '-q', '-b', 'lineage/local');
  return repo;
}
