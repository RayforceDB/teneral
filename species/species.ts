import { sh } from '../immune/gates';

// The species: one git ref the owner trusts, the project's published line. A lineage is a branch
// of its own; it merges the species when it wants what the species brings, and offers its own
// changes back (species/offer.ts). Nothing here judges a mutation: the gate holds what a commit
// has outside the body to what this ref holds (immune/species-rule.ts). This file only says which
// ref the species is.

/** The branch a lineage's own commits are on (LINEAGE_BRANCH in stem/supervisor.ts, which builds on this file). */
const LINEAGE = 'lineage/local';

export interface SpeciesRef {
  /** As the owner would write it: `origin/main`, or `main`. */
  name: string;
  /** The full ref. */
  ref: string;
  /** Set when it is a branch of a remote, which the stem fetches itself before it judges. */
  remote: { name: string; branch: string } | null;
}

/** git in `root`, as it ended. */
export const gitRun = (root: string, ...args: string[]) => sh(['git', ...args], root);
/** What git in `root` printed, or null when it failed. */
export const gitOut = (root: string, ...args: string[]): string | null => {
  const r = gitRun(root, ...args);
  return r.code === 0 ? r.stdout.trim() : null;
};

/**
 * Which ref is the species. `upstream` is TENERAL_UPSTREAM: `<remote>/<branch>` when its first
 * part names a remote of this repository, else a local branch. Unset: `origin/main` when there is
 * a remote `origin`, else the branch the owner's checkout is on.
 */
export function speciesRef(root: string, upstream?: string): SpeciesRef | { problem: string } {
  const remotes = (gitOut(root, 'remote') ?? '').split('\n').filter(Boolean);
  let name = (upstream ?? '').trim();
  if (name === '') {
    name = remotes.includes('origin') ? 'origin/main' : gitOut(root, 'symbolic-ref', '-q', '--short', 'HEAD') ?? '';
    // The lineage's own branch is never the species: everything on it would then be the species' word.
    if (name === '' || name === LINEAGE) {
      return { problem: 'nothing says which ref is the species: this repository has no remote named origin, and its main checkout is on no branch other than the lineage\'s own. '
        + 'The owner sets TENERAL_UPSTREAM in .env, to <remote>/<branch> or to a local branch' };
    }
  }
  if (!/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(name) || gitRun(root, 'check-ref-format', `refs/heads/${name}`).code !== 0) {
    return { problem: `TENERAL_UPSTREAM is "${name}", which is not the name of a branch` };
  }
  const slash = name.indexOf('/');
  const remote = slash > 0 && remotes.includes(name.slice(0, slash)) ? { name: name.slice(0, slash), branch: name.slice(slash + 1) } : null;
  return { name, ref: remote ? `refs/remotes/${remote.name}/${remote.branch}` : `refs/heads/${name}`, remote };
}

/** Where a lineage stands with its species, as this checkout last heard of it: nothing is asked of the network. */
export interface Standing {
  /** The species as the owner names it. */
  name: string;
  /** Commits the species has that the lineage has not taken. */
  behind: number;
  /** Files of the body, brain and heart, and their tests, that the lineage's own commits changed since it last held what the species holds. */
  own: string[];
}

/** The agent's own paths: what a lineage may change on its own word (FREE in immune/protected.ts). */
const OWN = ['body', 'brain', 'heart', 'test/body', 'test/brain', 'test/heart'];

/** That standing, counted by git in the checkout at `root`; null where there is no species to compare with. */
export function standing(root: string, upstream?: string): Standing | null {
  const species = speciesRef(root, upstream);
  if ('problem' in species) return null;
  const behind = gitOut(root, 'rev-list', '--count', `HEAD..${species.ref}`);
  // Three dots: what the lineage changed since the commit both share, and not what the species changed meanwhile.
  const own = gitOut(root, 'diff', '--name-only', `${species.ref}...HEAD`, '--', ...OWN);
  if (behind === null || own === null || !/^[0-9]+$/.test(behind)) return null;
  return { name: species.name, behind: Number(behind), own: own.split('\n').filter(Boolean) };
}
