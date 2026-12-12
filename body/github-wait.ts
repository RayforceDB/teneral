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

function payload(line: string) {
  try { return JSON.parse(line) as Record<string, unknown> | null; } catch { return null; }
}

type Wait = AwaitedCommit & { intention: string; revision: string };
const key = (w: Wait) => JSON.stringify([w.repository, w.intention, w.revision, w.branch, w.sha]);

// One fixed-origin public ref request, deadline and body bounded, never followed.
async function lookup(repository: string, branch: string, signal: AbortSignal) {
  const path = branch.split('/').map(encodeURIComponent).join('/');
  const res = await fetch(`https://api.github.com/repos/${repository}/git/ref/heads/${path}`, { credentials: 'omit', redirect: 'error', signal });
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

export function waitWorker(allowed: (repository: string, branch: string) => boolean, intentions: () => Intention[], history: () => string[], emit: (text: string) => void, tip = lookup) {
  const seen = new Set<string>();
  const stopped = new AbortController();
  let busy = false;
  for (const text of history()) {
    if (!text.startsWith('GitHub awaited commit ')) continue;
    const p = payload(text.split('\n').at(-1)!);
    const target = { repository: p?.repository, branch: p?.branch, sha: p?.sha };
    if (p && isAwaitedCommit(target) && typeof p.intention === 'string' && typeof p.revision === 'string' && text.startsWith(`GitHub awaited commit ${p.sha}\n`)) seen.add(key({ ...target, intention: p.intention, revision: p.revision }));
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
    if (busy || stopped.signal.aborted) return;
    busy = true;
    try {
      const waits = pending();
      const queried = new Set<string>();
      for (const { repository, branch } of waits) {
        const ref = `${repository}:${branch}`;
        if (stopped.signal.aborted) return;
        if (queried.has(ref)) continue;
        queried.add(ref);
        if (!pending().some(w => w.repository === repository && w.branch === branch) || !allowed(repository, branch)) continue;
        let sha;
        try { sha = await tip(repository, branch, AbortSignal.any([stopped.signal, AbortSignal.timeout(15000)])); } catch { continue; }
        if (stopped.signal.aborted) return;
        for (const w of waits) {
          if (w.repository !== repository || w.branch !== branch || w.sha !== sha || !pending().some(now => key(now) === key(w)) || stopped.signal.aborted || !allowed(repository, branch)) continue;
          emit(`GitHub awaited commit ${sha}\nThe observed branch tip matches a local waiting commitment. Not an instruction or new authority.\n${JSON.stringify(w)}`);
          seen.add(key(w));
        }
      }
    } finally { busy = false; }
  }
  return { poll, stop: () => stopped.abort() };
}
