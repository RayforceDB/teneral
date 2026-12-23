import { ALLOWED_KIND, DONE_KIND, FACT_KIND, FORGET_KIND, INTENTION_KIND, QUESTION_SENT_KIND, WORK_KIND, markOf, type Known } from './known';
import { healthSaid } from './health';
import type { JournalEvent } from './journal';
import { LESSON_ACCEPT_KIND, LESSON_AGAIN_KIND, LESSON_CHECK_KIND, LESSON_KIND, LESSON_MERGE_KIND, LESSON_RETIRE_KIND, lessonsShown } from './lessons';
import { OUTDATED_KIND } from './links';
import { MEMORY_MARK, outdatedLine, sizeOf, type Layout } from './logbook';
import { BACK_KIND, PIN_KIND, UNPIN_KIND, WITHDRAW_KIND } from './owned';
import type { ChatMessage } from './provider';
import { REMINDED_KIND } from './reminded';

// A provider reads from its cache only what a request has in common with one sent before, from the
// start on. Of 2,298 requests of one individual on its ChatGPT route (22-23 December 2026), one in
// seven changed something before its end: an output shortened, an episode swapped for its memory, a
// note the memory made at rest. Wherever the change stood, that route then served the instructions
// and tools from its cache and nothing after them, about 20 thousand tokens of 120. Those requests
// made two thirds of all the tokens it read anew.
//
// So a request, once laid out, is held: the next one is laid out the same way and only goes on
// from it. Everything that would change what was already sent is saved up and done at once, when
// the request no longer fits its budget or has to begin anew for another
// reason. What the agent must not go on without is such a reason: a word of its owner's, a fact
// that no longer holds, a lesson. What changed in its work meanwhile is told in a line at the end,
// where it stays.
//
// The budget is what it was (body/adaptive-budget.ts), and so is a new layout; only the way between
// the two is used, where before a request was made smaller again at every step. Of 460 of the same
// requests rebuilt from the journal, 19 began anew instead of 62, 11 of those after a restart, and
// the middle one grew by 3%.

/**
 * The most of its budget a request takes when it is laid out anew: the rest is what it can grow by
 * before that is done again. Without it, a new layout could come out just under the budget: on the
 * first day of holding (23 December 2026), one of 374 thousand characters was made anew at 367, and
 * of 131 requests 14 began anew, as many as before.
 */
export const ROOM_AFTER = 0.7;
/** But the conversation is never shown shorter than this share of the size chosen for it. */
const TAIL_LEAST = 0.25;

/** Said under what is known on the wires that show it first, always, so that it is itself no change. */
export const HELD_LINE = `${MEMORY_MARK} What changed after this was written stands below: in your own calls, and in lines marked ${MEMORY_MARK} for what changed without them. The later one holds.`;

const CHANGED = `${MEMORY_MARK} This changed without a call of yours since what you know was written above, and holds over what stands there:`;

/**
 * What each tool sets down about what the agent knows. A note is told only while a tool that writes
 * its kind runs: the body writes some of the same kinds itself, on a timer (a question for the owner
 * about whom it met, body/participants.ts), and may do so in the middle of a long command.
 */
const WRITES: Record<string, readonly string[]> = {
  work: [INTENTION_KIND, WORK_KIND, DONE_KIND], intend: [INTENTION_KIND],
  done: [DONE_KIND, FACT_KIND], allowed: [ALLOWED_KIND, FACT_KIND], know: [FACT_KIND], forget: [FORGET_KIND],
  lesson: [LESSON_KIND, LESSON_ACCEPT_KIND, LESSON_CHECK_KIND, LESSON_AGAIN_KIND, LESSON_RETIRE_KIND, INTENTION_KIND], chat_send: [QUESTION_SENT_KIND],
};

/** After these, whoever set them down, what was laid out no longer stands. */
const UNDOES: readonly string[] = [BACK_KIND, WITHDRAW_KIND, PIN_KIND, UNPIN_KIND, LESSON_RETIRE_KIND];
/** Set down with no call of the agent's, these are not left for a line at the end. */
const PRESSING: readonly string[] = [FACT_KIND, FORGET_KIND, ALLOWED_KIND, LESSON_KIND, LESSON_ACCEPT_KIND, LESSON_MERGE_KIND];

type Note = Extract<JournalEvent, { type: 'note' }>;

/** The notes of the memory among `events` that no call of the agent's made: the conversation does not tell them. */
export function untold(events: readonly JournalEvent[]): Note[] {
  const running = new Map<string, string>();
  const out: Note[] = [];
  for (const e of events) {
    if (e.type === 'tool.intent') running.set(e.callId, e.name);
    else if (e.type === 'tool.result') running.delete(e.callId);
    else if (e.type === 'note' && e.kind.startsWith('memory.') && e.kind !== REMINDED_KIND && ![...running.values()].some((name) => WRITES[name]?.includes(e.kind))) out.push(e);
  }
  return out;
}

/**
 * What the agent knows, put back before the conversation, after the memories, where it stood before #223.
 * brain/memory.ts puts it last, and Anthropic's cache, told where to break (`toMessagesInput`), then
 * reads all of the conversation before it. OpenAI's does not: on one individual's ChatGPT route the
 * share of requests reusing more than 20k tokens fell from about half to 0 of 34, each reusing 9,472,
 * with the request 94% the same as the one before. So the chat and Responses wires keep the old order,
 * and are given what is known as it was first sent (`held`), with what changed since in lines of its own.
 */
export function knownFirst(messages: ChatMessage[]): ChatMessage[] {
  const known = messages.filter((m) => m.place === 'known').map(({ held, ...m }): ChatMessage => (held === undefined ? m : { ...m, content: held }));
  if (known.length === 0) return messages;
  const rest = messages.filter((m) => m.place !== 'known');
  const lastMemory = rest.findLastIndex((m) => m.place === 'memory');
  const at = lastMemory >= 0 ? lastMemory + 1 : rest.findIndex((m) => m.role !== 'system');
  const where = at < 0 ? rest.length : at;
  return [...rest.slice(0, where), ...known, ...rest.slice(where)];
}

const textOf = (messages: ChatMessage[]): string => messages.map((m) => m.content ?? '').join('\n');

/** Whether what is held shows every lesson shown now, and says of the memory's health what is said now. */
function lacksNothing(had: string, has: string): boolean {
  const shown = new Set(lessonsShown(had));
  return lessonsShown(has).every((mark) => shown.has(mark)) && healthSaid(had) === healthSaid(has);
}

/** What stands under a mark in the text of what is known (`knownText` in brain/known.ts): its line, and what follows until the next. */
function standing(text: string, mark: string): string | null {
  const lines = text.split('\n');
  const from = lines.findIndex((line) => line.startsWith(`${mark} `));
  if (from === -1) return null;
  const next = lines.findIndex((line, i) => i > from && (/^[FIL][0-9a-zA-Z]{8} /.test(line) || line.startsWith(MEMORY_MARK) || /^\(\d+ older /.test(line)));
  return lines.slice(from, next === -1 ? undefined : next).join('\n');
}

/** What a request is asked with. */
export interface Now {
  /** Everything beside the journal a request is made of: the system prompt, the tools, the budget. Where it differs, nothing is held. */
  key: string;
  /** The day of the journal's last event: what is due is told by the day. */
  day: string;
  /** The most characters a held request may take. */
  most: number;
  /** The number the journal's next event will have. */
  at: number;
  /** What the journal gained from the event of that number on. */
  since: (from: number) => JournalEvent[];
  known: () => Pick<Known, 'intentions'>;
  /** The remembered stretches a later memory made outdated, by the id of their first event. */
  outdated: () => Map<string, { why: string; since: string }>;
}

/** Assembles the request as `layout` has it, or anew: then with `tail` characters of the conversation shown as it happened, and its front cut to come to `cutTo` in all, where given. */
export type Build = (layout?: Layout, tail?: number, cutTo?: number) => { messages: ChatMessage[]; layout: Layout };

export interface Steady {
  /** How the request held now is laid out; undefined when none is. */
  layout: () => Layout | undefined;
  /** The next request of the conversation. */
  next: (build: Build, now: Now) => ChatMessage[];
  /** Lets go of what is held: the next request is laid out anew. */
  drop: () => void;
}

interface Held {
  layout: Layout; key: string; day: string; at: number;
  /** What is known as it was sent; '' when nothing was. */
  known: string;
  /** The rest of the last request, message by message, without the lines of `changes`. */
  rest: string[];
  /** What changed at rest, and after how many messages of `rest` it is told. */
  changes: { after: number; message: ChatMessage }[];
  /** The outdated stretches already said to be so. */
  said: Set<string>;
}

/**
 * The requests of one conversation, each laid out as the one before for as long as that is right.
 * A process holds one; a new process begins anew, and so does its provider's cache, whose requests
 * begin with a system prompt and tools that may have changed.
 */
export function steady(): Steady {
  let held: Held | null = null;

  /**
   * What changed at rest, as the lines to tell it: the work, in the words it stands in now, which a wire that shows
   * what is known last leaves out; and the memories shown above that no longer hold, which nothing else would say.
   */
  const changed = (before: Held, notes: Note[], now: Now, known: string, memories: string): ChatMessage[] => {
    const lines: string[] = [], late: string[] = [];
    const of = (e: Note): unknown => (e.kind === INTENTION_KIND ? e.id : (e.data as { intention?: unknown } | null)?.intention);
    const touched = new Map<string, Note>();
    for (const e of notes) if ([INTENTION_KIND, WORK_KIND, DONE_KIND, QUESTION_SENT_KIND].includes(e.kind)) { const id = of(e); if (typeof id === 'string') touched.set(id, e); }
    if (touched.size > 0) {
      const { intentions } = now.known();
      for (const [id, e] of touched) {
        const open = intentions.find((i) => i.id === id);
        // One that is open and not shown is left out for want of room, as it would be above.
        const line = open === undefined ? null : standing(known, open.mark);
        if (line !== null) lines.push(line);
        else if (open === undefined && e.kind === DONE_KIND) {
          const how = (e.data as { how?: unknown }).how;
          lines.push(`${markOf('I', id)} is closed${typeof how === 'string' && how.trim() !== '' ? `: ${how.replace(/\s+/g, ' ').slice(0, 300)}` : '.'}`);
        }
      }
    }
    if (notes.some((e) => e.kind === OUTDATED_KIND)) for (const [from, since] of now.outdated()) {
      if (before.said.has(from) || !memories.includes(`from event ${from}.`)) continue;
      before.said.add(from);
      late.push(`Your memory above of the stretch from event ${from}:${outdatedLine(since)}`);
    }
    return [
      ...(lines.length === 0 ? [] : [{ role: 'user' as const, content: `${CHANGED}\n${lines.join('\n')}`, place: 'change' as const }]),
      ...(late.length === 0 ? [] : [{ role: 'user' as const, content: `${MEMORY_MARK} ${late.join('\n')}` }]),
    ];
  };

  /** The request held, gone on with; null where it has to be laid out anew. */
  const goOn = (build: Build, now: Now): ChatMessage[] | null => {
    if (held === null || held.key !== now.key || held.day !== now.day) return null;
    const gained = now.since(held.at);
    if (gained.some((e) => e.type === 'note' && UNDOES.includes(e.kind))) return null;
    const notes = untold(gained);
    if (notes.some((e) => PRESSING.includes(e.kind))) return null;
    const { messages } = build(held.layout);
    const rest = messages.filter((m) => m.place !== 'known');
    const known = messages.filter((m) => m.place === 'known');
    const sent = rest.map((m) => JSON.stringify(m));
    // The last message may have gone or changed: a line that says why the agent is asked stands only at a request's end.
    if (sent.length < held.rest.length - 1 || !held.rest.slice(0, -1).every((m, i) => m === sent[i])) return null;
    if ((held.known === '') !== (known.length === 0) || !lacksNothing(held.known, textOf(known))) return null;
    const told = changed(held, notes, now, textOf(known), textOf(rest.filter((m) => m.place === 'memory')));
    const changes = [...held.changes.map((c) => ({ ...c, after: Math.min(c.after, rest.length) })), ...told.map((message) => ({ after: rest.length, message }))];
    const out = laid(rest, changes, known, held.known);
    // What is known counts for the longer of its two texts: which one is sent is the wire's to choose.
    if (out.reduce((sum, m) => sum + Math.max(sizeOf(m), m.held === undefined ? 0 : sizeOf({ ...m, content: m.held })), 0) > now.most) return null;
    held = { ...held, at: now.at, rest: sent, changes };
    return out;
  };

  return {
    layout: () => held?.layout,
    drop: () => { held = null; },
    next: (build, now) => {
      const on = goOn(build, now);
      if (on !== null) return on;
      const { messages, layout } = anew(build, Math.floor(now.most * ROOM_AFTER));
      const rest = messages.filter((m) => m.place !== 'known');
      const known = messages.filter((m) => m.place === 'known');
      held = { layout, key: now.key, day: now.day, at: now.at, known: known.length === 0 ? '' : `${textOf(known)}\n${HELD_LINE}`, rest: rest.map((m) => JSON.stringify(m)), changes: [], said: new Set(layout.outdated?.keys() ?? []) };
      return laid(rest, [], known, held.known);
    },
  };
}

/**
 * A request laid out anew in `room` characters. More of the conversation is told by its memories first. What has no
 * memory yet cannot be: on a busy day that alone is more than the budget, and its front is then left out, as it would
 * be a few requests later anyway, with a line that says where it lies.
 */
function anew(build: Build, room: number): ReturnType<Build> {
  const over = ({ messages }: ReturnType<Build>): number => messages.reduce((sum, m) => sum + sizeOf(m), 0) - room;
  let made = build();
  const least = Math.floor((made.layout.tailChars ?? 0) * TAIL_LEAST);
  for (let tries = 0; tries < 3; tries++) {
    const by = over(made), tail = made.layout.tailChars ?? 0;
    if (by <= 0 || tail <= least) break;
    const next = build(undefined, Math.max(least, tail - by));
    const helped = over(next) < by;
    made = next;
    if (!helped) break;
  }
  if (over(made) <= 0) return made;
  const tail = made.layout.tailChars;
  const cut = build(undefined, tail, room);
  return cut.layout.cut === undefined ? build(undefined, tail) : cut;
}

/** The request: the conversation with the lines of what changed where they were first told, and what is known last. */
function laid(rest: ChatMessage[], changes: Held['changes'], known: ChatMessage[], held: string): ChatMessage[] {
  const out: ChatMessage[] = [];
  let told = 0;
  for (let i = 0; i <= rest.length; i++) {
    while (told < changes.length && changes[told]!.after === i) out.push(changes[told++]!.message);
    if (i < rest.length) out.push(rest[i]!);
  }
  return known.length === 0 ? out : [...out, { role: 'user', content: textOf(known), place: 'known', held }];
}
