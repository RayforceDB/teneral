/** Explicit, closed data only. Neither task text nor a URL selects a tool or its arguments. */
export interface PrWatch { repo: string; pr: number; reviewedHash: string }

export function isPrTarget(repo: unknown, pr: unknown): boolean {
  return typeof repo === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/.test(repo)
    && typeof pr === 'number' && Number.isSafeInteger(pr) && pr > 0;
}

export function isPrWatch(value: unknown): value is PrWatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { repo, pr, reviewedHash } = value as Partial<PrWatch>;
  return Object.keys(value).length === 3 && isPrTarget(repo, pr)
    && typeof reviewedHash === 'string' && /^[0-9a-f]{64}$/.test(reviewedHash);
}
