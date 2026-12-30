import { ALLOWED_KIND, DONE_KIND, FACT_KIND, FORGET_KIND, INTENTION_KIND, WORK_KIND, known } from './known';
import { WITHDRAW_KIND, fromOwner } from './owned';
import type { JournalEvent } from './journal';
import { EPISODE_KIND, MERGE_KIND, QUARANTINE_KIND, remembered } from './remembered';
import { asText } from './stemnote';

// Recall is finding again what the journal holds: by words, with no model asked. Every event that
// says something is a document; its words are its terms; a question is answered by the documents
// that share the question's rarest words, weighed by who said them.
//
// Two things are particular to an agent's own past.
//   Most of what a journal holds, by volume, is the agent's own words and the output of its
//   tools. Left to count, they bury what it was told. So a document's kind has a weight: what the
//   owner said and what the agent chose to remember count for more than what it said itself.
//   Text here is in any language. Words are told apart by the letters of every script, and a word
//   is also indexed by its beginning, so that forms of one word (as Russian has many of) find
//   each other without a dictionary.
//
// Where the terms are kept is not decided here. `Index` is the question asked of whatever keeps
// them: the database (brain/store.ts) or, when there is none, the journal read through.

/** What kind of text a document is. It decides how much a match in it counts. */
export type Kind = 'owner' | 'heard' | 'memory' | 'reply' | 'did' | 'tool' | 'key';

/** The tools that only look into the agent's own journal. */
export const LOOKS: ReadonlySet<string> = new Set(['recall', 'open', 'timeline', 'events']);
/**
 * Whether an event is a question put to the journal, which is no account of anything that happened: the call of a
 * tool that looks into it. A call is journaled before it runs, so a search held every word it asked for and
 * found itself first: on one individual 9 of its 19 searches of everything did, with two to four places each. What
 * such a tool returned stays findable.
 */
export const isLook = (e: JournalEvent): boolean => e.type === 'tool.intent' && LOOKS.has(e.name);

/** How much a match counts by the kind of its document. The agent's own words are the many and the least. */
export const KIND_WEIGHT: Record<Kind, number> = { memory: 1.3, key: 1.3, owner: 1, heard: 0.9, tool: 0.6, did: 0.6, reply: 0.5 };

/**
 * A question the agent wrote when it formed a memory, with the events that answer it: `{ question, events }`.
 * It is a key: its words are indexed, and a match on them leads to the events it names, which is how
 * something is found by words other than its own. It is never itself what is found.
 */
export const KEY_KIND = 'memory.exam.v1';
/** One question in this many is held out: not indexed, so that an exam has questions the index was never told the answer to. */
export const HELD_EVERY = 4;
/** Whether the question of the note with this id is held out. Decided by the id alone, so it is the same for good. */
export function heldOut(id: string): boolean {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return (h >>> 0) % HELD_EVERY === 0;
}
/** The ids of the events a key leads to; none for anything else. */
export function keyed(e: JournalEvent): string[] {
  if (e.type !== 'note' || e.kind !== KEY_KIND || typeof e.data !== 'object' || e.data === null) return [];
  const ids = (e.data as { events?: unknown }).events;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

/** A word shorter than this says too little to look for. */
const WORD_MIN = 2;
/** A longer word is also indexed by this many of its first letters, marked so it cannot be taken for a word. */
const STEM_CHARS = 4;
const STEM_MARK = '~';
/** A match on a word's beginning counts for this share of a match on the word. */
const STEM_WEIGHT = 0.5;
/** The most text of one document that is read for terms, and the most terms it gives. A tool's output can be endless. */
const TEXT_CHARS = 8000;
const TERMS_MAX = 400;
/** How a term's count in a document turns into a weight (BM25). A fixed "usual length" keeps a weight the same for good once it is written. */
const K1 = 1.2;
const B = 0.75;
const USUAL_TERMS = 120;

/** The words of `text`, lower-cased: runs of letters and digits of any script. */
export function words(text: string): string[] {
  return (text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length >= WORD_MIN && word.length <= 64);
}

/** The terms a word is found by: itself and, when it is long enough, its beginning. */
function termsOf(word: string): [string] | [string, string] {
  const letters = [...word];
  return letters.length > STEM_CHARS ? [word, `${letters.slice(0, STEM_CHARS).join('')}${STEM_MARK}`] : [word];
}

/** The terms of a question, each once. */
export function queryTerms(text: string): string[] {
  return [...new Set(words(text).flatMap(termsOf))];
}

export interface Posting {
  term: string;
  /** How much this term says about its document: higher when the term is frequent in it and the document is short. */
  w: number;
}

/** The terms of a document with their weights: what is written into an index for it. */
export function postings(text: string): Posting[] {
  const counts = new Map<string, number>();
  const all = words(text.slice(0, TEXT_CHARS));
  for (const word of all) for (const term of termsOf(word)) counts.set(term, (counts.get(term) ?? 0) + 1);
  const length = all.length;
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, TERMS_MAX)
    .map(([term, tf]) => ({
      term,
      w: ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * length) / USUAL_TERMS))) * (term.endsWith(STEM_MARK) ? STEM_WEIGHT : 1),
    }));
}

/** The text of an event that is worth finding again, and what kind it is; null for an event that says nothing. */
export function documentOf(e: JournalEvent): { kind: Kind; text: string } | null {
  const r = e as { text?: unknown; source?: unknown; output?: unknown; args?: unknown; kind?: unknown; data?: unknown };
  let found: { kind: Kind; text: string } | null = null;
  if (e.type === 'stimulus') found = { kind: fromOwner(r.source) ? 'owner' : 'heard', text: asText(r.text) };
  else if (e.type === 'assistant') found = { kind: 'reply', text: asText(r.text) };
  else if (e.type === 'tool.intent') found = { kind: 'did', text: asText(r.args) };
  else if (e.type === 'tool.result') found = { kind: 'tool', text: asText(r.output) };
  else if (e.type === 'note' && (r.kind === EPISODE_KIND || r.kind === MERGE_KIND) && typeof r.data === 'object' && r.data !== null) {
    const d = r.data as { title?: unknown; text?: unknown; outcome?: unknown; matters?: unknown };
    // A stretch in which nothing happened is not worth finding.
    if (d.outcome !== 'quiet') found = { kind: 'memory', text: [asText(d.title), asText(d.text), ...(Array.isArray(d.matters) ? d.matters.map(asText) : [])].join('\n') };
  }
  // A fact is found like a memory: it is something the agent chose to keep.
  else if (e.type === 'note' && r.kind === FACT_KIND && typeof r.data === 'object' && r.data !== null) {
    found = { kind: 'memory', text: asText((r.data as { text?: unknown }).text) };
  }
  else if (e.type === 'note' && r.kind === KEY_KIND && typeof r.data === 'object' && r.data !== null && !heldOut(e.id) && keyed(e).length > 0) {
    found = { kind: 'key', text: asText((r.data as { question?: unknown }).question) };
  }
  return found !== null && found.text.trim() !== '' ? found : null;
}

/**
 * The kinds of notes that decide which memories and facts stand: `currentMemoryIds` reads nothing
 * else, so it gives the same from these notes alone as from the whole journal. A store reads only
 * these (brain/store.ts).
 */
export const CURRENT_NOTES = [
  EPISODE_KIND, QUARANTINE_KIND, MERGE_KIND, FACT_KIND, INTENTION_KIND, DONE_KIND, FORGET_KIND, ALLOWED_KIND, WORK_KIND, WITHDRAW_KIND,
] as const;

/**
 * The memory notes that still stand as derivatives. Facts and episode memories use the same
 * projections as the request's current knowledge and logbook. A wider memory is withdrawn only
 * by its own id: a duplicate merge is not a replacement, and its original events are never
 * withdrawn. Used at query time, not by changing the immutable journal.
 */
export function currentMemoryIds(events: JournalEvent[]): Set<string> {
  // These are the same projections that decide what the agent is told now. Reusing them keeps
  // malformed notes, replacement, withdrawal and re-remembering identical in every reader.
  const held = known(events).facts.map((fact) => fact.id);
  const told = remembered(events);
  const withdrawnMerges = new Set(events.flatMap((event) => event.type === 'note' && event.kind === WITHDRAW_KIND
    ? ((event.data as { ids?: unknown } | null)?.ids ?? []) : []).filter((id): id is string => typeof id === 'string'));
  const validMerges = events.flatMap((event) => event.type === 'note' && event.kind === MERGE_KIND && !withdrawnMerges.has(event.id) && documentOf(event) !== null ? [event.id] : []);
  return new Set([...held, ...[...told.memories.values()].map((memory) => memory.id), ...validMerges]);
}

/** One term found in one document. `doc` is the byte at which the document's line begins in the journal: its name, and where to read it. */
export interface Match {
  term: string;
  doc: number;
  kind: Kind;
  w: number;
}

/** Whatever keeps the terms: asked which documents hold any of these, and how many documents there are in all. */
export interface Index {
  matches(terms: string[]): Match[];
  documents(): number;
  /**
   * The matches of the documents that may be among the best `most`, and of `also`, with how many documents hold each term:
   * the ranking is made where the terms are kept, and only what may be an answer is fetched. A question of Morsel's matched
   * 176 thousand rows, which were all fetched to give ten finds (30 December 2026). `rarity` says what a term held by so many
   * documents weighs. The agent's own searches are not among the best, being no answer to anything. Absent, everything is fetched and ranked here.
   */
  ranked?(terms: string[], q: { kinds?: Kind[]; most: number; also?: Also }, rarity: (holders: number) => number): { matches: Match[]; holders: Map<string, number> };
  /** The journal offsets of current memory derivatives. Undefined means no filter. */
  current?: () => Set<number>;
}

export interface Hit {
  doc: number;
  kind: Kind;
  score: number;
  /** The question's terms this document holds. */
  terms: string[];
  /** The share of the question those terms are, each weighed by how rare it is: 1 when the document holds every term. */
  cover: number;
}

/** Documents wanted whatever their place: by name, and all in a stretch of the journal, from one byte to another. */
export interface Also { docs: number[]; spans: { from: number; to: number }[] }

export interface RecallOptions {
  /** Only documents of these kinds. */
  kinds?: Kind[];
  limit?: number;
  /** Documents that match and are given beside the best `limit`, wherever they stand: what a caller is to lift. */
  also?: Also;
}

/** How many more than are asked for the database ranks: its sums may differ from the ones made here in their last digit, and with them the order of two that all but tie. */
const RANKED_BESIDE = 20;

/**
 * The documents that answer `question` best, the best first. A term counts the more the fewer
 * documents hold it, so the words that tell one day from another decide, not the ones that are
 * everywhere. Documents that tie are given the later one first.
 */
export function recall(index: Index, question: string, options: RecallOptions = {}): Hit[] {
  const terms = queryTerms(question);
  if (terms.length === 0) return [];
  const limit = options.limit ?? 10;
  // Keys are weighed among keys and everything else among everything else: writing questions must not change how rare a word is in what happened.
  const forKeys = options.kinds?.includes('key') === true;
  const total = Math.max(1, index.documents());
  const weigh = (n: number): number => Math.log(1 + (total - n + 0.5) / (n + 0.5));
  const ranked = Number.isFinite(limit) && limit < Number.MAX_SAFE_INTEGER ? index.ranked?.(terms, { ...(options.kinds === undefined ? {} : { kinds: options.kinds }), most: limit + RANKED_BESIDE, ...(options.also === undefined ? {} : { also: options.also }) }, weigh) : undefined;
  const current = ranked === undefined ? index.current?.() : undefined;
  const found = (ranked?.matches ?? index.matches(terms)).filter((match) => (match.kind === 'key') === forKeys && (match.kind !== 'memory' || current === undefined || current.has(match.doc)));
  const holders = new Map<string, Set<number>>();
  if (ranked === undefined) for (const m of found) {
    if (!holders.has(m.term)) holders.set(m.term, new Set());
    holders.get(m.term)!.add(m.doc);
  }
  const rarity = (term: string): number => weigh(ranked?.holders.get(term) ?? holders.get(term)?.size ?? 0);
  /** What every term of the question would come to together: a term nothing holds is the rarest of all. */
  const whole = terms.reduce((sum, term) => sum + rarity(term), 0) || 1;
  // What each document holds of each term of the question, by the term's place in it. The sums below are then taken in
  // the question's own order whatever order the matches came in: a sum of fractions depends on its order in its last
  // digit, and the same documents must come back in the same order from whatever keeps the terms.
  const place = new Map(terms.map((term, i) => [term, i]));
  const held = new Map<number, { kind: Kind; w: (number | undefined)[] }>();
  for (const m of found) {
    if (options.kinds !== undefined && !options.kinds.includes(m.kind)) continue;
    const at = place.get(m.term);
    if (at === undefined) continue;
    let one = held.get(m.doc);
    if (one === undefined) held.set(m.doc, one = { kind: m.kind, w: [] });
    one.w[at] = (one.w[at] ?? 0) + m.w;
  }
  const rare = terms.map(rarity);
  const hits: Hit[] = [];
  for (const [doc, one] of held) {
    const hit: Hit = { doc, kind: one.kind, score: 0, terms: [], cover: 0 };
    const weight = KIND_WEIGHT[one.kind] ?? KIND_WEIGHT.reply;
    for (let i = 0; i < terms.length; i++) {
      const w = one.w[i];
      if (w === undefined) continue;
      hit.score += w * rare[i]! * weight;
      hit.terms.push(terms[i]!);
      hit.cover += rare[i]! / whole;
    }
    hits.push(hit);
  }
  hits.sort((a, b) => b.score - a.score || b.doc - a.doc);
  const { also } = options;
  if (also === undefined) return hits.slice(0, limit);
  const named = new Set(also.docs);
  return hits.filter((hit, i) => i < limit || named.has(hit.doc) || also.spans.some((s) => hit.doc >= s.from && hit.doc <= s.to));
}

/** How many of the best by words and of the nearest by meaning are put together, and how gently a place in either counts. */
export const FUSED = 200;
export const FUSE_K = 60;

/**
 * Two rankings of documents made one: a document counts for its place in each ranking it is in,
 * `1 / (FUSE_K + place)`, so one that both find comes before one that either finds, and neither
 * ranking's own scores, which measure different things, are compared with the other's. Returns
 * the documents, the best first; those that tie, the later first.
 */
export function fused(byWords: number[], byMeaning: number[]): { doc: number; score: number }[] {
  const score = new Map<number, number>();
  for (const list of [byWords, byMeaning]) list.forEach((doc, place) => score.set(doc, (score.get(doc) ?? 0) + 1 / (FUSE_K + place)));
  return [...score].map(([doc, s]) => ({ doc, score: s })).sort((a, b) => b.score - a.score || b.doc - a.doc);
}

/** Of the places an answer has, the share that goes to the best by words before anything else is let in. */
export const WORDS_SHARE = 3 / 5;

/**
 * The `limit` documents an answer gives, of two rankings. The first places, `WORDS_SHARE` of them,
 * are the best by words, in their order; the rest are filled from the two rankings made one
 * (`fused`), with what is not there yet. Made one alone, a document the words put first is pushed
 * out by those that both rankings place middling: on memories written in words that a question
 * shares, the words are right more often than the meaning, and the meaning adds what they miss.
 * Measured on 227 questions put to 737 memories: the right one among five for 180 by words, 172
 * by the two made one, 186 so.
 */
export function placed(byWords: number[], byMeaning: number[], limit: number): { doc: number; score: number }[] {
  const all = fused(byWords, byMeaning);
  const score = new Map(all.map((one) => [one.doc, one.score]));
  const first = byWords.slice(0, Math.ceil(limit * WORDS_SHARE));
  const taken = new Set(first);
  const rest = all.filter((one) => !taken.has(one.doc)).slice(0, Math.max(0, limit - first.length));
  return [...first.map((doc) => ({ doc, score: score.get(doc)! })), ...rest];
}

/**
 * An index that keeps nothing: the lines it is given are read through for every question. It is
 * what recall falls back on when there is no database, and what the database's answers are
 * checked against.
 */
export function scanIndex(lines: () => { event: JournalEvent; off: number }[]): Index {
  let read: { doc: number; kind: Kind; terms: Map<string, number> }[] | null = null;
  let seen = -1;
  let currentCache: { seen: number; offsets: Set<number> } | null = null;
  const load = (): NonNullable<typeof read> => {
    const now = lines();
    // Read again only when the journal has grown.
    if (read === null || now.length !== seen) {
      seen = now.length;
      read = [];
      for (const { event, off } of now) {
        const document = documentOf(event);
        if (document !== null) read.push({ doc: off, kind: document.kind, terms: new Map(postings(document.text).map((p) => [p.term, p.w])) });
      }
    }
    return read;
  };
  return {
    documents: () => load().length,
    current() {
      const now = lines();
      if (currentCache?.seen === now.length) return currentCache.offsets;
      const ids = currentMemoryIds(now.map((line) => line.event));
      const offsets = new Set(now.filter((line) => ids.has(line.event.id)).map((line) => line.off));
      currentCache = { seen: now.length, offsets };
      return offsets;
    },
    matches(terms) {
      const out: Match[] = [];
      for (const d of load()) for (const term of terms) {
        const w = d.terms.get(term);
        if (w !== undefined) out.push({ term, doc: d.doc, kind: d.kind, w });
      }
      return out;
    },
  };
}
