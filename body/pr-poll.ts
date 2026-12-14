import type { Intention } from '../brain/known';
import { isPrTarget } from '../brain/pr-watch';
import { prDigest } from './pr-digest';
import type { Tool, ToolContext } from './tools';

// Called only for tools from the loaded github kit. Keep the scheduler's raw
// tool separate: a reviewedHash in kit output is never evidence of a match.
export function withReviewedHash(tool: Tool): Tool {
  if (tool.spec.name !== 'pr_monitor') return tool;
  const wrapped: Tool = Object.create(tool);
  wrapped.run = async (args, ctx, signal, call) => {
    const text = await tool.run(args, ctx, signal, call);
    try {
      const { repo, pr } = args as { repo: string; pr: number };
      const value = JSON.parse(text);
      if (!value || typeof value !== 'object' || Array.isArray(value)) return text;
      delete value.reviewedHash;
      const reviewedHash = isPrTarget(repo, pr) ? prDigest(value, repo, pr) : undefined;
      return JSON.stringify({ ...value, reviewedHash });
    } catch { return text; }
  };
  return wrapped;
}

// The heart asks synchronously, including during housekeeping. Leave the timer
// due while reading: nextLook revisits it without blocking messages or jobs.
export function prPoll(monitor: () => Tool | undefined, ctx: ToolContext, timeoutMs = 15_000) {
  type Result = 'pending' | 'same' | 'wake';
  const active = new Map<string, number>();
  const reads = new Map<string, { tool: Tool; result: Result; deadline: number }>();
  return (item: Intention): Result => {
    const watch = item.work?.prWatch, revision = item.work?.prRevision;
    if (!watch || !revision) return 'wake';
    const key = JSON.stringify([item.id, revision]);
    const previous = reads.get(key);
    const tool = monitor();
    if (previous) {
      if (previous.tool !== tool || (previous.result === 'pending' && performance.now() >= previous.deadline)) previous.result = 'wake';
      if (previous.result !== 'pending') reads.delete(key);
      return previous.result;
    }
    if (!tool || tool.spec.name !== 'pr_monitor') return 'wake';
    const { repo, pr, reviewedHash } = watch;
    // Never queue more kit calls behind a stuck transport. Leave healthy overflow due.
    if (active.size >= 2) return [...active.values()].some(d => performance.now() >= d) ? 'wake' : 'pending';
    const read = { tool, result: 'pending' as Result, deadline: performance.now() + timeoutMs };
    reads.set(key, read);
    active.set(key, read.deadline);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      read.result = 'wake';
      controller.abort();
    }, timeoutMs);
    // Never discard an unconsumed failure for a still-current revision, even if
    // a long turn delayed the next beat. Closed or replaced tasks need no result.
    setTimeout(() => {
      if (reads.get(key) !== read) return;
      try {
        if (!ctx.past.known().intentions.some(i => i.id === item.id && i.work?.prRevision === revision)) reads.delete(key);
      } catch { /* leave the result for the scheduler */ }
    }, timeoutMs + 60_000).unref();
    void (async () => {
      try {
        const text = await tool.run({ repo, pr }, ctx, controller.signal);
        if (!controller.signal.aborted && performance.now() < read.deadline && prDigest(JSON.parse(text), repo, pr) === reviewedHash) read.result = 'same';
      } catch { /* unreadable or failed reads wake normally */ }
      finally {
        clearTimeout(timer);
        active.delete(key);
        if (read.result === 'pending') read.result = 'wake';
      }
    })();
    return 'pending';
  };
}
