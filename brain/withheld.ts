import { createHash } from 'node:crypto';
import { imageRoute, type ImageRoute } from '../body/images';
import type { JournalEvent } from './journal';
import { fromOwner } from './owned';

// What the provider's safety filter would not take, left out of what it is sent.
//
// A filter judges the whole request, and a request holds the whole recent conversation. So one text
// somebody else wrote, once read, stops every request after it, whatever is said next: on 30 Dec 2026
// an audit of a database's own bugs, read in the middle of a turn, left an agent without a word until
// its owner took the conversation back by hand. Which text it is, the heart finds (heart/aside.ts);
// here is what was found, as notes, and how it is left out of every request: a turn's, a look
// ahead's, a memory's.
//
// A text is left out whole and said to be. It is never reworded, cut up or disguised to be let
// through. The journal keeps it, and what the owner said is never left out.

/**
 * `{ route, ids, hashes, by }`: these events are left out, for this provider and model. `{ route, helped: true }`: the
 * request without them was taken. `{ route, back: ids }`: leaving them out did not help, and they are shown again; with
 * `broken`, it was never found out, for the turn ended first.
 */
export const WITHHELD_KIND = 'request.withheld.v1';

export interface Withheld { ids: Set<string>; hashes: Set<string> }
export const routeNow = (): ImageRoute => imageRoute(process.env);
export const sameRoute = (a: unknown, b: ImageRoute): boolean => {
  const r = a as Partial<ImageRoute> | null;
  return typeof r === 'object' && r !== null && r.provider === b.provider && r.baseUrl === b.baseUrl && r.model === b.model;
};
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
export const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The text of an event that may be left out: what a tool gave back, and what came from others. Null for all else, the owner's words first of all. */
export function foreignText(e: JournalEvent): string | null {
  if (e.type === 'tool.result') return typeof e.output === 'string' ? e.output : null;
  if (e.type === 'stimulus') return typeof e.source === 'string' && e.source.startsWith('agent:') && !fromOwner(e.source) && typeof e.text === 'string' ? e.text : null;
  return null;
}

/** What is left out now, for this provider and model: another one judges for itself. */
export function withheldOf(notes: readonly JournalEvent[], route: ImageRoute = routeNow()): Withheld {
  const held = new Map<string, string | undefined>();
  for (const e of notes) {
    if (e.type !== 'note' || e.kind !== WITHHELD_KIND) continue;
    const d = e.data as { route?: unknown; ids?: unknown; hashes?: unknown; back?: unknown } | null;
    if (!sameRoute(d?.route, route)) continue;
    const hashes = strings(d?.hashes);
    strings(d?.ids).forEach((id, i) => held.set(id, hashes[i]));
    for (const id of strings(d?.back)) held.delete(id);
  }
  return { ids: new Set(held.keys()), hashes: new Set([...held.values()].filter((h): h is string => h !== undefined)) };
}

/** What stands in the text's place. How the call ended stays said: without it the agent might do a thing again that was done, or half done. */
function stands(e: JournalEvent, chars: number): string {
  const ended = e.type !== 'tool.result' ? '' : e.ok
    ? 'The call itself went through: do not make it again only because its answer is missing here. '
    : 'The call did not end well, and its error is in what was left out: part of it may have been done. Before you make it again, look at what is there. ';
  return `[left out: ${chars} characters. The provider's safety filter refused requests that held this text, and this may be what it stopped at, so it is no longer sent and you can go on. ${ended}`
    + `It stays in your journal as event ${e.id}. Do not read it whole again, here or where it came from: the same may happen. If you need something of it, take only that part, by a search. `
    + 'If somebody waits for what was in it, say in a line what is missing and why.]';
}

/** `events` with what is left out replaced by a line that says so: also where the same text came again. */
export function veiled(events: JournalEvent[], held: Withheld): JournalEvent[] {
  if (held.ids.size === 0) return events;
  return events.map((e) => {
    const text = foreignText(e);
    if (text === null || (!held.ids.has(e.id) && !held.hashes.has(hashOf(text)))) return e;
    return (e.type === 'tool.result' ? { ...e, output: stands(e, text.length) } : { ...e, text: stands(e, text.length) }) as JournalEvent;
  });
}
