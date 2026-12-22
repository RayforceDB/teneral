import { FACT_KIND, INTENTION_KIND, DONE_KIND, FORGET_KIND, ALLOWED_KIND, WORK_KIND, QUESTION_SENT_KIND } from './known';
import { healthSaid } from './health';
import { LESSON_ACCEPT_KIND, LESSON_AGAIN_KIND, LESSON_CHECK_KIND, LESSON_KIND, lessonsShown } from './lessons';
import type { JournalEvent } from './journal';
import type { ChatMessage } from './provider';
import { REMINDED_KIND } from './reminded';

// What the agent knows stands before the conversation on the chat and Responses wires (`knownFirst`
// in brain/provider.ts), and it changes with every `work`, `done` or fact. A provider reuses a
// request only up to the first thing that changed, so each such call made the whole conversation
// new. Of one individual's requests of 17-22 December 2026, a third began anew that way, and they
// made most of the tokens its provider had not read before.
//
// Yet the agent has seen the change: it made it with a call, and the call and its answer stand in
// the conversation. So what is known is left as it was sent while four things are so: the
// conversation has only grown since, it is the same day (what is due is told by the day),
// whatever changed was changed by calls it shows, and it lacks nothing the body adds of itself: a
// lesson, or word of how the memory stands. Anything else, a memory formed at rest, a cut, a
// shortened output, and it is sent as it stands now. The cache is mostly lost then anyway.

/** Said under what is known on those wires, always, so that it is itself no change. */
export const HELD_LINE = '[memory] What you changed after this was written stands in your calls below, and holds over it.';

/**
 * What each tool sets down about what the agent knows. A note is told only while a tool that writes
 * its kind runs: the body writes some of the same kinds itself, on a timer (a question for the owner
 * about whom it met, body/participants.ts), and may do so in the middle of a long command.
 */
const WRITES: Record<string, readonly string[]> = {
  work: [INTENTION_KIND, WORK_KIND, DONE_KIND], intend: [INTENTION_KIND],
  done: [DONE_KIND, FACT_KIND], allowed: [ALLOWED_KIND, FACT_KIND], know: [FACT_KIND], forget: [FORGET_KIND],
  lesson: [LESSON_KIND, LESSON_ACCEPT_KIND, LESSON_CHECK_KIND, LESSON_AGAIN_KIND, INTENTION_KIND], chat_send: [QUESTION_SENT_KIND],
};

/** Whether every change to what is known among `events` was made by a call of the agent's. */
export function changesTold(events: readonly JournalEvent[]): boolean {
  const running = new Map<string, string>();
  for (const e of events) {
    if (e.type === 'tool.intent') running.set(e.callId, e.name);
    else if (e.type === 'tool.result') running.delete(e.callId);
    else if (e.type === 'note' && e.kind.startsWith('memory.') && e.kind !== REMINDED_KIND && ![...running.values()].some((name) => WRITES[name]?.includes(e.kind))) return false;
  }
  return true;
}

/** Where a request of the agent's own conversation stands in its journal. */
export interface KnownAsOf {
  /** The number the journal's next event will have. */
  at: number;
  /** The day of the journal's last event. */
  day: string;
  /** Whether the conversation tells every change to what is known since the event numbered `from` (`changesTold`). */
  told: (from: number) => boolean;
}

/**
 * What the agent knows, put back before the conversation, after the memories, where it stood before #223.
 * brain/memory.ts puts it last, and Anthropic's cache, told where to break (`toMessagesInput`), then
 * reads all of the conversation before it. OpenAI's does not: on one individual's ChatGPT route the
 * share of requests reusing more than 20k tokens fell from about half to 0 of 34, each reusing 9,472,
 * with the request 94% the same as the one before. So the chat and Responses wires keep the old order.
 */
export function knownFirst(messages: ChatMessage[]): ChatMessage[] {
  return placedFirst(messages, messages.filter((m) => m.place === 'known'));
}

function placedFirst(messages: ChatMessage[], known: ChatMessage[]): ChatMessage[] {
  if (known.length === 0) return messages;
  const rest = messages.filter((m) => m.place !== 'known');
  const lastMemory = rest.findLastIndex((m) => m.place === 'memory');
  const at = lastMemory >= 0 ? lastMemory + 1 : rest.findIndex((m) => m.role !== 'system');
  const where = at < 0 ? rest.length : at;
  return [...rest.slice(0, where), ...known, ...rest.slice(where)];
}

const textOf = (messages: ChatMessage[]): string => messages.map((m) => m.content ?? '').join('\n');

/** Whether what is held shows every lesson shown now, and says of the memory's health what is said now. */
function lacksNothing(held: ChatMessage[], now: ChatMessage[]): boolean {
  const [had, has] = [textOf(held), textOf(now)];
  const shown = new Set(lessonsShown(had));
  return lessonsShown(has).every((mark) => shown.has(mark)) && healthSaid(had) === healthSaid(has);
}

/**
 * `knownFirst` for one provider, which keeps what is known as it was sent for as long as that is
 * right. A request with no `asOf` is no part of the agent's conversation (forming a memory, a
 * glance): it is shown what is known now, and what is held for the conversation is left alone.
 */
export function steadyKnown(): (messages: ChatMessage[], asOf?: KnownAsOf) => ChatMessage[] {
  let held: { known: ChatMessage[]; rest: string[]; at: number; day: string } | null = null;
  return (messages, asOf) => {
    if (asOf === undefined) return knownFirst(messages);
    const now = messages.filter((m) => m.place === 'known');
    // A worker's turn beside the conversation knows nothing, and says nothing of what is held for it.
    if (now.length === 0) return messages;
    const rest = messages.filter((m) => m.place !== 'known').map((m) => JSON.stringify(m));
    const before = held;
    if (before !== null && before.day === asOf.day && before.rest.length <= rest.length && before.rest.every((m, i) => m === rest[i]) && lacksNothing(before.known, now) && asOf.told(before.at)) {
      held = { ...before, rest };
    } else {
      held = { known: now.map((m, i) => (i === now.length - 1 ? { ...m, content: `${m.content ?? ''}\n${HELD_LINE}` } : m)), rest, at: asOf.at, day: asOf.day };
    }
    return placedFirst(messages, held.known);
  };
}
