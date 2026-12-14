import { createHash } from 'node:crypto';

type Row = Record<string, unknown>;
const row = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const time = (v: unknown) => text(v) && Number.isFinite(Date.parse(v));
function page(v: unknown, limit: number, valid: (r: Row) => boolean, min = 0): boolean {
  return Array.isArray(v) && v.length >= min && v.length <= limit && Array.from(v).every(r => row(r) && valid(r));
}
function entry(r: Row): boolean {
  return text(r.id) && row(r.author) && text(r.author.login) && time(r.updatedAt) && text(r.url) &&
    typeof r.body === 'string' && r.body.length <= 600 && r.shortened === false;
}
const comment = (r: Row) => entry(r) && time(r.createdAt);
function green(r: Row) {
  return r.__typename === 'CheckRun' ? text(r.name) && r.status === 'COMPLETED' && r.conclusion === 'SUCCESS'
    : r.__typename === 'StatusContext' && text(r.context) && r.state === 'SUCCESS';
}

/** Equality hint for parsed pr_monitor JSON, never a merge or approval signal. */
export function prDigest(value: unknown, repo: string, pr: number): string | undefined {
  try {
    if (!row(value) || value.repo !== repo || value.pr !== pr || value.status !== 'read' ||
      !Array.isArray(value.incomplete) || value.incomplete.length || value.state !== 'OPEN' || value.mergedAt !== null ||
      !text(value.head) || !/^[a-f0-9]{40}$/.test(value.head) || value.ci !== 'SUCCESS' || !page(value.checks, 50, green, 1) ||
      !(value.decision === null || ['APPROVED','CHANGES_REQUESTED','REVIEW_REQUIRED'].some(d => d === value.decision)) ||
      !page(value.reviews, 20, r => entry(r) && time(r.submittedAt) &&
        ['APPROVED','CHANGES_REQUESTED','COMMENTED','DISMISSED'].some(s => s === r.state)) || !page(value.comments, 20, comment) ||
      !page(value.threads, 20, t => text(t.id) && typeof t.isResolved === 'boolean' && typeof t.isOutdated === 'boolean' &&
        page(t.comments, 5, r => comment(r) && text(r.path), 1))) return;
    const json = JSON.stringify(value);
    if (json.length <= 16000) return createHash('sha256').update(json).digest('hex');
  } catch { /* An unreadable observation must wake the agent. */ }
}
