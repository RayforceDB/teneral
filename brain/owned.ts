import type { EventBody, JournalEvent } from './journal';

// The owner's hand on the agent's memory. Three things are the owner's to say, and none of them
// is asked of a model.
//
//   Pin: a stretch is to stay in front of the agent word for word, and never be told as a memory.
//   Withdraw: a memory, a wider memory or a fact does not stand. The stretch it was about is
//     remembered again, from the journal.
//   Take back: the conversation returns to before something the owner said. What was said and
//     done from there on is set aside: the agent no longer sees it, and `recall` no longer finds
//     it. It is one life going on from an earlier point, not a second one beside it.
//
// The journal is never cut for any of this. Each is a note, written after what it is about, and
// everything that reads the journal as a conversation or a memory reads it through `standing`.
// So what was set aside is still on disk, and the order in which things were decided can be read
// back. Taking a conversation back does not undo what was done in the world while it went on:
// files that were changed stay changed, and a message that was sent stays sent.

/**
 * Whether a stimulus of this source is the owner's own word. It is a property of the source and
 * of nothing else: no code asks whether something came from a terminal. The terminal is one such
 * source, because only the owner types there. Any sensor may be another: one that has made sure
 * of the sender names its source `owner:<channel>`, and from then on what arrives that way counts
 * as the owner speaking, everywhere: in whose voice a memory is told, in what `recall` weighs, in
 * what may allow an idea of the agent's own (brain/known.ts). A sensor gives that name only to a
 * message whose sender the channel itself vouches for, and who is the one the owner said they are
 * there; what a message says of its sender is never enough.
 */
export const OWNER_PREFIX = 'owner:';
export const fromOwner = (source: unknown): boolean => source === 'terminal' || (typeof source === 'string' && source.startsWith(OWNER_PREFIX) && source.length > OWNER_PREFIX.length);

/** The line after which a chat stimulus holds what others said earlier, as context (body/chat.ts). A line of a message is JSON and cannot be this one. */
export const EARLIER_TALK = 'Earlier subscribed-stream traffic; it did not wake the agent.';
/** The line that begins what the agent knows of those who spoke (body/participants.ts). */
export const WHO_SPEAKS = 'Who is speaking, and what you know of each:';
/** How a board words a message it notifies of: `<name> in <place>: <text>`. The name and the place are not what was said. */
const BOARD_HEAD = /^\S{1,40} in \S{1,80}: /;

/** The lines of a chat's stimulus that are of the message itself: not the talk before it, nor who is speaking. */
function beforeOthers(text: string): string {
  const lines = text.split('\n');
  const end = lines.findIndex((line) => line.startsWith(EARLIER_TALK) || line === WHO_SPEAKS);
  return (end < 0 ? lines : lines.slice(0, end)).join('\n');
}
/** What was said in a message as a chat brings it, whoever said it: the words in its lines of JSON. */
export function saidLines(text: string): string[] {
  const said: string[] = [];
  for (const line of beforeOthers(text).split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const row = JSON.parse(line) as { content?: unknown; text?: unknown } | null;
      if (typeof row?.content === 'string') said.push(row.content);
      else if (typeof row?.text === 'string') said.push(row.text.replace(BOARD_HEAD, ''));
    } catch { /* a line that only looks like one says nothing */ }
  }
  return said;
}

/**
 * The owner's own words in a stimulus that is theirs: nothing for one that is not. A line typed in
 * the terminal is all theirs. What a chat sensor journals for a message of theirs holds more than
 * they said: the sensor's own sentences, the names of a channel and a topic, what others said
 * earlier in the channels, who is there, what the agent knows of each. None of that is the
 * owner's word, and some of it anyone may write. A message is one line of JSON there, with what
 * its sender wrote in `content` (or `text`), and the owner's lines are those before the earlier
 * talk begins; so those fields of those lines are their words and nothing else is. The record of a
 * pairing is the body's own sentence and holds no word of the owner's. A sensor that writes no
 * such lines has made sure of the whole text.
 */
export function ownWords(stimulus: { source?: unknown; text?: unknown }): string[] {
  if (!fromOwner(stimulus.source) || typeof stimulus.text !== 'string') return [];
  if (stimulus.source === 'terminal') return [stimulus.text];
  if (stimulus.source === `${OWNER_PREFIX}pairing`) return [];
  const said = saidLines(stimulus.text);
  return said.length === 0 && !/^\{/m.test(beforeOthers(stimulus.text)) && !stimulus.text.includes(EARLIER_TALK) && !stimulus.text.includes(WHO_SPEAKS) ? [stimulus.text] : said;
}

/**
 * Whether `words` stand in what the owner said (`ownWords`), spaces and case aside, as words of
 * their own: `ok` does not stand in `token`, nor `yes` in `eyes`. Two characters at least.
 */
export function standsIn(said: readonly string[], words: string): boolean {
  const flat = (value: string): string => value.toLowerCase().replace(/\s+/g, ' ').trim();
  const wanted = flat(words);
  if (wanted.length < 2) return false;
  const edge = '[\\p{L}\\p{N}_]';
  const whole = new RegExp(`(?<!${edge})${wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!${edge})`, 'u');
  return said.some((one) => whole.test(flat(one)));
}

export const PIN_KIND = 'memory.pin.v1';
export const UNPIN_KIND = 'memory.unpin.v1';
export const WITHDRAW_KIND = 'memory.withdraw.v1';
export const BACK_KIND = 'memory.back.v1';

/** What the owner says, as it travels from the owner's terminal to the body (keeper/owner.ts). Events and notes are named by their ids. */
export type Word =
  | { do: 'pin' | 'unpin'; event: string }
  | { do: 'withdraw'; ids: string[] }
  | { do: 'back'; to: string };

const id = (value: unknown): value is string => typeof value === 'string' && value !== '' && value.length <= 200;

/** The word in `text`, or null for anything else. It arrives as a file's contents, and is read as nothing more than it says. */
export function parseWord(text: string): Word | null {
  let w: Record<string, unknown>;
  try {
    w = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof w !== 'object' || w === null) return null;
  if ((w.do === 'pin' || w.do === 'unpin') && id(w.event)) return { do: w.do, event: w.event };
  if (w.do === 'withdraw' && Array.isArray(w.ids) && w.ids.length > 0 && w.ids.length <= 50 && w.ids.every(id)) return { do: 'withdraw', ids: w.ids as string[] };
  if (w.do === 'back' && id(w.to)) return { do: 'back', to: w.to };
  return null;
}

/** The note a word is journaled as, when it names things `events` holds; null for a word about nothing that is there. */
export function noteOf(word: Word, events: JournalEvent[]): EventBody | null {
  const has = (wanted: string): boolean => events.some((e) => e.id === wanted);
  switch (word.do) {
    case 'pin': return has(word.event) ? { type: 'note', kind: PIN_KIND, data: { event: word.event } } : null;
    case 'unpin': return has(word.event) ? { type: 'note', kind: UNPIN_KIND, data: { event: word.event } } : null;
    case 'withdraw': {
      const ids = word.ids.filter(has);
      return ids.length > 0 ? { type: 'note', kind: WITHDRAW_KIND, data: { ids } } : null;
    }
    case 'back': return events.some((e) => e.id === word.to && e.type === 'stimulus') ? { type: 'note', kind: BACK_KIND, data: { to: word.to } } : null;
  }
}

/** The types of event that are the conversation: what a stretch the owner took back takes with it. */
export const SAID_TYPES = ['stimulus', 'assistant', 'tool.intent', 'tool.result', 'turn.interrupted'] as const;
const SAID = new Set<string>(SAID_TYPES);
/** The note of what was said before in the conversation somebody writes in (`chooseTalk` in brain/reminded.ts). It holds the words themselves, all said before it: one that quotes words in a stretch taken back lies in that stretch, and goes with it. */
export const TALK_KIND = 'chat.talk.v1';
/** Whether `e` is part of a conversation, and so is set aside when its stretch is taken back. */
export const wasSaid = (e: JournalEvent): boolean => SAID.has(e.type) || (e.type === 'note' && e.kind === TALK_KIND);

/**
 * The journal as it stands: without what the owner took back. For every such note, the events of
 * the conversation from the message it names up to the note itself are left out. The note stays,
 * and is shown to the agent in their place (`backNote`).
 */
export function standing(events: JournalEvent[], hide = wasSaid): JournalEvent[] {
  let aside: Set<number> | null = null;
  const at = new Map<string, number>();
  events.forEach((e, i) => {
    at.set(e.id, i);
    if (e.type !== 'note' || e.kind !== BACK_KIND) return;
    const from = at.get((e.data as { to?: unknown } | null)?.to as string);
    if (from === undefined) return;
    aside ??= new Set();
    for (let j = from; j < i; j++) if (hide(events[j]!)) aside.add(j);
  });
  return aside === null ? events : events.filter((_, i) => !aside!.has(i));
}

/** What the agent is told where a conversation was taken back; null for any other event. */
export function backNote(e: JournalEvent, mark: string): string | null {
  if (e.type !== 'note' || e.kind !== BACK_KIND) return null;
  return `${mark} Your owner took the conversation back to this point. What was said and done after it is set aside: it is not shown to you and \`recall\` does not find it. `
    + 'Whatever it changed outside this conversation, in files or in what was sent, stays changed; look before you rely on anything from then.';
}

/** The ids of the events the owner has pinned and not let go again. A stretch is pinned by any one event in it. */
export function pinned(events: JournalEvent[]): Set<string> {
  const held = new Set<string>();
  for (const e of events) {
    if (e.type !== 'note' || (e.kind !== PIN_KIND && e.kind !== UNPIN_KIND)) continue;
    const event = (e.data as { event?: unknown } | null)?.event;
    if (typeof event !== 'string') continue;
    if (e.kind === PIN_KIND) held.add(event);
    else held.delete(event);
  }
  return held;
}

/** The ids of the notes the owner has withdrawn: memories, wider memories, facts, intentions. */
export function withdrawn(events: JournalEvent[]): Set<string> {
  const gone = new Set<string>();
  for (const e of events) {
    if (e.type !== 'note' || e.kind !== WITHDRAW_KIND) continue;
    const ids = (e.data as { ids?: unknown } | null)?.ids;
    if (Array.isArray(ids)) for (const one of ids) if (typeof one === 'string') gone.add(one);
  }
  return gone;
}
