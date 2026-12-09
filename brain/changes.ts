import { mkdirSync, watch } from 'node:fs';

/**
 * Calls `look` when something in `dir` changes: a file made there, renamed into it, written or removed. Nothing is
 * looked at on a timer: what arrives is acted on when it arrives, and what waits for nothing does nothing.
 * The directory is made when it is not there. Where it cannot be watched, `said` is told why, once, and what
 * lies there is taken at the next start. Returns what ends the watching.
 */
export function onChange(dir: string, look: () => void, said: (why: string) => void): () => void {
  try {
    mkdirSync(dir, { recursive: true });
    const watching = watch(dir, () => look());
    watching.on('error', (err) => said(err instanceof Error ? err.message : String(err)));
    return () => watching.close();
  } catch (err) {
    said(err instanceof Error ? err.message : String(err));
    return () => {};
  }
}
