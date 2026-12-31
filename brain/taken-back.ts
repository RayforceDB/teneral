import type { JournalEvent } from './journal';
import { quietReply } from './quiet';
import { sent } from './wait-receipts';

/**
 * What the agent told somebody as so, as done or as enough, and had to take back. Within one day Morsel set a timer for a page
 * it had seen it could not reach, handed on a tool without the instructions its makers give for it, and sent its owner to
 * switches that were not there (31 Dec 2026). Each time the owner found it by asking once more, each left a lesson of that one
 * case or none, and nothing counted that they were one thing. Found by the request that forms the memory of a stretch
 * (brain/sleep.ts), which has the whole of it before it, and kept in the note of that memory (`takenBack`): withdrawn with it, and
 * replaced when the stretch is remembered anew. Counted by the measure `takenback` (brain/measures.ts).
 */
/** `by`: whether somebody had to ask before it came out, or the agent said so itself. `event` is its own message that said it, which reached somebody, and `at` when it did. */
export interface TakenBack { by: 'asked' | 'self'; what: string; check: string; event: string; at: string }

/** What the agent told somebody in these events, with the words of each: at its terminal in answer to what stood there, or by a message its service gave a receipt for. */
export function toldIn(events: JournalEvent[]): { e: JournalEvent; text: string }[] {
  const results = new Map(events.flatMap((e) => (e.type === 'tool.result' ? [[`${e.gen} ${e.callId}`, e] as const] : [])));
  const out: { e: JournalEvent; text: string }[] = [];
  let terminal = false;
  for (const e of events) {
    if (e.type === 'stimulus') terminal = e.source === 'terminal';
    else if (e.type === 'assistant' && terminal && !quietReply(e.text)) out.push({ e, text: e.text });
    else if (e.type === 'tool.intent' && sent(e, results.get(`${e.gen} ${e.callId}`))) out.push({ e, text: String((e.args as { content?: unknown } | null)?.content ?? '') });
  }
  return out;
}

const flat = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim();
/** The first of these messages that begins so, or else holds the words; undefined when none does. */
export function saidSo(told: { e: JournalEvent; text: string }[], begins: string): JournalEvent | undefined {
  const wanted = flat(begins);
  if (wanted.length < 4) return undefined;
  return (told.find((t) => flat(t.text).startsWith(wanted)) ?? told.find((t) => flat(t.text).includes(wanted)))?.e;
}
