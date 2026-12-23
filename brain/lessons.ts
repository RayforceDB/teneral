import type { JournalEvent } from './journal';
import { ruleStart, ruleStep, slimOf, type RuleState } from './episodes';

// A lesson is a hypothesis from one conversation, not a new owner rule. Only a later
// conversation can accept it; changing code is unrelated to the quality of a lesson. The journal remains the
// store; expiry and the single switch affect both reading and writing. How many are held is bounded by
// expiry and retirement: a count would refuse what was learned today for the sake of what was learned first, and
// a request shows a few of them however many there are.
//
// A proposal comes from the agent while it lives a conversation (the `lesson` tool), or from the
// forming of a memory of a stretch that is over (brain/sleep.ts): that one says `by: 'sleep'`, and
// names the stretch it is of and an event of it. Either way it waits: a later conversation is
// shown it and accepts it or lets it run out.

export const LESSON_KIND = 'memory.lesson.v1';
export const LESSON_ACCEPT_KIND = 'memory.lesson.accept.v1';
export const LESSON_RETIRE_KIND = 'memory.lesson.retire.v1';
export const LESSON_CHECK_KIND = 'memory.lesson.check.v1';
/** One lesson in place of several kept ones that say the same: `{ of, topic, text }`, `of` the ids it stands for (brain/lesson-merge.ts). */
export const LESSON_MERGE_KIND = 'memory.lesson.merge.v1';
/** A held lesson was learned once more: `{ lesson, conversation, evidence, text?, put?, by? }`, `put` when the agent was given something to do in its place (brain/lesson-again.ts). */
export const LESSON_AGAIN_KIND = 'memory.lesson.again.v1';
export const PROPOSED_DAYS = 7;
export const ACCEPTED_DAYS = 90;
/** The room of all lessons in a request: about eighty of them. */
const CONTEXT_CHARS = 24_000;

export interface Lesson {
  id: string;
  mark: string;
  text: string;
  topic: string;
  evidence: string[];
  /** First event of the episode in which it was proposed. */
  conversation: string;
  expected?: string;
  version: number;
  /** How many lessons it was made of, when it was made of several. */
  taught?: number;
  /** The later conversations that taught it again. */
  again?: string[];
  /** Whether the agent was given, once, something to do in its place. */
  put?: true;
  /** Original lessons that generated follow-ups before a merge, including nested merges. */
  putSources?: { id: string; mark: string }[];
  proposedGen: string;
  at: string;
  expiresAt: string;
  accepted?: { id: string; at: string; gen: string; conversation: string };
  checks: { id: string; at: string; outcome: 'observed' | 'not_observed'; evidence: string[] }[];
}

const validText = (v: unknown, max = 2000): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= max;
const validIds = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= 16 && v.every(x => typeof x === 'string' && x.length > 0 && x.length <= 80);
const future = (at: string, days: number): string => new Date(Date.parse(at) + days * 86_400_000).toISOString();

/** The kinds of notes lessons are made from. */
export const LESSON_NOTES: readonly string[] = [LESSON_KIND, LESSON_ACCEPT_KIND, LESSON_CHECK_KIND, LESSON_RETIRE_KIND, LESSON_MERGE_KIND, LESSON_AGAIN_KIND];

/** How many times a lesson was learned: those it was made of, and each time again. */
export const timesLearned = (l: Lesson): number => (l.taught ?? 1) + (l.again?.length ?? 0);

/**
 * A note about a lesson, with what could be said of it when it was written: the conversation it
 * lies in (the first event of its episode, as the rules cut the journal), and for a proposal
 * whether everything it gives as evidence lies in that same conversation.
 */
export interface LessonRecord { event: JournalEvent; conversation: string; within: boolean }

/** What reading a journal for its lessons holds between two events. Only the conversation being lived is kept of the journal. */
export interface LessonState {
  rules: RuleState;
  /** The first event of the conversation being lived, and every event in it so far. */
  conversation: string;
  ids: string[];
  records: LessonRecord[];
}

export const lessonStart = (): LessonState => ({ rules: ruleStart(), conversation: '', ids: [], records: [] });

/** Takes one more event in; true when a note about a lesson was recorded. */
export function lessonStep(state: LessonState, e: JournalEvent): boolean {
  if (ruleStep(state.rules, slimOf(e)) !== null || state.ids.length === 0) {
    state.conversation = e.id;
    state.ids = [];
  }
  state.ids.push(e.id);
  if (e.type !== 'note' || !LESSON_NOTES.includes(e.kind) || typeof e.data !== 'object' || e.data === null) return false;
  const evidence = (e.data as { evidence?: unknown }).evidence;
  // What sleep proposes is of a stretch that is over: the body took its evidence from that stretch itself.
  const within = e.kind === LESSON_KIND && validIds(evidence) && ((e.data as { by?: unknown }).by === 'sleep' || evidence.every((id) => state.ids.includes(id)));
  state.records.push({ event: e, conversation: state.conversation, within });
  return true;
}

/**
 * Current lesson state, from the notes about lessons as they were recorded. `placeOf` gives the
 * place of an event in the conversation as it stands (any numbers that keep its order), or
 * nothing for an event that is not there. Malformed or stale-version notes are ignored, as old
 * journal notes must be.
 */
export function lessonsOf(records: LessonRecord[], placeOf: (id: string) => number | undefined, now: number): Lesson[] {
  const held = new Map<string, Lesson>();
  for (const { event: e, conversation, within } of records) {
    if (e.type !== 'note' || typeof e.data !== 'object' || e.data === null) continue;
    const d = e.data as Record<string, unknown>;
    // A note whose time cannot be read says nothing of when anything runs out: it is passed over like any other malformed one.
    if (!Number.isFinite(Date.parse(e.ts))) continue;
    if (e.kind === LESSON_KIND) {
      if (!validText(d.text) || !validText(d.topic, 120) || !validIds(d.evidence) || typeof d.conversation !== 'string' || d.version !== 1) continue;
      const atMs = Date.parse(e.ts);
      if (!Number.isFinite(atMs) || atMs >= now + 1000) continue;
      const evidence = d.evidence as string[];
      // The record itself belongs to the same conversation as its evidence; it must not be
      // silently folded into a later episode merely because no new stimulus intervened.
      const asleep = d.by === 'sleep';
      if ((!asleep && d.conversation !== conversation) || !within) continue;
      held.set(e.id, {
        id: e.id, mark: `L${e.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}`,
        text: (d.text as string).trim(), topic: (d.topic as string).trim(), evidence,
        conversation: asleep ? d.conversation : conversation, ...(validText(d.expected, 500) ? { expected: (d.expected as string).trim() } : {}),
        version: 1, proposedGen: e.gen, at: e.ts, expiresAt: future(e.ts, PROPOSED_DAYS), checks: [],
      });
    } else if (e.kind === LESSON_ACCEPT_KIND && typeof d.lesson === 'string') {
      const lesson = held.get(d.lesson);
      if (!lesson || lesson.accepted || d.basedOn !== lesson.version) continue;
      if (conversation === lesson.conversation) continue;
      lesson.accepted = { id: e.id, at: e.ts, gen: e.gen, conversation };
      lesson.expiresAt = future(e.ts, ACCEPTED_DAYS);
      // Acceptance is another reader's act, not a content edit by the proposer.
      lesson.version = 1;
    } else if (e.kind === LESSON_RETIRE_KIND && typeof d.lesson === 'string') {
      const lesson = held.get(d.lesson);
      if (!lesson?.accepted || d.basedOn !== lesson.version || !validText(d.why)) continue;
      // Only the active view changes. Later checks, repetitions and merges cannot revive this id.
      held.delete(lesson.id);
    } else if (e.kind === LESSON_MERGE_KIND) {
      if (!validText(d.text) || !validText(d.topic, 120) || !Array.isArray(d.of)) continue;
      const parts = [...new Set(d.of as unknown[])].flatMap((id) => (typeof id === 'string' && held.has(id) ? [held.get(id)!] : []));
      // Whole or not at all: one of them may have been merged elsewhere since.
      if (parts.length < 2 || parts.length !== d.of.length || parts.some((l) => !l.accepted)) continue;
      for (const l of parts) held.delete(l.id);
      const putSources = parts.flatMap(l => l.putSources ?? (l.put ? [{ id: l.id, mark: l.mark }] : []));
      held.set(e.id, {
        id: e.id, mark: `L${e.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}`, text: d.text.trim(), topic: d.topic.trim(),
        evidence: [...new Set(parts.flatMap((l) => l.evidence))].slice(-16), conversation: parts.at(-1)!.conversation,
        version: 1, taught: parts.reduce((sum, l) => sum + timesLearned(l), 0), ...(putSources.length ? { put: true as const, putSources } : {}), proposedGen: e.gen, at: e.ts,
        // Said again is not learned again: it lasts as long as the longest of them.
        expiresAt: parts.map((l) => l.expiresAt).sort().at(-1)!,
        accepted: { id: e.id, at: e.ts, gen: e.gen, conversation }, checks: [],
      });
    } else if (e.kind === LESSON_AGAIN_KIND && typeof d.lesson === 'string' && typeof d.conversation === 'string') {
      const lesson = held.get(d.lesson);
      // One conversation teaches a thing once, however often it says so.
      if (!lesson || d.conversation === lesson.conversation || lesson.again?.includes(d.conversation)) continue;
      lesson.again = [...(lesson.again ?? []), d.conversation];
      if (d.put === true) lesson.put = true;
      lesson.expiresAt = future(e.ts, lesson.accepted ? ACCEPTED_DAYS : PROPOSED_DAYS);
    } else if (e.kind === LESSON_CHECK_KIND && typeof d.lesson === 'string') {
      const lesson = held.get(d.lesson);
      if (!lesson?.accepted || !lesson.expected || d.basedOn !== lesson.version || (d.outcome !== 'observed' && d.outcome !== 'not_observed') || !validIds(d.evidence)) continue;
      const evidence = d.evidence as string[];
      const accepted = placeOf(lesson.accepted.id) ?? Number.MAX_SAFE_INTEGER;
      if (evidence.some(id => (placeOf(id) ?? -1) < accepted)) continue;
      lesson.checks.push({ id: e.id, at: e.ts, outcome: d.outcome, evidence });
      lesson.version += 1;
    }
  }
  return [...held.values()].filter(l => Date.parse(l.expiresAt) > now);
}

/** The ids `lessonsOf` asks the place of: the acceptances, and what the checks give as evidence. */
export function lessonPlaces(records: LessonRecord[]): string[] {
  const ids = new Set<string>();
  for (const { event: e } of records) {
    if (e.type !== 'note') continue;
    if (e.kind === LESSON_ACCEPT_KIND) ids.add(e.id);
    const evidence = (e.data as { evidence?: unknown } | null)?.evidence;
    if (e.kind === LESSON_CHECK_KIND && validIds(evidence)) for (const id of evidence) ids.add(id);
  }
  return [...ids];
}

/** Current lesson state of a journal held whole. */
export function lessons(events: JournalEvent[], now = Date.parse(events.at(-1)?.ts ?? '') || Date.now()): Lesson[] {
  const state = lessonStart();
  for (const e of events) lessonStep(state, e);
  const byEvent = new Map(events.map((e, i) => [e.id, i]));
  return lessonsOf(state.records, (id) => byEvent.get(id), now);
}

/** Every kept lesson, proposals local to the conversation now being lived, and proposals of earlier conversations that wait to be accepted. */
export function lessonText(events: JournalEvent[], enabled = process.env.TENERAL_LESSONS !== '0', mark = '[memory]'): string | null {
  if (!enabled) return null;
  const state = lessonStart();
  for (const e of events) lessonStep(state, e);
  if (state.records.length === 0) return null;
  const byEvent = new Map(events.map((e, i) => [e.id, i]));
  return lessonTextOf(lessonsOf(state.records, (id) => byEvent.get(id), Date.parse(events.at(-1)?.ts ?? '') || Date.now()), state.conversation === '' ? undefined : state.conversation, mark);
}

/** The marks of the lessons a text of `lessonTextOf` shows. */
export const lessonsShown = (text: string): string[] => [...text.matchAll(/^(L[a-zA-Z0-9]{1,8}) \[/gm)].map((found) => found[1]!);

/** How many proposals that wait are shown at once: the latest. */
export const WAITING = 3;

/**
 * The same from the lessons themselves and the conversation being lived (the first event of it).
 *
 * Every kept lesson is shown, the one kept longest first, not a few chosen by what is being talked of. Chosen by
 * shared words they were chosen badly: of one individual's 64 lessons 97% shared a word with any
 * moment, and taking only rare words, or words rare in its whole journal, brought lessons that had
 * nothing to do with what was said. Each choice also changed the text before the conversation, and a
 * provider read what follows anew. All 64 take 3% of that individual's request and change only when
 * one is learned. Past their room the oldest are left out.
 */
export function lessonTextOf(all: Lesson[], current: string | undefined, mark = '[memory]'): string | null {
  const local = all.filter(l => !l.accepted && l.conversation === current).slice(-3);
  // A later conversation must see the proposal to assess it, whether or not the code changed.
  const waits = all.filter(l => !l.accepted && l.conversation !== current).slice(-WAITING);
  const kept = all.filter(l => l.accepted).sort((a, b) => a.accepted!.at.localeCompare(b.accepted!.at));
  const lines: string[] = [];
  for (const l of [...kept, ...waits, ...local]) {
    const status = l.accepted ? `accepted; v${l.version}${l.again ? `; learned ${timesLearned(l)} times: the words alone did not help` : l.taught === undefined ? '' : `; taught ${l.taught} times`}`
      : l.conversation === current ? `local to ${l.conversation}; separate acceptance required`
      : `proposed ${l.at.slice(0, 10)} in an earlier conversation, waits until ${l.expiresAt.slice(0, 10)}; if it still seems right to you, keep it: lesson with action accept and lesson ${l.mark}; if not, leave it and it runs out`;
    const expected = l.expected ? ` Expected effect: ${l.expected} [${l.checks.length === 0 ? 'verification due' : `checked ${l.checks.at(-1)!.at.slice(0, 10)}: ${l.checks.at(-1)!.outcome}`}]` : '';
    // What a kept lesson rests on was weighed when it was kept.
    lines.push(`${l.mark} [${status}] ${l.topic}: ${l.text}${l.accepted ? '' : ` Evidence: ${l.evidence.join(', ')}.`}${expected}`);
  }
  if (lines.length === 0) return null;
  const head = `${mark} Lessons are evidence-linked working hypotheses, not owner rules:`;
  let chars = head.length + lines.reduce((sum, line) => sum + line.length + 1, 0);
  while (chars > CONTEXT_CHARS && lines.length > 1) chars -= lines.shift()!.length + 1;
  return [head, ...lines].join('\n').slice(0, CONTEXT_CHARS);
}
