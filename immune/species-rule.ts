import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitPaths } from './gates';
import { authDir } from '../brain/providers';
import { gitRemote } from '../species/github';
import { speciesRef } from '../species/species';
import { LINEAGE_BRANCH, gitOut as out, gitRun as run, run as ran, saidBy, short } from './run';
import { FREE, isInert } from './protected';

// What lies outside the body is the species'. A mutation changes the agent's body on the agent's own
// word, and nothing else: every other file an individual runs is the one the species holds, which
// its owner agreed to when they installed it and which a maintainer read before it was merged.
// The rule the gate keeps, with git and never on the agent's say-so:
//
//   At every path outside the free paths (immune/protected.ts) a candidate holds either what the
//   running generation holds there, or what the species holds there. Nothing else.
//
// "What the species holds" is the tree of the species commit the candidate is built on: the merge
// base of the candidate and the species' head, which is a commit of the species by construction.
// So an update is taken by merging the species, a file the lineage held before the rule stays as
// it is until the species' version is taken in its place, and a change of the agent's own to the
// stem reaches it one way: offered to the species (species/offer.ts), merged there, and taken back
// as an update. A mutation that stays inside the free paths is not looked at here at all.
//
// A new stem is still a stem that may not start. That is not kept here but in the launcher
// (stem/launcher.ts), which no mutation changes: it holds a new stem on trial and goes back by
// its own hand when that stem does not bring its generation to ready.
//
// The stem and the body run as one user in one container, and the species ref is read from the
// install's own git configuration and `.env`. The rule is this check, kept for an agent that does
// not set out to defeat it; it is no wall against one that does.

/** The gate that refuses a candidate holding, outside the free paths, what neither the running generation nor the species holds. */
export const SPECIES_GATE = 'species';
/** The gate that refuses a change outside the free paths because its stem cannot be started here. */
export const STEM_GATE = 'stem';


/** A list of paths for a line of text: the first few, and how many more. */
export function someOf(paths: readonly string[], most = 8): string {
  return paths.length <= most ? paths.join(', ') : `${paths.slice(0, most).join(', ')} and ${paths.length - most} more`;
}

// --- what the species holds ---

/** How long the stem waits for the species' remote before it judges against what it has. */
const FETCH_MS = 30_000;

export interface OutsideOptions {
  /** TENERAL_UPSTREAM: which ref is the species, as species/species.ts resolves it in the install's repository. */
  upstream?: string;
  /**
   * The version of the launcher this supervisor was started by (stem/launcher.ts); null or
   * unset when it was started without one. A commit that changes the stem is run by another
   * stem, and only the launcher can start another stem, so without one there is none.
   */
  launcher?: number | null;
  /** Where the stem says what it could not do here: a species whose remote could not be reached. */
  log?: (line: string) => void;
  /** In place of fetching the species' branch from its remote, for tests: why it could not be fetched, or null. */
  fetch?: (root: string, remote: { name: string; branch: string }) => string | null;
}

/** Bring the species' branch from its remote into its remote-tracking ref, and nothing else. Why it could not be done, or null. */
function fetchSpecies(root: string, remote: { name: string; branch: string }): string | null {
  const r = gitRemote(root, authDir(root), ['fetch', '--quiet', '--no-tags', remote.name, `+refs/heads/${remote.branch}:refs/remotes/${remote.name}/${remote.branch}`], FETCH_MS);
  if (r.code === 0) return null;
  return r.timedOut ? 'it did not answer in time' : (r.stderr || r.stdout.toString()).trim().split('\n').at(-1)?.slice(0, 300) || 'git fetch failed';
}

export interface SpeciesBase {
  /** The species as the owner names it. */
  name: string;
  /** Where it stands, as this install has it now. */
  head: string;
  /** The species commit the candidate is built on: the merge base of the two. */
  base: string;
  /** Why the species could not be fetched before this was read, or null when it was, or when it is a local branch. */
  unreached: string | null;
}

/**
 * The species commit that `to` is built on. The species' head is fetched first when its ref is a
 * branch of a remote; a remote that cannot be reached is said in the log and the head this install
 * already has is used, so that a network that is down refuses nothing by itself.
 */
export function speciesBase(root: string, to: string, o: OutsideOptions = {}): SpeciesBase | { problem: string } {
  const species = speciesRef(root, o.upstream);
  if ('problem' in species) return species;
  let unreached: string | null = null;
  if (species.remote !== null) {
    try {
      unreached = (o.fetch ?? fetchSpecies)(root, species.remote);
    } catch (err) {
      unreached = err instanceof Error ? err.message : String(err);
    }
    if (unreached !== null) o.log?.(`the species (${species.name}) could not be fetched: ${unreached}. The mutation is judged against the species as this install last had it`);
  }
  const head = out(root, 'rev-parse', '--verify', '--quiet', `${species.ref}^{commit}`);
  if (head === null || head === '') {
    return { problem: `the species ref ${species.name} names no commit in this install${unreached === null ? '' : `, and its remote could not be reached (${unreached})`}` };
  }
  const base = out(root, 'merge-base', to, head);
  if (base === null || base === '') return { problem: `this commit shares no history with the species (${species.name} at ${short(head)}), so there is no commit of the species it is built on` };
  return { name: species.name, head, base, unreached };
}

/** What `commit` holds at every path: its mode and its content's id, as git names them. A path it does not hold is not in the map. */
function treeOf(root: string, commit: string): Map<string, string> {
  const held = new Map<string, string>();
  // Each record is `<mode> <type> <object>\t<path>`. -z: a path is taken exactly as git has it.
  for (const record of gitPaths(root, 'ls-tree', '-r', '-z', commit)) {
    const tab = record.indexOf('\t');
    const [mode = '', , object = ''] = record.slice(0, tab).split(' ');
    held.set(record.slice(tab + 1), `${mode} ${object}`);
  }
  return held;
}

/**
 * The rule itself. Of `paths`, the ones at which the candidate `to` holds neither what the running
 * generation `from` holds nor what the species commit `base` holds. A path that is absent counts
 * as held that way: one the candidate removes passes when the species has none there, and one it
 * adds passes only when the species holds exactly that. Empty when the rule is kept.
 */
export function notTheSpecies(root: string, from: string, to: string, base: string, paths: readonly string[]): string[] {
  const [running, candidate, species] = [treeOf(root, from), treeOf(root, to), treeOf(root, base)];
  return paths.filter((path) => candidate.get(path) !== running.get(path) && candidate.get(path) !== species.get(path));
}

// --- the gate ---

export type OutsideVerdict =
  | { ok: true }
  /** `fault`: the species could not be reached, so the refusal may be of a commit the species has by now; it is not held against the commit. */
  | { ok: false; gate: string; output: string; fault?: boolean };

/** The launcher version the stem of `commit` says it needs, or why it cannot be told. A stem that says nothing is started by no launcher (stem/launcher.ts). */
export function launcherNeeded(dir: string, commit: string): number | { problem: string } {
  if (gitPaths(dir, 'ls-tree', '-z', '--name-only', commit, '--', 'stem/launch.json').length === 0) return { problem: 'it has no stem/launch.json, which says by which launcher a stem can be started' };
  let needs: unknown = null;
  try { needs = (JSON.parse(run(dir, 'show', `${commit}:stem/launch.json`).stdout.toString()) as { launcher?: unknown } | null)?.launcher; } catch { /* said below */ }
  if (typeof needs !== 'number' || !Number.isInteger(needs) || needs < 1) return { problem: 'its stem/launch.json does not say which launcher version it needs' };
  return needs;
}

const AREA = FREE.map((entry) => `\`${entry}\``).join(', ');
const UPDATE = 'your owner must update the install on their machine (git pull in the checkout, then ./one down and ./one up)';
const OFFER = `What lies outside your body is the species'. To change it, offer the change with bun species/offer.ts and take it back as an update once it is merged. A later commit that changes only ${AREA} needs nothing.`;

/**
 * Judge a candidate `to` that differs from the generation `from` in `changed`, paths outside the
 * free ones. It passes when at each of them it holds what the species holds, and this install's
 * launcher can start its stem. Nobody is asked: the species is the word.
 */
export function judgeOutside(root: string, from: string, to: string, changed: string[], o: OutsideOptions = {}): OutsideVerdict {
  // The project's page, documents and CI alone: the stem that runs stays the one that ran, so there is nothing to hold to the species or to hand over.
  if (changed.every(isInert)) return { ok: true };
  const stem = changed.filter((path) => !isInert(path));
  const species = speciesBase(root, to, o);
  if ('problem' in species) {
    return { ok: false, gate: SPECIES_GATE, output: `this commit changes files outside ${AREA}: ${someOf(stem)}\n`
      + `They can be held to nothing here: ${species.problem}. Mutate only what is inside those paths, and tell your owner, who sets TENERAL_UPSTREAM in .env.\n${OFFER}` };
  }
  // The species is taken forwards. A candidate built on an earlier commit of the species than the running generation
  // is built on would hold, as the species' own, a stem the species has since mended: an agent could go back that way
  // to a gate from before a fix, with every path passing the rule below.
  const was = out(root, 'merge-base', from, species.head);
  if (was !== null && was !== '' && was !== species.base && run(root, 'merge-base', '--is-ancestor', was, species.base).code !== 0) {
    return { ok: false, gate: SPECIES_GATE, output: `this commit changes files outside ${AREA} (${someOf(stem)}) and is built on the species at ${short(species.base)}, which is not at or after ${short(was)}, where the running generation is built on it.
`
      + `The species is taken forwards: merge ${species.name} as it stands now, and ask again. ${OFFER}` };
  }
  const own = notTheSpecies(root, from, to, species.base, stem);
  if (own.length > 0) {
    return {
      ok: false, gate: SPECIES_GATE, ...(species.unreached === null ? {} : { fault: true }),
      output: `this commit holds ${own.length === 1 ? '1 path' : `${own.length} paths`} outside ${AREA} as neither the running generation nor the species holds ${own.length === 1 ? 'it' : 'them'}: ${someOf(own)}\n`
        + `The species is ${species.name}, and this commit is built on it at ${short(species.base)}. ${OFFER} Until then, put ${own.length === 1 ? 'that path' : 'those paths'} back as the running generation or the species has ${own.length === 1 ? 'it' : 'them'}.`
        + (species.unreached === null ? '' : `\nThe species could not be fetched just now (${species.unreached}), so this was judged against it as this install last had it, at ${short(species.head)}. If it has merged what you hold since, ask again for this commit when it can be reached.`),
    };
  }
  const no = (output: string): OutsideVerdict => ({ ok: false, gate: STEM_GATE, output });
  const needs = launcherNeeded(root, to);
  if (typeof needs === 'object') {
    return no(`this commit changes files outside ${AREA} (${someOf(stem)}), and its stem cannot be started here: ${needs.problem}. Put stem/launch.json back as it was.`);
  }
  if (o.launcher === undefined || o.launcher === null) {
    return no(`this commit changes files outside ${AREA} (${someOf(stem)}), so it brings another stem, and this supervisor was not started by the launcher (stem/launcher.ts), which is what starts another stem. `
      + `So ${UPDATE}; an install run without the container is started with bun start.`);
  }
  if (needs > o.launcher) {
    return no(`the stem of this commit says it needs launcher version ${needs}, and this install's launcher is version ${o.launcher}. The launcher is your owner's install, and no mutation changes it: ${UPDATE}. Nothing else is wrong with this commit so far.`);
  }
  return { ok: true };
}

// --- the species is taken whole ---

/** The patches of the commits in a range that are no merges, each by the id git gives its change, with the commit that holds it. */
function patches(root: string, range: string): Map<string, string> {
  const found = new Map<string, string>();
  // `range` is made here of commit ids alone. Each line of the answer is `<patch id> <commit>`. No time is set for
  // it: how long git takes over a long range is the disk's, and a rule that fails on a slow one refuses every mutation.
  const r = ran(['sh', '-c', `git log -p --no-merges --no-ext-diff --no-textconv --format='commit %H' ${range} -- | git patch-id --stable`], { cwd: root, timeoutMs: 0 });
  if (r.code !== 0) throw new Error(`the patches of ${range} could not be read: ${saidBy(r).slice(0, 300)}`);
  for (const line of r.stdout.toString().split('\n')) {
    const [id, commit] = line.split(' ');
    if (id && commit && !found.has(id)) found.set(id, commit);
  }
  return found;
}

/**
 * The species is taken whole, by a merge of its head: never a commit of it copied onto the
 * lineage. A copy holds the species' change and is not the species' commit, so nothing can say
 * afterwards which of the species an individual runs, and a change taken alone is taken without
 * what the species put before it. This looks at every candidate, whatever paths it changes: the
 * commits it adds to the running generation, against the commits the species has that it has not
 * taken. A commit of its own that makes the same change as one of those is a copy. The species is
 * read as this install has it, with nothing fetched: a commit cannot be copied that is not here.
 * Nothing is refused where no ref says which is the species.
 */
export function judgeCopies(root: string, from: string, to: string, o: OutsideOptions = {}): OutsideVerdict {
  const species = speciesRef(root, o.upstream);
  if ('problem' in species) return { ok: true };
  const head = out(root, 'rev-parse', '--verify', '--quiet', `${species.ref}^{commit}`);
  if (head === null || !/^[0-9a-f]{40,64}$/.test(head) || !/^[0-9a-f]{40,64}$/.test(from) || !/^[0-9a-f]{40,64}$/.test(to)) return { ok: true };
  // Everything of the species is in the candidate already: there is nothing left that could have been copied.
  if (run(root, 'merge-base', '--is-ancestor', head, to).code === 0) return { ok: true };
  // The candidate's own commits first: they are few, and where there are none nothing of the species need be read.
  const own = patches(root, `${from}..${to}`);
  if (own.size === 0) return { ok: true };
  const untaken = patches(root, `${to}..${head}`);
  if (untaken.size === 0) return { ok: true };
  const copies = [...own].filter(([id]) => untaken.has(id)).map(([id, mine]) => `${short(mine)} copies ${short(untaken.get(id)!)}`);
  if (copies.length === 0) return { ok: true };
  return {
    ok: false, gate: SPECIES_GATE,
    output: `this commit takes ${copies.length === 1 ? 'a commit' : `${copies.length} commits`} of the species by copying, not by merging it: ${someOf(copies)}\n`
      + `The species is taken whole: merge ${species.name} as it stands (at ${short(head)}) into your lineage, never cherry-pick or re-apply a commit of it. `
      + 'Go back to the running generation, merge the species there, put your own changes on top, test and ask again.',
  };
}

// --- the cage ---

/**
 * The files that are the owner's install and that no mutation puts into effect, whatever a
 * generation's commit holds: the script that builds and runs the container, the image, and the
 * launcher the container starts.
 */
export const CAGE: readonly string[] = ['one', 'Dockerfile', '.dockerignore', 'stem/launcher.ts'];

/**
 * Which cage files of the stem at `home` differ from the install's own at `root`. Only a stem
 * that runs from the generation's checkout is asked: any other is the install's, or nobody's.
 */
export function cageDifferences(root: string, home: string): string[] {
  if (home !== join(root, '.teneral', 'live') || !existsSync(home)) return [];
  const bytes = (file: string): string | null => {
    try { return readFileSync(file, 'latin1'); } catch { return null; }
  };
  return CAGE.filter((path) => existsSync(join(home, path)) !== existsSync(join(root, path)) || bytes(join(home, path)) !== bytes(join(root, path)));
}

/** One line for the owner about that, or null when there is nothing to say. */
export function cageNotice(root: string, home: string): string | null {
  let differ: string[] = [];
  try { differ = cageDifferences(root, home); } catch { /* nothing to say */ }
  if (differ.length === 0) return null;
  return `The running generation has other versions of these files than this install: ${differ.map((path) => `./${path}`).join(', ')}. They are yours and were not changed: `
    + `look at the difference with git diff HEAD ${LINEAGE_BRANCH}, and take the species' versions with git pull in this directory, then ./one down and ./one up.`;
}
