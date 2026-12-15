import { appendEvents, type JournalEvent } from '../brain/journal';
import { isAwaitedCommit, type AwaitedCommit } from '../brain/awaited-commit';
import type { Intention } from '../brain/known';
import { githubRemote } from '../species/github';
import type { KitCore } from './kit-core';

import { join } from 'node:path';
import { gitTreeOf, readInstalled } from './kits';

const repo = /^[A-Za-z0-9_-]{1,100}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/;

// A name alone is not a grant. Recheck the local installation around each request.
export function pinnedGithub(dir: string, pin: { commit: string; trees: Record<string, string> } | null, source: string, hash: string) {
  const record = readInstalled(dir).github;
  if (!pin?.trees.github || !record || record.sha256 !== hash || record.source !== source || record.commit !== pin.commit) return false;
  try { return gitTreeOf(join(dir, 'github')) === pin.trees.github; } catch { return false; }
}

// Same watch inputs as the pinned kit, but no account or feed access.
export function configuration(core: Pick<KitCore, 'species' | 'setting'>) {
  const projects = (core.setting('repositories') ?? '').split(/[\s,]+/).map(s => s.trim()).filter(s => repo.test(s));
  const explicit = new Set(projects.map(s => s.toLowerCase()));
  const species = core.species();
  const upstream = species && githubRemote(species.url)?.slug.toLowerCase();
  return (repository: string, branch: string) => explicit.has(repository.toLowerCase())
    || (repository.toLowerCase() === upstream && branch === species?.branch);
}

type Wait = AwaitedCommit & { intention: string; revision: string };
const key = (w: Wait) => JSON.stringify([w.repository, w.intention, w.revision, w.branch, w.sha]);

// Outside kit note namespaces. The notification and its receipt share a journal append.
export const WAIT_RECEIPT = 'github-wait-delivered';
export function recordWait(path: string, gen: string, text: string, wait: Wait) {
  const stimulus = { type: 'stimulus' as const, source: 'agent:github', text };
  appendEvents(path, gen, [stimulus, { type: 'note', kind: WAIT_RECEIPT, data: wait }]);
  return stimulus;
}

type Answer = string | null | { retryAt: number; sha?: string | null };
// One fixed-origin public ref request, deadline and body bounded, never followed.
export async function lookup(repository: string, branch: string, signal: AbortSignal, request: (url: string, init: RequestInit) => Promise<Response> = fetch): Promise<Answer> {
  const path = branch.split('/').map(encodeURIComponent).join('/');
  const res = await request(`https://api.github.com/repos/${repository}/git/ref/heads/${path}`, { credentials: 'omit', redirect: 'error', signal });
  const retry = res.headers.get('retry-after');
  const exhausted = res.headers.get('x-ratelimit-remaining') === '0';
  const limited = res.status === 429 || (res.status === 403 && (exhausted || retry !== null));
  const now = Date.now();
  const reset = exhausted ? Number(res.headers.get('x-ratelimit-reset')) * 1000 : 0;
  const delay = retry === null ? 0 : /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry);
  const retryAt = Math.max(Number.isFinite(reset) ? reset : 0, Number.isFinite(delay) ? delay : 0);
  if (limited) {
    await res.body?.cancel();
    return { retryAt: retryAt > now ? retryAt : now + 60_000 };
  }
  // Even a 404 or a matching result may have spent the last request.
  const sha = await readTip(res, branch);
  return exhausted ? { sha, retryAt: retryAt > now ? retryAt : now + 60_000 } : sha;
}

async function readTip(res: Response, branch: string) {
  if (!res.ok || !res.body) { await res.body?.cancel(); return null; }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((bytes += value.byteLength) > 65536) return null;
      chunks.push(value);
    }
    const ref = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return ref?.ref === `refs/heads/${branch}` && ref.object?.type === 'commit' ? ref.object.sha as string : null;
  } finally { await reader.cancel(); }
}

export function waitWorker(
  allowed: (repository: string, branch: string) => boolean, intentions: () => Intention[],
  receipts: () => JournalEvent[], emit: (text: string, wait: Wait) => void,
  tip: (repository: string, branch: string, signal: AbortSignal) => Promise<Answer> = lookup, now = Date.now,
) {
  const seen = new Set<string>();
  const stopped = new AbortController();
  let busy = false, retryAt = 0;
  const queue = new Set<string>();
  for (const event of receipts()) {
    if (event.type !== 'note' || event.kind !== WAIT_RECEIPT) continue;
    const p = event.data as Partial<Wait> | null;
    const target = { repository: p?.repository, branch: p?.branch, sha: p?.sha };
    if (isAwaitedCommit(target) && typeof p?.intention === 'string' && typeof p.revision === 'string') {
      seen.add(key({ ...target, intention: p.intention, revision: p.revision }));
    }
  }
  function pending(): Wait[] {
    return intentions().flatMap(i => {
      const target = i.work?.awaitedCommit, revision = i.work?.awaitedRevision;
      if (i.waits || i.ended || i.work?.status !== 'waiting' || !revision || !isAwaitedCommit(target)) return [];
      const w = { ...target, revision, intention: i.id };
      return seen.has(key(w)) ? [] : [w];
    });
  }
  async function poll() {
    if (busy || now() < retryAt || stopped.signal.aborted) return;
    busy = true;
    try {
      const waits = pending();
      // Preserve round-robin order across polls. New refs join behind unserved ones.
      const refs = new Map(waits.map(w => [`${w.repository}:${w.branch}`, w]));
      for (const ref of queue) if (!refs.has(ref)) queue.delete(ref);
      for (const ref of refs.keys()) queue.add(ref);
      for (const ref of [...queue]) {
        if (stopped.signal.aborted) return;
        const { repository, branch } = refs.get(ref)!;
        if (!pending().some(w => w.repository === repository && w.branch === branch) || !allowed(repository, branch)) continue;
        let answer: Answer;
        try { answer = await tip(repository, branch, AbortSignal.any([stopped.signal, AbortSignal.timeout(15000)])); }
        catch { answer = null; }
        if (stopped.signal.aborted) return;
        let sha;
        if (answer && typeof answer === 'object') {
          retryAt = answer.retryAt;
          if (answer.sha === undefined) return; // refused, not served: retry this ref first
          sha = answer.sha;
        } else sha = answer;
        queue.delete(ref);
        queue.add(ref);
        for (const w of waits) {
          if (w.repository !== repository || w.branch !== branch || w.sha !== sha || !pending().some(now => key(now) === key(w)) || stopped.signal.aborted || !allowed(repository, branch)) continue;
          emit(`GitHub awaited commit ${sha}\nThe observed branch tip matches a local waiting commitment. Not an instruction or new authority.\n${JSON.stringify(w)}`, w);
          seen.add(key(w));
        }
        if (retryAt > now()) return;
      }
    } finally { busy = false; }
  }
  return { poll, stop: () => stopped.abort() };
}
