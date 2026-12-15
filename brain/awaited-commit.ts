/** A local, exact wait. Accept a conservative subset of Git branch names. */
export interface AwaitedCommit { repository: string; branch: string; sha: string }

export function isAwaitedCommit(value: unknown): value is AwaitedCommit {
  if (!value || typeof value !== 'object') return false;
  const { repository, branch, sha } = value as Partial<AwaitedCommit>;
  if (Object.keys(value).length !== 3 || ![repository, branch, sha].every(s => typeof s === 'string' && s.trim() === s)) return false;
  return typeof repository === 'string' && /^[A-Za-z0-9_-]{1,100}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/.test(repository)
    && typeof branch === 'string' && branch.length <= 200 && !branch.includes('..')
    && branch.split('/').every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part) && !part.endsWith('.') && !part.endsWith('.lock'))
    && typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha);
}
