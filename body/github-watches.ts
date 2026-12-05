import { git } from '../immune/gates';
import { githubRemote } from '../species/github';
import { speciesRef } from '../species/species';
import { githubRepository, watchedRepositories, type Upstream } from './github';

/** Resolve only local configuration at startup; all network reads stay in the delayed sensors. */
export function githubWatches(workspace: string, env: Record<string, string | undefined>) {
  const projects = new Map<string, string>();
  for (const repository of watchedRepositories(env)) projects.set(repository.toLowerCase(), repository);
  let upstream: Upstream | undefined;
  try {
    const species = speciesRef(workspace, env.TENERAL_UPSTREAM);
    if (!('problem' in species) && species.remote) {
      const slug = env.TENERAL_SPECIES_REPO ?? githubRemote(git(workspace, 'remote', 'get-url', species.remote.name))?.slug;
      if (slug) upstream = { repository: githubRepository(slug), branch: species.remote.branch };
    }
  } catch { /* No GitHub species target; explicit projects still work. */ }
  const watches: { repository: string; upstream?: Upstream; commitsOnly?: boolean }[] = [];
  if (upstream) {
    const project = projects.delete(upstream.repository.toLowerCase());
    watches.push({ repository: upstream.repository, upstream, commitsOnly: !project });
  }
  for (const repository of projects.values()) watches.push({ repository });
  return watches;
}
