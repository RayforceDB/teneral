import type { JournalEvent } from './journal';
import { FORGET_KIND, WORK_KIND, knownStart, knownStep } from './known';
import { KNOWN } from './known-table';
import { WITHDRAW_KIND } from './owned';
import { nums, strs, syms, type Column, type Ray, type Table } from './ray';
import { EPISODE_KIND } from './remembered';
import { boundAs, type Projection } from './store';

// What the agent writes again and again in its own notes, as tables of the database.
//
// A note is made with the earlier ones in front of it, so a thing said once is easily said again, and
// each saying looks as fresh as a look at the thing itself. Morsel wrote that publication was off two
// minutes after its own check had shown the switch unset, and then in some hundred notes over four days;
// eight finished offers lay unsent (26 to 30 Dec 2026). It had looked at itself 76 times in those days,
// and nothing it was shown held what it had written against anything.
//
// So every short thing said in a note of work or a memory is kept here for a week, with when it was said.
// Which of them say the same is asked of the database, by the words they share, a rare word weighing more
// than a common one: no list of words of any language is needed.
//
//   lines   seq ms note work key text     one thing said in one note: `work` is the commitment it is of, -1 for a memory
//   words   key word                      the words of each thing said, by its key; two that have the same words have one key
//   works   num id                        the commitments, by the number `work` names
//   gone    id                            what was withdrawn or forgotten: nothing said there is kept, or taken up after
//
// Whether a commitment is open is not kept here: that is said in one place, the tables of what is known. Which
// came first and which last goes by the order of the journal, and so do their times.

export const REPEATS = 'repeats';
/** Changed with how a note is read or with the columns below. */
export const REPEATS_VERSION = 3;
export const REPEATS_DAYS = 7;
const KEPT_MS = (REPEATS_DAYS + 1) * 86_400_000;
/** Said in at least so many notes, over at least so long, and last within so long: what is told of. */
const NOTES = 4, OVER_MS = 18 * 3_600_000, LATELY_MS = 86_400_000;
/** The share of their words, by weight, that two sayings of one thing have in common. */
const ALIKE = 0.55;
/** How many are taken from the top of each order: by the notes, by the commitments, and by the open ones that hold it. */
const TOP = 40;

/** One thing said again and again: as said last and first, in how many notes and commitments, how many of those are open, since when, and the note it was first said in. */
export interface Repeat { text: string; was: string; notes: number; works: number; open: number; since: number; first: string }

/** The things said in a text, each short enough to be one. What has a number or an address in it is of one case, and passed over. */
export function sayings(text: string): { text: string; words: string[] }[] {
  const found = new Map<string, { text: string; words: string[] }>();
  for (const part of text.split(/(?<=[.;!?])\s+|\n+|[;,:]\s+/)) {
    const said = part.replace(/^[\s.;,*_-]+|[\s.;,*_]+$/g, '');
    if (said.length < 8 || said.length > 140 || /\d|:\/\//.test(said)) continue;
    // By their beginnings, so that endings do not part them.
    const words = [...new Set((said.toLowerCase().match(/[\p{L}\p{M}]{2,}/gu) ?? []).map((w) => [...w].slice(0, 7).join('')))].sort();
    if (words.length < 2 || words.length > 10) continue;
    const key = words.join(' ');
    if (!found.has(key)) found.set(key, { text: said.replace(/\s+/g, ' '), words });
  }
  return [...found.values()];
}

/** What a note says in the agent's own words: the step and the evidence of a commitment, or the text of a memory. */
function saidIn(e: JournalEvent): { work: string | null; text: string; next?: string } | null {
  if (e.type !== 'note') return null;
  const d = e.data as { intention?: unknown; text?: unknown; work?: { next?: unknown; evidence?: unknown } | null } | null;
  if (e.kind === EPISODE_KIND) return typeof d?.text === 'string' ? { work: null, text: d.text } : null;
  if (e.kind !== WORK_KIND || typeof d?.intention !== 'string' || !d.work) return null;
  // Where a look ahead sets a step anew, the body puts the old one behind it: that is not said again.
  const next = typeof d.work.next === 'string' ? d.work.next.replace(/ ?\(It stood waiting for: [\s\S]*$/, '') : '';
  return { work: d.intention, next, text: typeof d.work.evidence === 'string' ? d.work.evidence : '' };
}

interface Line { seq: number; ms: number; note: string; observed: number; work: number; key: number; text: string }

/** What is said again, kept in tables. The store drives it (brain/store.ts). A note is a record, and stays when a conversation is taken back. */
export function repeatsProjection(): Projection {
  let lines: Line[] = [], words = new Map<number, string[]>(), keys = new Map<string, number>(), works = new Map<string, number>(), gone = new Set<string>();
  let made: Record<string, Record<string, Column>> | null = null;
  const reset = (): void => { lines = []; words = new Map(); keys = new Map(); works = new Map(); gone = new Set(); made = null; };
  /** Keeps these lines, and of the words and commitments what they use. */
  const keep = (stays: (l: Line) => boolean): void => {
    lines = lines.filter(stays);
    const used = new Set(lines.map((l) => l.key)), of = new Set(lines.map((l) => l.work));
    words = new Map([...words].filter(([key]) => used.has(key)));
    keys = new Map([...keys].filter(([, key]) => used.has(key)));
    works = new Map([...works].filter(([, num]) => of.has(num)));
  };
  return {
    name: REPEATS,
    version: REPEATS_VERSION,
    seldom: true,
    reset,
    step(e: JournalEvent, seq: number): boolean {
      if (e.type !== 'note') return false;
      if (e.kind === WITHDRAW_KIND || e.kind === FORGET_KIND) {
        const ids = (e.data as { ids?: unknown } | null)?.ids;
        const out = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && !gone.has(id)) : [];
        if (out.length === 0) return false;
        for (const id of out) gone.add(id);
        const of = new Set(out.map((id) => works.get(id)));
        keep((l) => !gone.has(l.note) && (l.work < 0 || !of.has(l.work)));
        made = null;
        return true;
      }
      const ms = Date.parse(e.ts), said = saidIn(e);
      if (said === null || !Number.isFinite(ms) || (said.work !== null && gone.has(said.work))) return false;
      // Preserve step-first spelling and order, even when evidence repeats the step.
      const things = sayings(said.next ? said.next + '\n' + said.text : said.text);
      const evidence = said.next && said.text ? new Set(sayings(said.text).map(s => s.words.join(' '))) : undefined;
      if (things.length === 0) return false;
      // Not at every note: a day's worth at a time.
      if (lines.length > 0 && lines[0]!.ms < ms - KEPT_MS - 86_400_000) keep((l) => l.ms >= ms - KEPT_MS);
      let work = said.work === null ? -1 : works.get(said.work);
      if (work === undefined) { work = Math.max(-1, ...works.values()) + 1; works.set(said.work!, work); }
      for (const one of things) {
        const name = one.words.join(' ');
        let key = keys.get(name);
        // The number of the event and the place in it: the same however the tables were come by.
        if (key === undefined) { key = seq * 1000 + words.size % 1000; while (words.has(key)) key += 1; keys.set(name, key); words.set(key, one.words); }
        lines.push({ seq, ms, note: e.id, observed: !said.next || evidence?.has(name) ? 1 : 0, work, key, text: one.text });
      }
      made = null;
      return true;
    },
    tables() {
      if (made !== null) return made;
      const of = [...words].flatMap(([key, all]) => all.map((word) => ({ key, word })));
      return made = {
        lines: { seq: nums(lines.map((l) => l.seq)), ms: nums(lines.map((l) => l.ms)), note: strs(lines.map((l) => l.note)), observed: nums(lines.map((l) => l.observed)), work: nums(lines.map((l) => l.work)), key: nums(lines.map((l) => l.key)), text: strs(lines.map((l) => l.text)) },
        words: { key: nums(of.map((w) => w.key)), word: syms(of.map((w) => w.word)) },
        works: { num: nums([...works.values()]), id: strs([...works.keys()]) },
        gone: { id: strs([...gone]) },
      };
    },
    restore(tables: Record<string, Table>) {
      reset();
      const n = (t: Table | undefined, column: string, i: number): number => Number((t?.columns[column] as BigInt64Array | undefined)?.[i] ?? 0);
      const s = (t: Table | undefined, column: string, i: number): string => (t?.columns[column] as string[] | undefined)?.[i] ?? '';
      const { lines: tl, words: tw, works: tk, gone: tg } = tables;
      for (let i = 0; i < (tl?.rows ?? 0); i++) lines.push({ seq: n(tl, 'seq', i), ms: n(tl, 'ms', i), note: s(tl, 'note', i), observed: n(tl, 'observed', i), work: n(tl, 'work', i), key: n(tl, 'key', i), text: s(tl, 'text', i) });
      for (let i = 0; i < (tw?.rows ?? 0); i++) { const key = n(tw, 'key', i), all = words.get(key); if (all === undefined) words.set(key, [s(tw, 'word', i)]); else all.push(s(tw, 'word', i)); }
      for (const [key, all] of words) keys.set(all.join(' '), key);
      for (let i = 0; i < (tk?.rows ?? 0); i++) works.set(s(tk, 'id', i), n(tk, 'num', i));
      for (let i = 0; i < (tg?.rows ?? 0); i++) gone.add(s(tg, 'id', i));
    },
  };
}

const T = (table: string): string => boundAs(REPEATS, table);
const col = (t: Table, name: string): number[] => Array.from((t.columns[name] as BigInt64Array | undefined) ?? [], Number);

/**
 * What was said again and again up to the moment `at`, asked of the database: the top of each order, the most said
 * first. `at` says which notes are looked at; how a commitment stands, and what was withdrawn, is as it is now.
 */
export function repeatsFrom(ray: Ray, at: number): Repeat[] {
  const from = Math.trunc(at - REPEATS_DAYS * 86_400_000), now = Math.trunc(at);
  // A commitment that neither stands nor was closed was let go of with the word it came from: what was said there goes too.
  ray.run(`(do
    (set rpt_c (inner-join ${T('works')} ${boundAs(KNOWN, 'intentions')} [id]))
    (set rpt_x (at (select {from: rpt_c where: (and (not open) (not closed))}) 'num))
    (set rpt_c (at (select {from: rpt_c where: open}) 'num))
    (set rpt_l (select {from: ${T('lines')} where: (and (>= ms ${from}) (and (<= ms ${now}) (not (in work rpt_x))))}))
    (set rpt_k (select {from: rpt_l by: key n: (count seq)}))
    null)`);
  const said = col(ray.table('(select {from: rpt_k n: (sum n)})'), 'n')[0] ?? 0;
  if (said === 0) return [];
  // The weight of each word and of each thing said. Two that are alike share a word that weighs in both: without all the
  // words up to its weight, what is left of either is less than they must have in common. So only by such words are two
  // brought together, and a word that stands in thousands of sayings does not bring each of them to every other.
  ray.run(`(do
    (set rpt_w (inner-join ${T('words')} rpt_k [key]))
    (set rpt_i (select {from: rpt_w by: word c: (sum n)}))
    (set rpt_w (select {from: (inner-join rpt_w rpt_i [word]) key: key word: word n: n w: (log (/ ${said}.0 c))}))
    (set rpt_t (select {from: rpt_w by: key t: (sum w)}))
    (set rpt_h (select {from: (inner-join rpt_w (select {from: rpt_w key: key less: w}) [key]) where: (<= less w) by: {key: key word: word} upto: (sum less) n: (first n)}))
    (set rpt_h (select {from: (inner-join rpt_h rpt_t [key]) where: (>= (+ upto 0.000001) (* ${ALIKE} t)) key: key word: word n: n}))
    (set rpt_p (select {from: (inner-join (select {from: rpt_h where: (>= n 2) seed: key word: word sn: n}) rpt_h [word]) by: {seed: seed key: key} sn: (first sn) n: (first n)}))
    (set rpt_p (select {from: (inner-join (inner-join rpt_p (select {from: rpt_w seed: key word: word w: w}) [seed]) (select {from: rpt_w key: key word: word}) [key word]) by: {seed: seed key: key} both: (sum w) sn: (first sn) n: (first n)}))
    (set rpt_p (inner-join rpt_p rpt_t [key]))
    (set rpt_p (inner-join rpt_p (select {from: rpt_t seed: key st: t}) [seed]))
    (set rpt_p (select {from: rpt_p where: (>= (+ both 0.000000001) (* ${ALIKE} (- (+ st t) both)))}))
    null)`);
  // Of two that say the same, the one said oftener speaks for both.
  ray.run(`(do
    (set rpt_d (at (select {from: rpt_p where: (and (!= seed key) (or (> sn n) (and (== sn n) (< seed key)))) by: key c: (count seed)}) 'key))
    (set rpt_m (inner-join (select {from: rpt_p where: (not (in seed rpt_d)) seed: seed key: key}) rpt_l [key]))
    (set rpt_n (select {from: rpt_m by: {seed: seed seq: seq} ms: (first ms) observed: (max observed) work: (first work)}))
    (set rpt_g (select {from: rpt_n by: seed notes: (count seq) observed: (sum observed) first: (min seq) last: (max seq)}))
    (set rpt_g (inner-join rpt_g (select {from: rpt_n seed: seed first: seq since: ms}) [seed first]))
    (set rpt_g (inner-join rpt_g (select {from: rpt_n seed: seed last: seq until: ms}) [seed last]))
    (set rpt_g (select {from: rpt_g where: (and (>= notes ${NOTES}) (and (>= (- until since) ${OVER_MS}) (>= until ${now - LATELY_MS})))}))
    (set rpt_o (select {from: rpt_n where: (>= work 0) by: {seed: seed work: work} c: (count seq)}))
    (set rpt_q (select {from: rpt_o where: (in work rpt_c) by: seed open: (count work)}))
    (set rpt_o (left-join (select {from: rpt_o by: seed works: (count work)}) rpt_q [seed]))
    null)`);
  const g = ray.table('(select {from: (left-join rpt_g rpt_o [seed]) seed: seed notes: notes observed: observed since: since first: first last: last works: works open: open})');
  const [seed, notes, since, first, last, works, open] = ['seed', 'notes', 'since', 'first', 'last', 'works', 'open'].map((c) => col(g, c)) as [number[], number[], number[], number[], number[], number[], number[]];
  const observed = col(g, 'observed');
  const rows = seed.map((_, i) => ({ observed: observed[i]!, seed: seed[i]!, notes: notes[i]!, since: since[i]!, first: first[i]!, last: last[i]!, works: Math.max(0, works[i]!), open: Math.max(0, open[i]!) }));
  const top = topOf(rows);
  if (top.length === 0) return [];
  const words = ray.table(`(select {from: rpt_m where: (in seed [${top.map((r) => r.seed).join(' ')}]) seed: seed seq: seq note: note text: text})`);
  const [ofSeed, ofSeq] = [col(words, 'seed'), col(words, 'seq')];
  const place = new Map<string, number>();
  ofSeed.forEach((s, i) => { const k = `${s} ${ofSeq[i]}`; const had = place.get(k); if (had === undefined || (words.columns.text as string[])[i]! < (words.columns.text as string[])[had]!) place.set(k, i); });
  const at_ = (r: { seed: number }, seq: number, column: string): string => (words.columns[column] as string[])[place.get(`${r.seed} ${seq}`)!]!;
  return once(top.map((r) => ({ text: at_(r, r.last, 'text'), was: at_(r, r.first, 'text'), notes: r.notes, works: r.works, open: r.open, since: r.since, first: at_(r, r.first, 'note') })));
}

/** The first of each of the three orders, each once, the most said first.
 * For equal numbers of open commitments prefer repeated memories or evidence to steps alone. */
function topOf<R extends { seed: number; observed: number; notes: number; works: number; open: number }>(rows: R[]): R[] {
  const by = (...of: (keyof R)[]) => (a: R, b: R): number => { for (const k of of) { const d = Number(b[k]) - Number(a[k]); if (d !== 0) return d; } return a.seed - b.seed; };
  const taken = new Set<R>([by('notes'), by('works', 'notes'), by('open', 'observed', 'works', 'notes')].flatMap((order) => [...rows].sort(order).slice(0, TOP)));
  return [...taken].sort(by('notes', 'works'));
}

/** Without those that read as one already told: two groups near each other may have been said last in the same words. */
const once = (all: Repeat[]): Repeat[] => all.filter((r, i) => all.findIndex((o) => o.text.toLowerCase() === r.text.toLowerCase()) === i);

/** The same from events held here: what `repeatsFrom` is where the journal is read through, and what it is held to in tests. */
export function repeatsOf(events: JournalEvent[], at: number): Repeat[] {
  const made = repeatsProjection(), state = knownStart();
  events.forEach((e, seq) => { made.step(e, seq); knownStep(state, e); });
  const t = made.tables();
  const num = (table: string, c: string): number[] => Array.from((t[table]![c] as { data: BigInt64Array }).data, Number);
  const str = (table: string, c: string): string[] => (t[table]![c] as { data: string[] }).data;
  const works = new Map(num('works', 'num').map((w, i) => [w, state.intentions.get(str('works', 'id')[i]!)]));
  const stands = (w: number): boolean => { const i = works.get(w); return i !== undefined && !state.gone.has(i.id); };
  const observations = num('lines', 'observed');
  const [seqs, mss, wks, ks, notes, texts] = [num('lines', 'seq'), num('lines', 'ms'), num('lines', 'work'), num('lines', 'key'), str('lines', 'note'), str('lines', 'text')];
  const lines = seqs.map((seq, i) => ({ seq, observed: observations[i]!, ms: mss[i]!, work: wks[i]!, key: ks[i]!, note: notes[i]!, text: texts[i]! })).filter((l) => l.ms >= Math.trunc(at - REPEATS_DAYS * 86_400_000) && l.ms <= at && (works.get(l.work) === undefined || stands(l.work) || works.get(l.work)!.ended !== undefined));
  const n = new Map<number, number>(), words = new Map<number, string[]>(), c = new Map<string, number>(), holds = new Map<string, number[]>(), lineOf = new Map<number, typeof lines>();
  for (const l of lines) { n.set(l.key, (n.get(l.key) ?? 0) + 1); const has = lineOf.get(l.key); if (has) has.push(l); else lineOf.set(l.key, [l]); }
  const wordOf = str('words', 'word');
  num('words', 'key').forEach((key, i) => { if (!n.has(key)) return; const w = wordOf[i]!; words.set(key, [...(words.get(key) ?? []), w]); c.set(w, (c.get(w) ?? 0) + n.get(key)!); holds.set(w, [...(holds.get(w) ?? []), key]); });
  const weight = (w: string): number => Math.log(lines.length / c.get(w)!);
  const total = new Map([...words].map(([key, all]) => [key, all.reduce((sum, w) => sum + weight(w), 0)]));
  const like = new Map<number, number[]>(), gone = new Set<number>();
  for (const [seed, all] of words) {
    if (n.get(seed)! < 2) continue;
    const both = new Map<number, number>();
    for (const w of all) for (const key of holds.get(w)!) both.set(key, (both.get(key) ?? 0) + weight(w));
    const same = [...both].filter(([key, b]) => b + 1e-9 >= ALIKE * (total.get(seed)! + total.get(key)! - b)).map(([key]) => key);
    like.set(seed, same);
    for (const key of same) if (key !== seed && (n.get(seed)! > n.get(key)! || (n.get(seed) === n.get(key) && seed < key))) gone.add(key);
  }
  const rows = [...like].filter(([seed]) => !gone.has(seed)).flatMap(([seed, same]) => {
    const all = same.flatMap((key) => lineOf.get(key)!).sort((a, b) => a.seq - b.seq || (a.text < b.text ? -1 : 1));
    const last = all.findLast((l) => l.seq === all.at(-1)!.seq && !all.some((o) => o.seq === l.seq && o.text < l.text))!;
    const count = new Set(all.map((l) => l.seq)).size, held = new Set(all.filter((l) => l.work >= 0).map((l) => l.work)), open = new Set(all.filter((l) => stands(l.work)).map((l) => l.work));
    return count < NOTES || last.ms - all[0]!.ms < OVER_MS || last.ms < Math.trunc(at) - LATELY_MS ? [] : [{ seed, observed: new Set(all.filter(l => l.observed).map(l => l.seq)).size, text: last.text, was: all[0]!.text, notes: count, works: held.size, open: open.size, since: all[0]!.ms, first: all[0]!.note }];
  });
  return once(topOf(rows).map(({ seed: _, observed: _observed, ...r }) => r));
}
