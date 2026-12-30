import { existsSync, readFileSync } from 'node:fs';
import type { JournalEvent } from './journal';
import type { Remembered } from './remembered';
import { MEMORIES_BESIDE, journalPast, openPast, type Past } from './past';
import { libraryAt } from './ray';
import { FACT_KIND } from './known';
import { KEY_KIND, documentOf, heldOut, words } from './recall';
import { EPISODE_KIND } from './remembered';
import { scan } from './store';

// The exam is how a memory is measured. A question comes with the events that answer it, and the
// memory passes it when it finds one of them among the first few. The same questions are put to
// the plainest thing that could work: looking for the question's words as they stand, anywhere in
// the journal. A way of remembering that does not beat that on the agent's own life is not worth
// its code, and a change to memory that scores lower than what it replaces is a step back, however
// good its reasons. Without this, the memory has nothing to evolve against.
//
//   bun brain/exam.ts [journal] [questions.jsonl]
//
// Questions are lines of JSON, `{ "question": "...", "events": ["<event id>", ...] }`, and notes
// of kind `memory.exam.v1` with the same data in the journal itself. With none of either, the
// agent's own life is turned into questions: see `cloze`.

export const EXAM_KIND = KEY_KIND;
/** What an exam came to, journaled so that the next one, and a mutation of the memory, have something to be held against. */
export const RESULT_KIND = 'memory.exam.result.v1';
/** With fewer questions than this an exam says too little to hold anything against. */
export const QUESTIONS_MIN = 20;
/** A question is passed when an answering event is among this many finds. */
export const TOP = 5;
/** How many finds a short search is for: what an agent mostly asks for, whatever the tool gives unasked. */
export const BRIEF = 2;

export interface Question {
  question: string;
  /** Ids of the events any of which answers it. */
  events: string[];
  /** Held out of the index (`heldOut` in brain/recall.ts): finding its answer owes nothing to the question having been written. */
  held?: boolean;
}

export interface Score {
  questions: number;
  /** How many were passed: an answering event among the first finds, TOP unless told, or the memories beside them. */
  passed: number;
  /** The mean of 1/rank of the first answering event, 0 when there was none: how near the top the answers are. */
  nearness: number;
}

/** Whatever answers a question with event ids, the best first. */
export type Finder = (question: string, limit: number) => string[];

/** Whether what was found, by its event's id, passes a question. */
export type Passes = (found: string, question: Question) => boolean;
/** The strict count: the find is an answering event itself. */
export const isAnswer: Passes = (found, question) => question.events.includes(found);

/**
 * The count of what a find is good for: it is an answering event, or it is one `open` away from it: the memory
 * of the one stretch that holds it, or a fact that names it, or that names the beginning of that stretch, as where it was
 * learned. An agent asked "how does your owner want to be spoken to" that finds its fact "directly, like a
 * close friend" has its answer; counted strictly, by the one message the question was tied to, that is a
 * failure, and a memory that shows more of its own memories scores worse for it. Read on one individual's 14
 * held-out questions: strictly 1 was passed, while the first five finds held the answer to at least 6.
 * A wider memory does not count: it stands for hours or days, and naming it leads nowhere in particular.
 * It says where the agent is led, not that the words found hold the answer: that takes a reader.
 */
export function leadsIn(events: JournalEvent[]): Passes {
  const at = new Map(events.map((e, i) => [e.id, i]));
  const spans = new Map<string, { from: number; to: number }>();
  const begins = new Map<string, { from: number; to: number }[]>();
  const learned = new Map<string, string>();
  for (const e of events) {
    if (e.type !== 'note' || typeof e.data !== 'object' || e.data === null) continue;
    const d = e.data as { from?: unknown; to?: unknown; episode?: unknown };
    if (e.kind === EPISODE_KIND && typeof d.from === 'string') {
      const [from, to] = [at.get(d.from), at.get(d.to as string)];
      if (from === undefined || to === undefined) continue;
      spans.set(e.id, { from, to });
      begins.set(d.from, [...(begins.get(d.from) ?? []), { from, to }]);
    } else if (e.kind === FACT_KIND && typeof d.episode === 'string') learned.set(e.id, d.episode);
  }
  return (found, question) => {
    if (isAnswer(found, question)) return true;
    const from = learned.get(found);
    if (from !== undefined && question.events.includes(from)) return true;
    const stretches = from !== undefined ? begins.get(from) ?? [] : [spans.get(found)].flatMap((span) => span ?? []);
    return stretches.length > 0 && question.events.some((id) => { const i = at.get(id); return i !== undefined && stretches.some((span) => i >= span.from && i <= span.to); });
  };
}

/** Puts `questions` to `find` and counts, strictly unless told by what a find passes. Of a list no more is looked at than a search gives: one long enough holds every answer. */
export function examine(find: Finder, questions: Question[], passes: Passes = isAnswer, top = TOP): Score {
  return whole(examining(find, questions, passes, top));
}

/** A count made step by step, a question at a time: between any two the agent can look whether something arrived. */
type Steps<T> = Generator<void, T, void>;
/** Every step, one after another. */
function whole<T>(steps: Steps<T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

function* examining(find: Finder, questions: Question[], passes: Passes = isAnswer, top = TOP): Steps<Score> {
  let passed = 0;
  let nearness = 0;
  for (const q of questions) {
    const rank = find(q.question, top).slice(0, top + MEMORIES_BESIDE).findIndex((id) => passes(id, q));
    if (rank !== -1) {
      passed += 1;
      nearness += 1 / (rank + 1);
    }
    yield;
  }
  return { questions: questions.length, passed, nearness: questions.length === 0 ? 0 : nearness / questions.length };
}

/** `byMemory` with the written questions left out of the search, so that no question is found by having been written: the same as asking a journal that holds none, as the gate does (immune/gates.ts). */
export const unaided = (past: Past): Finder => (question, limit) => past.find(question, { limit, keys: false }).map((hit) => hit.event.id);

/** A memory as a finder: what `recall` would return, with what the agent is answering right now left in, since an exam is not a turn. */
export const byMemory = (past: Past): Finder => (question, limit) => past.find(question, { limit }).map((hit) => hit.event.id);

/**
 * The plainest finder: an event scores by how many of the question's words it holds as they
 * stand, later events first among equals. No weights, no forms of words, no rarity.
 */
export function bySubstring(events: JournalEvent[]): Finder {
  const texts = events.flatMap((event) => {
    const document = documentOf(event);
    return document === null ? [] : [{ id: event.id, text: document.text.toLowerCase() }];
  });
  return (question, limit) => {
    const asked = [...new Set(words(question))];
    return texts
      .map(({ id, text }, at) => ({ id, at, held: asked.reduce((n, word) => n + (text.includes(word) ? 1 : 0), 0) }))
      .filter((scored) => scored.held > 0)
      .sort((a, b) => b.held - a.held || b.at - a.at)
      .slice(0, limit)
      .map((scored) => scored.id);
  };
}

/** The questions a journal holds as notes, and those of a file of JSON lines. Lines and notes that are not questions are passed over. */
export function questionsOf(events: JournalEvent[], file?: string): Question[] {
  const out: Question[] = [];
  const take = (value: unknown, held = false): void => {
    if (typeof value !== 'object' || value === null) return;
    const q = value as { question?: unknown; events?: unknown };
    if (typeof q.question === 'string' && q.question.trim() !== '' && Array.isArray(q.events) && q.events.length > 0 && q.events.every((id) => typeof id === 'string')) {
      out.push({ question: q.question, events: q.events as string[], ...(held ? { held } : {}) });
    }
  };
  for (const e of events) if (e.type === 'note' && e.kind === EXAM_KIND) take(e.data, heldOut(e.id));
  if (file !== undefined && existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      try {
        take(JSON.parse(line));
      } catch {
        // Not a line of JSON.
      }
    }
  }
  return out;
}

/** The fewest words something said must have to be asked about, and how many of them make the question. */
const CLOZE_WORDS = 6;
const CLOZE_ASKED = 3;

/**
 * Questions made from the journal itself, for a journal nobody has written questions for: of each
 * thing the owner said that is long enough, the few words that are rarest in the whole journal,
 * with that event as the answer. It asks only whether what was said can be found by its own
 * telling words, which every finder should manage; it says nothing of questions put in other
 * words than the answer's. Those have to be written by someone who read the journal.
 */
export function cloze(events: JournalEvent[], most = 200): Question[] {
  const said = events.flatMap((event) => {
    const document = documentOf(event);
    return document === null ? [] : [{ event, kind: document.kind, words: [...new Set(words(document.text))] }];
  });
  const holders = new Map<string, number>();
  for (const d of said) for (const word of d.words) holders.set(word, (holders.get(word) ?? 0) + 1);
  const asked = said.filter((d) => d.kind === 'owner' && d.words.length >= CLOZE_WORDS);
  // Spread over the whole life, not its first days.
  const every = Math.max(1, Math.ceil(asked.length / most));
  return asked.filter((_, i) => i % every === 0).map((d) => ({
    question: [...d.words].sort((a, b) => holders.get(a)! - holders.get(b)! || a.localeCompare(b)).slice(0, CLOZE_ASKED).join(' '),
    events: [d.event.id],
  }));
}

/**
 * How much of what the questions ask is still told by the memories themselves: a question counts
 * when one of the first few memories found for it is of a stretch that holds an answering event.
 * `recall` finds things in the journal whatever the memories say; this is the measure of the
 * memories, of whether what mattered in a stretch got into what was written of it.
 */
export function told(past: Past, events: JournalEvent[], questions: Question[]): Score {
  return whole(telling(past, events, questions));
}

function* telling(past: Past, events: JournalEvent[], questions: Question[]): Steps<Score> {
  const at = new Map(events.map((e, i) => [e.id, i]));
  let passed = 0;
  let nearness = 0;
  for (const q of questions) {
    const wanted = q.events.map((id) => at.get(id)).filter((i): i is number => i !== undefined);
    const rank = past.find(q.question, { kinds: ['memory'], limit: TOP }).findIndex((hit) => {
      const d = (hit.event as { data?: { from?: unknown; to?: unknown } }).data;
      const [from, to] = [at.get(d?.from as string), at.get(d?.to as string)];
      return from !== undefined && to !== undefined && wanted.some((i) => i >= from && i <= to);
    });
    if (rank !== -1) {
      passed += 1;
      nearness += 1 / (rank + 1);
    }
    yield;
  }
  return { questions: questions.length, passed, nearness: questions.length === 0 ? 0 : nearness / questions.length };
}

/**
 * Whether what is in front of the agent leads to what a question asks: a question counts when
 * the stretch that holds an answering event is still shown as it happened (it lies at or after
 * `tailFrom`), or when its memory, or a wider memory that stands for it, is named in the request
 * by the event its stretch begins at: shown, or a line of the contents of what is not shown
 * (brain/logbook.ts). It is the measure of the request itself: recall may find what the agent
 * would never think to look for, and this says whether the agent is told that it is there.
 */
export function listed(events: JournalEvent[], told: Pick<Remembered, 'memories' | 'merges'>, questions: Question[], request: { text: string; tailFrom: number }): Score {
  const at = new Map(events.map((e, i) => [e.id, i]));
  const spans = [...told.memories.values(), ...told.merges].flatMap((m) => {
    const [from, to] = [at.get(m.from), at.get(m.to)];
    return from === undefined || to === undefined ? [] : [{ from, to, id: m.from }];
  });
  let passed = 0;
  for (const q of questions) {
    const wanted = q.events.map((id) => at.get(id)).filter((i): i is number => i !== undefined);
    if (wanted.some((i) => i >= request.tailFrom || spans.some((s) => i >= s.from && i <= s.to && request.text.includes(`event ${s.id}`)))) passed += 1;
  }
  return { questions: questions.length, passed, nearness: questions.length === 0 ? 0 : passed / questions.length };
}

/** An exam's result as it is journaled: what recall found, what looking for the words as they stand found, and what the memories themselves still tell. */
export interface Result {
  recall: Score;
  plain: Score;
  told: Score;
  /** Whether the questions were written by the agent, or made from the journal for want of any. */
  written: boolean;
  /** Of the agent's own questions: how many the request itself leads to (`listed`). Absent in results from before it was measured, and where no request was given. */
  listed?: Score;
  /**
   * `recall` over the questions held out of the index alone. The other questions are keys: the index was told their
   * answers, so finding them says the keys work; this says what the memory finds unaided. Absent in results from before it was measured.
   */
  held?: Score;
  /**
   * The figure to judge the memory's search by: of all the agent's own questions, with none of them in the index, how many
   * lead to their answer (`leadsIn`). `recall` counts the event itself, and most of its questions are keys, which are found
   * by having been written. Absent in results from before it was measured.
   */
  led?: Score;
  /** `led` for a search for BRIEF finds, as an agent makes it. Absent in results from before it was measured. */
  brief?: Score;
}

/** Sits the whole exam on `events` with `past`: the questions the journal holds, or ones made from it when it holds too few. */
export function sit(past: Past, events: JournalEvent[], request?: { text: string; tailFrom: number }): Result {
  return whole(sittingOf(past, events, request));
}

/** An exam under way, to be gone on with by `sitPortion`. */
export type Sitting = Steps<Result>;

/** `sit`, step by step. What arrives between two steps may be found by the later ones; what is asked was settled at the first. */
export function* sittingOf(past: Past, events: JournalEvent[], request?: { text: string; tailFrom: number }): Sitting {
  const own = questionsOf(events);
  const written = own.length >= QUESTIONS_MIN;
  const questions = written ? own : [...own, ...cloze(events)];
  // Two of the rows are the same search put to some of the same questions: made once.
  const found = new Map<string, string[]>(), search = byMemory(past);
  const memory: Finder = (question, limit) => {
    const key = `${limit}\n${question}`, before = found.get(key);
    if (before !== undefined) return before;
    const now = search(question, limit);
    found.set(key, now);
    return now;
  };
  const recall = yield* examining(memory, questions);
  const plain = yield* examining(bySubstring(events), questions);
  const tells = yield* telling(past, events, own);
  const leads = leadsIn(events);
  return {
    recall, plain, told: tells, written,
    ...(request === undefined ? {} : { listed: listed(events, past.remembered(), own, request) }),
    held: yield* examining(memory, own.filter((q) => q.held === true)),
    led: yield* examining(unaided(past), own, leads),
    brief: yield* examining(unaided(past), own, leads, BRIEF),
  };
}

/**
 * How long an exam is gone on with before the agent looks up from it. The searches hold the process: sat at once, an
 * exam of one individual's kept it from hearing anything for 133 seconds.
 */
export const PORTION_MS = 300;

/** Goes on with an exam for `ms`, at least a step; its result once it is over, or null. */
export function sitPortion(sitting: Sitting, ms = PORTION_MS, clock: () => number = Date.now): Result | null {
  const until = clock() + ms;
  do {
    const step = sitting.next();
    if (step.done) return step.value;
  } while (clock() < until);
  return null;
}

/** The latest result journaled in `events`, or null. */
export function lastResult(events: JournalEvent[]): (Result & { at: string }) | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type !== 'note' || e.kind !== RESULT_KIND || typeof e.data !== 'object' || e.data === null) continue;
    const d = e.data as Partial<Result>;
    const isScore = (s: unknown): s is Score => typeof s === 'object' && s !== null && typeof (s as Score).questions === 'number' && typeof (s as Score).passed === 'number';
    if (isScore(d.recall) && isScore(d.plain) && isScore(d.told)) {
      return { recall: d.recall, plain: d.plain, told: d.told, written: d.written === true, ...(isScore(d.listed) ? { listed: d.listed } : {}), ...(isScore(d.held) ? { held: d.held } : {}), ...(isScore(d.led) ? { led: d.led } : {}), ...(isScore(d.brief) ? { brief: d.brief } : {}), at: e.ts };
    }
  }
  return null;
}

/** An exam is sat again once this many memories have been formed since the last one. */
export const EXAM_EVERY = 10;

/** Whether it is time to sit the exam: something has been remembered, and enough since the last result. */
export function due(events: JournalEvent[]): boolean {
  let since = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type !== 'note') continue;
    if (e.kind === RESULT_KIND) return since >= EXAM_EVERY;
    if (e.kind === 'memory.episode.v1' || e.kind === 'memory.merge.v1') since += 1;
  }
  // Never sat: once there is anything to be examined on.
  return since >= 1;
}

/** The share of its questions a score passed, from 0 to 1; 1 when it had none. */
export const rate = (score: Score): number => (score.questions === 0 ? 1 : score.passed / score.questions);

const percent = (score: Score): string => (score.questions === 0 ? '-' : `${Math.round((score.passed / score.questions) * 100)}%`);

/** The exam's result as lines of plain text. */
export function report(memory: Score, plain: Score, by: Past['by'], made: boolean, apart?: { held: Score; keys: Score; led?: Score; brief?: Score }): string[] {
  const row = (name: string, s: Score): string => `${name.padEnd(28)}${String(s.passed).padStart(5)} of ${String(s.questions).padEnd(5)} ${percent(s).padStart(5)}   ${s.nearness.toFixed(3)}`;
  return [
    `${memory.questions} questions${made ? ', made from what the owner said (see `cloze` in brain/exam.ts)' : ''}. Passed: an answering event among the first ${TOP} finds or the memories shown beside them.`,
    `${''.padEnd(28)}${'passed'.padStart(14)} ${''.padStart(5)}   nearness`,
    row(`recall (asked of the ${by})`, memory),
    row('the words as they stand', plain),
    // What the index was told the answer to, and what it was not: only the second says how well the memory finds (brain/skill-packages/measured-change).
    ...(apart === undefined || apart.held.questions + apart.keys.questions === 0 ? [] : [row('  of them, held out', apart.held), row('  of them, keys', apart.keys)]),
    ...(apart?.led === undefined ? [] : [row('led to it, keys left out', apart.led)]),
    ...(apart?.brief === undefined ? [] : [row(`the same, asked for ${BRIEF}`, apart.brief)]),
  ];
}

// `bun brain/exam.ts --answer <journal> <questions> <answers>`: the questions are read from a file, a
// line of JSON each, and for each the ids of the events found are written to the third file. It is how a
// body that is not running is examined by someone else: the gates ask a candidate this way and count the
// answers themselves, so that no body grades its own exam (immune/gates.ts).
//
// It is asked of the database when there is one, as a living body asks. The journal alone reads every document
// through for every question: on a journal of 270 MB that was most of a second each, and nine minutes for 481.
// The store is laid out beside the journal it is given, which is a copy of the gate's own.
if (import.meta.main && process.argv[2] === '--answer') {
  const [journal = '', asked = '', answers = ''] = process.argv.slice(3);
  const organs = process.env.TENERAL_ORGANS ?? '';
  const past = openPast(journal, organs === '' ? null : libraryAt(organs), (line) => console.error(line));
  const find = byMemory(past);
  const questions = readFileSync(asked, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => String((JSON.parse(line) as { question?: unknown }).question ?? ''));
  await Bun.write(answers, JSON.stringify(questions.map((question) => find(question, TOP))));
  console.error(`[memory] ${questions.length} questions of the exam answered from the ${past.by}`);
  process.exit(0);
}

if (import.meta.main) {
  const journal = process.argv[2] ?? process.env.TENERAL_JOURNAL ?? '';
  if (journal === '' || !existsSync(journal)) {
    console.error('usage: bun brain/exam.ts [journal] [questions.jsonl]   (the journal defaults to TENERAL_JOURNAL)');
    process.exit(2);
  }
  const events = scan(journal, 0).lines.map((line) => line.event);
  const written = questionsOf(events, process.argv[3]);
  const questions = written.length > 0 ? written : cloze(events);
  const organs = process.env.TENERAL_ORGANS ?? '';
  // An exam must not change the agent's store while the agent runs: it asks the journal unless told to use the database.
  const past = process.env.TENERAL_EXAM_STORE === '1' && organs !== '' ? openPast(journal, libraryAt(organs)) : journalPast(journal);
  const apart = { held: examine(byMemory(past), questions.filter((q) => q.held === true)), keys: examine(byMemory(past), questions.filter((q) => q.held !== true)), led: examine(unaided(past), questions, leadsIn(events)), brief: examine(unaided(past), questions, leadsIn(events), BRIEF) };
  for (const line of report(examine(byMemory(past), questions), examine(bySubstring(events), questions), past.by, written.length === 0, written.length === 0 ? undefined : apart)) console.log(line);
  past.close();
}
