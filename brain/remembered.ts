import type { TakenBack } from './taken-back';
import type { JournalEvent } from './journal';
import type { Span } from './episodes';
import { withdrawn, fromOwner } from './owned';

// What the agent has remembered, as it lies in the journal. A memory is a note (see `note` in
// brain/journal.ts): written once by brain/sleep.ts, never changed, and read back here. Everything
// else that is known about the past, in a database or in a request, is built from these notes and
// can be built again.

/** A memory of one episode: what happened in a stretch of the journal, in the agent's own words. */
export const EPISODE_KIND = 'memory.episode.v1';
/** A late reconstruction belongs in recall but isn't a new experience for the agenda. */
export function freshEpisode(e: JournalEvent): boolean {
  return e.type === 'note' && e.kind === EPISODE_KIND && (e.data as { recovered?: unknown } | null)?.recovered !== true;
}
/** A stretch no memory could be formed of. It is shown as it happened for as long as it fits, then as a line saying so. */
export const QUARANTINE_KIND = 'memory.quarantine.v1';

/**
 * One memory in place of several: of a stretch of several episodes, formed from the memories of
 * its parts when the logbook has outgrown its room (brain/sleep.ts). The memories it stands for
 * stay in the journal and are still found by `recall`; a request shows the wider one instead.
 */
export const MERGE_KIND = 'memory.merge.v1';

/** How an episode ended. `quiet`: nothing happened in it, and no model was asked. */
export const OUTCOMES = ['done', 'failed', 'dropped', 'open', 'quiet'] as const;
export type Outcome = (typeof OUTCOMES)[number];

/**
 * Whose words a stretch was made of, in characters: the owner's, other people's and agents', what
 * tools returned, and the agent's own. A memory is the agent's telling of a stretch; this is the
 * count of what it had to tell from, taken from the journal and not from the telling.
 */
export interface Voices {
  owner: number;
  others: number;
  tools: number;
  own: number;
}

/** What a memory note holds. `from` and `to` are the ids of the first and last events it is about; `start` and `end` their times. */
export interface MemoryData extends Span {
  start: string;
  end: string;
  title: string;
  text: string;
  /** Each separate thing the stretch dealt with, in the words it would be asked for by: the search by words finds the memory by them too (`documentOf` in brain/recall.ts); the search by meaning reads the text first and seldom comes to them. Memories from before 24 Dec 2026 have none. */
  matters?: string[];
  outcome: Outcome;
  /** Whose words the stretch was made of. Memories from before this was counted have none. */
  voices?: Voices;
  conversation?: { service: string; place: string };
  /** What the agent told somebody in the stretch and had to take back. */
  takenBack?: TakenBack[];
}

function address(value: unknown): MemoryData['conversation'] {
  const a = value as Partial<NonNullable<MemoryData['conversation']>> | null;
  return typeof a?.service === 'string' && a.service && typeof a.place === 'string' && a.place ? { service: a.service, place: a.place } : undefined;
}

/** Only ascribe a stretch to a conversation when every stimulus has the same adapter address. */
export function conversationOf(events: JournalEvent[]): Pick<MemoryData, 'conversation'> {
  let conversation: MemoryData['conversation'];
  for (const e of events) if (e.type === 'stimulus') {
    const next = address(e.conversation);
    if (!next || (conversation && (next.service !== conversation.service || next.place !== conversation.place))) return {};
    conversation = next;
  }
  return conversation ? { conversation } : {};
}

/** Whose words these events are, counted. */
export function voicesOf(events: JournalEvent[]): Voices {
  const v: Voices = { owner: 0, others: 0, tools: 0, own: 0 };
  const size = (value: unknown): number => (typeof value === 'string' ? value.length : value === undefined ? 0 : (JSON.stringify(value) ?? '').length);
  for (const e of events) {
    const r = e as { text?: unknown; source?: unknown; output?: unknown; toolCalls?: unknown };
    if (e.type === 'stimulus') v[fromOwner(r.source) ? 'owner' : 'others'] += size(r.text);
    else if (e.type === 'assistant') v.own += size(r.text) + (Array.isArray(r.toolCalls) && r.toolCalls.length > 0 ? size(r.toolCalls) : 0);
    // What a script was returned the agent never read (body/script.ts).
    else if (e.type === 'tool.result' && typeof (e as { within?: unknown }).within !== 'string') v.tools += size(r.output);
  }
  return v;
}

/** The voices in `data`, when it holds a whole count of them. */
function voicesIn(data: Record<string, unknown>): { voices?: Voices } {
  const v = data.voices as Record<string, unknown> | undefined;
  const whole = typeof v === 'object' && v !== null && (['owner', 'others', 'tools', 'own'] as const).every((k) => typeof v[k] === 'number' && (v[k] as number) >= 0);
  return whole ? { voices: { owner: v.owner as number, others: v.others as number, tools: v.tools as number, own: v.own as number } } : {};
}

export interface Memory extends MemoryData {
  /** The id of the note itself, and when it was written. */
  id: string;
  at: string;
}

export interface MergeData extends MemoryData {
  /** 2 for a memory of episodes, 3 for a memory of such memories, and so on. */
  level: number;
  /** True when no model wrote it: it only lists what its parts were called. */
  mechanical?: boolean;
  /** The most characters it was asked to be. Wider memories from before a level had a size of its own have none, and are formed again (brain/sleep.ts). */
  room?: number;
}
export interface Merge extends MergeData {
  id: string;
  at: string;
}

export interface QuarantineData extends Span {
  start: string;
  end: string;
  /** Why no memory was kept, in a line. */
  reason: string;
  /** Original context ceiling; absent on older notes. */
  budget?: number;
}

export interface Remembered {
  /** By the id of the first event of the stretch each is about. */
  memories: Map<string, Memory>;
  quarantined: Map<string, QuarantineData>;
  /** Every stretch that has a memory or was given up on, in the order they were written. */
  spans: Span[];
  /** The memories that stand for several episodes each. */
  merges: Merge[];
}

const text = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** The fields every memory note has, when `data` has them. Notes are the body's to write, so nothing about their shape is taken on trust. */
function span(data: unknown): (Span & { start: string; end: string }) | null {
  if (typeof data !== 'object' || data === null) return null;
  const d = data as Record<string, unknown>;
  return text(d.from) && text(d.to) && text(d.start) && text(d.end) ? { from: d.from, to: d.to, start: d.start, end: d.end } : null;
}

/**
 * Everything remembered in `events`. A stretch has one record: when it was written twice, the
 * later one stands, so a stretch that was given up on can still be remembered afterwards.
 */
export function remembered(events: JournalEvent[]): Remembered {
  const memories = new Map<string, Memory>();
  const quarantined = new Map<string, QuarantineData>();
  const order: string[] = [];
  const seen = new Map<string, Span>();
  const merges: Merge[] = [];
  // What the owner withdrew does not stand. The stretch it was about stays the stretch it was, so that
  // nothing remembered after it is disturbed; it only has no memory again, and gets a new one (brain/sleep.ts).
  const gone = withdrawn(events);
  for (const e of events) {
    if (e.type !== 'note' || (e.kind !== EPISODE_KIND && e.kind !== QUARANTINE_KIND && e.kind !== MERGE_KIND)) continue;
    const at = span(e.data);
    if (at === null) continue;
    const d = e.data as Record<string, unknown>;
    if (gone.has(e.id)) {
      if (e.kind !== MERGE_KIND) {
        if (!seen.has(at.from)) order.push(at.from);
        if (!seen.has(at.from)) seen.set(at.from, { from: at.from, to: at.to });
        if (e.kind === EPISODE_KIND) memories.delete(at.from);
        else quarantined.delete(at.from);
      }
      continue;
    }
    if (e.kind === MERGE_KIND) {
      if (text(d.title) && text(d.text) && OUTCOMES.includes(d.outcome as Outcome) && typeof d.level === 'number' && d.level >= 2) {
        const merge: Merge = { ...at, title: d.title, text: d.text, outcome: d.outcome as Outcome, level: d.level, ...voicesIn(d), ...(d.mechanical === true ? { mechanical: true } : {}), ...(typeof d.room === 'number' && d.room > 0 ? { room: d.room } : {}), id: e.id, at: e.ts };
        // A wider memory of the same stretch at the same level, formed again, stands where the first one stood: the later is how it is told now.
        const earlier = merges.findIndex((m) => m.from === merge.from && m.to === merge.to && m.level === merge.level);
        if (earlier === -1) merges.push(merge);
        else merges[earlier] = merge;
      }
      continue;
    }
    if (e.kind === EPISODE_KIND) {
      if (!text(d.title) || !text(d.text) || !OUTCOMES.includes(d.outcome as Outcome)) continue;
      const conversation = address(d.conversation);
      memories.set(at.from, { ...at, ...(conversation ? { conversation } : {}), title: d.title, text: d.text, outcome: d.outcome as Outcome, ...voicesIn(d), id: e.id, at: e.ts });
      quarantined.delete(at.from);
    } else {
      if (memories.has(at.from)) continue;
      quarantined.set(at.from, { ...at, reason: text(d.reason) ? d.reason : 'unknown', ...(typeof d.budget === 'number' ? { budget: d.budget } : {}) });
    }
    // A stretch stays the stretch it was first recorded as: a later record of it, which names the same
    // first event, cannot move where it ends. So the stretches only ever gain one at their end, and what
    // is cut by them (brain/episodes.ts) never has to be cut again.
    if (!seen.has(at.from)) {
      order.push(at.from);
      seen.set(at.from, { from: at.from, to: at.to });
    }
  }
  return { memories, quarantined, spans: order.map((from) => seen.get(from)!), merges };
}
