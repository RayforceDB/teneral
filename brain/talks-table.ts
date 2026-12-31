import type { JournalEvent } from './journal';
import { saidLines } from './owned';
import { nums, strs, syms, type Column, type Ray, type Table } from './ray';
import { postings, queryTerms, words } from './recall';
import { boundAs, type Projection } from './store';

// What was said between the agent and each of those it talks with in private, as tables of the database:
//
//   lines   seq ms place mine who mark id text   one message, theirs or the agent's own once it was delivered; `mark` is what stands in a request that holds it
//   terms   seq place term w            the words of it, as recall takes them (brain/recall.ts), the weight in thousandths
//   places  message place name          which direct conversation a message belongs to and who wrote it, by the service's id for it
//   state   data                        the replies whose delivery is not known yet
//
// A memory of the agent's (brain/sleep.ts) is of a stretch of its life, and in nearly every one several people were
// spoken with: of 451 of one individual's 3 were of one conversation alone. Such a memory cannot be put in front of the
// agent because one of them writes: it holds the affairs of the others. What was said in this very conversation can: whoever
// writes there has read all of it. So it is kept by the conversation, and asked for by it.
//
// Made of the conversation as it stands: what the owner took back is not in it.

export const TALKS = 'talks';
/** Changed with what is made of an event or with the columns below. */
export const TALKS_VERSION = 1;
/** Characters kept of one message: enough to know what it was about. */
const TEXT_CHARS = 600;
/** The passages found by words that are given at most, and the lines before a new message that are given after a silence. */
export const PASSAGES = 3, LAST_LINES = 6;
const CANDIDATES = 24;
/**
 * How much of what was asked a line must hold, each word counted once, by its beginning where it has one, and weighed by
 * how rare it is in this talk; one never said in it is the rarest. Without it a shared `then` or `simply` brings back as
 * much as the thing meant. In two individuals' own talks (31 December 2026) short lines that meant something
 * said before held all of it, and those that shared only such a word mostly under 0.4.
 */
const COVER = 0.5;
/** Replies whose result is waited for at once. */
const PENDING = 64;
const HEARD = 'chat.heard.v1';

export interface TalkLine { seq: number; ms: number; mine: boolean; who: string; mark: string; id: string; text: string }
/** What was said before in one conversation: `passages` that share words with what was asked, the best first, each with the line before and after it; `last`, the newest lines. */
export interface Talk { place: string; passages: TalkLine[][]; last: TalkLine[] }

interface Kept extends TalkLine { place: string }
interface Pending { call: string; place: string; seq: number; ms: number; id: string; text: string }
type Places = ReadonlyMap<string, { place: string; name: string }>;
export interface TalksState { lines: Kept[]; places: Map<string, { place: string; name: string }>; pending: Pending[] }
export const talksStart = (): TalksState => ({ lines: [], places: new Map(), pending: [] });

/** The chat message a stimulus brings, as `service:id`, and the line that names it (`<title> <kind> <id>`, body/chat.ts); null for anything else. */
function messageOf(e: JournalEvent): { message: string; head: string } | null {
  if (e.type !== 'stimulus' || typeof e.source !== 'string' || typeof e.text !== 'string') return null;
  const service = /^(?:agent|owner):(\w+)$/.exec(e.source)?.[1], head = /^[^\n]{1,80} (\d+)(?=\n)/.exec(e.text);
  return service === undefined || head === null ? null : { message: `${service}:${head[1]}`, head: head[0] };
}
export const isMessage = (e: JournalEvent): boolean => messageOf(e) !== null;

/** The direct conversation a thing said to the agent belongs to, `service place`, who said it and what; null for anything said elsewhere. */
export function talkOf(e: JournalEvent, places: Places): { place: string; who: string; mark: string; text: string } | null {
  const of = messageOf(e);
  if (of === null || e.type !== 'stimulus') return null;
  const heard = places.get(of.message), text = saidLines(e.text).join('\n').trim();
  return heard === undefined || text === '' ? null : { place: heard.place, who: heard.name, mark: of.head, text };
}

/** Takes one more event in; true when something was kept. */
export function talksStep(state: TalksState, e: JournalEvent, seq: number): boolean {
  if (e.type === 'note' && e.kind === HEARD) {
    const d = e.data as { service?: unknown; id?: unknown; place?: unknown; name?: unknown; how?: unknown } | null;
    // How it addressed the agent says that it was direct, whatever its service calls such a place; `dm:` says it of the agent's own.
    if (typeof d?.service !== 'string' || typeof d.place !== 'string' || !Number.isSafeInteger(d.id) || !(d.how === 'dm' || d.place.startsWith('dm:'))) return false;
    state.places.set(`${d.service}:${String(d.id)}`, { place: `${d.service} ${d.place}`, name: typeof d.name === 'string' ? d.name.slice(0, 60).toWellFormed() : '' });
    return true;
  }
  const ms = Date.parse(e.ts);
  if (e.type === 'stimulus') {
    const said = talkOf(e, state.places);
    if (said === null) return false;
    state.lines.push({ seq, ms, place: said.place, mine: false, who: said.who, mark: said.mark, id: e.id, text: said.text.slice(0, TEXT_CHARS).toWellFormed() });
    return true;
  }
  if (e.type === 'tool.intent' && (e.name === 'chat_reply' || e.name === 'chat_send')) {
    const a = e.args as { message?: unknown; service?: unknown; user?: unknown; content?: unknown } | null;
    const place = e.name === 'chat_reply' ? state.places.get(String(a?.message ?? ''))?.place
      : typeof a?.service === 'string' && (typeof a.user === 'string' || typeof a.user === 'number') && String(a.user) !== '' ? `${a.service} dm:${a.user}` : undefined;
    if (place === undefined || typeof a?.content !== 'string' || a.content.trim() === '') return false;
    if (state.pending.length === PENDING) state.pending.shift();
    state.pending.push({ call: e.callId, place, seq, ms, id: e.id, text: a.content.trim().slice(0, TEXT_CHARS).toWellFormed() });
    return true;
  }
  if (e.type === 'tool.result') {
    const at = state.pending.findLastIndex((p) => p.call === e.callId);
    if (at < 0) return false;
    const [{ call, ...line }] = state.pending.splice(at, 1) as [Pending];
    // What did not go out was not said.
    if (e.ok) state.lines.push({ ...line, mine: true, who: '', mark: `call ${call}` });
    return true;
  }
  return false;
}

/** The words of a line, each with its weight in thousandths: whole numbers, so that a sum of them is the same wherever it is made. */
const termsOf = (text: string): { term: string; w: number }[] => postings(text).map((p) => ({ term: p.term, w: Math.round(p.w * 1000) }));

/** The talks, kept in tables. The store drives it (brain/store.ts). */
export function talksProjection(): Projection {
  let state = talksStart();
  let made: Record<string, Record<string, Column>> | null = null;
  /** The words of the lines before `upTo`: a line's are taken once, and only those of new ones are added. */
  let read = { upTo: 0, seq: [] as number[], place: [] as string[], term: [] as string[], w: [] as number[] };
  // The tables of what did not change are given as they were, and are then not sent again.
  let lines: Record<string, Column> | null = null, terms: Record<string, Column> | null = null, places: Record<string, Column> | null = null;
  return {
    name: TALKS, version: TALKS_VERSION, standing: true, seldom: true,
    reset() { state = talksStart(); made = lines = terms = places = null; read = { upTo: 0, seq: [], place: [], term: [], w: [] }; },
    step(e, seq) {
      const [n, p] = [state.lines.length, state.places.size];
      if (!talksStep(state, e, seq)) return false;
      if (state.lines.length !== n) lines = terms = null;
      if (state.places.size !== p) places = null;
      made = null;
      return true;
    },
    tables() {
      if (made !== null) return made;
      lines ??= {
        seq: nums(state.lines.map((l) => l.seq)), ms: nums(state.lines.map((l) => l.ms)), place: syms(state.lines.map((l) => l.place)),
        mine: nums(state.lines.map((l) => (l.mine ? 1 : 0))), who: strs(state.lines.map((l) => l.who)), mark: strs(state.lines.map((l) => l.mark)), id: strs(state.lines.map((l) => l.id)), text: strs(state.lines.map((l) => l.text)),
      };
      if (terms === null) {
        for (const l of state.lines.slice(read.upTo)) for (const t of termsOf(l.text)) { read.seq.push(l.seq); read.place.push(l.place); read.term.push(t.term); read.w.push(t.w); }
        read.upTo = state.lines.length;
        terms = { seq: nums(read.seq), place: syms(read.place), term: syms(read.term), w: nums(read.w) };
      }
      places ??= { message: strs([...state.places.keys()]), place: syms([...state.places.values()].map((p) => p.place)), name: strs([...state.places.values()].map((p) => p.name)) };
      return made = { lines, terms, places, state: { data: strs([JSON.stringify(state.pending)]) } };
    },
    restore(tables: Record<string, Table>) {
      this.reset();
      const n = (t: Table | undefined, column: string, i: number): number => Number((t?.columns[column] as BigInt64Array | undefined)?.[i] ?? 0);
      const s = (t: Table | undefined, column: string, i: number): string => (t?.columns[column] as string[] | undefined)?.[i] ?? '';
      const { lines: tl, places: tp } = tables;
      for (let i = 0; i < (tl?.rows ?? 0); i++) state.lines.push({ seq: n(tl, 'seq', i), ms: n(tl, 'ms', i), place: s(tl, 'place', i), mine: n(tl, 'mine', i) === 1, who: s(tl, 'who', i), mark: s(tl, 'mark', i), id: s(tl, 'id', i), text: s(tl, 'text', i) });
      for (let i = 0; i < (tp?.rows ?? 0); i++) state.places.set(s(tp, 'message', i), { place: s(tp, 'place', i), name: s(tp, 'name', i) });
      const held = (tables.state?.columns.data as string[] | undefined)?.[0];
      if (held !== undefined) state.pending = JSON.parse(held) as Pending[];
    },
  };
}

/** The terms a question is looked by here: those of its longer words and its numbers. A short word, `что` or `the`, is in everything that is said. */
const askedTerms = (question: string): string[] => queryTerms(words(question).filter((word) => [...word].length > 4 || /\d/.test(word)).join(' '));

/** What each term asked weighs in a talk of `total` lines, in thousandths, and what a line must hold of them together. */
function worthOf(asked: string[], holders: ReadonlyMap<string, number>, total: number): { worth: Map<string, number>; part: Map<string, number>; least: number } {
  const weigh = (n: number): number => Math.max(1, Math.round(1000 * Math.log(1 + (total - n + 0.5) / (n + 0.5))));
  const worth = new Map(asked.map((term) => [term, weigh(holders.get(term) ?? 0)]));
  // `brackets` and `bracket` are one word said twice: the form it was asked in adds to the score, and not to what is held.
  const part = new Map(asked.map((term) => [term, !term.endsWith('~') && worth.has(`${[...term].slice(0, 4).join('')}~`) ? 0 : worth.get(term)!]));
  return { worth, part, least: Math.max(1, Math.ceil(COVER * [...part.values()].reduce((sum, w) => sum + w, 0))) };
}
/** The best, each unless a better one lies beside it: a question and its answer are one passage. */
function apart(found: { seq: number; score: number; at: number }[]): number[] {
  const taken: number[] = [];
  for (const one of [...found].sort((a, b) => b.score - a.score || b.seq - a.seq)) {
    if (taken.length === PASSAGES) break;
    if (!taken.some((at) => Math.abs(at - one.at) <= 1)) taken.push(one.at);
  }
  return taken;
}

const T = (table: string): string => boundAs(TALKS, table);
const col = (t: Table, name: string): number[] => Array.from((t.columns[name] as BigInt64Array | undefined) ?? [], Number);

/** Which of these events were said in a direct conversation, by either side, asked of the database. */
export function directFrom(ray: Ray, ids: readonly string[]): Set<string> {
  if (ids.length === 0) return new Set();
  ray.bind('tlk_asked', { i: { type: 'str', data: [...ids] } });
  return new Set((ray.table(`(select {from: ${T('lines')} where: (in id (at tlk_asked 'i)) id: id})`).columns.id as string[] | undefined) ?? []);
}
/** The same, from a journal read through. */
export const directIn = (state: TalksState, ids: readonly string[]): Set<string> => new Set(state.lines.filter((l) => ids.includes(l.id)).map((l) => l.id));

/** The conversation the message of this stimulus was heard in, asked of the database: for `talkOf`. */
export function placedFrom(ray: Ray, e: JournalEvent): Places {
  const of = messageOf(e);
  if (of === null) return new Map();
  ray.bind('tlk_asked', { m: { type: 'str', data: [of.message] } });
  const t = ray.table(`(select {from: ${T('places')} where: (== message (first (at tlk_asked 'm))) place: place name: name})`);
  const place = (t.columns.place as string[] | undefined)?.at(-1);
  return new Map(place === undefined ? [] : [[of.message, { place, name: (t.columns.name as string[]).at(-1)! }]]);
}

/** What was said before the event numbered `before` in the conversation `place`, asked of the database. */
export function talkFrom(ray: Ray, place: string, question: string, before: number): Talk {
  const asked = askedTerms(question), upTo = Math.trunc(before);
  ray.bind('tlk_asked', { p: { type: 'sym', data: [place] } });
  ray.bind('tlk_words', { t: { type: 'sym', data: asked.length === 0 ? [''] : asked } });
  // The lines of this conversation and no other, numbered in their order.
  ray.run(`(do
    (set tlk_l (select {from: ${T('lines')} where: (and (in place (at tlk_asked 'p)) (< seq ${upTo})) asc: seq seq: seq ms: ms mine: mine who: who mark: mark id: id text: text}))
    (set tlk_l (update {from: tlk_l at: (til (count tlk_l))}))
    null)`);
  const total = col(ray.table('(select {from: tlk_l n: (count seq)})'), 'n')[0] ?? 0;
  if (total === 0) return { place, passages: [], last: [] };
  const linesAt = (where: string): TalkLine[] => {
    const t = ray.table(`(select {from: tlk_l where: ${where} asc: at seq: seq ms: ms mine: mine who: who mark: mark id: id text: text})`);
    const [seq, ms, mine] = [col(t, 'seq'), col(t, 'ms'), col(t, 'mine')];
    return seq.map((one, i) => ({ seq: one, ms: ms[i]!, mine: mine[i] === 1, who: (t.columns.who as string[])[i]!, mark: (t.columns.mark as string[])[i]!, id: (t.columns.id as string[])[i]!, text: (t.columns.text as string[])[i]! }));
  };
  const last = linesAt(`(>= at ${total - LAST_LINES})`);
  if (asked.length === 0) return { place, passages: [], last };
  ray.run(`(do (set tlk_h (select {from: ${T('terms')} where: (and (in place (at tlk_asked 'p)) (and (< seq ${upTo}) (in term (at tlk_words 't)))) seq: seq term: term w: w})) null)`);
  const h = ray.table('(select {from: tlk_h by: term n: (count seq)})');
  const counts = col(h, 'n');
  if (counts.length === 0) return { place, passages: [], last };
  const { worth, part, least } = worthOf(asked, new Map((h.columns.term as string[]).map((term, i) => [term, counts[i]!])), total);
  ray.bind('tlk_worth', { term: { type: 'sym', data: [...worth.keys()] }, worth: nums([...worth.values()]), part: nums([...part.values()]) });
  const best = ray.table(`(select {from: (inner-join (select {from: (inner-join tlk_h tlk_worth [term]) by: seq score: (sum (* w worth)) held: (sum part)}) tlk_l [seq]) where: (>= held ${least}) desc: [score seq] take: ${CANDIDATES} seq: seq score: score at: at})`);
  const [seq, score, at] = [col(best, 'seq'), col(best, 'score'), col(best, 'at')];
  return { place, passages: apart(seq.map((one, i) => ({ seq: one, score: score[i]!, at: at[i]! }))).map((one) => linesAt(`(and (>= at ${one - 1}) (<= at ${one + 1}))`)), last };
}

/** The same, from a journal read through. */
export function talkIn(state: TalksState, place: string, question: string, before: number): Talk {
  const lines = state.lines.filter((l) => l.place === place && l.seq < before).sort((a, b) => a.seq - b.seq).map(({ place: _, ...line }) => line);
  const held = lines.map((l) => new Map(termsOf(l.text).map((t) => [t.term, t.w])));
  const holders = new Map<string, number>();
  for (const term of askedTerms(question)) { const n = held.filter((h) => h.has(term)).length; if (n > 0) holders.set(term, n); }
  const { worth, part, least } = worthOf(askedTerms(question), holders, lines.length);
  const over = (at: number, of: (w: number, much: number, term: string) => number): number => [...worth].reduce((sum, [term, much]) => { const w = held[at]!.get(term); return w === undefined ? sum : sum + of(w, much, term); }, 0);
  const found = holders.size === 0 ? [] : lines.map((l, at) => ({ seq: l.seq, at, score: over(at, (w, much) => w * much) })).filter((l) => over(l.at, (_, __, term) => part.get(term)!) >= least);
  return { place, passages: apart(found.sort((a, b) => b.score - a.score || b.seq - a.seq).slice(0, CANDIDATES)).map((at) => lines.slice(Math.max(0, at - 1), at + 2)), last: lines.slice(-LAST_LINES) };
}
