import type { JournalEvent } from './journal';
import { withdrawn } from './owned';

export const DECISION = 'quota.decision.v1';

/** What a kind of worker last learned of how much of its plan is left (body/driver.ts): `key` names this one learning. */
export interface WorkerQuota { who: string; key: string; status: string; observed: number; expires: number }

/**
 * Only a fresh observation of exhaustion calls for a choice about work to defer. `quotas` are what
 * the kinds of worker this body has say of their plans; `events` hold the choices made before.
 */
export function quotaView(quotas: WorkerQuota[], events: JournalEvent[], now: number): { key?: string; text: string; pending: boolean } {
  const gone = withdrawn(events);
  const lines: string[] = [];
  let asked: string | undefined;
  for (const { who, key, status, observed, expires } of quotas) {
    const valid = Number.isSafeInteger(observed) && observed <= now && Number.isSafeInteger(expires) && expires > observed;
    const state = !valid || !['available', 'exhausted', 'unavailable'].includes(status) ? 'unknown' : now >= expires ? 'stale' : status;
    const text = `${who.slice(0, 1).toUpperCase()}${who.slice(1)} worker quota: ${state}. Account reset unknown.`;
    if (state !== 'exhausted') { lines.push(text); continue; }
    const decision = events.findLast(e => e.type === 'note' && e.kind === DECISION && !gone.has(e.id)
      && (e.data as { key?: string } | null)?.key === key);
    const prior = decision?.type === 'note' ? (decision.data as { choice?: string }).choice : undefined;
    const pending = prior !== 'defer' && prior !== 'offline';
    // One choice is asked at a time: a second kind at its limit is asked about at the next look.
    if (pending && asked === undefined) { asked = key; lines.push(`${text} Add one line: Quota choice: defer or offline.`); }
    else lines.push(pending ? text : `${text} Recorded choice: ${prior}.`);
  }
  return { ...(asked === undefined ? {} : { key: asked }), text: lines.join('\n'), pending: asked !== undefined };
}
