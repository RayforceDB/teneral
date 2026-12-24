import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { JournalEvent } from './journal';
import { EPISODE_KIND, type MemoryData } from './remembered';
import { RayError, dayName, type Ray } from './ray';
import { documentOf, type Kind } from './recall';

// What the agent's documents mean, as vectors the database makes and keeps.
//
// Words find a document that shares words with the question (brain/recall.ts). A memory that says
// the same in other words is not found that way, and of the questions an agent asks of its own past
// that is a good part: measured on a real journal, the answer lay among the first five found for
// 30 of 100 questions by words alone and for 35 with vectors beside them, among the first two
// hundred for 64 and 78.
//
// Nothing here computes a vector. The database does (`.emb.encode`, with a model it opens from a
// directory as its publisher ships it), and it keeps them the way it keeps the events: a table
// partitioned by day, `vectors` with a row for a document (`doc`, the byte its line begins at in
// the journal; `kind`; `vec`), the current day in memory and written out like any other. A
// question is one query: `select ... nearest:` over that table.
//
// All of it is a help and never a condition. Without the model's directory, or with a database
// that has no `.emb.encode` (a build from before it), there are no vectors and recall is what it
// was. When a statement fails, vectors are left alone for a while and tried again, each time
// after longer; what is found meanwhile is found by its words.
//
// Like everything kept beside the journal, the vectors are made from it and can be made again, and
// they are whenever what is on disk cannot be read, reaches past the journal (another journal than
// the one they were made from), or was made by another model than the one that is there now: a
// vector means something only beside others of the same model. Which model made them is written
// in the directory (`.model`). The directories of other versions are removed when this one is opened.
//
// Documents are embedded in portions, the oldest first, a little at a time (`step`): a portion is
// about a second of the database's work, and a journal of years is caught up over hours of the
// agent's ordinary life. Until then what has no vector yet is found by its words only.

/** Changed with the columns below or with what is embedded: an older directory is then removed and a new one begun. */
export const VECTORS_VERSION = 1;
/** Where an agent's embedding model lies, when it has one: beside its journal. */
export const modelDir = (journal: string): string => join(dirname(journal), 'models', 'embed');
export const vectorsDir = (journal: string): string => join(dirname(journal), `vectors-v${VECTORS_VERSION}`);

/** Documents embedded in one statement. */
export const PORTION = 32;
/** Events looked at for one portion: most events are no documents. */
const LOOK = 256;
/** The characters of a document that are embedded, and the tokens the model is given of them. */
export const TEXT_MAX = 1600;
const TOKENS = 256;
/** What the model was trained to see before a document and before a question. */
const PASSAGE = 'passage: ', QUERY = 'query: ';

const MODEL = 'mem_vec_model', TABLE = 'mem_vectors', BATCH = 'mem_vec_batch', ASKED = 'mem_vec_asked';
/** How long vectors are left alone after a statement failed, the first time; each time in a row after twice as long, up to `REST_MAX_MS`. */
export const REST_MS = 10 * 60_000;
const REST_MAX_MS = 6 * 3_600_000;

/**
 * What tells one model from another without reading it: its configuration, and the names and
 * sizes of its files. A model of the same width with other weights has files of another size or
 * says so in its configuration; one that differs in neither is the same as far as can be told here.
 */
export function modelMark(model: string): string {
  const hash = createHash('sha256');
  try {
    hash.update(readFileSync(join(model, 'config.json')));
    for (const name of readdirSync(model).sort()) {
      const stat = statSync(join(model, name));
      if (stat.isFile()) hash.update(`\n${name} ${stat.size}`);
    }
  } catch { /* read as far as it could be: a model that cannot be read is another one */ }
  return hash.digest('hex');
}

/** Removes the vectors of other versions beside this journal, as the store removes the stores of other layouts. */
export function dropOtherVectors(journal: string): void {
  const memory = dirname(journal), mine = basename(vectorsDir(journal));
  let names: string[] = [];
  try { names = readdirSync(memory); } catch { return; }
  for (const name of names) {
    if (/^vectors-v\d+$/.test(name) && name !== mine) rmSync(join(memory, name), { recursive: true, force: true });
  }
}

/** An event the database holds, with the byte its line begins at and its day. */
export interface Held { off: number; day: number; event: JournalEvent }

export interface Vectors {
  /** How many documents have a vector. */
  covered(): number;
  /** Embeds the next portion of what has none yet. Returns how many events it went past: 0 when there is nothing left. */
  step(): number;
  /** The documents nearest to the question in meaning, the nearest first. */
  near(question: string, limit: number, kinds?: Kind[]): { doc: number; kind: Kind }[];
  /** Writes the days that have gained vectors. What is not written is embedded again after a restart. */
  persist(): void;
}

/**
 * The text of a document in the order the model is to read it: it is given the beginning and no more (`TEXT_MAX`, `TOKENS`).
 * So of a memory that names its matters (brain/sleep.ts) they come before the text, which is as long as that by itself;
 * whoever reads the memory is shown the text first (`documentOf`).
 */
export function meantBy(e: JournalEvent, text: string): string {
  if (e.type !== 'note' || e.kind !== EPISODE_KIND) return text;
  const d = e.data as Partial<MemoryData> | null;
  return !Array.isArray(d?.matters) || d.matters.length === 0 ? text : [d.title, ...d.matters, d.text].join('\n');
}

/** The text of a document as the model is given it. */
export function passage(text: string): string {
  return PASSAGE + text.replace(/\s+/g, ' ').trim().slice(0, TEXT_MAX).trim();
}

function quoted(path: string): string {
  if (/["\\\n\r\0]/.test(path)) throw new Error(`vectors cannot lie at a path with a quote, a backslash or a line break in it: ${path}`);
  return `"${path}"`;
}

/**
 * The vectors of `journal`'s documents, kept by `ray`, or null when there are to be none: no model
 * beside the journal, or a database that cannot open it. `after(off, take)` gives the events whose
 * lines begin after byte `off`, in order, at most `take`: the store has them. `end()` is the byte
 * up to which the journal is laid out: vectors of documents past it are of another journal.
 */
export function openVectors(
  ray: Ray, journal: string, after: (off: number, take: number) => Held[], log: (line: string) => void = () => {},
  dir = vectorsDir(journal), model = modelDir(journal), end: () => number = () => Number.POSITIVE_INFINITY, now: () => number = Date.now,
  /** Why the store beside them was found to be of another journal, when it was: the vectors then are too. */
  another: string | null = null,
): Vectors | null {
  if (!existsSync(join(model, 'config.json'))) return null;
  const root = quoted(dir), symbols = quoted(join(dir, '.sym'));
  const partition = (day: number): string => quoted(join(dir, dayName(day), 'vectors'));
  try {
    ray.run(`(set ${MODEL} (.emb.model.get ${quoted(model)}))`, { slow: true });
  } catch (err) {
    log(`[memory] no vectors: the database could not open the model at ${model}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  if (dir === vectorsDir(journal)) dropOtherVectors(journal);

  let mounted = false;
  /** The day the newest vector is of, and the byte up to which the journal's events were gone past. */
  let lastDay = Number.NEGATIVE_INFINITY, reached = -1, count = 0;   // -1: the first line begins at byte 0, and is after it
  const dirty = new Set<number>();
  /** Until when vectors are left alone, and how many statements in a row failed. */
  let restUntil = 0, failures = 0;
  const resting = (): boolean => now() < restUntil;
  const failed = (what: string, err: unknown): void => {
    // A database that is gone is not for this to hide: whoever asked is to know, and reads the journal through from then on (brain/past.ts).
    if (err instanceof RayError && (err.code === 'io' || err.code === 'null')) throw err;
    failures += 1;
    const rest = Math.min(REST_MAX_MS, REST_MS * 2 ** (failures - 1));
    restUntil = now() + rest;
    log(`[memory] vectors are left alone for ${Math.round(rest / 60_000)} minutes: ${what}: ${err instanceof Error ? err.message : String(err)}`);
  };

  const mount = (): void => {
    const days = existsSync(dir) ? readdirSync(dir).filter((name) => /^\d{4}\.\d\d\.\d\d$/.test(name)) : [];
    if (days.length === 0) return;
    ray.run(`(set ${TABLE} (.db.parted.get ${root} 'vectors))`);
    mounted = true;
  };
  const measure = (): void => {
    if (!mounted) return;
    const t = ray.table(`(select {from: ${TABLE} n: (count doc) last: (max doc) day: (max date)})`);
    count = Number((t.columns.n as BigInt64Array | undefined)?.[0] ?? 0n);
    if (count > 0) {
      reached = Number((t.columns.last as BigInt64Array)[0]);
      lastDay = Number((t.columns.day as Int32Array)[0]);
    }
  };
  /** Begins again from nothing: what is on disk is removed, once the database has let go of it. */
  const anew = (why: string): void => {
    log(`[memory] the vectors are made again from the journal: ${why}`);
    try { ray.run(`(do (set ${TABLE} null) (set ${BATCH} null) (.sys.gc) null)`); } catch { /* nothing was mounted */ }
    rmSync(dir, { recursive: true, force: true });
    mounted = false;
    lastDay = Number.NEGATIVE_INFINITY;
    reached = -1;
    count = 0;
    dirty.clear();
  };
  const mark = modelMark(model), markFile = join(dir, '.model');
  const marked = (): void => { try { mkdirSync(dir, { recursive: true }); writeFileSync(markFile, `${mark}\n`); } catch { /* said again at the next start */ } };
  let wrote: string | null = null;
  try { wrote = readFileSync(markFile, 'utf8').trim(); } catch { /* vectors from before the mark was kept, or none */ }
  if (another !== null && existsSync(dir)) {
    anew(`the store was of another journal (${another})`);
  } else if (wrote !== null && wrote !== mark) {
    anew('the model beside the journal is another than the one they were made with');
  } else {
    try {
      mount();
      measure();
      if (count > 0 && reached >= end()) anew(`they reach byte ${reached} of a journal that is laid out up to ${end()}`);
    } catch (err) {
      anew(`what is on disk could not be read (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  // Vectors found without a mark are taken to be of the model that is here: they were made before the mark was kept.
  if (wrote !== mark && (mounted || existsSync(dir))) marked();

  const persist = (): void => {
    if (resting() || !mounted || dirty.size === 0) return;
    try {
      for (const day of [...dirty].sort((a, b) => a - b)) {
        ray.run(`(.db.splayed.set ${partition(day)} (select {from: ${TABLE} where: (== date ${dayName(day)}) doc: doc kind: kind vec: vec}) ${symbols})`, { slow: true });
      }
      dirty.clear();
      // Mounted again, the days just written are read from disk, and the memory they took is given back.
      mount();
    } catch (err) {
      failed('a day could not be written', err);
    }
  };

  return {
    covered: () => count,
    persist,
    step() {
      if (resting()) return 0;
      try {
        const rows = after(reached, LOOK);
        if (rows.length === 0) return 0;
        const docs: { off: number; day: number; kind: Kind; text: string }[] = [];
        let looked = 0;
        for (const row of rows) {
          looked += 1;
          const d = documentOf(row.event);
          // A question of the exam is found among questions, by its words: it is no document of what happened.
          if (d !== null && d.kind !== 'key') docs.push({ off: row.off, day: row.day, kind: d.kind, text: passage(meantBy(row.event, d.text)) });
          if (docs.length === PORTION) break;
        }
        for (let from = 0; from < docs.length;) {
          // One day at a time, and never an earlier one: the past is closed, as in the store.
          const day = Math.max(lastDay, docs[from]!.day);
          let to = from;
          while (to < docs.length && Math.max(lastDay, docs[to]!.day) === day) to += 1;
          const part = docs.slice(from, to);
          ray.bind(BATCH, {
            doc: { type: 'i64', data: BigInt64Array.from(part, (d) => BigInt(d.off)) },
            kind: { type: 'sym', data: part.map((d) => d.kind) },
            text: { type: 'str', data: part.map((d) => d.text) },
          });
          const made = `(select {from: ${BATCH} doc: doc kind: kind vec: (.emb.encode ${MODEL} text ${TOKENS})})`;
          if (!mounted) {
            // The first day there is: written as it is made, and that is what is mounted.
            ray.run(`(.db.splayed.set ${partition(day)} ${made} ${symbols})`, { slow: true });
            marked();
            mount();
          } else {
            // A day that is over is written out before the next one begins, so memory holds one day's vectors and no more.
            if (Number.isFinite(lastDay) && day !== lastDay) persist();
            ray.run(`(insert '${TABLE} ${dayName(day)} ${made})`, { slow: true });
            dirty.add(day);
          }
          lastDay = day;
          count += part.length;
          // Up to the last document that has its vector: a failure further on begins again after it, and embeds none twice.
          reached = part.at(-1)!.off;
          from = to;
        }
        reached = rows[looked - 1]!.off;
        failures = 0;
        return looked;
      } catch (err) {
        failed('documents could not be embedded', err);
        return 0;
      }
    },
    near(question, limit, kinds) {
      if (resting() || !mounted || count === 0 || question.trim() === '') return [];
      try {
        // The question and the kinds go over as columns, never as part of the statement.
        ray.bind(ASKED, { q: { type: 'str', data: [QUERY + question.replace(/\s+/g, ' ').trim()] } });
        const where = kinds === undefined ? '' : `where: (in kind (at ${ASKED}_kinds 'k)) `;
        if (kinds !== undefined) ray.bind(`${ASKED}_kinds`, { k: { type: 'sym', data: kinds } });
        const t = ray.table(
          `(select {from: ${TABLE} ${where}nearest: (.emb.knn vec (.emb.encode ${MODEL} (at (at ${ASKED} 'q) 0) ${TOKENS}) 'ip) take: ${Math.max(1, Math.floor(limit))} doc: doc kind: kind})`,
        );
        const docs = t.columns.doc as BigInt64Array | undefined ?? new BigInt64Array(0);
        const ks = t.columns.kind as string[] | undefined ?? [];
        failures = 0;
        return [...docs].map((doc, i) => ({ doc: Number(doc), kind: ks[i] as Kind }));
      } catch (err) {
        failed('a question could not be asked', err);
        return [];
      }
    },
  };
}
