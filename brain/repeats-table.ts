import type { JournalEvent } from './journal';
import { DONE_KIND, WORK_KIND } from './known';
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
//   lines   seq ms note work open key text     one thing said in one note: `work` is the commitment it is of, -1 for a memory
//   words   key word                           the words of each thing said, by its key; two that have the same words have one key
//   works   id                                 the commitments, by the number `work` names

export const REPEATS = 'repeats';
/** Changed with how a note is read or with the columns below. */
export const REPEATS_VERSION = 1;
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
function saidIn(e: JournalEvent): { work: string | null; text: string } | null {
  if (e.type !== 'note') return null;
  const d = e.data as { intention?: unknown; text?: unknown; work?: { next?: unknown; evidence?: unknown } | null } | null;
  if (e.kind === EPISODE_KIND) return typeof d?.text === 'string' ? { work: null, text: d.text } : null;
  if (e.kind !== WORK_KIND || typeof d?.intention !== 'string' || !d.work) return null;
  // Where a look ahead sets a step anew, the body puts the old one behind it: that is not said again.
  const next = typeof d.work.next === 'string' ? d.work.next.replace(/ ?\(It stood waiting for: [\s\S]*$/, '') : '';
  return { work: d.intention, text: `${next}\n${typeof d.work.evidence === 'string' ? d.work.evidence : ''}` };
}

interface Line { seq: number; ms: number; note: string; work: number; open: number; key: number; text: string }

/** What is said again, kept in tables. The store drives it (brain/store.ts). A note is a record, and stays when a conversation is taken back. */
export function repeatsProjection(): Projection {
  let lines: Line[] = [], words = new Map<number, string[]>(), keys = new Map<string, number>(), works: string[] = [];
  let made: Record<string, Record<string, Column>> | null = null;
  const reset = (): void => { lines = []; words = new Map(); keys = new Map(); works = []; made = null; };
  const prune = (now: number): void => {
    // Not at every note: a day's worth at a time.
    if (lines.length === 0 || lines[0]!.ms >= now - KEPT_MS - 86_400_000) return;
    lines = lines.filter((l) => l.ms >= now - KEPT_MS);
    const used = new Set(lines.map((l) => l.key));
    words = new Map([...words].filter(([key]) => used.has(key)));
    keys = new Map([...keys].filter(([, key]) => used.has(key)));
  };
  return {
    name: REPEATS,
    version: REPEATS_VERSION,
    seldom: true,
    reset,
    step(e: JournalEvent, seq: number): boolean {
      if (e.type !== 'note') return false;
      if (e.kind === DONE_KIND) {
        const work = works.indexOf(String((e.data as { intention?: unknown } | null)?.intention));
        const held = work < 0 ? [] : lines.filter((l) => l.work === work && l.open === 1);
        for (const l of held) l.open = 0;
        if (held.length > 0) made = null;
        return held.length > 0;
      }
      const ms = Date.parse(e.ts), said = saidIn(e);
      if (said === null || !Number.isFinite(ms)) return false;
      const things = sayings(said.text);
      if (things.length === 0) return false;
      prune(ms);
      let work = said.work === null ? -1 : works.lastIndexOf(said.work);
      if (said.work !== null && work < 0) work = works.push(said.work) - 1;
      for (const one of things) {
        const name = one.words.join(' ');
        let key = keys.get(name);
        // The number of the event and the place in it: the same however the tables were come by.
        if (key === undefined) { key = seq * 1000 + words.size % 1000; while (words.has(key)) key += 1; keys.set(name, key); words.set(key, one.words); }
        lines.push({ seq, ms, note: e.id, work, open: work < 0 ? 0 : 1, key, text: one.text });
      }
      made = null;
      return true;
    },
    tables() {
      if (made !== null) return made;
      const of = [...words].flatMap(([key, all]) => all.map((word) => ({ key, word })));
      return made = {
        lines: { seq: nums(lines.map((l) => l.seq)), ms: nums(lines.map((l) => l.ms)), note: strs(lines.map((l) => l.note)), work: nums(lines.map((l) => l.work)), open: nums(lines.map((l) => l.open)), key: nums(lines.map((l) => l.key)), text: strs(lines.map((l) => l.text)) },
        words: { key: nums(of.map((w) => w.key)), word: syms(of.map((w) => w.word)) },
        works: { id: strs(works) },
      };
    },
    restore(tables: Record<string, Table>) {
      reset();
      const n = (t: Table | undefined, column: string, i: number): number => Number((t?.columns[column] as BigInt64Array | undefined)?.[i] ?? 0);
      const s = (t: Table | undefined, column: string, i: number): string => (t?.columns[column] as string[] | undefined)?.[i] ?? '';
      const { lines: tl, words: tw, works: tk } = tables;
      for (let i = 0; i < (tl?.rows ?? 0); i++) lines.push({ seq: n(tl, 'seq', i), ms: n(tl, 'ms', i), note: s(tl, 'note', i), work: n(tl, 'work', i), open: n(tl, 'open', i), key: n(tl, 'key', i), text: s(tl, 'text', i) });
      for (let i = 0; i < (tw?.rows ?? 0); i++) { const key = n(tw, 'key', i), all = words.get(key); if (all === undefined) words.set(key, [s(tw, 'word', i)]); else all.push(s(tw, 'word', i)); }
      for (const [key, all] of words) keys.set(all.join(' '), key);
      for (let i = 0; i < (tk?.rows ?? 0); i++) works.push(s(tk, 'id', i));
    },
  };
}

const T = (table: string): string => boundAs(REPEATS, table);
const col = (t: Table, name: string): number[] => Array.from((t.columns[name] as BigInt64Array | undefined) ?? [], Number);

/** What was said again and again up to the moment `at`, asked of the database: the top of each order, the most said first. */
export function repeatsFrom(ray: Ray, at: number): Repeat[] {
  const from = Math.trunc(at - REPEATS_DAYS * 86_400_000), now = Math.trunc(at);
  ray.run(`(do
    (set rpt_l (select {from: ${T('lines')} where: (and (>= ms ${from}) (<= ms ${now}))}))
    (set rpt_k (select {from: rpt_l by: key n: (count seq)}))
    null)`);
  const said = col(ray.table('(select {from: rpt_k n: (sum n)})'), 'n')[0] ?? 0;
  if (said === 0) return [];
  // The weight of each word, of each thing said, and of what each thing said more than once shares with every other.
  ray.run(`(do
    (set rpt_w (inner-join ${T('words')} rpt_k [key]))
    (set rpt_i (select {from: rpt_w by: word c: (sum n)}))
    (set rpt_w (select {from: (inner-join rpt_w rpt_i [word]) key: key word: word n: n w: (log (/ ${said}.0 c))}))
    (set rpt_t (select {from: rpt_w by: key t: (sum w)}))
    (set rpt_s (select {from: rpt_w where: (>= n 2) seed: key word: word sn: n}))
    (set rpt_p (select {from: (inner-join rpt_s rpt_w [word]) by: {seed: seed key: key} both: (sum w) sn: (first sn) n: (first n)}))
    (set rpt_p (inner-join rpt_p rpt_t [key]))
    (set rpt_p (inner-join rpt_p (select {from: rpt_t seed: key st: t}) [seed]))
    (set rpt_p (select {from: rpt_p where: (>= (+ both 0.000000001) (* ${ALIKE} (- (+ st t) both)))}))
    null)`);
  // Of two that say the same, the one said oftener speaks for both.
  ray.run(`(do
    (set rpt_d (at (select {from: rpt_p where: (and (!= seed key) (or (> sn n) (and (== sn n) (< seed key)))) by: key c: (count seed)}) 'key))
    (set rpt_m (inner-join (select {from: rpt_p where: (not (in seed rpt_d)) seed: seed key: key}) rpt_l [key]))
    (set rpt_n (select {from: rpt_m by: {seed: seed seq: seq} ms: (first ms) work: (first work) open: (max open)}))
    (set rpt_g (select {from: rpt_n by: seed notes: (count seq) since: (min ms) until: (max ms) first: (min seq) last: (max seq)}))
    (set rpt_g (select {from: rpt_g where: (and (>= notes ${NOTES}) (and (>= (- until since) ${OVER_MS}) (>= until ${now - LATELY_MS})))}))
    (set rpt_o (select {from: (select {from: rpt_n where: (>= work 0) by: {seed: seed work: work} open: (max open)}) by: seed works: (count work) open: (sum open)}))
    null)`);
  const g = ray.table('(select {from: (left-join rpt_g rpt_o [seed]) seed: seed notes: notes since: since first: first last: last works: works open: open})');
  const [seed, notes, since, first, last, works, open] = ['seed', 'notes', 'since', 'first', 'last', 'works', 'open'].map((c) => col(g, c)) as [number[], number[], number[], number[], number[], number[], number[]];
  const rows = seed.map((_, i) => ({ seed: seed[i]!, notes: notes[i]!, since: since[i]!, first: first[i]!, last: last[i]!, works: Math.max(0, works[i]!), open: Math.max(0, open[i]!) }));
  const top = topOf(rows);
  if (top.length === 0) return [];
  const words = ray.table(`(select {from: rpt_m where: (in seed [${top.map((r) => r.seed).join(' ')}]) seed: seed seq: seq note: note text: text})`);
  const [ofSeed, ofSeq] = [col(words, 'seed'), col(words, 'seq')];
  const place = new Map<string, number>();
  ofSeed.forEach((s, i) => { const k = `${s} ${ofSeq[i]}`; const had = place.get(k); if (had === undefined || (words.columns.text as string[])[i]! < (words.columns.text as string[])[had]!) place.set(k, i); });
  const at_ = (r: { seed: number }, seq: number, column: string): string => (words.columns[column] as string[])[place.get(`${r.seed} ${seq}`)!]!;
  return once(top.map((r) => ({ text: at_(r, r.last, 'text'), was: at_(r, r.first, 'text'), notes: r.notes, works: r.works, open: r.open, since: r.since, first: at_(r, r.first, 'note') })));
}

/** The first of each of the three orders, each once, the most said first. */
function topOf<R extends { seed: number; notes: number; works: number; open: number }>(rows: R[]): R[] {
  const by = (...of: (keyof R)[]) => (a: R, b: R): number => { for (const k of of) { const d = Number(b[k]) - Number(a[k]); if (d !== 0) return d; } return a.seed - b.seed; };
  const taken = new Set<R>([by('notes'), by('works', 'notes'), by('open', 'works', 'notes')].flatMap((order) => [...rows].sort(order).slice(0, TOP)));
  return [...taken].sort(by('notes', 'works'));
}

/** Without those that read as one already told: two groups near each other may have been said last in the same words. */
const once = (all: Repeat[]): Repeat[] => all.filter((r, i) => all.findIndex((o) => o.text.toLowerCase() === r.text.toLowerCase()) === i);

/** The same from events held here: what `repeatsFrom` is where the journal is read through, and what it is held to in tests. */
export function repeatsOf(events: JournalEvent[], at: number): Repeat[] {
  const made = repeatsProjection();
  events.forEach((e, seq) => made.step(e, seq));
  const t = made.tables();
  const num = (table: string, c: string): number[] => Array.from((t[table]![c] as { data: BigInt64Array }).data, Number);
  const str = (table: string, c: string): string[] => (t[table]![c] as { data: string[] }).data;
  const [seqs, mss, wks, opens, ks, notes, texts] = [num('lines', 'seq'), num('lines', 'ms'), num('lines', 'work'), num('lines', 'open'), num('lines', 'key'), str('lines', 'note'), str('lines', 'text')];
  const lines = seqs.map((seq, i) => ({ seq, ms: mss[i]!, work: wks[i]!, open: opens[i]!, key: ks[i]!, note: notes[i]!, text: texts[i]! })).filter((l) => l.ms >= Math.trunc(at - REPEATS_DAYS * 86_400_000) && l.ms <= at);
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
    const count = new Set(all.map((l) => l.seq)).size, held = new Set(all.filter((l) => l.work >= 0).map((l) => l.work)), open = new Set(all.filter((l) => l.open === 1).map((l) => l.work));
    return count < NOTES || last.ms - all[0]!.ms < OVER_MS || last.ms < Math.trunc(at) - LATELY_MS ? [] : [{ seed, text: last.text, was: all[0]!.text, notes: count, works: held.size, open: open.size, since: all[0]!.ms, first: all[0]!.note }];
  });
  return once(topOf(rows).map(({ seed: _, ...r }) => r));
}
