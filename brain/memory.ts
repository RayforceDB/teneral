import { trackResult, cutResult } from './tool-spans';
import { requestBudget } from './budget';
import { RESULT_END, RESULT_HEAD, RESULT_WHOLE, eventChars } from './episodes';
import type { JournalEvent } from './journal';
import { known, type Known } from './known';
import { backNote, standing } from './owned';
import { asText, stemNote } from './stemnote';
import { answers, counted, reply, showsImages, stimulusText, wireNames } from './wire';
import { type Layout, DEFAULT_TAIL_CHARS, MEMORY_MARK, headOf, logbook, sizeOf, swapped, type Head, type Sizes } from './logbook';
import { DEFAULT_IMAGES, IMAGES_PER_MESSAGE, imageChars, splitMarkers, type Image } from '../body/images';
import type { ChatMessage, WireToolCall } from './provider';
import { clip } from '../body/text';
import { arrivals, replyIsCurrent } from './shown';
import { CUT_MARK } from './quiet';
import { remindedNote } from './reminded';

// How the stem's events read is in brain/stemnote.ts; it is given out from here as well, where it always was.
export { stemNote };

// The journal is permanent and replayed into every request. One thing in it that a provider
// refuses would fail every request from then on, and no rollback can fix that: the fault would be
// in the journal, not the code. So nothing here trusts the journal's shape. Whatever an older or
// buggy generation wrote, buildMessages must give a request a provider accepts.

const INTERRUPTED =
  '[interrupted] The process stopped while this tool was running. It may have partly run. Check the current state before repeating it.';
const NOT_STARTED = '[not started] The process stopped before this tool ran. It is safe to call it again.';

/** How a `turn.interrupted` event reads to the agent, where it happened. Nothing is owed for it: see `owes`. */
const STOPPED =
  '[interrupted] Your owner interrupted your turn here. The request to the model was cancelled and any tool that was running was stopped. ' +
  'Do not take that work up again unless your owner asks; when you next reply, say in a line where it stopped.';

/** A tool name in the characters every provider accepts. */
function wireName(name: unknown): string {
  const clean = typeof name === 'string' ? name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) : '';
  return clean === '' ? 'unknown' : clean;
}

/** The same value with every string in it, keys included, made well-formed. JSON would otherwise carry a lone surrogate through as an escape. */
function sound(value: unknown): unknown {
  if (typeof value === 'string') return value.toWellFormed();
  if (Array.isArray(value)) return value.map(sound);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key.toWellFormed(), sound(inner)]));
}

/** Arguments are always the JSON of an object; anything else the model gave is kept inside one, as text. */
function wireArgs(args: unknown): string {
  if (args === undefined) return '{}';
  if (typeof args === 'object' && args !== null && !Array.isArray(args)) return JSON.stringify(sound(args));
  return JSON.stringify({ _raw: asText(args).toWellFormed() });
}

/** What a message counts for against the budget. An image counts a fixed amount, whatever its bytes: see IMAGE_CHARS. */
const size = sizeOf;

/** How images get into a request. Without one, a marker is text like any other and no file is read. */
export interface Sight {
  /** The image a marker's path names, or, as text, why it cannot be shown (body/images.ts). */
  load: (path: string) => Image | string;
  /** Images in one request at most. Default: DEFAULT_IMAGES. */
  max?: number;
  /** Set once the provider refused a request because of its images: every image becomes a note. */
  refused?: boolean;
  /** Content names this model/route has already refused, including notes from earlier turns. */
  refusedImages?: ReadonlySet<string>;
}

/** A place in the conversation where an image belongs: the message, and the path its marker named (null: one marker too many). */
interface Slot { message: ChatMessage; path: string | null }

/**
 * Takes the marker lines off the end of `message` and records a slot for each. Called only for
 * what may show images: a stimulus whose source is `terminal`, which is the owner, and the result
 * of a `look` call that ran. A marker anywhere else is never looked for, so nobody else's text can
 * make a file be read and sent to the provider.
 */
function takeMarkers(message: ChatMessage, slots: Slot[]): void {
  const { text, paths } = splitMarkers(message.content ?? '');
  if (paths.length === 0) return;
  message.content = text;
  paths.forEach((path, i) => slots.push({ message, path: i < IMAGES_PER_MESSAGE ? path : null }));
}

/**
 * Puts an image, or a line saying why there is none, in every slot.
 *
 * At most `max` images go in a request, the newest ones. Which ones those are must not change with
 * every request, or the start of the request would, and with it what a provider can reuse (see
 * `fit`). So slots are counted from the start of the whole journal, not of what is sent, and the
 * number of older ones turned into a line moves in steps of half of `max`: it is the smallest
 * multiple of the step that leaves at most `max`. With the default of 4, images 1 and 2 become
 * lines when the 5th arrives, 3 and 4 when the 7th does: between those moments nothing already
 * sent changes. A file that cannot be shown still fills its slot, so its going missing moves nothing.
 */
function fillSlots(slots: Slot[], sight: Sight, before = 0): void {
  const max = Math.max(0, Math.floor(sight.max ?? DEFAULT_IMAGES));
  const step = Math.max(1, Math.floor(max / 2));
  // `before` slots lie in the part of the journal that is not at hand: they count, and are older than every one here.
  const all = before + slots.length;
  const earlier = all > max ? Math.ceil((all - max) / step) * step : 0;
  slots.forEach(({ message, path }, at) => {
    const i = before + at;
    const name = path?.split('/').at(-1) ?? '';
    const image = path === null ? `[image not available: more than ${IMAGES_PER_MESSAGE} images in one message]`
      : sight.refused || sight.refusedImages?.has(name) ? `[image not shown: the model or the route in use does not take images: ${name}]`
      : i < earlier ? `[an image shown earlier: ${name}]`
      : sight.load(path);
    if (typeof image !== 'string') (message.images ??= []).push(image);
    else {
      const line = image.startsWith('[') ? image : `[image not available: ${image}]`;
      message.content = message.content ? `${message.content}\n${line}` : line;
    }
  });
  // No provider takes an empty text part; a message that is only images has no text at all. A tool's result is always text, if empty.
  for (const { message } of slots) if (message.content === '' && message.role === 'user') message.content = null;
}

  /** Characters the state of the work in hand may take at the end of a request. */

const TOO_LARGE =
  '[context] The last exchange was too large to show and was dropped. Look at the current state before going on.';
/** The least room in which a part of the conversation that is left out is told of, and what is kept for telling it. */
const GAP_ROOM = 8_000;
const GAP_CHARS = 400;
/** Stands where a part of the conversation that has no memory yet was left out to make the request fit. */
const GAP = (from: string, to: string): string =>
  `[context] A part of your conversation is not shown here: it did not fit, and it is not told by the memories above either. It runs from event ${from} up to event ${to}. `
  + '`open` with an id shows what happened there, and `recall` finds it. What follows is shown as it happened.';
const NOTHING = '[context] There is nothing in your journal to show yet.';
/** Stands between the newest stimulus and the latest steps taken for it, when the first ones did not fit. See `latestSteps`. */
const EARLIER_STEPS = (steps: number): string =>
  `[context] You have taken more steps on this than fit here: the first ${steps} are not shown. What follows are your latest steps, as they happened. The earlier ones are in your journal; do not take them again to find out what they gave.`;

/** Below this much room, a message is not worth cutting to fit. */
const CLIP_MIN = 200;
/** Room kept for the note `clip` puts where it cut. */
const CLIP_NOTE = 64;

/** The front is cut in steps of this share of the room. See `fit`. */
const STEP = 0.2;

/**
 * Drop from the front until the rest fits and starts with a user message: a tool result without
 * its call, or a reply with nothing before it, is refused by providers. If that leaves nothing,
 * say so in one user message rather than send an empty conversation.
 *
 * The cut moves in steps. Dropping only as much as each request needs would start every request
 * at a different message, and a provider can reuse its work on an earlier request (a prompt cache)
 * only while the start is the same. So the amount dropped, measured from the start of the whole
 * conversation, is always a multiple of one step: the cut stays where it is while the journal
 * grows by up to a step, then jumps.
 *
 * With `asked`, the last message is a question put after everything in the journal (`View.ask`):
 * it is no part of the conversation, and is kept whole whatever is cut. What it asks about is the
 * conversation before it, so the newest thing said there is what is kept from the cut, not the
 * question: a question left standing alone would be answered about nothing.
 *
 * `from` is where what is returned begins among `messages`, as far as it is shown without a gap
 * to its end, or null when nothing of them is shown; `cut` whether anything that could have been
 * sent was left out to make it fit.
 */
function fit(messages: ChatMessage[], budgetChars: number, asked = false): { messages: ChatMessage[]; from: number | null; cut: boolean } {
  if (messages.length === 0) return { messages: [{ role: 'user', content: NOTHING }], from: null, cut: false };
  const question = asked ? [messages.at(-1)!] : [];
  if (asked) messages = messages.slice(0, -1);
  const closing = question.reduce((sum, m) => sum + size(m), 0);
  if (messages.length === 0) return { messages: question, from: null, cut: false };
  // The newest thing said to the agent is what the request is for. When it alone is too large for
  // what is left beside the exchange after it, its middle goes, not all of it.
  const newest = messages.findLastIndex((m) => m.role === 'user');
  if (newest !== -1) {
    const room = budgetChars - closing - messages.slice(newest + 1).reduce((sum, m) => sum + size(m), 0);
    const m = messages[newest]!;
    // Only its text can be cut; its images count in full.
    const text = room - (m.images ?? []).reduce((sum, image) => sum + imageChars(image), 0);
    if (size(m) > room && text >= CLIP_MIN) messages[newest] = { ...m, content: clip(m.content ?? '', text - CLIP_NOTE) };
  }
  // What stands before the first user message can never be sent, so it is not counted as something to make room for.
  let start = Math.max(0, messages.findIndex((m) => m.role === 'user'));
  const begins = start;
  const total = closing + messages.slice(start).reduce((sum, m) => sum + size(m), 0);
  const step = Math.max(1, Math.floor(budgetChars * STEP));
  const toDrop = total > budgetChars ? Math.ceil((total - budgetChars) / step) * step : 0;
  let dropped = 0;
  const drop = (): void => {
    dropped += size(messages[start]!);
    start += 1;
  };
  // A whole step may reach past the newest stimulus when that one is most of the request; the cut stops at it.
  while (start < messages.length && dropped < toDrop && start !== newest) drop();
  while (start < messages.length && messages[start]!.role !== 'user') drop();
  if (start < messages.length && total - dropped <= budgetChars) return { messages: [...messages.slice(start), ...question], from: start, cut: start > begins };
  if (newest === -1) return { messages: [{ role: 'user', content: TOO_LARGE }, ...question], from: null, cut: true };
  const latest = latestSteps(messages[newest]!, messages.slice(newest + 1), budgetChars - closing);
  // The thing said stands first, but steps after it are missing: what is shown without a gap begins at the first step kept.
  return { messages: [...latest.messages, ...question], from: latest.from === null ? null : newest + 1 + latest.from, cut: true };
}

/** Whether a reply ended its turn: it called nothing, or sent what it had to say with `then: end`. */
const ended = (e: JournalEvent): boolean => {
  if (e.type !== 'assistant') return false;
  const { calls } = reply(e);
  return calls.length === 0 || calls.some((c) => (c as { args?: { then?: unknown } | null }).args?.then === 'end');
};

/** The place of what the turn being lived began with: the first thing said since a turn last ended, or the newest thing said where all are over. -1 when nothing was said. */
function turnBegan(events: JournalEvent[]): number {
  const over = events.findLastIndex(ended);
  const first = events.findIndex((e, i) => i > over && e.type === 'stimulus');
  return first === -1 ? events.findLastIndex((e) => e.type === 'stimulus') : first;
}

/**
 * Where `messages` begin once their front is cut to fit `room`: at something said, and never past `newest`, the message the
 * turn being lived began with. A note of the stem's, a reminder or an arrival after it is no beginning: the request being
 * worked on would be left out. Null where that cannot be.
 */
function cutFor(messages: ChatMessage[], room: number, newest: number): number | null {
  let left = messages.reduce((sum, m) => sum + size(m), 0);
  for (let i = 0; i <= newest; i++) {
    if (left <= room && messages[i]!.role === 'user') return i;
    left -= size(messages[i]!);
  }
  return null;
}

/** The message an earlier request began its conversation with; null when it is not at hand. */
function cutFound(origin: number[], before: number, { place, nth }: NonNullable<Layout['cut']>): number | null {
  const at = origin.indexOf(place - before);
  return at === -1 || origin[at + nth] !== place - before ? null : at + nth;
}

/**
 * What is sent when the steps taken since the newest stimulus are by themselves more than the
 * room: the stimulus, a line that says how many of the first steps are not shown, and the latest
 * steps, as many as fit. Never the note alone while a step fits: an agent that is not shown its
 * own last step takes it again, the journal grows by it, and the next request is the same one.
 * A step is a reply with the results of its calls, and is kept or dropped whole. The steps leave
 * from the first in whole steps of the room, as the front of a request does in `fit`.
 */
function latestSteps(asked: ChatMessage, after: ChatMessage[], budgetChars: number): { messages: ChatMessage[]; from: number | null } {
  // The stimulus may be large too: it gets half the room at most, and the steps the rest.
  const half = Math.floor(budgetChars / 2);
  const images = (asked.images ?? []).reduce((sum, image) => sum + imageChars(image), 0);
  const said = size(asked) > half && half - images >= CLIP_MIN ? { ...asked, content: clip(asked.content ?? '', half - images - CLIP_NOTE) } : asked;
  // Not even the last step fits: what was asked is still said, where there is room for it.
  const tooLarge = { messages: [...(size(said) + TOO_LARGE.length <= budgetChars ? [said] : []), { role: 'user', content: TOO_LARGE }] as ChatMessage[], from: null };
  const room = budgetChars - size(said) - EARLIER_STEPS(0).length - 8;
  const whole = after.reduce((sum, m) => sum + size(m), 0);
  if (room <= 0 || after.length === 0) return tooLarge;
  const step = Math.max(1, Math.floor(budgetChars * STEP));
  const toDrop = Math.ceil(Math.max(1, whole - room) / step) * step;
  let at = 0;
  let gone = 0;
  let steps = 0;
  while (at < after.length && (gone < toDrop || after[at]!.role !== 'assistant')) {
    if (after[at]!.role === 'assistant') steps += 1;
    gone += size(after[at]!);
    at += 1;
  }
  if (at >= after.length || whole - gone > room) return tooLarge;
  return { messages: [said, { role: 'user', content: EARLIER_STEPS(steps) }, ...after.slice(at)], from: at };
}

/**
 * Stands over a message that reached the agent in the middle of its work: while it was writing a
 * reply, or while a tool ran. It is shown after the steps that were taken without it (`arrivals`
 * in brain/shown.ts), and this says that nothing above was an answer to it. What to do with it is
 * in brain/prompt.md.
 */
export const ARRIVED = '[arrived while you were working]';

/**
 * A stimulus journaled while the model was replying lies before that reply in the journal, and the
 * loop then asks again. Where the request boundaries say so, it is shown after that reply (see
 * ARRIVED). This is for what they do not cover, a journal from before them:
 * the list would end with the agent's own finished reply, and this says why it is asked.
 */
const LATE =
  '[context] Something arrived while you were writing your last reply; it is shown above, before that reply. Respond to it now.';
const CONTINUE =
  '[context] Your previous reply was cut off by the provider\'s output limit. Continue exactly where it stopped; do not repeat the fragment or call tools from an unfinished call.';

const isPlainReply = (m: ChatMessage | undefined): m is ChatMessage => m?.role === 'assistant' && m.tool_calls === undefined;

export { counted, wireNames } from './wire';

/** How a request is laid out, beyond its budget: how much is shown as it happened (brain/logbook.ts), and a closing question. */
export interface View extends Sizes {
  /**
   * Characters of the newest conversation in which a tool's output is shown whole; an older output
   * is shown by its beginning and its end (see `shortenResults`). Default: DEFAULT_RESULTS_CHARS.
   */
  resultsChars?: number;
  /**
   * Said to the agent after everything in the journal. It is how the agent is asked something
   * that is no part of its conversation and is not journaled as one, such as to form a memory
   * (brain/sleep.ts).
   */
  ask?: string;
  /**
   * Told where the part of the request shown as it happened begins, as far as it runs without a
   * gap to its end: the place, in the whole conversation as it stands, of the event its first
   * message was made from, or null when nothing is shown so (it did not fit at all); and whether
   * anything was left out to make it fit.
   * Whoever asks about a stretch learns by it whether the stretch is in front of the model from
   * its first event, before anything is made of the answer.
   */
  shownFrom?: (place: number | null, cut: boolean) => void;
  /**
   * Where the request does not fit in this many characters, the front of the conversation is cut until it does,
   * which leaves the rest of the budget for the requests that go on from it. Not where the thing just said and
   * what followed it take more by themselves: then nothing is cut for it, and `cut` of the layout is absent.
   */
  cutTo?: number;
  /** Told how the request was laid out, to lay out the next one the same way (`layout`, brain/steady.ts). */
  laidOut?: (layout: Layout) => void;
}

/** Characters of the newest conversation in which a tool's output is shown whole. About 12 thousand tokens. */
export const DEFAULT_RESULTS_CHARS = 40_000;

/**
 * How far the line between whole and shortened outputs moves at once, in shares of `fullChars`.
 * Every move rewrites what was already sent from that output on, and a provider then reads it all
 * anew; whole outputs left a little longer are read from its cache for a twentieth of the price.
 * The line is rounded down, so the newest `fullChars` stay whole and what lies behind them is
 * shortened a step at a time. Rebuilding an individual's requests of 2026-12-08 17:00-18:00 from
 * its journal (125 requests, memories swapped in steps of 0.5): steps of 0.2 (with 0.2 for the
 * memories) let 75.9% of what was sent be cached, steps of 1 80.1%, of 2 83.1% at 7% fewer
 * characters a request, of 4 84.9% at the same cost as 2 with larger requests.
 */
const RESULTS_STEP = 2;

/**
 * Shows the older outputs of tools by their beginning and their end.
 *
 * What tools print is close to half of everything in a journal, and most of it matters only while
 * the agent is acting on it: the file it read, the log it searched. Shown whole for as long as the
 * conversation around it, it pushes the agent's own steps and what it was told out of the request
 * long before they would otherwise leave. So an output is whole while it is among the newest
 * `fullChars` characters of the conversation, and after that keeps its first and last lines, with a
 * line between saying how much is not shown and how to see it: the call is still there to be run
 * again, and the journal holds the output under the id the line gives. Nothing the agent said or
 * was told is touched.
 *
 * Which outputs are old moves in steps, as the front of a request does in `fit` and for the same
 * reason: measured from the start of the journal, the amount that counts as old is a multiple of
 * one step, so between two steps nothing that was already sent changes. It is measured in what
 * the events themselves count for (`eventChars`), which is a sum over the journal that does not
 * depend on how a request is laid out: `places[i]` is that sum up to and including the event
 * `messages[i]` holds, and `total` the sum over all of it.
 */
function shortenResults(messages: ChatMessage[], ids: Map<ChatMessage, string>, fullChars: number, places: number[], total: number, held: boolean): void {
  if (total <= fullChars) return;
  // A request that is held moves the line only when it is laid out anew, and then all the way: there is nothing to save by a step.
  const step = held ? 1 : Math.max(1, Math.floor(fullChars * RESULTS_STEP));
  // Rounded down: the newest `fullChars` are always whole, and the line follows behind them a step at a time.
  const old = Math.floor((total - fullChars) / step) * step;
  for (const [i, m] of messages.entries()) {
    if (places[i]! > old) return;
    const text = m.content ?? '';
    if (m.role !== 'tool' || m.images !== undefined || text.length <= RESULT_WHOLE) continue;
    // A cut never falls inside a surrogate pair.
    let head = RESULT_HEAD, tail = text.length - RESULT_END;
    if (text.charCodeAt(head - 1) >= 0xd800 && text.charCodeAt(head - 1) <= 0xdbff) head -= 1;
    if (text.charCodeAt(tail) >= 0xdc00 && text.charCodeAt(tail) <= 0xdfff) tail += 1;
    const id = ids.get(m);
    cutResult(m, head, tail);
    m.content = `${text.slice(0, head)}\n[${tail - head} characters of this output are not shown here: it is from an earlier step. `
      + `${id === undefined ? '' : `\`open\` with id ${id} shows it as it was; `}run the call again if you need what it gives now.]\n${text.slice(tail)}`;
  }
}

/**
 * The request for this journal: the system prompt, then the conversation, cut from the front to
 * `budgetChars` (which the system prompt counts against). With `sight`, the images the owner sent
 * and the ones `look` returned go with their messages; see `takeMarkers` and `fillSlots`.
 */
export function buildMessages(journaled: JournalEvent[], system: string, budgetChars: number, sight?: Sight, view: View = {}): ChatMessage[] {
  requestBudget(budgetChars);
  return assemble(frameOf(journaled), system, budgetChars, sight, view);
}

/**
 * What a request is assembled from. `events` is the conversation as it stands, or only its last
 * part: then everything the assembly needs to know of what lies before is given beside it, so
 * that the same request comes out as from the whole journal. A whole journal gives `frameOf`;
 * where the journal is not held, the frame is asked of the tables made from it (brain/past.ts).
 */
export interface Frame {
  events: JournalEvent[];
  /** The place of `events[0]` in the whole conversation as it stands. */
  first: number;
  /** Of the events before `events[0]`: what they count for (`eventChars`), how many calls their replies made, and how many images they hold a place for. */
  before: { chars: number; calls: number; slots: number };
  /** Whether a call before `events[0]` went out under this id, so that it cannot be used again. */
  usedBefore: (id: string) => boolean;
  head: Head;
}

/** `head` with the memories and the lines an earlier request had: only what is known is of now. */
function laidAs(head: Head, { chars: _chars, tailChars: _tail, cut: _cut, ...was }: Layout): Head {
  return { ...head, ...was };
}

/** The frame of a journal that is held whole. */
export function frameOf(journaled: JournalEvent[], of: Known = known(journaled)): Frame {
  // Without what the owner took back (brain/owned.ts): that is in the journal and in no request.
  const events = standing(journaled);
  return { events, first: 0, before: { chars: 0, calls: 0, slots: 0 }, usedBefore: () => false, head: headOf(events, of) };
}

/** Episodes kept at hand before the first one a request may show as it happened: what arrived late in them is shown in the next, and a reply may be shown as one with the reply before it. */
export const OVERLAP_EPISODES = 3;

/**
 * The frame of the last part of a journal, made from the frame of the whole: the same request
 * comes out of both. It is what the tables of the database have to give (brain/past.ts), written
 * here once from the journal itself, so that the two can be held against each other.
 *
 * `room` is what the request may take beside its system prompt, `chosen` how it is laid out and
 * `sees` whether images are looked for: together they decide where the part shown as it happened
 * can begin at the earliest (`swapped` in brain/logbook.ts). The part at hand begins a few
 * remembered episodes before that. A journal with a pinned stretch, or one too short to swap
 * anything, is given back whole.
 */
export function narrow(whole: Frame, room: number, chosen: Sizes = {}, sees = false): Frame {
  if (chosen.layout !== undefined) whole = { ...whole, head: laidAs(whole.head, chosen.layout) };
  const count = swapped(whole.head, room, chosen);
  if (count === 0 || whole.head.pinned.size > 0 || whole.first !== 0) return whole;
  const from = whole.head.kept[Math.max(0, count - 1 - OVERLAP_EPISODES)]!.from;
  if (from <= 0) return whole;
  const events = whole.events;
  const { chars, calls, slots } = counted(events, [{ from: 0, to: from }])[0]!;
  const used = new Set<string>();
  const name = wireNames();
  for (let i = 0; i < from; i++) {
    const e = events[i]!;
    if (e.type === 'assistant') for (const call of reply(e).calls) used.add(name((typeof call === 'object' && call !== null ? call as { id?: unknown } : {}).id));
  }
  return { ...whole, events: events.slice(from), first: from, before: { chars, calls, slots: sees ? slots : 0 }, usedBefore: (id) => used.has(id) };
}

/** The request for a frame: see `buildMessages`. */
export function assemble(frame: Frame, system: string, budgetChars: number, sight?: Sight, view: View = {}): ChatMessage[] {
  requestBudget(budgetChars);
  if (view.layout !== undefined) frame = { ...frame, head: laidAs(frame.head, view.layout) };
  const { ask } = view;
  const { events } = frame;
  const last = events.at(-1);
  const continuation = last?.type === 'assistant' && reply(last).text.includes(CUT_MARK);
  const out: ChatMessage[] = [];
  // For each message, the position in `events` of the event it was made from: what brain/logbook.ts cuts by.
  const origin: number[] = [];
  const slots: Slot[] = [];
  // For the result of a tool's call, the id of the journal event that holds its output.
  const resultIds = new Map<ChatMessage, string>();
  // And where that event lies in `events`: an output is old by its own place, not by its call's.
  const resultAt = new Map<ChatMessage, number>();
  // Ids on the wire: the journaled one where it will do, otherwise one made from the call's position.
  // Positions count from the start of the journal, so cutting the front does not rename anything.
  const wireId = wireNames(frame.before.calls, frame.usedBefore);

  const { after, during } = arrivals(events, e => e.type === 'stimulus' || stemNote(e) !== null);
  const show = (e: JournalEvent & { type: 'stimulus' }, i: number, at: number): void => {
    const text = stimulusText(e.source, e.text);
    const message: ChatMessage = { role: 'user', content: during.has(i) ? `${ARRIVED}\n${text}` : text };
    if (sight && showsImages(e.source)) takeMarkers(message, slots);
    out.push(message);
    origin.push(at);
  };
  // What a reply was written without, in the order it arrived: shown once that reply and its results are.
  let held: number[] = [];
  for (let i = 0; i <= events.length; i++) {
    if (held.length > 0 && (i === events.length || after.get(held[0]!)! < i)) {
      for (const s of held) {
        const late = events[s]!;
        if (late.type === 'stimulus') show(late, s, after.get(s)!);
        else {
          out.push({ role: 'user', content: `${ARRIVED}\n${stemNote(late)}` });
          origin.push(after.get(s)!);
        }
      }
      held = [];
    }
    if (i === events.length) break;
    const e = events[i]!;
    if (e.type === 'stimulus') {
      if (after.has(i)) held.push(i);
      else show(e, i, i);
    } else if (e.type === 'assistant') {
      const { text, calls } = reply(e);
      const said = text.trim() === '' ? null : text;
      // Providers refuse or misread two assistant messages in a row (see LATE for how they arise):
      // a finished reply followed by another reply, of either kind, is shown as one message.
      const merged = isPlainReply(out.at(-1));
      const before = merged ? out.pop()!.content : null;
      // A reply shown as one with the reply before it belongs where that one did.
      const at = merged ? origin.pop()! : i;
      const content = before !== null && said !== null ? `${before}\n\n${said}` : before ?? said;
      if (calls.length === 0) {
        // A reply that says nothing is not sent; no provider takes an empty message.
        if (content !== null) {
          out.push({ role: 'assistant', content });
          origin.push(at);
        }
        continue;
      }
      const { results, started } = answers(events, i);
      const wire: WireToolCall[] = [];
      if (continuation && i === events.length - 1) {
        // A truncated call cannot be executed. Omit it entirely: neither protocol can replay
        // it without a fabricated result. The visible fragment is enough to continue.
        if (content !== null) {
          out.push({ role: 'assistant', content });
          origin.push(at);
        }
        continue;
      }
      if (text.includes(CUT_MARK) && results.size === 0 && started.size === 0) {
        // The same half call further back: the reply was cut inside it and nothing of it ever ran. Shown as a
        // call, it would stand with made-up arguments and a line saying it is safe to call again. Only the words
        // are shown. Each still takes its number, so that the calls after it go out under the names they always had.
        for (const call of calls) wireId((typeof call === 'object' && call !== null ? call as { id?: unknown } : {}).id);
        if (content !== null) {
          out.push({ role: 'assistant', content });
          origin.push(at);
        }
        continue;
      }
      const answered: ChatMessage[] = [];
      for (const call of calls) {
        const c = (typeof call === 'object' && call !== null ? call : {}) as { id?: unknown; name?: unknown; args?: unknown };
        const id = wireId(c.id);
        wire.push({ id, type: 'function', function: { name: wireName(c.name), arguments: wireArgs(c.args) } });
        const result = results.get(c.id)?.shift();
        const began = (started.get(c.id) ?? 0) > 0;
        started.set(c.id, (started.get(c.id) ?? 0) - 1);
        const answer: ChatMessage = { role: 'tool', tool_call_id: id, content: result?.output ?? (began ? INTERRUPTED : NOT_STARTED) };
        // What `look` kept for the agent to see (body/tools.ts). The same line in any other tool's output is only text.
        if (sight && c.name === 'look' && result?.ok) takeMarkers(answer, slots);
        if (result !== undefined) { resultIds.set(answer, result.id); resultAt.set(answer, result.at); }
        answered.push(answer);
      }
      // Results are placed here, right after their call, whatever was journaled in between.
      out.push({ role: 'assistant', content, tool_calls: wire }, ...answered);
      // All of it belongs where the call was made, the words of a reply before it too: were they placed apart, a memory
      // ending between them would take the call and leave its results, which no provider accepts.
      origin.push(i, ...answered.map(() => i));
    } else if (e.type === 'turn.interrupted') {
      out.push({ role: 'user', content: STOPPED });
      origin.push(i);
    } else {
      const note = stemNote(e) ?? backNote(e, MEMORY_MARK) ?? remindedNote(e);
      if (after.has(i)) held.push(i);
      else if (note !== null) {
        // A note of the stem's that follows a tool, as every answer to `mutate` does, is no interruption of the work: only one a reply was written without is moved and marked.
        out.push({ role: 'user', content: note });
        origin.push(i);
      }
    }
  }
  // A request that ends with a finished reply asks for nothing. See LATE for when that happens.
  if (ask !== undefined) {
    out.push({ role: 'user', content: ask });
    origin.push(events.length);
  } else if (continuation || isPlainReply(out.at(-1))) {
    out.push({ role: 'user', content: continuation ? CONTINUE : LATE });
    origin.push(events.length);
  }
  if (sight) fillSlots(slots, sight, frame.before.slots);
  // A lone surrogate, cut out of a pair by some older generation, is not text a provider has to accept.
  for (const m of out) m.content = m.content?.toWellFormed() ?? null;
  for (const [message, index] of resultAt) {
    const source = events[index];
    if (source?.type === "tool.result" && typeof source.output === "string" && source.output === message.content) trackResult(message, source.id);
  }
  // Before anything is measured for the cut: an older output counts for what is shown of it.
  // What lies before each event, in what events count for by themselves: `sums[i]` up to and including `events[i]`.
  const sums: number[] = [];
  let sum = frame.before.chars;
  for (const e of events) sums.push(sum += eventChars(e));
  // Laid out as an earlier request, an output that was whole there is whole here, however much came since.
  const chars = view.layout?.chars ?? sum;
  shortenResults(out, resultIds, Math.max(0, view.resultsChars ?? DEFAULT_RESULTS_CHARS), out.map((m, i) => sums[Math.min(resultAt.get(m) ?? origin[i]!, events.length - 1)] ?? 0), chars, view.layout !== undefined || view.laidOut !== undefined);
  const prompt = system.toWellFormed();
  const room = budgetChars - prompt.length;
  // What was remembered and no longer fits as it happened is shown as memories; the rest is cut to fit as before.
  // The logbook reads places in the whole conversation; here they were counted from the first event at hand.
  const { head, knowing, seam, start } = logbook(frame.head, out, origin.map((at) => at + frame.first), room, view);
  const taken = [...head, ...knowing].reduce((sum, m) => sum + size(m), 0);
  const fitInto = (chars: number): ReturnType<typeof fit> => fit(seam === null ? [...out] : [seam, ...out.slice(start)], chars, ask !== undefined);
  // Cut where an earlier request was, or to leave room to go on from; as before where neither is asked or possible.
  const shownAll = seam === null ? out : [seam, ...out.slice(start)];
  const inShown = (i: number): number => (seam === null ? i : i - start + 1);
  const cutIndex = view.layout !== undefined ? (view.layout.cut === undefined ? null : cutFound(origin, frame.first, view.layout.cut))
    : view.cutTo === undefined || prompt.length + taken + shownAll.reduce((sum, m) => sum + size(m), 0) <= view.cutTo ? null : cutFor(shownAll, view.cutTo - prompt.length - taken - GAP_CHARS, inShown(origin.indexOf(turnBegan(events))));
  // Of what an earlier request gives, the place is among `out`; of a new cut, among what would be shown.
  const cutFrom = cutIndex === null ? null : view.layout === undefined || seam === null ? cutIndex : inShown(cutIndex);
  const kept = cutFrom === null || cutFrom < 1 ? null : shownAll.slice(cutFrom);
  const cut = kept !== null && kept.length > 0 && kept.reduce((sum, m) => sum + size(m), 0) <= room - taken - GAP_CHARS ? { messages: kept, from: cutFrom, cut: true } : null;
  let fitted = cut ?? fitInto(room - taken);
  // Where something is left out it is told, in room kept for that: the cut is then measured from the smaller room every time, and stays
  // where it is as long. Not at the cost of the conversation itself: where the smaller room can show none of it, nothing is told.
  const smaller = cut === null && fitted.cut && room - taken >= GAP_ROOM ? fitInto(room - taken - GAP_CHARS) : null;
  const telling = cut !== null || (smaller !== null && smaller.from !== null);
  if (cut === null && telling) fitted = smaller!;
  // Among `out`: the seam stands for no event, and what follows it is the first that is shown.
  const first = fitted.from === null ? null : seam === null ? fitted.from : start + Math.max(0, fitted.from - 1);
  const at = first === null ? undefined : origin[first];
  if (view.laidOut !== undefined) {
    const { told, kept, whole, pinned, outdated } = frame.head;
    view.laidOut({ told, kept, whole, pinned, outdated, chars, tailChars: view.layout?.tailChars ?? view.tailChars ?? DEFAULT_TAIL_CHARS,
      ...(cut === null ? {} : { cut: { place: at! + frame.first, nth: first! - origin.indexOf(at!) } }) });
  }
  const [left, next] = [events[origin[start] ?? -1], events[at ?? -1]];
  const gap: ChatMessage[] = telling && left !== undefined && next !== undefined && left !== next ? [{ role: 'user', content: GAP(left.id, next.id) }] : [];
  if (view.shownFrom !== undefined) {
    // The question itself is made from no event: a request that shows nothing else shows nothing of the conversation.
    view.shownFrom(at === undefined || at >= events.length ? null : at + frame.first, fitted.cut);
  }
  // What the agent knows goes last, before a question put to it if there is one: everything before it stays as the provider saw it the time before.
  const shown = fitted.messages;
  // Each is marked for what it is, so that a wire whose provider caches otherwise can put it back where that provider keeps it (brain/provider.ts).
  const known = knowing.map((m): ChatMessage => ({ ...m, place: 'known' }));
  const memories = head.map((m): ChatMessage => ({ ...m, place: 'memory' }));
  const tail = ask !== undefined && shown.length > 0 ? [...shown.slice(0, -1), ...known, shown.at(-1)!] : [...shown, ...known];
  return [{ role: 'system', content: prompt }, ...memories, ...gap, ...tail];
}

/**
 * True when the last thing in the conversation is not the agent's own finished reply, nor its owner stopping the turn:
 * asked of a conversation as it stands, or of its last part from something said to the agent
 * on: nothing before that bears on it.
 */
export function owes(events: JournalEvent[]): boolean {
  // Only the last thing that bears on it decides: each such event overrides all before it. So the
  // journal is read from its end to the first one, and whether a reply is current, which goes
  // through the journal itself, is asked once and not of every reply the agent ever gave. Asked of
  // each, this took seconds on a journal a week old, and it is asked every few seconds.
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === 'assistant') return reply(e).calls.length > 0 || !replyIsCurrent(events, e);
    // The owner ended that turn. What was unanswered stays so until something else arrives.
    if (e.type === 'turn.interrupted') return false;
    if (e.type === 'stimulus' || stemNote(e) !== null) return true;
  }
  return false;
}
