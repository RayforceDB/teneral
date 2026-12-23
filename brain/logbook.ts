import { MEMORY_MARK } from './wire';
import type { JournalEvent } from './journal';
import type { ChatMessage } from './provider';
import { imageChars } from '../body/images';
import { episodes, shownChars, type Episode } from './episodes';
import { health, healthNote, type Health } from './health';
import { known, knownText, type Known } from './known';
import { PIN_KIND, UNPIN_KIND, pinned } from './owned';
import type { Past } from './past';
import { lessonText } from './lessons';
import { outdatedStretches } from './links';
import { remembered, type Memory, type Merge, type QuarantineData, type Remembered } from './remembered';

// The logbook is the remembered past as a request shows it: for every episode that no longer fits
// as it happened, the memory the agent formed of it, in order, before the part that is still
// shown word for word.
//
// Forming a memory and showing it are two things: brain/sleep.ts forms them early, while the
// episode is still in view, and here they are swapped in later, whole episodes at a time and in
// steps, so that the start of a request stays the same for as long as possible (a provider reuses
// its work on a request only up to the first character that changed).
//
// After the memories, in every request, stands what the agent knows and means to do
// (brain/known.ts): a few lines that hold whatever is in view. They come last in the logbook, so
// that a new fact changes a request only from there on.
//
// How much is shown as it happened is not what the model could take but what is worth paying
// for. Every character in a request is read again at every step of every turn, hundreds of times
// before it leaves, and reading costs money and time even when the provider has kept its work.
// So the part shown as it happened is held near a size chosen for that, far below the model's
// limit, and what is older is in the logbook, where an episode takes a few lines.

/** What a message counts for against the budget. Image dimensions, not encoded byte length, set its vision cost. */
export function sizeOf(m: ChatMessage): number {
  return (m.content?.length ?? 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0) + (m.images ?? []).reduce((sum, image) => sum + imageChars(image), 0);
}

/** Episodes are swapped for their memories in steps of this share of the room. Each step moves where a request first differs from the one before. */
const STEP = 0.2;
/**
 * How much more of the conversation is swapped for memories at once, in shares of the size chosen
 * for what is shown as it happened. Each swap changes the front of every request after it, so a
 * provider reads all of it anew. On the same rebuilt hour as RESULTS_STEP (brain/memory.ts), with
 * outputs shortened in steps of 4 (rounded up then): 0.2 cost 6.74, 0.5 cost 5.74 and 1 cost 5.01
 * in units of a million uncached characters. 1 would leave almost nothing shown as it happened right after a
 * swap; 0.5 leaves at least half of the chosen size.
 */
const SWAP_STEP = 0.5;
/** Characters of the conversation shown as it happened, unless the owner says otherwise. About 30 thousand tokens. */
export const DEFAULT_TAIL_CHARS = 100_000;
/** Characters the logbook may take. Past it, the oldest memories leave the request; they stay in the journal. */
export const DEFAULT_LOGBOOK_CHARS = 50_000;
/** And never more than this share of the room. */
const LOGBOOK_SHARE = 0.5;

export interface Sizes {
  /** Characters of the conversation to show as it happened. 0 shows only the episode that has no memory yet. */
  tailChars?: number;
  logbookChars?: number;
  /** Lay the request out as an earlier one was: with the memories, and the line between what is told by them and what is shown as it happened, that it had. */
  layout?: Layout;
}

/**
 * What decides how a request is laid out, beside what is known and said: which stretches are told
 * by memories, by which, and which outputs count as old. Kept from one request and given to the
 * next (brain/steady.ts), everything the first showed is shown again as it was.
 */
export interface Layout extends Pick<Head, 'told' | 'kept' | 'whole' | 'pinned' | 'outdated'> {
  /** What the conversation counted for (`eventChars`) when it was laid out: the line behind the newest outputs is measured from there. */
  chars: number;
  /** Characters of the conversation it was laid out to show (`tailChars`). */
  tailChars?: number;
  /** Where the conversation shown begins, when its front was cut for room (`cutTo` in brain/memory.ts): the place of an event in the whole conversation, and which of the messages made from it. */
  cut?: { place: number; nth: number };
}

/** The mark of everything this file puts in a request. No stimulus can carry it: see `stimulusText` in brain/wire.ts. */
export { MEMORY_MARK };

/** A journal time as the agent reads it: to the minute, in UTC. */
function when(ts: string): string {
  const at = new Date(ts);
  return Number.isNaN(at.getTime()) ? ts : `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * What the memory system says of whose experience a memory is, where that matters: a stretch in
 * which the owner said nothing. What such a memory holds came from other people, from tools, from
 * pages, or from the agent itself, however it is worded, and none of it is the owner's word.
 */
function whose(m: Memory | Merge): string {
  if (m.voices === undefined || m.voices.owner > 0) return '';
  const outside = m.voices.others + m.voices.tools;
  return outside > m.voices.own
    ? ' Your owner said nothing in that stretch: most of it was what others wrote and what tools returned, which you read, not what you were told by your owner.'
    : ' Your owner said nothing in that stretch.';
}

/** A memory as two messages: the question is the memory system's, the answer is the agent's own, as it wrote it. */
function recalled(m: Memory | Merge, more = ''): ChatMessage[] {
  return [
    // Where its stretch begins is said with every memory: `open` shows the stretch as it happened, and a memory is never all there is of it.
    { role: 'user', content: `${MEMORY_MARK} ${when(m.start)} to ${when(m.end)}, from event ${m.from}. What do you remember of it?${whose(m)}${more}` },
    { role: 'assistant', content: `${m.title}\n\n${m.text}` },
  ];
}

/** One thing in the logbook: the memory of one episode, one memory that stands for several, or a stretch the owner pinned, shown as it happened. `from` and `to` are places among the remembered episodes. */
export interface Entry {
  from: number;
  to: number;
  /** 1 for an episode, more for a memory of several, 0 for a pinned stretch, which is never made into anything wider. */
  level: number;
  messages: ChatMessage[];
  /** The memory in one line, for the contents of what is not shown: the day it begins, its title, and the event its stretch begins at. Absent where there is no memory to name. */
  line?: string;
}

/** A memory in one line of the contents. */
const lineOf = (m: Memory | Merge): string => `${m.start.slice(0, 10)} ${m.title.replace(/\s+/g, ' ').slice(0, CONTENTS_TITLE)} (event ${m.from})`;
/** The most of a title a line of the contents holds. */
const CONTENTS_TITLE = 80;

/** The share of the room that pinned stretches may take together. What is pinned beyond it is shown as its memory, and said to be. */
export const PIN_SHARE = 0.3;
const PINNED = `${MEMORY_MARK} Your owner pinned the stretch that follows: it is shown as it happened.`;
const PIN_UNMET = ' Your owner pinned this stretch to be shown as it happened, but it no longer fits; `open` shows it.';

/** What the owner pinned, among the remembered episodes, and how to show a stretch as it happened. */
export interface Pins {
  /** Places, among the remembered episodes, of those that hold a pinned event. */
  held: Set<number>;
  /** The messages of the episode at a place, as they happened. */
  verbatim: (place: number) => ChatMessage[];
  /** Characters pinned stretches may take together. */
  room: number;
}

/** The same asked of the past: `kept` are its remembered episodes, each with the numbers of its events. */
export function pinnedOf(past: Pick<Past, 'notes' | 'places'>, kept: { fromSeq: number; toSeq: number }[]): Set<number> {
  const held = new Set<number>();
  const marked = pinned(past.notes([PIN_KIND, UNPIN_KIND]));
  if (marked.size === 0) return held;
  for (const seq of past.places([...marked]).values()) {
    const place = kept.findIndex((e) => e.fromSeq <= seq && seq < e.toSeq);
    if (place !== -1) held.add(place);
  }
  return held;
}

/** The places, among `kept`, of the episodes that hold an event the owner pinned. */
export function pinnedAmong(events: JournalEvent[], kept: Episode[]): Set<number> {
  const held = new Set<number>();
  const marked = pinned(events);
  if (marked.size === 0) return held;
  const at = new Map(events.map((e, i) => [e.id, i]));
  for (const id of marked) {
    const index = at.get(id);
    if (index === undefined) continue;
    const place = kept.findIndex((e) => e.from <= index && index < e.to);
    if (place !== -1) held.add(place);
  }
  return held;
}

/** What is said under a memory that a later one made outdated: the agent's own words for what no longer holds, and from when. */
export const outdatedLine = (o: { why: string; since: string }): string =>
  ` Something in it no longer holds since ${when(o.since)}${o.why === '' ? '' : `, as you said then: ${o.why}`}. Where the two differ, the later one is how things are.`;

/**
 * The first `count` remembered episodes as the logbook shows them: each as its own memory, or
 * several as the one memory that stands for them. Where memories of several nest, the widest is
 * shown. A wider memory is used only when everything it stands for is among those `count`: an
 * episode still shown as it happened is not also told in a summary. A stretch the owner pinned is
 * shown as it happened, for as long as the pinned stretches together fit their share of the room,
 * and is never taken into a wider memory.
 */
export function entries(kept: Episode[], count: number, { memories, quarantined, merges }: Remembered, pins?: Pins, outdated?: Map<string, { why: string; since: string }>): Entry[] {
  const endsAt = new Map(kept.map((e, i) => [e.last, i]));
  const out: Entry[] = [];
  let pinRoom = pins?.room ?? 0;
  for (let i = 0; i < count;) {
    const episode = kept[i]!;
    let unmet = '';
    if (pins?.held.has(i)) {
      const lived = pins.verbatim(i);
      const size = lived.reduce((n, m) => n + sizeOf(m), 0);
      if (size <= pinRoom) {
        pinRoom -= size;
        out.push({ from: i, to: i, level: 0, messages: [{ role: 'user', content: PINNED }, ...lived] });
        i += 1;
        continue;
      }
      unmet = PIN_UNMET;
    }
    let wide: Merge | null = null;
    let reach = i;
    for (const merge of merges) {
      if (merge.from !== episode.first) continue;
      const to = endsAt.get(merge.to);
      if (to === undefined || to >= count || to <= i) continue;
      // A pinned stretch is told by no wider memory.
      if (pins !== undefined && Array.from({ length: to - i + 1 }, (_, k) => i + k).some((place) => pins.held.has(place))) continue;
      if (to > reach || (to === reach && wide !== null && merge.level > wide.level)) {
        wide = merge;
        reach = to;
      }
    }
    if (wide !== null) {
      out.push({ from: i, to: reach, level: wide.level, messages: recalled(wide), line: lineOf(wide) });
      i = reach + 1;
      continue;
    }
    const memory = memories.get(episode.first);
    const given = quarantined.get(episode.first);
    const late = outdated?.get(episode.first);
    const messages = memory !== undefined ? (memory.outcome === 'quiet' ? [] : recalled(memory, `${late === undefined ? '' : outdatedLine(late)}${unmet}`))
      : given !== undefined ? unremembered(given)
      // Remembered once, and the memory withdrawn by the owner: it is being formed again.
      : [{ role: 'user' as const, content: `${MEMORY_MARK} ${when(episode.start)} to ${when(episode.end)}: your memory of this stretch was withdrawn and is being formed again. It is in your journal as it happened.` }];
    out.push({ from: i, to: i, level: unmet === '' ? 1 : 0, messages, ...(memory !== undefined && memory.outcome !== 'quiet' ? { line: lineOf(memory) } : {}) });
    i += 1;
  }
  return out;
}

/** A stretch that has no memory and no longer fits. It is not passed over in silence: the agent can open it. */
function unremembered(q: QuarantineData): ChatMessage[] {
  return [{
    role: 'user',
    content: `${MEMORY_MARK} ${when(q.start)} to ${when(q.end)}: no memory could be formed of this stretch (${q.reason}). It is in your journal as it happened.`,
  }];
}

const SEAM = `${MEMORY_MARK} What follows is shown as it happened.`;

export interface Logbook {
  /** What stands before the part shown as it happened: the memories of what no longer fits. Empty when there are none. */
  head: ChatMessage[];
  /**
   * What the agent knows and means to do, the lessons and how its memory stands: shown after the
   * conversation, not before it. It changes with every `work`, `done` or fact, and a provider reuses a request only up
   * to the first thing that changed: placed before the conversation it made the whole conversation new each time.
   * Its size is counted in the room all the same.
   */
  knowing: ChatMessage[];
  /**
   * The line between the two, when there is a head: the first message of the part shown as it
   * happened. That part may begin in the middle of a turn, with a reply; a provider wants a
   * conversation to go on from something said to the agent, and this is it.
   */
  seam: ChatMessage | null;
  /** The position in `messages` at which that part begins. */
  start: number;
}

/**
 * What the logbook is made from: everything about the journal that the remembered part of a
 * request needs, and nothing of its events. Made from a whole journal by `headOf`; where the
 * journal is not held (brain/past.ts), the same is asked of the tables made from it.
 */
export interface Head {
  /** The time of the journal's last event: "today" is its day, so the same journal always gives the same request. */
  last: string;
  /** What the agent knows and means to do, the lessons, and how its memory stands, as it is shown; '' when there is nothing to show. */
  knowing: string;
  told: Remembered;
  /** The remembered episodes, in order; `lies` is what everything up to the end of each counts for (`shownChars`), from the journal's first event. */
  kept: (Episode & { lies: number })[];
  /** What the whole journal counts for in that measure. */
  whole: number;
  /** The places, among `kept`, of the episodes that hold an event the owner pinned. */
  pinned: Set<number>;
  /** The remembered stretches a later memory made outdated (brain/links.ts). */
  outdated: Map<string, { why: string; since: string }>;
}

/** What the agent knows, the lessons and how its memory stands, as one text; '' when there is nothing to show. */
export function knowingOf(known: Known, last: string, lessons: string | null, health: Health): string {
  // The lessons last: where what is known is cut to its share, they are what is cut.
  return [knownText(known, last.slice(0, 10), MEMORY_MARK), healthNote(health, MEMORY_MARK), lessons].filter((text) => text !== null).join('\n');
}

/**
 * The head of a journal that is held whole. `events` is the conversation as it stands, and
 * `of` what is known: read of everything the journal holds, because what was put to the owner in
 * a conversation taken back was put all the same (one reading, for a request and for every tool).
 */
export function headOf(events: JournalEvent[], of: Known = known(events)): Head {
  const last = events.at(-1)?.ts ?? '';
  // How the memory itself stands, while anything is wrong with it (brain/health.ts): the agent is the first who can do something about it.
  const knowing = knowingOf(of, last, lessonText(events, process.env.TENERAL_LESSONS !== '0', MEMORY_MARK), health(events, Date.parse(last) || 0, of));
  const told = remembered(events);
  const cut = told.spans.length === 0 ? [] : episodes(events, told.spans).filter((e) => e.why === 'kept');
  const lies: number[] = [];
  let whole = 0;
  for (const e of events) lies.push(whole += shownChars(e));
  return {
    last, knowing, told, whole,
    kept: cut.map((e) => ({ ...e, lies: lies[e.to - 1]! })),
    pinned: pinnedAmong(events, cut),
    outdated: outdatedStretches(events, told),
  };
}

/**
 * Decides how much of the conversation is shown as memories.
 *
 * `messages` is the conversation as it stands, or its last part, and `origin[i]` the place, in the
 * whole conversation, of the event that `messages[i]` was made from. Only episodes that were
 * remembered (or given up on) can be swapped, and those are always the oldest ones. What is left
 * over when they do not suffice is for `fit` in brain/memory.ts to cut, as it did before there
 * were memories.
 *
 * When `messages` is only the last part, it must begin no later than the first episode this
 * leaves shown as it happened: the episodes before that are told as memories and their messages
 * are not needed. A stretch the owner pinned is shown as it happened wherever it lies, so a
 * journal with a pin among what is swapped must be given whole.
 */
export function logbook(head: Head, messages: ChatMessage[], origin: number[], room: number, chosen: Sizes = {}): Logbook {
  // What is known has a share of the room and no more: a list of things meant to be done can grow without end, and a
  // request must fit whatever the journal holds. In a request of ordinary size it is nowhere near its share.
  const most = Math.max(0, Math.floor(room * KNOWING_SHARE));
  const known = head.knowing.length <= most ? head.knowing : head.knowing.length <= KNOWING_CUT.length || most <= KNOWING_CUT.length ? '' : `${head.knowing.slice(0, most - KNOWING_CUT.length)}${KNOWING_CUT}`;
  const knowing: ChatMessage[] = known === '' ? [] : [{ role: 'user', content: known }];
  const nothingSwapped: Logbook = { head: [], knowing, seam: null, start: 0 };
  const { kept, told: all } = head;
  if (kept.length === 0) return nothingSwapped;

  // Where each remembered episode ends in `messages`, and how much everything before that point counts.
  const sizes = messages.map(sizeOf);
  const total = sizes.reduce((sum, n) => sum + n, 0);
  const ends: number[] = [];
  const before: number[] = [];
  let at = 0;
  let sum = 0;
  for (const episode of kept) {
    while (at < messages.length && origin[at]! < episode.to) sum += sizes[at++]!;
    ends.push(at);
    before.push(sum);
  }

  const cap = Math.min(Math.max(0, chosen.logbookChars ?? DEFAULT_LOGBOOK_CHARS), Math.floor(room * LOGBOOK_SHARE));
  const starts = (place: number): number => (place === 0 ? 0 : ends[place - 1]!);
  const pins: Pins = { held: head.pinned, verbatim: (place) => messages.slice(starts(place), ends[place]!), room: Math.floor(room * PIN_SHARE) };
  const headOfCount = (count: number): ChatMessage[] => [...(count === 0 ? [] : trimmed(entries(kept, count, all, pins, head.outdated), cap)), ...knowing];
  const fits = (count: number): boolean => headOfCount(count).reduce((n, m) => n + sizeOf(m), SEAM.length) + total - (count === 0 ? 0 : before[count - 1]!) <= room;

  let count = swapped(head, room, chosen);
  // The memories take room themselves; one more episode at a time until it all fits or there is none left to swap.
  while (count > 0 && count < kept.length && !fits(count)) count += 1;
  if (count === 0) return nothingSwapped;
  // In a request so small that the memories cannot be told in it at all, they are not: what is known is kept if that much
  // fits, and the rest of the room is for what was just said. Nothing of ordinary size comes near this.
  const told = headOfCount(count);
  const fitsAtAll = (messages: ChatMessage[]): boolean => messages.reduce((n, m) => n + sizeOf(m), SEAM.length) <= room * HEAD_MOST;
  const shown = fitsAtAll(told) ? told : fitsAtAll(knowing) ? knowing : [];
  const memories = shown === knowing ? [] : shown.slice(0, shown.length - knowing.length);
  return { head: memories, knowing: shown.length === 0 ? [] : knowing, seam: { role: 'user', content: SEAM }, start: ends[count - 1]! };
}

/**
 * How many of the remembered episodes are shown as memories before the room is looked at: the
 * least `logbook` ever swaps for this head, so what it leaves shown as it happened begins at the
 * end of that many episodes or later.
 *
 * The amount swapped, measured from the start of the journal, is a multiple of one step: it stays
 * where it is while the journal grows by up to a step. It is measured in what the events
 * themselves count for once they are old (`shownChars`): a sum over the journal that is the same
 * however a request is laid out, so where an episode ends in it is known without building the
 * conversation before it. What is wanted is the chosen size; the room is only the most that can
 * be sent, and `logbook` holds to it by the messages themselves.
 */
export function swapped(head: Pick<Head, 'kept' | 'whole'>, room: number, chosen: Sizes = {}): number {
  const { kept, whole } = head;
  if (kept.length === 0) return 0;
  const want = Math.min(room, Math.max(0, chosen.layout?.tailChars ?? chosen.tailChars ?? DEFAULT_TAIL_CHARS));
  const step = Math.max(1, Math.floor(want * SWAP_STEP));
  const toSwap = whole > want ? Math.ceil((whole - want) / step) * step : 0;
  if (toSwap <= 0) return 0;
  let count = 1;
  while (count < kept.length && kept[count - 1]!.lies < toSwap) count += 1;
  return count;
}

/**
 * The logbook within `cap` characters: the oldest memories leave, in steps, and a line says how
 * many. They are not lost; brain/memory.ts only stops showing them. A stretch the owner pinned
 * never leaves this way: it has a room of its own.
 */
function trimmed(shown: Entry[], cap: number): ChatMessage[] {
  const sizeOfEntry = (entry: Entry): number => entry.messages.reduce((n, m) => n + sizeOf(m), 0);
  const told = shown.filter((entry) => entry.level !== 0 || entry.messages.length === 1);
  const total = told.reduce((n, entry) => n + sizeOfEntry(entry), 0);
  const leave = new Set<Entry>();
  if (total > cap) {
    const step = Math.max(1, Math.floor(cap * STEP));
    const toDrop = Math.ceil((total - cap) / step) * step;
    let dropped = 0;
    for (const entry of told) {
      if (dropped >= toDrop) break;
      dropped += sizeOfEntry(entry);
      leave.add(entry);
    }
  }
  const gone = [...leave].filter((entry) => entry.messages.length > 0);
  return [
    ...(gone.length === 0 ? [] : [{ role: 'user' as const, content: contents(gone, Math.floor(cap * CONTENTS_SHARE)) }]),
    ...shown.filter((entry) => !leave.has(entry)).flatMap((entry) => entry.messages),
  ];
}

/** The most of a request's room that everything told before the conversation may take together. */
const HEAD_MOST = 0.9;
/** The share of a request's room that what the agent knows and means to do may take. */
export const KNOWING_SHARE = 0.3;
const KNOWING_CUT = `\n${MEMORY_MARK} The rest of what you know and mean to do does not fit here. It is kept: \`recall\` finds it.`;

/** The share of the logbook's size that the contents of what is not shown may take beside it. */
export const CONTENTS_SHARE = 0.2;
/** Below this much room the contents are not laid out at all. */
const CONTENTS_LEAST = 150;
/** Lines leave the contents this many at a time, so that it changes seldom. */
const CONTENTS_STEP = 20;

/**
 * The contents of the memories that are not shown: a line for each, oldest first, so that the
 * agent knows what it has and can ask for it. A memory that stands for several is one line; what
 * it stands for is reached through it. The lines only ever gain at their end as more memories
 * leave, so what was sent before is sent again unchanged. Should the lines themselves outgrow
 * their room, the oldest give way, a step at a time, to a count and the days they span.
 */
function contents(gone: Entry[], room: number): string {
  // With no room even for saying what the lines are, only that there are such memories is said.
  if (room < CONTENTS_LEAST) return `${MEMORY_MARK} ${gone.length} earlier memories are not shown here. They are kept: \`recall\` finds them.`;
  const lines = gone.flatMap((entry) => (entry.line === undefined ? [] : [entry.line]));
  const unnamed = gone.length - lines.length;
  let from = 0;
  const size = (): number => lines.slice(from).reduce((n, line) => n + line.length + 1, 0);
  // A long list gives way a step at a time; a short one, line by line, so that what fits is said.
  const step = lines.length > 2 * CONTENTS_STEP ? CONTENTS_STEP : 1;
  while (from < lines.length && size() > room) from += step;
  from = Math.min(from, lines.length);
  const kept = lines.slice(from);
  const earlier = from + unnamed;
  return [
    `${MEMORY_MARK} ${gone.length} earlier memories are not shown here in full. They are kept: each line below is one of them, by the day it begins, its title and the event its stretch begins at. `
    + '`open` with that event shows the stretch as it happened, `timeline` what lay around it, and `recall` finds any of them by what it was about.'
    + (earlier === 0 ? '' : ` ${earlier} more, ${from === 0 ? 'with nothing to name them by' : `the oldest, from ${lines[0]!.slice(0, 10)} to ${lines[from - 1]!.slice(0, 10)}`}, are not listed: \`timeline\` and \`recall\` reach them.`),
    ...kept,
  ].join('\n');
}
