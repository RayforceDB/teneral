import { waiting, stepWait } from './wait-receipts';
import { existsSync, statSync } from 'node:fs';
import { type JournalEvent } from './journal';
import { episodes, type Episode } from './episodes';
import { BACK_KIND, standing, wasSaid, fromOwner } from './owned';
import { RayError, libraryAt, openRay, type Ray, toRayDay } from './ray';
import { builtFrom, serverAt, NotUpInTime, startRayServer, type RayServer } from './rayserver';
import { documentOf, FUSED, isLook, keyed, placed, recall, scanIndex, type Hit, type Index, type Kind } from './recall';
import { openVectors } from './vectors';
import { LINE_MAX, OUTDATED_KIND, links, tiesOf, type Since } from './links';
import { FACT_KIND, known, type Known } from './known';
import { frameProjection, standsFrom, type Stands } from './frame-table';
import { idleTicks, ofClock, ownStart, ownStep } from './idle';
import { ownSpentSince, spendProjection } from './spend-table';
import { livedFrom, livedOf, livedProjection, livedStart, livedStep, type LivedRow } from './lived-table';
import { costStart, costStep, costsFrom, costsOf, costsProjection, type Cost, type Costs } from './costs-table';
import { HANDS, handsFrom, handsOf, handsProjection, type ByHand } from './hands-table';
import { REPEATS, repeatsFrom, repeatsOf, repeatsProjection, type Repeat } from './repeats-table';
import { silentPositions, WORKED, workedFrom, workedProjection } from './worked-table';
import { workedOf, type Worked } from './measures';
import { countOf, countStates, firstOf, firstStates, lastOf, lastStates, newestState, statesOf, statesProjection, type StateRow } from './states-table';
import { TALKS, directFrom, directIn, talkFrom, talkIn, talkOf, placedFrom, talksProjection, talksStart, talksStep, type Talk } from './talks-table';
import { quietFrom, quietOf, wakeStart, wakeStep, wakesProjection } from './wakes-table';
import { useLift, usedFrom, usedOf, usesProjection } from './uses-table';
import { aboutFrom, aboutOf, entitiesFrom, entitiesOf, entitiesProjection, entityGraph, read as namings, troublesLikeFrom, troublesLikeOf, type About, type Trouble, type Entity } from './entities-table';
import { knownFrom, knownProjection } from './known-table';
import { lessonPlaces, lessonStart, lessonStep, lessons, lessonsOf, type Lesson } from './lessons';
import { lessonsFrom, lessonsProjection } from './lessons-table';
import { counted } from './wire';
import { MEMORY, countedBefore, countsFrom, countsOf, episodesFrom, keptFrom, memoryProjection, rememberedFrom, type MemoryCounts, type Placed } from './memory-table';
import { remembered, type Remembered } from './remembered';
import { TIES, tiesProjection } from './ties-table';
import { StoreTorn, boundAs, openStore, readLine, scan, type Chosen, type Line, type Projection, type Store, type TalliedBy } from './store';
import { clip } from '../body/text';

// The past as the agent can ask for it: found by words, opened where something happened, and
// laid out as a line of episodes. It is what the tools `recall`, `open` and `timeline` stand on.
//
// It works in two ways and answers the same in both. With the database's library at hand, the
// journal is laid out in a store (brain/store.ts) and a question costs about a millisecond
// however long the agent has lived. Without it, the journal is read through for every question,
// which is right but grows slower with every day.

export interface Past {
  /** `store` when the database answers, `journal` when the journal is read through. */
  by: 'store' | 'journal';
  /** The events that answer `question` best, each with the event itself: `limit` of them, and where no `kinds` narrow it a few memories after them (`MEMORIES_BESIDE`). */
  find(question: string, options?: { kinds?: Kind[]; limit?: number; /** Journal offset of the current stimulus to skip. */ skip?: number | null; /** Only what shares words with the question: nothing found by meaning alone (brain/vectors.ts). */ words?: boolean; /** `false`: as if the agent had written no questions (brain/exam.ts). */ keys?: boolean }): Found[];
  /** Where the line of the latest thing said to the agent begins: what it is answering now, which is no find of its own past. Null when nothing was said yet. */
  asked(): number | null;
  /** Where the line of the event with this id begins; null when the journal has no such event. */
  placeOf(id: string): number | null;
  /** The event with this id and the ones around it, in order; null when the journal has no such event. */
  around(id: string, before: number, after: number): { events: JournalEvent[]; at: number } | null;
  /** The newest event of this type, and of this source when one is given (a stimulus's source, a note's kind, a called tool's name); null when there is none. */
  latest(type: string, source?: string): JournalEvent | null;
  /** The notes of these kinds, in order. */
  notes(kinds: readonly string[]): JournalEvent[];
  /** What was said to the agent from these sources, in order: also what the owner took back, as a record of who spoke. */
  stimuli(sources: readonly string[]): JournalEvent[];
  /** The calls of the tool `name` made at or after the time `since` (milliseconds), as their intents were journaled, the newest first. */
  callsSince(name: string, since: number): JournalEvent[];
  /** How often each tool was called since the day of the time `since` (milliseconds) began, by name. */
  called(since: number): { name: string; n: number }[];
  /** Every event of this type, in order: for the rare kinds of record. */
  ofType(type: string): JournalEvent[];
  /** The events chosen (brain/store.ts), of the conversation as it stands, the newest first or the oldest, at most `limit`. Asked of the database where there is one. */
  chosen(q: Chosen, newest: boolean, limit: number): JournalEvent[];
  /** How many events are chosen: in all (one row, its key empty), or by type, by source or by day. */
  tallied(q: Chosen, by: TalliedBy | null): { key: string; n: number }[];
  /** How the agent worked since a time, as its measures count it (brain/measures.ts): asked of tables the database keeps, or made from the journal read through. */
  worked(): Worked;
  /** What the agent wrote again and again in its notes up to a moment, in ms (brain/repeats-table.ts). */
  repeats(at: number): Repeat[];
  /** What the agent wrote by hand in the week up to a moment, in ms, and how much of it again (brain/hands-table.ts). */
  hands(at: number): ByHand | null;
  /** Most recent standing owner lines counted as wordless, not a judgment that a reply was owed. */
  silentLines(since: number): JournalEvent[];
  /** What was said before in the direct conversation this stimulus belongs to, and in no other (brain/talks-table.ts); null when it belongs to none. */
  talk(e: JournalEvent): Talk | null;
  /** Which of these events were said in a direct conversation, by either side. */
  direct(ids: readonly string[]): Set<string>;
  /** What the owner said after the event numbered `seq` (from the terminal or a source `owner:…`), in order, of the conversation as it stands. */
  ownerSaidSince(seq: number): JournalEvent[];
  /** The lessons as they stand (brain/lessons.ts), and the conversation being lived as the rules alone cut the journal: the first event of it. */
  lessons(): { held: Lesson[]; conversation: string | undefined };
  /** What was said from these sources and the notes of these kinds, together, in order: what a sensor reads to know where it was. Read once for as long as the journal has not grown. */
  picked(sources: readonly string[], kinds: readonly string[]): JournalEvent[];
  /** The same, each with its number (the place of its line, when the journal is read through). */
  notesAt(kinds: readonly string[], excludeTakenBack?: boolean): { event: JournalEvent; seq: number }[];
  /**
   * What the agent knows and means to do now: the facts that hold, the intentions that are open, and the ones that were closed (brain/known.ts).
   * Of everything the journal holds: what was put to the owner in a conversation taken back was put all the same.
   */
  known(): Known;
  /** The conversation as it stands from the event numbered `seq` on (the place of its line, when the journal is read through) and before the one numbered `end`. */
  standingFrom(seq: number, end?: number): JournalEvent[];
  /** The byte of the journal just after the newest reply or interruption: where what no turn has settled yet begins. 0 when there is none. */
  settled(): number;
  /** How many events the journal holds: the number the next one will have. */
  count(): number;
  /** How the conversation stands in what is asked between turns: idle clock ticks in a row, when the owner last spoke and the clock last ticked ('' when never), and the number of the event a reading for the next report begins at. */
  stands(): Stands;
  /** How everything of one kind stands (brain/states-table.ts): the last said of each key, in the order said; with `state` or `gen`, only those that stand so. */
  states(name: string, where?: { state?: string; gen?: string }): StateRow[];
  /** How often each key of one kind was said to stand in each way. */
  stateCounts(name: string): { key: string; state: string; n: number }[];
  /** The first note about each of `keys`, in the order said. */
  firstStates(name: string, keys: string[]): StateRow[];
  /** How the newest note about any of `keys` says it stands; null when none was ever said. */
  stateOf(name: string, keys: string[]): string | null;
  /** Whether the newest `run` wakes from `source` that carry `mark` (the words naming a channel) and that no glance settled were all answered with silence (brain/wakes-table.ts). */
  quiet(source: string, mark: string, run: number): boolean;
  /** Everyone and everything the agent named as what a stretch was about, the most named first (brain/entities-table.ts). */
  entities(): Entity[];
  /** What is tied to one of them, by name: the stretches that named it, who was named beside it, and the memories that have the name in their words. */
  about(name: string): About;
  /** The troubles that have a person or a thing in common with the one brought in the event `of`, the newest first (heart/hold.ts). */
  troublesLike(of: string): Trouble[];
  /** The tokens the agent's own time took from `since` on, in milliseconds (`ownSpentSince` in brain/spend-table.ts). */
  ownSpent(since: number): number;
  /** What the requests cost as of `now`: by span of time, and over the last day by what woke the agent (brain/costs-table.ts). `generation` is the one being lived, null when none is. */
  costs(now: number, generation: string | null): Costs;
  /** The generations the individual has lived in, oldest first (brain/lived-table.ts). */
  lived(): LivedRow[];
  /** The numbers of the events with these ids, of those that stand. */
  places(ids: string[]): Map<string, number>;
  /** What is remembered: the memories, the stretches no memory could be formed of, and the wider memories (brain/remembered.ts). */
  remembered(): Remembered;
  /** The conversation as it stands, cut into episodes, each with the numbers of its events in the database (the place after the last for `toSeq`). */
  episodes(): Placed[];
  /** The remembered episodes in order, each with what everything up to its end counts for once old. */
  kept(): (Placed & { lies: number })[];
  /** What the episodes ending at or before the place `to` count for together (characters, calls, places for images), and what all episodes count for once old. */
  countedBefore(to: number): { chars: number; calls: number; slots: number; whole: number };
  /** How the memory stands in numbers: remembered, given up on, wider memories and the mechanical among them, episodes waiting and the end of the oldest. */
  counts(): MemoryCounts;
  /** What became of a memory or a fact since it was written: what made it outdated, and what stands now in its place (brain/links.ts). Null when nothing did. */
  since(id: string): Since | null;
  /** Brings the store up to the journal's end, and writes it out. Both are nothing to do when the journal is read through. */
  sync(): void;
  persist(): void;
  /**
   * Gives the database a little of what it has not embedded yet to embed (brain/vectors.ts), for at
   * most about `ms` milliseconds. Returns how many documents have a vector; nothing to do, and 0,
   * when there are to be no vectors.
   */
  embed(ms: number): number;
  close(): void;
  /** The database itself, when it answers: for other tables made from the journal (body/community.ts). A process has one runtime. */
  ray?: Ray;
}

export interface Found extends Hit {
  event: JournalEvent;
}

/** The journal read through, and read again only when it has grown. */
function reader(journal: string): (() => Line[]) & { all: () => Line[] } {
  let all: Line[] = [];
  let lines: Line[] = [];
  let end = 0;
  const read = (): Line[] => {
    if (existsSync(journal) && statSync(journal).size < end) {
      // Shorter than what was read: another file than before. Start over.
      all = [];
      lines = [];
      end = 0;
    }
    const more = scan(journal, end);
    if (more.lines.length > 0) {
      all = [...all, ...more.lines];
      // Without what the owner took back (brain/owned.ts): it is in the journal and is not found.
      const stands = all.some((line) => line.event.type === 'note' && line.event.kind === BACK_KIND) ? new Set(standing(all.map((line) => line.event))) : null;
      lines = stands === null ? all : all.filter((line) => stands.has(line.event));
    }
    end = more.end;
    return lines;
  };
  // Everything the journal holds, also what the owner took back: for what asks after a record, not after the conversation.
  return Object.assign(read, { all: (): Line[] => { read(); return all; } });
}

/** What is made from the events and kept in tables of the store, for everything that asks the database. */
export const projections = (): Projection[] => [knownProjection(), memoryProjection(), tiesProjection(), frameProjection(), lessonsProjection(), spendProjection(), costsProjection(), livedProjection(), wakesProjection(), statesProjection(), entitiesProjection(), usesProjection(), workedProjection(), repeatsProjection(), handsProjection(), talksProjection()];

/** How many of the best memories lend weight to the events of their stretches, and how much of their own score they lend. */
const LENDERS = 3;
/** How many keys a question may be led by, and what share of a key's score the event it leads to gains. */
const KEYS = 5;
const KEY_LENT = 1;
const KEY_COVER = 0.75;
// Measured on the first life that wrote its own questions (15 of them, each put in other words than its answer): with nothing lent, the
// answering event was among the first five finds for 3; with 0.3 for 6; with 0.6 to 1 for 7; past 1, questions that name the answer's own
// words began to lose it. The exam is how this number is to be changed (brain/exam.ts).
export const LENT = 0.8;
/** How many finds are looked through before the selected memories' own stretches add their matches. */
const LOOKED = 80;
/** How much the best memory lends to its closing reply, beyond the ordinary lending to every event. */
const CLOSING = 0.4;

/**
 * Finding in two steps. A question put in other words than the answer shares few words with the
 * message that answers it, but many with the memory of that stretch, which the agent wrote in the
 * words it thinks in. So the memories are found first, and the best of them lend part of their
 * score to every find that lies in their stretch: the answer rises because its episode was
 * recognised, not because its own words matched. Matches inside those stretches are included even
 * when they fall below LOOKED globally. The closing reply of the best stretch gets a further lift:
 * after a complaint and the work, it is usually where the outcome is stated. `offsetsOf` says where
 * the lines of events lie; `closingReply` finds the last nonempty assistant reply in a stretch.
 */
function finder(
  index: Index,
  read: ((off: number) => JournalEvent | null) & { ahead?: (offs: number[]) => void },
  offsetsOf: (ids: string[]) => Map<string, number>,
  closingReply: (from: number, to: number) => number | null,
  used: () => Map<string, number>,
): Past['find'] {
  return (question, options) => {
    const limit = options?.limit ?? 10;
    const withEvent = (hits: Hit[]): Found[] => {
      read.ahead?.(hits.map((hit) => hit.doc));
      return hits.flatMap((hit) => {
        const event = read(hit.doc);
        return event === null ? [] : [{ ...hit, event }];
      });
    };
    /** The first `most` of `hits`, the best first, with their events, passing over the agent's own searches (`isLook`). */
    const taken = (hits: Hit[], most = limit): Found[] => {
      const out: Found[] = [];
      for (const [i, hit] of hits.entries()) {
        if (out.length >= most) break;
        // Fetched together, as many as are wanted: one by one, a question asked the database a thousand times.
        if (i % most === 0) read.ahead?.(hits.slice(i, i + most).map((one) => one.doc));
        const event = read(hit.doc);
        if (event !== null && !isLook(event)) out.push({ ...hit, event });
      }
      return out;
    };
    // The questions written of what happened are keys: each that matches leads to the events it names, which are
    // found by it as well as by their own words, or by it alone.
    const led = new Map<number, number>();
    // Only a key that most of the question's words are in: a word or two in common is no sign that the same thing is asked.
    // The words are weighed by how rare they are among the keys: the telling word of a question counts for most of it.
    const keys = options?.keys === false ? [] : withEvent(recall(index, question, { kinds: ['key'], limit: KEYS }).filter((key) => key.cover >= KEY_COVER));
    if (keys.length > 0) {
      const where = offsetsOf(keys.flatMap((key) => keyed(key.event)));
      for (const key of keys) for (const id of keyed(key.event)) {
        const doc = where.get(id);
        if (doc !== undefined) led.set(doc, Math.max(led.get(doc) ?? 0, key.score));
      }
    }
    // What the agent went back to before counts for a little more (brain/uses-table.ts).
    const opened = new Map<number, number>();
    const times = used();
    if (times.size > 0) for (const [id, doc] of offsetsOf([...times.keys()])) opened.set(doc, times.get(id)!);
    /** The best matches, enough of them for the finds and for what is lifted among them, and every match that may be lifted. */
    const matching = (spans: { from: number; to: number }[]): Hit[] => {
      // Where the database does not rank, the agent's own searches are among what is given, any number of them: nothing is cut.
      const o = { ...options, limit: index.ranked === undefined ? Number.MAX_SAFE_INTEGER : LOOKED + limit, also: { docs: [...led.keys(), ...opened.keys()], spans } };
      const plain = recall(index, question, o);
      if (led.size === 0 && opened.size === 0) return plain;
      const all = plain.map((hit) => (opened.has(hit.doc) ? { ...hit, score: hit.score * useLift(opened.get(hit.doc)!) } : hit));
      const seen = new Set(all.map((hit) => hit.doc));
      const lifted = all.map((hit) => (led.has(hit.doc) ? { ...hit, score: hit.score + KEY_LENT * led.get(hit.doc)! } : hit));
      for (const [doc, score] of led) {
        if (seen.has(doc)) continue;
        const event = read(doc);
        const kind = event === null ? undefined : documentOf(event)?.kind;
        if (kind !== undefined && kind !== 'key' && (o.kinds === undefined || o.kinds.includes(kind))) lifted.push({ doc, kind, score: KEY_LENT * score, terms: [], cover: 0 });
      }
      return lifted.sort((a, b) => b.score - a.score || b.doc - a.doc);
    };
    const memories = withEvent(recall(index, question, { kinds: ['memory'], limit: LENDERS }));
    const stretches = memories.flatMap((m) => {
      const d = (m.event as { data?: { from?: unknown; to?: unknown } }).data;
      return typeof d?.from === 'string' && typeof d?.to === 'string' ? [{ from: d.from, to: d.to, score: m.score }] : [];
    });
    if (stretches.length === 0 || LENT <= 0) return taken(matching([]));
    const at = offsetsOf(stretches.flatMap((st) => [st.from, st.to]));
    const spans = stretches.flatMap((st) => {
      const [from, to] = [at.get(st.from), at.get(st.to)];
      return from === undefined || to === undefined ? [] : [{ from, to, score: st.score }];
    });
    if (spans.length === 0) return taken(matching([]));
    // The ordinary global pool, and beside it every match from the selected stretches, weighed by the same rarity.
    const all = matching(spans);
    const inside = all.filter((hit) => hit.kind !== 'memory' && spans.some((sp) => hit.doc >= sp.from && hit.doc <= sp.to));
    // Searches are passed over before the pool is cut, or enough of them would fill it and leave what answers outside.
    const candidates = [...new Map([...taken(all, LOOKED + limit), ...inside].map((hit) => [hit.doc, hit])).values()];
    const closing = closingReply(spans[0]!.from, spans[0]!.to);
    const lifted = candidates.map((hit) => {
      // A memory is not lifted by a memory: only what happened is.
      const lent = hit.kind === 'memory' ? 0 : Math.max(0, ...spans.filter((sp) => hit.doc >= sp.from && hit.doc <= sp.to).map((sp) => sp.score));
      const close = hit.kind !== 'memory' && hit.doc === closing ? CLOSING * spans[0]!.score : 0;
      return lent === 0 && close === 0 ? hit : { ...hit, score: hit.score + LENT * lent + close };
    });
    return taken(lifted.sort((a, b) => b.score - a.score || b.doc - a.doc));
  };
}

/**
 * How many memories come beside what a search that nothing narrows finds, however few finds it was asked for.
 * Calls and their outputs are most of a journal and repeat one another, so on a question put in other words than its
 * answer they take every place, though the memory of the right stretch is easily found among memories. It was a share
 * of the length asked for (0.4) until 24 Dec 2026, which left one memory to a search for two or three, and that is what
 * an agent asks for: 83 of 92 searches of one individual. On its journal and another's, 60 and 54 questions with none
 * of them in the index, a search for two led to the answer for 11 and 13 with the share, and for 25 and 28 with five;
 * a search for five for 19 and 19, and 30 and 28. A search for two is some 3,200 characters longer for it.
 */
export const MEMORIES_BESIDE = 5;

/**
 * `find`, and after its finds the best memories that are not among them, `MEMORIES_BESIDE` at most. They come beside the
 * finds and take no place from them. From 22 to 23 Dec 2026 they took the last places, and what was
 * pushed out was at times the answer itself: of 77 questions of one individual the search found 12 where
 * it had found 18.
 */
function withMemories(find: Past['find']): Past['find'] {
  return (question, options) => {
    const limit = options?.limit ?? 10;
    let found = find(question, options);
    // Replace the current question before adding memories: the extra place is for a find, not for one more memory.
    const skip = options?.skip;
    if (skip != null && found.some((hit) => hit.doc === skip)) {
      found = find(question, { ...options, limit: limit + 1 }).filter((hit) => hit.doc !== skip).slice(0, limit);
    }
    if (options?.kinds !== undefined) return found;
    const had = new Set(found.map((hit) => hit.doc));
    return [...found, ...find(question, { ...options, kinds: ['memory'], limit: had.size + MEMORIES_BESIDE }).filter((hit) => !had.has(hit.doc)).slice(0, MEMORIES_BESIDE)];
  };
}

/** What the events' column `source` holds of an event: for a stimulus where it came from, for a note its kind, for a call of a tool its name. */
const columnSource = (e: JournalEvent): string => (e.type === 'stimulus' ? e.source : e.type === 'note' ? e.kind : e.type === 'tool.intent' ? e.name : '').slice(0, 64);
/** Whether an event is one a selection chooses: the same rule the database is asked by, for a journal read through. */
export function chooses(q: Chosen, e: JournalEvent): boolean {
  const types = q.type !== undefined ? [q.type] : q.types ?? [];
  if (types.length > 0 && !types.includes(e.type)) return false;
  if (q.sources !== undefined && q.sources.length > 0 && !q.sources.includes(columnSource(e))) return false;
  if (q.since !== undefined && e.ts < q.since) return false;
  if (q.until !== undefined && e.ts >= q.until) return false;
  if (q.has !== undefined && q.has.length > 0) {
    const line = JSON.stringify(e).toLowerCase();
    if (!q.has.some((piece) => line.includes(piece.toLowerCase()))) return false;
  }
  return true;
}
/** The events of `events`, in order, that a selection chooses: the newest first or the oldest, at most `limit`. */
export function chosenOf(events: readonly JournalEvent[], q: Chosen, newest: boolean, limit: number): JournalEvent[] {
  const found = events.filter((e) => chooses(q, e));
  const most = Math.max(0, Math.trunc(limit));
  return newest ? found.slice(found.length - Math.min(most, found.length)).reverse() : found.slice(0, most);
}
/** How many of `events` a selection chooses: in all (one row, its key empty), or by type, by source or by day. */
export function talliedOf(events: readonly JournalEvent[], q: Chosen, by: TalliedBy | null): { key: string; n: number }[] {
  const found = events.filter((e) => chooses(q, e));
  if (by === null) return [{ key: '', n: found.length }];
  const counts = new Map<string, number>();
  for (const e of found) { const key = by === 'type' ? e.type : by === 'day' ? e.ts.slice(0, 10) : columnSource(e); counts.set(key, (counts.get(key) ?? 0) + 1); }
  return [...counts].map(([key, n]) => ({ key, n })).sort((x, y) => (by === 'day' ? x.key.localeCompare(y.key) : y.n - x.n || x.key.localeCompare(y.key)));
}

/** Successful top-level Past answers, not physical IO or direct Ray queries. */
export interface FrameReads { store: number; journal: number }
const scoped = new WeakMap<Past, (reads: FrameReads) => Past>();
export function forFrameReads(past: Past, reads: FrameReads): Past {
  return scoped.get(past)?.(reads) ?? past;
}

function singleSource(source: keyof FrameReads, past: Past): Past {
  scoped.set(past, reads => new Proxy(past, {
    get(target, key: keyof Past) {
      const value = target[key];
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const answer = Reflect.apply(value, target, args);
        reads[source]++;
        return answer;
      };
    },
  }));
  return past;
}

/** The past of `journal`, asked of the journal itself. */
export function journalPast(journal: string): Past {
  const lines = reader(journal);
  let tied: { seen: number; ties: ReturnType<typeof tiesOf> } | null = null;
  const mentioned = () => namings(lines.all().map((line) => line.event));
  return singleSource('journal', {
    by: 'journal',
    remembered: () => remembered(lines().map((line) => line.event)),
    episodes() {
      const standing = lines();
      const events = standing.map((line) => line.event);
      // A journal read through has no numbers but the places of its lines: the place of each event among all the journal holds.
      const place = new Map(lines.all().map((line, i) => [line.event.id, i]));
      return counted(events, episodes(events, remembered(events).spans)).map((e) => ({ ...e, fromSeq: place.get(e.first) ?? e.from, toSeq: (place.get(e.last) ?? e.to - 1) + 1 }));
    },
    kept() {
      let lies = 0;
      return this.episodes().filter((e) => e.why === 'kept').map((e) => ({ ...e, lies: lies += e.shown }));
    },
    countedBefore(to) {
      const out = { chars: 0, calls: 0, slots: 0, whole: 0 };
      for (const e of this.episodes()) {
        out.whole += e.shown;
        if (e.to <= to) { out.chars += e.chars; out.calls += e.calls; out.slots += e.slots; }
      }
      return out;
    },
    counts() { return countsOf(this.episodes(), this.remembered()); },
    // Of everything the journal holds: what was put to the owner in a conversation taken back was put all the same.
    known: () => known(lines.all().map((line) => line.event)),
    standingFrom(seq, end) {
      const stands = new Set(lines());
      return lines.all().flatMap((line, i) => (i >= seq && (end === undefined || i < end) && stands.has(line) ? [line.event] : []));
    },
    count: () => lines.all().length,
    ofType: (type) => lines.all().flatMap((line) => (line.event.type === type ? [line.event] : [])),
    silentLines(since) {
      const events = lines().map((line) => line.event);
      const state = waiting(), silent = new Set<number>();
      events.forEach((e, i) => stepWait(state, e, i, () => {}, (key, outcome) => {
        if (outcome === 'wordless' && Date.parse(events[key]!.ts) >= since) silent.add(key);
      }));
      return events.filter((_, i) => silent.has(i)).slice(-20);
    },
    talk(e) {
      const state = talksStart();
      const all = lines().map((line) => line.event);
      all.forEach((one, seq) => { talksStep(state, one, seq); });
      const said = talkOf(e, state.places), at = all.findIndex((one) => one.id === e.id);
      return said === null ? null : talkIn(state, said.place, said.text, at < 0 ? all.length : at);
    },
    direct(ids) {
      const state = talksStart();
      lines().forEach((line, seq) => { talksStep(state, line.event, seq); });
      return directIn(state, ids);
    },
    worked: () => workedOf(lines().map((line) => line.event)),
    repeats: (at) => repeatsOf(lines.all().map((line) => line.event), at),
    hands: (at) => handsOf(lines().map((line) => line.event), at),
    chosen: (q, newest, limit) => chosenOf(lines().map((line) => line.event), q, newest, limit),
    tallied: (q, by) => talliedOf(lines().map((line) => line.event), q, by),
    called(since) {
      const from = toRayDay(new Date(since).toISOString());
      const counts = new Map<string, number>();
      for (const { event: e } of lines.all()) if (e.type === 'tool.intent' && toRayDay(e.ts) >= from) counts.set(e.name, (counts.get(e.name) ?? 0) + 1);
      return [...counts].map(([name, n]) => ({ name, n }));
    },
    callsSince: (name, since) => lines.all().flatMap((line) => (line.event.type === 'tool.intent' && line.event.name === name && Date.parse(line.event.ts) >= since ? [line.event] : [])).reverse(),
    ownerSaidSince(seq) {
      const stands = new Set(lines());
      return lines.all().flatMap((line, i) => (i > seq && stands.has(line) && line.event.type === 'stimulus' && fromOwner(line.event.source) ? [line.event] : []));
    },
    lessons() {
      const events = lines().map((line) => line.event);
      const state = lessonStart();
      for (const e of events) lessonStep(state, e);
      return { held: lessons(events), conversation: state.conversation === '' ? undefined : state.conversation };
    },
    settled: () => lines.all().findLast((line) => line.event.type === 'assistant' || line.event.type === 'turn.interrupted')?.next ?? 0,
    stands() {
      const events = lines().map((line) => line.event);
      return {
        idle: idleTicks(events), owner: events.findLast((e) => e.type === 'stimulus' && fromOwner(e.source))?.ts ?? '',
        clock: events.findLast(ofClock)?.ts ?? '', report: 0,
      };
    },
    states(name, where) { return lastOf(statesOf(lines.all().map((line) => line.event), name), where); },
    stateOf(name, keys) { return statesOf(lines.all().map((line) => line.event), name).findLast((row) => keys.includes(row.key))?.state ?? null; },
    firstStates(name, keys) { return firstOf(statesOf(lines.all().map((line) => line.event), name), keys); },
    stateCounts(name) { return countOf(statesOf(lines.all().map((line) => line.event), name)); },
    entities() { return entitiesOf(mentioned()); },
    troublesLike(of) { return troublesLikeOf(mentioned(), of); },
    about(name) { return aboutOf(mentioned(), name, [...this.remembered().memories].map(([from, m]) => ({ from, text: `${m.title}\n${m.text}` }))); },
    quiet(source, mark, run) {
      const state = wakeStart();
      lines.all().forEach((line, seq) => { wakeStep(state, line.event, seq); });
      return quietOf(state.wakes, source, mark, run);
    },
    lived() {
      const state = livedStart();
      for (const { event } of lines.all()) livedStep(state, event);
      return livedOf(state);
    },
    costs(now, generation) {
      const state = costStart();
      const rows: Cost[] = [];
      for (const { event } of lines.all()) { const cost = costStep(state, event); if (cost !== null) rows.push(cost); }
      return costsOf(rows, now, generation);
    },
    ownSpent(since) {
      const state = ownStart();
      let spent = 0;
      for (const { event } of lines.all()) { const tokens = ownStep(state, event); if (tokens > 0 && Date.parse(event.ts) >= since) spent += tokens; }
      return spent;
    },
    places(ids) {
      const wanted = new Set(ids);
      const stands = new Set(lines());
      const out = new Map<string, number>();
      lines.all().forEach((line, i) => { if (wanted.has(line.event.id) && stands.has(line)) out.set(line.event.id, i); });
      return out;
    },
    latest(type, source) {
      const named = (e: JournalEvent): unknown => (e.type === 'stimulus' ? (e as { source?: unknown }).source : e.type === 'tool.intent' ? (e as { name?: unknown }).name : e.type === 'note' ? e.kind : '');
      return lines.all().findLast((line) => line.event.type === type && (source === undefined || named(line.event) === source))?.event ?? null;
    },
    notes: (kinds) => lines.all().flatMap((line) => (line.event.type === 'note' && kinds.includes(line.event.kind) ? [line.event] : [])),
    stimuli: (sources) => lines.all().flatMap((line) => (line.event.type === 'stimulus' && sources.includes(line.event.source) ? [line.event] : [])),
    picked: (sources, kinds) => lines.all().flatMap((line) => ((line.event.type === 'stimulus' ? sources.includes(line.event.source) : line.event.type === 'note' && kinds.includes(line.event.kind)) ? [line.event] : [])),
    notesAt: (kinds, excludeTakenBack) => {
      const all = lines.all();
      const visible = excludeTakenBack ? new Set(standing(all.map(l => l.event), () => true)) : null;
      return all.flatMap((line, seq) => (line.event.type === 'note' && kinds.includes(line.event.kind) && (!visible || visible.has(line.event)) ? [{ event: line.event, seq }] : [])); },
    since(id) {
      const now = lines();
      if (tied?.seen !== now.length) tied = { seen: now.length, ties: tiesOf(links(now.map((line) => line.event))) };
      return tied.ties.since(id);
    },
    find: withMemories(finder(scanIndex(lines), (off) => readLine(journal, off), (ids) => {
      const wanted = new Set(ids);
      return new Map(lines().filter((line) => wanted.has(line.event.id)).map((line) => [line.event.id, line.off]));
    }, (from, to) => lines().filter((line) => line.off >= from && line.off <= to).findLast((line) => {
      const text = (line.event as { text?: unknown }).text;
      return line.event.type === 'assistant' && typeof text === 'string' && text.trim() !== '';
    })?.off ?? null, () => usedOf(lines().map((line) => line.event)))),
    // As the database answers both: the latest thing said is the latest, whatever became of it, and the event asked
    // for is shown whatever became of it, with only what still stands around it.
    asked: () => lines.all().findLast((line) => line.event.type === 'stimulus')?.off ?? null,
    placeOf: (id) => lines.all().find((line) => line.event.id === id)?.off ?? null,
    around(id, before, after) {
      const every = lines.all();
      const at = every.findIndex((line) => line.event.id === id);
      if (at === -1) return null;
      // So many events of the journal before it and behind it, and of those what still stands.
      const standing = new Set(lines());
      const earlier = every.slice(Math.max(0, at - Math.max(0, Math.floor(before))), at).filter((line) => standing.has(line));
      const later = every.slice(at + 1, at + 1 + Math.max(0, Math.floor(after))).filter((line) => standing.has(line));
      return { events: [...earlier, every[at]!, ...later].map((line) => line.event), at: earlier.length };
    },
    sync() {},
    persist() {},
    embed: () => 0,
    close() {},
  });
}

/** The past of `journal`, asked of a store in the database `ray`. `owned` says the runtime was opened for this and is closed with it. */
export function storePast(journal: string, ray: Ray, store: Store, owned: boolean, log: (line: string) => void = () => {}): Past {
  const offsets = (source: string): number[] => [...(store.ask(source).columns.off as BigInt64Array | undefined ?? [])].map(Number);
  /** The documents as vectors, when this agent has a model and the database can use it: null otherwise, and then everything below is as it was. */
  const vectors = openVectors(ray, journal, (off, take) => {
    const t = store.ask(`(select {from: events where: (> off ${Math.floor(off)}) asc: off take: ${Math.floor(take)} off: off date: date line: line})`);
    const offs = t.columns.off as BigInt64Array | undefined ?? new BigInt64Array(0);
    const days = t.columns.date as Int32Array | undefined ?? new Int32Array(0);
    return (t.columns.line as string[] | undefined ?? []).flatMap((line, i) => {
      try { return [{ off: Number(offs[i]), day: Number(days[i]), event: JSON.parse(line) as JournalEvent }]; } catch { return []; }
    });
  }, log, undefined, undefined, () => store.mark(), undefined, store.rebuilt?.startsWith('it reaches') === true ? store.rebuilt : null);
  /**
   * The stretches of the journal the owner took back, as bytes from and to: from the line of the
   * message a note names up to the note's own line. The store holds every line; what stands is
   * decided here, so that taking a conversation back needs no row changed.
   */
  const aside = (): [number, number][] => {
    const ranges: [number, number][] = [];
    for (const off of offsets(`(select {from: events where: (== source '${BACK_KIND}) off: off})`)) {
      const to = (store.read(off) as { data?: { to?: unknown } } | null)?.data?.to;
      if (typeof to !== 'string') continue;
      ray.bind('mem_wanted', { wanted: { type: 'str', data: [to] } });
      const [from] = offsets("(select {from: events where: (in id (at mem_wanted 'wanted)) off: off})");
      if (from !== undefined && from < off) ranges.push([from, off]);
    }
    return ranges;
  };
  /** Where the lines of the events with these ids begin. The ids go over as a column: they come out of notes, which are the body's own, and are still never part of a statement. */
  // Where an event's line begins never changes, so it is asked once: every question asks it of all the events the agent ever opened.
  const placeOf = new Map<string, number>();
  /** The ids that no event had when the journal held so many. */
  let absent = { events: -1, ids: new Set<string>() };
  const offsetsOf = (all: string[]): Map<string, number> => {
    const events = store.count();
    if (absent.events !== events) absent = { events, ids: new Set() };
    const ids = [...new Set(all)].filter((id) => !placeOf.has(id) && !absent.ids.has(id));
    if (ids.length > 0) {
      for (const [id, off] of askOffsets(ids)) placeOf.set(id, off);
      for (const id of ids) if (!placeOf.has(id)) absent.ids.add(id);
    }
    return new Map(all.flatMap((id) => { const off = placeOf.get(id); return off === undefined ? [] : [[id, off] as const]; }));
  };
  const askOffsets = (ids: string[]): Map<string, number> => {
    ray.bind('mem_wanted', { wanted: { type: 'str', data: ids } });
    const t = store.ask("(select {from: events where: (in id (at mem_wanted 'wanted)) id: id off: off})");
    return new Map((t.columns.id as string[] | undefined ?? []).map((id, i) => [id, Number((t.columns.off as BigInt64Array)[i])]));
  };
  /** The last assistant event with text in this stretch, or null when it has none. */
  const closingReply = (from: number, to: number): number | null => {
    const candidates = offsets(`(select {from: events where: (and (>= off ${from}) (and (<= off ${to}) (== type 'assistant))) desc: off off: off})`);
    for (const off of candidates) {
      const event = store.read(off) as { text?: unknown } | null;
      if (typeof event?.text === 'string' && event.text.trim() !== '') return off;
    }
    return null;
  };
  /** Whether the event at `off` still stands: records and notes always do, what was said in a stretch taken back does not. */
  const stands = (ranges: [number, number][], off: number, e: JournalEvent): boolean =>
    !wasSaid(e) || !ranges.some(([from, to]) => off >= from && off < to);
  /**
   * The ties between notes as the database holds them: a table of edges between numbered notes,
   * and two graphs over it, one of what outdates or replaces what and one of what a wider memory
   * stands for. They are made again when a note they are made from has been written; walking them
   * is the database's work.
   */
  let graph: { stamp: number; at: Map<string, number>; ids: string[]; why: Map<string, string> } | null = null;
  const tied = (): NonNullable<typeof graph> => {
    const edges = boundAs(TIES, 'edges');
    const stamp = Number(((ray.table(`(select {from: ${boundAs(TIES, 'stamp')}})`).columns.n as BigInt64Array | undefined) ?? [])[0] ?? -1);
    if (graph?.stamp === stamp) return graph;
    // The ties were made again (brain/ties-table.ts): the graphs are built anew from the table, in the database.
    if (graph !== null) ray.run('(do (.graph.free mem_line_graph) (.graph.free mem_part_graph) null)');
    ray.run(`(do (set mem_lines (select {from: ${edges} where: (!= kind 'covers)})) (set mem_parts (select {from: ${edges} where: (== kind 'covers)})) `
      + "(set mem_line_graph (.graph.build mem_lines 'src 'dst)) (set mem_part_graph (.graph.build mem_parts 'src 'dst)) (set mem_outdated (distinct (at mem_lines 'dst))) null)");
    const named = ray.table(`(select {from: ${boundAs(TIES, 'nodes')}})`);
    const ids: string[] = [];
    (named.columns.id as string[] | undefined ?? []).forEach((id, i) => { ids[Number((named.columns.n as BigInt64Array)[i])] = id; });
    const lines = ray.table('(select {from: mem_lines later: later earlier: earlier why: why})');
    const why = new Map((lines.columns.later as string[] | undefined ?? []).map((later, i) => [`${later} ${(lines.columns.earlier as string[])[i]}`, (lines.columns.why as string[])[i]!]));
    graph = { stamp, at: new Map(ids.map((id, n) => [id, n])), ids, why };
    return graph;
  };
  const notesRead = new Map<string, { count: number; events: JournalEvent[] }>();
  const nodes = (source: string, column: string): number[] => [...(ray.table(source).columns[column] as BigInt64Array | undefined ?? [])].map(Number);
  const entities = entityGraph(ray);
  return singleSource('store', {
    ray,
    by: 'store',
    remembered() {
      store.sync();
      store.settle();
      return rememberedFrom(ray);
    },
    episodes() {
      store.sync();
      store.settle();
      return episodesFrom(ray);
    },
    kept() {
      store.sync();
      store.settle();
      return keptFrom(ray);
    },
    countedBefore(to) {
      store.sync();
      store.settle();
      return countedBefore(ray, to);
    },
    counts() {
      store.sync();
      store.settle();
      return countsFrom(ray);
    },
    known() {
      store.sync();
      store.settle();
      return knownFrom(ray);
    },
    standingFrom(seq, end) {
      store.sync();
      return store.standingFrom(seq, end);
    },
    chosen(q, newest, limit) {
      store.sync();
      return store.chosen(q, newest, limit);
    },
    tallied(q, by) {
      store.sync();
      return store.tallied(q, by);
    },
    repeats(at) {
      store.sync();
      store.settle(REPEATS);
      return repeatsFrom(ray, at);
    },
    hands(at) {
      store.sync();
      store.settle(HANDS);
      return handsFrom(ray, at);
    },
    direct(ids) {
      store.sync();
      store.settle(TALKS);
      return directFrom(ray, ids);
    },
    talk(e) {
      store.sync();
      store.settle(TALKS);
      const said = talkOf(e, placedFrom(ray, e));
      return said === null ? null : talkFrom(ray, said.place, said.text, store.places([e.id]).get(e.id) ?? store.count());
    },
    silentLines(since) {
      store.sync();
      store.settle(WORKED);
      return store.standingAt(silentPositions(ray, since));
    },
    worked() {
      // Each asks the tables as they stand when it is asked: brought up to the journal first.
      const fresh = (): void => { store.sync(); store.settle(); };
      const made = workedFrom(ray, (type, since) => store.tallied({ type, since: new Date(since).toISOString() }, null)[0]?.n ?? 0);
      return {
        woke: (since) => { fresh(); return made.woke(since); },
        failures: (since) => { fresh(); return made.failures(since); },
        changes: (since) => { fresh(); return made.changes(since); },
        requests: (since) => { fresh(); return made.requests(since); },
        brought: (since) => { fresh(); return made.brought(since); },
        waits: (since) => { fresh(); return made.waits(since); },
        asked: (since) => { fresh(); return made.asked(since); },
      };
    },
    count() {
      store.sync();
      return store.count();
    },
    ofType(type) {
      store.sync();
      return store.ofType(type);
    },
    called(since) {
      store.sync();
      return store.called(toRayDay(new Date(since).toISOString()));
    },
    callsSince(name, since) {
      store.sync();
      // The newest first, and more of them while the oldest taken is still within the time asked for.
      for (let limit = 64; ; limit *= 4) {
        const calls = store.calls(name, limit);
        if (calls.length < limit || Date.parse(calls.at(-1)!.ts) < since) return calls.filter((e) => Date.parse(e.ts) >= since);
      }
    },
    ownerSaidSince(seq) {
      store.sync();
      // Which sources are the owner's is a property of their names: the database says which names there are, and gives what was said from those.
      return store.stimuliAfter(store.sources().filter(fromOwner), seq);
    },
    lessons() {
      store.sync();
      store.settle();
      const { records, conversation } = lessonsFrom(ray);
      const ids = lessonPlaces(records);
      const at = ids.length === 0 ? new Map<string, number>() : store.places(ids);
      const last = store.standingFrom(Math.max(0, store.count() - 1))[0]?.ts ?? '';
      return { held: lessonsOf(records, (id) => at.get(id), Date.parse(last) || Date.now()), conversation };
    },
    settled() {
      store.sync();
      return store.settled();
    },
    stands() {
      store.sync();
      store.settle();
      return standsFrom(ray);
    },
    ownSpent(since) {
      store.sync();
      store.settle();
      return ownSpentSince(ray, since);
    },
    lived() {
      store.sync();
      store.settle();
      return livedFrom(ray);
    },
    costs(now, generation) {
      store.sync();
      store.settle();
      return costsFrom(ray, now, generation);
    },
    quiet(source, mark, run) {
      store.sync();
      store.settle();
      return quietFrom(ray, source, mark, run);
    },
    entities() {
      store.sync();
      store.settle();
      return entitiesFrom(ray);
    },
    troublesLike(of) {
      store.sync();
      store.settle();
      return troublesLikeFrom(ray, entities, of);
    },
    about(name) {
      store.sync();
      store.settle();
      return aboutFrom(ray, entities, name, boundAs(MEMORY, 'memories'));
    },
    states(name, where) {
      store.sync();
      store.settle();
      return lastStates(ray, name, where);
    },
    stateOf(name, keys) {
      store.sync();
      store.settle();
      return newestState(ray, name, keys);
    },
    firstStates(name, keys) {
      store.sync();
      store.settle();
      return firstStates(ray, name, keys);
    },
    stateCounts(name) {
      store.sync();
      store.settle();
      return countStates(ray, name);
    },
    places(ids) {
      store.sync();
      return store.places(ids);
    },
    latest(type, source) {
      store.sync();
      return store.latest(type, source);
    },
    notes(kinds) {
      store.sync();
      // Asked again and again by what watches for something new (body/main.ts): read once for as long as the journal has not grown.
      const key = kinds.join(' ');
      const had = notesRead.get(key);
      if (had !== undefined && had.count === store.count()) return had.events;
      const events = store.noted(kinds);
      notesRead.set(key, { count: store.count(), events });
      return events;
    },
    stimuli(sources) {
      store.sync();
      return store.stimuli(sources);
    },
    picked(sources, kinds) {
      store.sync();
      const key = `${sources.join(' ')}\n${kinds.join(' ')}`;
      const had = notesRead.get(key);
      if (had !== undefined && had.count === store.count()) return had.events;
      const events = store.picked(sources, kinds);
      notesRead.set(key, { count: store.count(), events });
      return events;
    },
    notesAt(kinds, excludeTakenBack) {
      store.sync();
      return store.notedAt(kinds, excludeTakenBack);
    },
    since(id) {
      store.sync();
      store.settle();
      const g = tied();
      const n = g.at.get(id);
      if (n === undefined) return null;
      // Against the direction of an edge: from a note to the ones that came after it and say it no longer holds.
      const direct = nodes(`(.graph.expand mem_line_graph ${n} 1)`, '_dst').map((one) => g.ids[one]!).sort();
      const covered = nodes(`(.graph.expand mem_part_graph ${n} 0)`, '_dst');
      const parts = covered.length === 0 ? undefined
        : { outdated: nodes(`(select {from: (.graph.expand mem_part_graph ${n} 0) where: (in _dst mem_outdated)})`, '_dst').length, of: covered.length };
      if (direct.length === 0) return parts !== undefined && parts.outdated > 0 ? { direct: [], latest: [], parts } : null;
      const latest = nodes(`(select {from: (.graph.var-expand mem_line_graph ${n} 1 ${LINE_MAX} 1) where: (not (in _end mem_outdated))})`, '_end');
      return {
        direct: direct.map((one) => ({ id: one, why: g.why.get(`${one} ${id}`) ?? '' })),
        latest: [...new Set(latest.map((one) => g.ids[one]!))].sort(),
        ...(parts === undefined ? {} : { parts }),
      };
    },
    find: withMemories((question, options) => {
      store.sync();
      const ranges = aside();
      const limit = options?.limit ?? 10;
      // By meaning too, when there are vectors: the questions of the exam are found among themselves by their words, and stay so.
      const meant = vectors !== null && options?.words !== true && options?.kinds?.includes('key') !== true && vectors.covered() > 0;
      const wide = meant ? Math.max(limit, FUSED) : limit;
      const found = finder(store.index, Object.assign((off: number) => store.read(off), { ahead: store.ahead }), offsetsOf, closingReply, () => { store.settle(); return usedFrom(ray); })(question, ranges.length === 0 ? { ...options, limit: wide } : { ...options, limit: wide + 50 });
      const byWords = ranges.length === 0 ? found : found.filter((hit) => stands(ranges, hit.doc, hit.event)).slice(0, wide);
      if (!meant) return byWords.slice(0, limit);
      const current = store.index.current?.();
      const held = new Map(byWords.map((hit) => [hit.doc, hit]));
      // What is nearest in meaning, of what may be found at all: a memory that still stands, an event the owner did not take back.
      const meanings = vectors.near(question, FUSED, options?.kinds);
      store.ahead(meanings.map((one) => one.doc));
      const near = meanings.flatMap((one): Found[] => {
        if (one.kind === 'memory' && current !== undefined && !current.has(one.doc)) return [];
        const had = held.get(one.doc);
        if (had !== undefined) return [had];
        const event = store.read(one.doc);
        return event === null || isLook(event) || !stands(ranges, one.doc, event) ? [] : [{ doc: one.doc, kind: one.kind, score: 0, terms: [], cover: 0, event }];
      });
      for (const hit of near) if (!held.has(hit.doc)) held.set(hit.doc, hit);
      return placed(byWords.map((hit) => hit.doc), near.map((hit) => hit.doc), limit).map(({ doc, score }) => ({ ...held.get(doc)!, score }));
    }),
    asked() {
      store.sync();
      return offsets("(select {from: events where: (== type 'stimulus) desc: off take: 1 off: off})")[0] ?? null;
    },
    placeOf(id) {
      store.sync();
      return offsetsOf([id]).get(id) ?? null;
    },
    around(id, before, after) {
      store.sync();
      // The id is something a model typed: it goes over as a column, and never into the statement.
      ray.bind('mem_wanted', { wanted: { type: 'str', data: [id] } });
      const [off] = offsets("(select {from: events where: (in id (at mem_wanted 'wanted)) off: off})");
      if (off === undefined) return null;
      const earlier = before <= 0 ? [] : offsets(`(select {from: events where: (< off ${off}) desc: off take: ${Math.floor(before)} off: off})`).reverse();
      const later = offsets(`(select {from: events where: (>= off ${off}) asc: off take: ${Math.floor(after) + 1} off: off})`);
      const ranges = aside();
      const read = (offs: number[]): JournalEvent[] => offs.flatMap((at) => {
        const e = store.read(at);
        // The event asked for is shown whatever became of it; around it, only what still stands.
        return e !== null && (at === off || stands(ranges, at, e)) ? [e] : [];
      });
      const shownBefore = read(earlier);
      return { events: [...shownBefore, ...read(later)], at: shownBefore.length };
    },
    sync: () => { store.sync(); },
    persist: () => { store.persist(); vectors?.persist(); },
    embed(ms) {
      if (vectors === null) return 0;
      store.sync();
      const until = Date.now() + ms;
      // At least one portion, then more while there is time: a portion is about a second of the database's work.
      do { if (vectors.step() === 0) break; } while (Date.now() < until);
      return vectors.covered();
    },
    close() {
      // The runtime is ended whatever becomes of the writing: a database that is gone cannot be written to, and the
      // library has one runtime for a process, so one left open here could never be followed by another.
      try {
        store.persist();
        vectors?.persist();
      } finally {
        if (owned) ray.close();
      }
    },
  });
}

/**
 * The past of `journal`: of a store when `library` names the database's library and it can be
 * loaded, of the journal itself otherwise. A library that is named and cannot be used is said so
 * through `log`, and is no reason not to remember.
 */
export function openPast(journal: string, library: string | null, log: (line: string) => void = () => {}): Past {
  if (library !== null && existsSync(library)) {
    try {
      const ray = openRay({ library });
      try {
        const store = openStore(ray, journal, undefined, projections(), undefined, log);
        if (store.rebuilt !== null) log(`[memory] the store was built again from the journal: ${store.rebuilt}`);
        return storePast(journal, ray, store, true, log);
      } catch (err) {
        ray.close();
        throw err;
      }
    } catch (err) {
      log(`[memory] the database could not be used, the journal is read through instead: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return journalPast(journal);
}

/**
 * The past as a running agent has it: asked of the database in a process of its own
 * (brain/rayserver.ts), which this starts, with the journal read through whenever that cannot be
 * had. `organsDir` is where the pinned build lies: its library, to be the client with, and its
 * program, to be the server.
 *
 * The database is a help and never a condition. When its process dies, or answers with something
 * that is not an answer, what was asked is asked of the journal instead, and so is everything
 * after it until the database runs again: it is started afresh a while later, a few times at
 * growing intervals, and the store is brought up to the journal then. Nothing is lost by any of
 * that; it is only slower in between.
 */
export async function openServedPast(journal: string, organsDir: string | null, log: (line: string) => void = () => {}, o: { againMs?: number; timeoutMs?: number; slowMs?: number; waitMs?: number } = {}): Promise<Past> {
  if (organsDir === null || !existsSync(libraryAt(organsDir)) || !existsSync(serverAt(organsDir))) return journalPast(journal);
  // How long its process is given to accept connections: twice as long after every start that did not come up in time,
  // so that a machine too slow for the first guess is not left without its database for good.
  let waitMs = o.waitMs ?? UP_MS;
  const serve = async (): Promise<Serving> => {
    let server: RayServer | null = null;
    try {
      try { server = await startRayServer(serverAt(organsDir), journal, { log, waitMs }); }
      catch (err) { if (err instanceof NotUpInTime) waitMs *= 2; throw err; }
      const ray = openRay({
        library: libraryAt(organsDir), server: { port: server.port },
        ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }), ...(o.slowMs === undefined ? {} : { slowMs: o.slowMs }),
      });
      try {
        // The library and the program are the two halves of one archive. Put there by hand, one of them may be of another
        // build, and then they exchange values each in a form of its own: said, and not used.
        if (!builtFrom(serverAt(organsDir), ray.commit)) throw new Error(`the database's program at ${serverAt(organsDir)} was not built from ${ray.commit}, as the library beside it was`);
        const store = openStore(ray, journal, undefined, projections(), undefined, log);
        if (store.rebuilt !== null) log(`[memory] the store was built again from the journal: ${store.rebuilt}`);
        return { served: storePast(journal, ray, store, true, log), server, build: `build ${ray.commit}${ray.build === '' ? '' : ` (${ray.build})`}${ray.transport === undefined ? '' : `, over ${ray.transport}`}` };
      } catch (err) {
        ray.close();
        throw err;
      }
    } catch (err) {
      server?.stop();
      throw err;
    }
  };
  let first: Serving | null = null;
  try {
    first = await serve();
    // Which build answers is said at every start: the pin names an archive, and what was unpacked from it can be changed by hand.
    log(`[memory] the database answers: ${first.build}`);
  } catch (err) {
    // Not for the body's whole life: it is started again a while later, as after any failure.
    log(`[memory] the database could not be used, the journal is read through instead: ${err instanceof Error ? err.message : String(err)}`);
  }
  return guarded(first, serve, journal, log, o.againMs ?? AGAIN_MS);
}

/** A database that answers: the past asked of it, its process, and what build it is, as one line. */
export interface Serving { served: Past; server: RayServer; build: string }

/** How long the database's process is given to accept connections, the first time it is started. */
export const UP_MS = 5_000;
/** How long after the database failed it is started again, the first time; after each failure in a row twice as long. */
export const AGAIN_MS = 60_000;
/**
 * After this many failures in a row the wait stops growing. It is never given up: whether the database can be had
 * again is learned only by starting it, and a body lives long enough to outlast a full disk or a bad hour. The count
 * is of failures in a row, and is over once the database has answered a question.
 */
export const AGAIN_TIMES = 4;
/** How many questions the database may answer with an error that is not its going away before it is taken to be in a state it cannot be asked in, and started afresh. */
export const ODD_MAX = 20;

/** Whether an error says the database is not there to be asked: its process gone, its connection closed, a question that timed out, no answer at all. */
export function gone(err: unknown): boolean {
  // A store torn in the middle of a portion is as gone as a database that does not answer: another is opened.
  return err instanceof StoreTorn || (err instanceof RayError && (err.code === 'io' || err.code === 'null'));
}

/**
 * A served past, with the journal read through in its place from the moment it fails, and the
 * database started again a while later. See `openServedPast`. The new start is asked for by
 * `sync`, which a body calls between turns, so nothing is started in the middle of a question.
 * `first` is null when the database could not be started at all: the journal is read through from
 * the beginning then, and the start is tried again in the same way.
 *
 * Only a database that is gone is given up (`gone`). Any other error is that one question's: it
 * is answered from the journal, said once, and the database is asked the next one as before. One
 * question it cannot answer is no reason to stop a database that answers every other.
 */
export function guarded(first: Serving | null, serve: () => Promise<Serving>, journal: string, log: (line: string) => void, againMs: number): Past {
  let served: Past | null = first?.served ?? null;
  let server: RayServer | null = first?.server ?? null;
  /** The journal read through: what answers while the database does not, and the one question it could not. Read only when first asked. */
  let read: Past | null = null;
  const journalNow = (): Past => (read ??= journalPast(journal));
  let now: Past = served ?? journalNow();
  let fell = served === null;
  let failures = fell ? 1 : 0;
  let notBefore = fell ? Date.now() + againMs : 0;
  let starting = false;
  let closed = false;
  let odd = 0;
  const oddSaid = new Set<string>();
  const fall = (err: unknown): Past => {
    if (!fell) {
      fell = true;
      failures += 1;
      odd = 0;
      notBefore = Date.now() + againMs * 2 ** (Math.min(failures, AGAIN_TIMES) - 1);
      log(`[memory] the database ${server?.alive() === true ? 'failed' : 'is gone'}, the journal is read through from here on: ${err instanceof Error ? err.message : String(err)}`);
      // The process first: one that hangs would hold the closing of its connection as it held the question.
      server?.stop();
      try { served?.close(); } catch { /* it was the one that failed */ }
      now = journalNow();
    }
    return now;
  };
  const again = (): void => {
    if (!fell || starting || closed || Date.now() < notBefore) return;
    starting = true;
    void serve().then((next) => {
      if (closed) {
        try { next.served.close(); } finally { next.server.stop(); }
        return;
      }
      ({ served, server } = next);
      now = next.served;
      fell = false;
      log(`[memory] the database runs again, and is asked from here on: ${next.build}`);
    }, (err) => {
      failures += 1;
      notBefore = Date.now() + againMs * 2 ** (Math.min(failures, AGAIN_TIMES) - 1);
      log(`[memory] the database could not be started again, and is tried again later: ${err instanceof Error ? err.message : String(err)}`);
    }).finally(() => { starting = false; });
  };
  const answerFrom = <T>(reads: FrameReads | undefined, asked: (past: Past) => T): T => {
    const read = (past: Past, source: keyof FrameReads) => {
      const answer = asked(past);
      if (reads) reads[source]++;
      return answer;
    };
    if (fell) return read(now, 'journal');
    try {
      const answer = read(now, 'store');
      // It answers: whatever failed before is over, and the next failure is the first again.
      odd = 0;
      failures = 0;
      return answer;
    } catch (err) {
      if (gone(err)) return read(fall(err), 'journal');
      // The database is there and refused this: one question's fault, answered from the journal. Often enough, it is the database's.
      odd += 1;
      const said = err instanceof Error ? err.message : String(err);
      if (!oddSaid.has(said) && oddSaid.size < 50) {
        oddSaid.add(said);
        log(`[memory] a question could not be asked of the database and was answered from the journal: ${said}`);
      }
      if (odd >= ODD_MAX) return read(fall(new Error(`${ODD_MAX} questions in a row came back with an error, the last: ${said}`)), 'journal');
      return read(journalNow(), 'journal');
    }
  };
  /**
   * The database for whoever keeps tables of their own in it (body/community.ts, brain/frame.ts):
   * the one that answers now, whichever start of it that is, so that a handle taken once is not one
   * to a runtime long closed. When it finds the database gone it says so here, and the journal is
   * read through from then on like after any other question that found it gone.
   */
  const direct = <T>(asked: (ray: Ray) => T): T => {
    const ray = fell ? undefined : served?.ray;
    if (ray === undefined) throw new RayError('io', 'the database is not running');
    try { return asked(ray); } catch (err) { if (gone(err)) fall(err); throw err; }
  };
  const handle: Ray = {
    run: (source, asking) => direct((ray) => ray.run(source, asking)),
    query: (source, asking) => direct((ray) => ray.query(source, asking)),
    table: (source, asking) => direct((ray) => ray.table(source, asking)),
    bind: (name, columns) => direct((ray) => ray.bind(name, columns)),
    get commit() { return served?.ray?.commit ?? ''; },
    get build() { return served?.ray?.build ?? ''; },
    get transport() { return served?.ray?.transport; },
    close() { /* the runtime is the past's own, and is closed with it */ },
  };
  const view = (reads?: FrameReads): Past => {
    const through = <T>(asked: (past: Past) => T) => answerFrom(reads, asked);
    return {
      get by() { return now.by; },
      get ray() { return fell || served?.ray === undefined ? undefined : handle; },
      find: (question, options) => through((past) => past.find(question, options)),
      since: (id) => through((past) => past.since(id)),
      known: () => through((past) => past.known()),
      standingFrom: (seq, end) => through((past) => past.standingFrom(seq, end)),
      chosen: (q, newest, limit) => through((past) => past.chosen(q, newest, limit)),
      tallied: (q, by) => through((past) => past.tallied(q, by)),
      repeats: (at) => through((past) => past.repeats(at)),
      hands: (at) => through((past) => past.hands(at)),
      silentLines: (since) => through((past) => past.silentLines(since)),
      talk: (e) => through((past) => past.talk(e)),
      direct: (ids) => through((past) => past.direct(ids)),
      worked: () => ({
        woke: (since) => through((past) => past.worked().woke(since)),
        failures: (since) => through((past) => past.worked().failures(since)),
        changes: (since) => through((past) => past.worked().changes(since)),
        requests: (since) => through((past) => past.worked().requests(since)),
        brought: (since) => through((past) => past.worked().brought(since)),
        waits: (since) => through((past) => past.worked().waits(since)),
        asked: (since) => through((past) => past.worked().asked(since)),
      }),
      count: () => through((past) => past.count()),
      ownerSaidSince: (seq) => through((past) => past.ownerSaidSince(seq)),
      callsSince: (name, since) => through((past) => past.callsSince(name, since)),
      called: (since) => through((past) => past.called(since)),
      ofType: (type) => through((past) => past.ofType(type)),
      lessons: () => through((past) => past.lessons()),
      settled: () => through((past) => past.settled()),
      stands: () => through((past) => past.stands()),
      ownSpent: (since) => through((past) => past.ownSpent(since)),
      lived: () => through((past) => past.lived()),
      costs: (now, generation) => through((past) => past.costs(now, generation)),
      quiet: (source, mark, run) => through((past) => past.quiet(source, mark, run)),
      entities: () => through((past) => past.entities()),
      about: (name) => through((past) => past.about(name)),
      troublesLike: (of) => through((past) => past.troublesLike(of)),
      states: (name, where) => through((past) => past.states(name, where)),
      stateOf: (name, keys) => through((past) => past.stateOf(name, keys)),
      firstStates: (name, keys) => through((past) => past.firstStates(name, keys)),
      stateCounts: (name) => through((past) => past.stateCounts(name)),
      places: (ids) => through((past) => past.places(ids)),
      remembered: () => through((past) => past.remembered()),
      episodes: () => through((past) => past.episodes()),
      kept: () => through((past) => past.kept()),
      countedBefore: (to) => through((past) => past.countedBefore(to)),
      counts: () => through((past) => past.counts()),
      latest: (type, source) => through((past) => past.latest(type, source)),
      notes: (kinds) => through((past) => past.notes(kinds)),
      notesAt: (kinds, excludeTakenBack) => through((past) => past.notesAt(kinds, excludeTakenBack)),
      stimuli: (sources) => through((past) => past.stimuli(sources)),
      picked: (sources, kinds) => through((past) => past.picked(sources, kinds)),
      asked: () => through((past) => past.asked()),
      placeOf: (id) => through((past) => past.placeOf(id)),
      around: (id, before, after) => through((past) => past.around(id, before, after)),
      sync: () => { again(); through((past) => past.sync()); },
      persist: () => through((past) => past.persist()),
      embed: (ms) => through((past) => past.embed(ms)),
      close: () => { closed = true; try { now.close(); } finally { server?.stop(); } },
    };
  };
  const past = view();
  scoped.set(past, view);
  return past;
}

/**
 * What became of a memory or a fact since, as lines to stand under it where it is shown: what made
 * it outdated, in the agent's own words, and where the later one is. Empty when nothing did. So
 * that what is found is never taken for how things are now.
 */
export function sinceLines(past: Pick<Past, 'since' | 'around'>, e: JournalEvent): string[] {
  if (e.type !== 'note') return [];
  let since: Since | null;
  try { since = past.since(e.id); } catch { return []; }
  if (since === null) return [];
  const lines: string[] = [];
  const note = (id: string): JournalEvent | null => past.around(id, 0, 0)?.events[0] ?? null;
  for (const one of since.direct.slice(0, 2)) {
    const later = note(one.id);
    const d = (later as { data?: { from?: unknown; start?: unknown; title?: unknown; text?: unknown } } | null)?.data;
    if (later === null || d === undefined) continue;
    if (later.type === 'note' && later.kind === OUTDATED_KIND) {
      // Not a later memory: the agent said so itself.
      lines.push(`[outdated since ${when(later.ts)}: ${one.why === '' ? 'you marked it as no longer holding' : one.why} (you said so yourself)]`);
      continue;
    }
    lines.push(typeof d.from === 'string'
      ? `[outdated since ${when(typeof d.start === 'string' ? d.start : later.ts)}: ${one.why === '' ? 'a later memory says otherwise' : one.why} (your memory "${String(d.title)}", of the stretch that begins at event ${d.from})]`
      : `[replaced on ${when(later.ts)} by: ${clip(String(d.text), 300)}]`);
  }
  const more = since.latest.filter((id) => !since.direct.some((one) => one.id === id));
  if (more.length > 0) {
    const last = note(more.at(-1)!);
    const d = (last as { data?: { from?: unknown; title?: unknown; text?: unknown } } | null)?.data;
    if (last !== null && d !== undefined) lines.push(typeof d.from === 'string'
      ? `[and that one was outdated in turn; the latest is your memory "${String(d.title)}", of the stretch that begins at event ${d.from}]`
      : `[and that one was replaced in turn; what holds now: ${clip(String(d.text), 300)}]`);
  }
  if (since.parts !== undefined && since.parts.outdated > 0) lines.push(`[${since.parts.outdated} of the ${since.parts.of} memories this one stands for were outdated by later ones]`);
  return lines;
}

/** Where a stimulus came from; undefined for anything else, and for none. */
export const sourceOf = (e: JournalEvent | null | undefined): string | undefined => (e?.type === 'stimulus' ? e.source : undefined);

/** A journal time to the minute, in UTC, as the agent reads times everywhere. */
export const when = (ts: string): string => `${ts.slice(0, 16).replace('T', ' ')} UTC`;

/** Who or what an event is, in a word, for a line that shows it. */
function speaker(e: JournalEvent): string {
  const r = e as { source?: unknown; name?: unknown; ok?: unknown };
  switch (e.type) {
    case 'stimulus': return r.source === 'terminal' ? 'your owner' : fromOwner(r.source) ? `your owner [${String(r.source)}]` : `[${String(r.source)}]`;
    case 'assistant': return 'you';
    case 'tool.intent': return `you called ${String(r.name)}`;
    case 'tool.result': return r.ok === false ? 'the tool failed' : 'the tool returned';
    default: return e.type;
  }
}

/** An event as text: when, who, and what, cut to `chars`. Events that say nothing are named and no more. */
export function shown(e: JournalEvent, chars: number, strict = false): string {
  const document = documentOf(e);
  const calls = e.type === 'assistant' ? (e as { toolCalls?: { name?: unknown }[] }).toolCalls ?? [] : [];
  const called = calls.length > 0 ? ` (and called ${calls.map((call) => String(call.name)).join(', ')})` : '';
  // A memory is of a stretch: the id given is where that stretch begins, which is what `open` should be asked for, not the note the memory lies in.
  const about = e.type === 'note' ? (e.data as { from?: unknown } | null)?.from : undefined;
  // A fact is of a place too: the message that shows it, not the note it lies in.
  const from = e.type === 'note' && e.kind === FACT_KIND ? (e.data as { episode?: unknown } | null)?.episode : undefined;
  const where = typeof from === 'string' ? `a fact you keep; it comes from event ${from}` : typeof about === 'string' ? `of the stretch that begins at event ${about}` : `event ${e.id}`;
  const head = `[${when(e.ts)}] ${document?.kind === 'memory' ? 'your memory' : speaker(e)}${called} (${where})`;
  if (document === null) return head;
  const text = clip(document.text, chars);
  if (strict && text !== document.text) throw new Error(`open: clipped event ${e.id}; select shorter fields with events`);
  return `${head}:\n${text}`;
}

export interface TimelineEntry {
  episode: Episode;
  /** What is remembered of it, when anything is. */
  title: string | null;
  outcome: string | null;
}

/**
 * The episodes whose time overlaps `from`..`to` (ISO times, either may be left out), in order, with
 * what is remembered of each, asked of the past.
 */
export function timeline(asked: Pick<Past, 'episodes' | 'remembered'>, from?: string, to?: string): TimelineEntry[] {
  const lo = from === undefined ? Number.NEGATIVE_INFINITY : Date.parse(from);
  const hi = to === undefined ? Number.POSITIVE_INFINITY : Date.parse(to);
  if (Number.isNaN(lo) || Number.isNaN(hi)) throw new Error('`from` and `to` must be times such as 2026-11-14 or 2026-11-14T09:30:00Z');
  const { memories, quarantined } = asked.remembered();
  return asked.episodes()
    .filter((e) => Date.parse(e.end) >= lo && Date.parse(e.start) <= hi)
    .map(({ fromSeq: _from, toSeq: _to, ...episode }) => {
      const memory = memories.get(episode.first);
      return {
        episode,
        title: memory?.title ?? null,
        outcome: memory?.outcome ?? (quarantined.has(episode.first) ? 'no memory could be formed' : null),
      };
    });
}
