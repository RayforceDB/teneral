import { fromOwner, TALK_KIND } from './owned';
import { isDeepStrictEqual } from 'node:util';
import { requestBudget } from './budget';
import { InvalidToolArguments, ToolRefusal } from './tool-refusal';
import { REMINDED_KIND, unasked, type Reminder, OFFERED_KIND, type Offer, newTalk, type chooseTalk } from './reminded';
import { REFUSED_KIND, SENT_KIND, type BudgetDecision } from '../body/adaptive-budget';
import { appendEvent, journalSize, readEvents, readEventsFrom, type JournalEvent } from './journal';
import { frameFrom, requestFrom } from './frame';
import type { ChatMessage } from './provider';
import { type Now, type Steady } from './steady';
import { LINK_NOTES, outdatedStretches } from './links';
import type { Past } from './past';
import { stemNote, type Sight, type View } from './memory';
import { IMAGE_REFUSAL_KIND, imageChars, refusedImages, type ImageRoute } from '../body/images';
import type { Provider, Reply } from './provider';
import type { Usage } from './journal';
import { CUT_CALL_REPLY, EMPTY_REPLY, NO_OP_REPLY, QUIET_REPLY, ROUND_LIMIT_REPLY, SAME_REQUEST_REPLY, quietEnd, quietReply, stoppedAtLimit } from './quiet';
import { sizeOf, type Layout } from './logbook';
import { saysFiltered, saysNoImages, saysTooLong } from './retry';
import { SHOWN_KIND } from './shown';
import type { Tool, ToolContext } from '../body/tools';

/** What keeping the conversation's cache warm between turns cost (brain/provider.ts). */
export const WARM_KIND = 'cache.warm.v1';

interface TurnInputs {
  journal: string;
  gen: string;
  provider: Provider;
  tools: Tool[];
  /** Called every round: the agent may rewrite its soul in the middle of a turn. */
  system: () => string;
  ctx: ToolContext;
  onText?: (text: string) => void;
  /** Incremental provider text; final `onText` is suppressed only for that reply. */
  onDelta?: (delta: string) => void;
  /** Called with a tool's name just before it runs. */
  onTool?: (name: string) => void;
  /** Called when the round limit cuts off the turn. */
  onRoundLimit?: () => void | Promise<void>;
  /** When the agent is next woken by itself, as far as is known: the provider keeps its cache warm until then (brain/provider.ts). */
  nextWake?: () => number | undefined;
  maxRounds?: number;
  /** Told how many bytes each reading of what the journal gained during the turn took: none of them is the journal again from its start. */
  onJournalRead?: (bytes: number) => void;
  /** Who stopped the turn when `signal` aborts, as the results of the calls it cut read. Without it, the owner: only they interrupt the agent's own turns. */
  stoppedBy?: { cut: string; notRun: string };
  /** Characters of the conversation shown as it happened; what is older is shown as memories. Default: brain/logbook.ts. */
  tailChars?: number;
  /**
   * Asked once for each thing said, before the first request that shows it: what of the agent's older memories it
   * brings back (brain/reminded.ts). `inFront` is the request as it would be sent without it.
   * Null when nothing does. Omitted in tests of everything else.
   */
  remind?: (question: string, inFront: string, events: JournalEvent[]) => Reminder | null | Promise<Reminder | null>;
  /** What was said before in the conversation a message came in, when it is not in front of the agent (`chooseTalk` in brain/reminded.ts). */
  talk?: (e: JournalEvent, request: () => string) => ReturnType<typeof chooseTalk>;
  /**
   * A skill the agent keeps that fits what was just said: offered once, by a line that names it and how to read it.
   * The procedure itself is not shown: the agent opens it if it judges that it fits. Null when none fits.
   */
  offer?: (question: string) => Offer | null;
  /**
   * Asked when the provider's safety filter refused a request, `times` in a row: from the second on it leaves one more text
   * out of what is sent. Says whether it is worth asking again (heart/aside.ts). `freed` is told when a request was taken after that.
   */
  aside?: { leaveOut: (shown: JournalEvent[], times: number) => Promise<boolean>; freed: () => void };
  /** Characters the memories of older episodes may take. Default: the one in brain/logbook.ts. */
  logbookChars?: number;
  /** The requests of the agent's own conversation, each going on from the one before across turns (brain/steady.ts). Omitted, every request is laid out anew. */
  steady?: Steady;
  /** How images are loaded and how many go in a request. Without it, no image is ever sent. */
  sight?: Sight;
  /** Provider identity for persistent image refusals. Omit only in isolated tests. */
  imageRoute?: ImageRoute;
  /** Aborts when the owner interrupts this turn (body/main.ts). The turn then ends as 'interrupted'. */
  signal?: AbortSignal;
  /** How long a running tool gets to stop by itself after that, before the turn ends without it. Default: two seconds. */
  abandonMs?: number;
  /** Begin/end external composition for this turn's exact stimulus; absent or undefined means no indicator. */
  onTyping?: (stimulus?: Extract<JournalEvent, { type: 'stimulus' }>) => (active: boolean) => void;
}

export type TurnDeps = TurnInputs & (
  { budget: BudgetDecision; budgetChars?: number } | { budget?: undefined; budgetChars: number }
);

// Compare the raw calls. Only the rejecting validator can declare a field immaterial.
function sameInvalidArgs(first: unknown, second: unknown, error: InvalidToolArguments): boolean {
  const key = error.ignoreOnRetry;
  if (key && first && second && typeof first === 'object' && typeof second === 'object'
    && key in first && key in second && typeof second[key] === 'string' && second[key].trim()) {
    return isDeepStrictEqual({ ...first, [key]: second[key] }, second);
  }
  return isDeepStrictEqual(first, second);
}

const ABANDON_MS = 2000;
/** The two marks brain/memory.ts gives a call that a stopped process left unanswered, as journaled here when it was the owner who stopped the turn. */
const CUT_BY_OWNER =
  '[interrupted] Your owner interrupted this turn while this tool was running. It may have partly run. Check the current state before repeating it.';
const NOT_RUN_FOR_OWNER = '[not started] Your owner interrupted this turn before this tool ran.';
const LEFT = Symbol('left behind');

/**
 * Whether a turn woken by this source may end with the internal quiet reply. A line typed at the
 * owner's terminal always gets words there; a tick, a notification or talk in a chat, where any
 * answer goes out by a tool, often deserves none here.
 */
export function mayStayQuiet(source: string | undefined): boolean {
  return source !== undefined && source !== 'birth' && source !== 'terminal';
}

/** How far back a refresh looks for an event it already holds: what one read can overlap the next by is a line or two. */
const KEPT_IDS = 64;

/**
 * What was journaled since the last request and before the latest thing said, which is where a turn's own view begins:
 * two things said before a turn are both shown by its first request, and both are to be looked by. Where no request
 * left its mark, a reply is taken for one; where there is neither, nothing was ever shown.
 */
function beforeTurn(journal: string, past: Past): JournalEvent[] {
  const from = past.asked();
  if (from === null) return [];
  const through = (past.latest('note', SHOWN_KIND) as { data?: { through?: unknown } } | null)?.data?.through;
  const last = typeof through === 'string' ? through : past.latest('assistant')?.id;
  const place = last === undefined ? 0 : past.placeOf(last);
  if (place === null || place >= from) return [];
  const events = readEventsFrom(journal, place), own = events.findLastIndex((e) => e.type === 'stimulus');
  return events.slice(0, Math.max(0, own));
}

/**
 * One turn's view of the journal: from the latest thing said to the agent on, which is all a turn
 * reads of it, and what is added while the turn runs. The place of that thing is asked of the past
 * and the journal is read from there; it is read whole only when nothing was said yet. `whole`
 * says which. Only the small suffix added during the turn is reparsed.
 */
function turnJournal(journal: string, past: Past, onRead?: (bytes: number) => void): { read: () => JournalEvent[]; refresh: () => void; whole: boolean } {
  let from = past.asked();
  let events = from === null ? readEvents(journal) : readEventsFrom(journal, from);
  // What the place led to is the thing said, or the journal is another than the past knows: then it is read whole.
  if (from !== null && events[0]?.type !== 'stimulus') {
    console.error(`[turn] the place the past gave for the latest thing said (${from}) leads to no thing said: the journal is read whole for this turn`);
    from = null; events = readEvents(journal);
  }
  let offset = journalSize(journal);
  const whole = from === null;
  return {
    whole,
    read: () => events,
    refresh: () => {
      const size = journalSize(journal);
      // A journal only grows. Replacing or truncating it falls back to the full reader.
      if (size < offset) { events = whole ? readEvents(journal) : readEventsFrom(journal, from!); offset = size; return; }
      onRead?.(size - offset);
      // The read goes to the file's end as it is then, which may be past the size just measured: a line the stem
      // appended in between is read now, and would be read again at the next refresh. No event stands twice in a turn's view.
      const have = new Set(events.slice(-KEPT_IDS).map((e) => e.id));
      events = events.concat(readEventsFrom(journal, offset).filter((e) => !have.has(e.id)));
      offset = size;
    },
  };
}

/** Two requests' cost as one: what an empty reply cost is counted with the reply asked for in its place. */
function sumUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (a === undefined || b === undefined) return a ?? b;
  const plus = (x: number | undefined, y: number | undefined): number | undefined => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  const [cached, images] = [plus(a.cached, b.cached), plus(a.images, b.images)];
  return { input: a.input + b.input, output: a.output + b.output, ...(cached === undefined ? {} : { cached }), ...(images === undefined ? {} : { images }) };
}

/** Resolves `ms` after `signal` aborts, for a tool that does not stop when asked. `stop` ends the waiting. */
function leftBehind(signal: AbortSignal, ms: number): { gone: Promise<typeof LEFT>; stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = (): void => {};
  const gone = new Promise<typeof LEFT>((resolve) => {
    onAbort = () => { timer = setTimeout(() => resolve(LEFT), ms); };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  return { gone, stop: () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); } };
}

/** Whether anything that calls for a reply was journaled after the first `shown` events. */
function arrivedSince(events: JournalEvent[], shown: number): boolean {
  return events.slice(shown).some((e: JournalEvent) => e.type === 'stimulus' || stemNote(e) !== null);
}

/**
 * The arguments of a call, with what a model wrote in the wrong shape put right where it can only
 * mean one thing: text that is JSON where the tool takes an object, a list, a number or a yes or
 * no, and a number or a yes or no where it takes text. Models do this now and then, and refusing
 * the call costs a round to be told what was plainly meant. Nothing else is touched: a value that
 * fits is left as it is, and one that cannot be read as what is asked for is left for the tool to refuse.
 * The journal keeps the call as it was made.
 */
export function mended(parameters: unknown, args: unknown): unknown {
  const properties = (parameters as { properties?: Record<string, { type?: unknown }> } | null | undefined)?.properties;
  if (typeof args !== 'object' || args === null || Array.isArray(args) || typeof properties !== 'object' || properties === null) return args;
  const fits = (type: unknown, value: unknown): boolean =>
    type === 'object' ? typeof value === 'object' && value !== null && !Array.isArray(value)
      : type === 'array' ? Array.isArray(value)
      : type === 'number' ? typeof value === 'number' && Number.isFinite(value)
      : type === 'integer' ? Number.isInteger(value)
      : type === 'boolean' ? typeof value === 'boolean' : false;
  let out: Record<string, unknown> | null = null;
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    const type = properties[key]?.type;
    let now = value;
    if (type === 'string' && (typeof value === 'number' || typeof value === 'boolean')) now = String(value);
    else if (typeof value === 'string' && typeof type === 'string' && type !== 'string') {
      try {
        const read: unknown = JSON.parse(value);
        if (fits(type, read)) now = read;
      } catch { /* not JSON: the tool says what it wanted */ }
    }
    if (now !== value) (out ??= { ...(args as Record<string, unknown>) })[key] = now;
  }
  return out ?? args;
}

/**
 * A tool call that cannot do anything: a shell asked to run nothing, `true`, `:` or `exit 0`. A model
 * that has decided to stop but keeps emitting such calls never ends its turn (it did, for hours, on a
 * clock tick, each call costing a full request). Such a call is not run; its result says how a turn ends.
 */
export function noOpCall(call: { name: string; args: unknown }): boolean {
  if (call.name !== 'bash' || typeof call.args !== 'object' || call.args === null) return false;
  const command = (call.args as Record<string, unknown>).command;
  return (command === undefined || typeof command === 'string') && /^\s*(true|:|exit(\s+0)?)?\s*;?\s*$/.test(command ?? '');
}

/** What a call is answered with in the turn after a mutation was requested: said so that the model stops calling and answers. */
export const HANDED_OVER = 'error: not run. Your mutation is already requested, and this body hands over to the stem as soon as this turn ends: no tool runs before that. Answer in words now, with no tool call, or with nothing if there is nothing to say; what needs a tool waits for the generation that follows.';
/** Calls that may stand beside a message that ends the turn: they record or acknowledge, and their result needs no reading. */
const BESIDE_AN_ENDING = new Set(['chat_reply', 'chat_send', 'chat_react', 'work', 'done', 'intend', 'know', 'contact']);

/** How many events after the owner's line are looked through for the end of its turn: past them it is taken for one that is owed words, which costs one request. */
const TURN_SEEN = 500;

/**
 * Whether the owner's latest line in the terminal has had no turn that came to an end: it came just before another wake, or
 * its turn was broken off and is gone on with now, and the view of this turn begins after it. A reply that calls tools is a
 * step and no end, and one written before any request showed the line is no answer to it; a turn the owner stopped is owed
 * nothing. Read in the journal's order, not by the times.
 */
function owedInTerminal(past: Past): boolean {
  const line = past.latest('stimulus', 'terminal');
  if (line === null) return false;
  const since = past.around(line.id, 0, TURN_SEEN)?.events ?? [], ids = new Set<unknown>();
  let shown = false, goesOn = false;
  for (const e of since) {
    ids.add(e.id);
    if (e.type === 'turn.interrupted') return false;
    if (e.type === 'note' && e.kind === SHOWN_KIND) {
      const d = e.data as { through?: unknown; continued?: unknown } | null;
      shown ||= ids.has(d?.through);
      goesOn = d?.continued === true;
    }
    // Stopped by the output limit, and not itself the rest of such a reply: the rest is owed, once (`replyIsCurrent`).
    if (shown && e.type === 'assistant' && e.toolCalls.length === 0 && (goesOn || !stoppedAtLimit(e.text))) return false;
  }
  return true;
}

/**
 * Whether this reply's calls end the turn: a message sent with `then: end`, delivered, or work recorded with it, and nothing
 * beside it but what records it, all of it done. Of 29.9 thousand requests of Morsel's 2.7 thousand were made after a record
 * of work only to hear that there was nothing to add, and of Kocia's 8.2 thousand 0.9 (December 2026). Work that is closed
 * ends no turn, nor does a record beside it: what closing answers asks who is to be told and what follows. Nor does a record where words are owed (`quiet`
 * says no), which only a message can be in place of.
 */
function endsTurn(calls: { id: string; name: string; args: unknown }[], succeeded: Set<string>, quiet: () => boolean): boolean {
  const said = (c: { args: unknown }): { then?: unknown; status?: unknown } => (c.args ?? {}) as { then?: unknown; status?: unknown };
  const closes = calls.some((c) => c.name === 'done' || (c.name === 'work' && said(c).status === 'done'));
  const ends = calls.some((c) => said(c).then === 'end' && (c.name === 'chat_reply' || c.name === 'chat_send' || (quiet() && !closes && c.name === 'work')));
  return ends && calls.every((c) => BESIDE_AN_ENDING.has(c.name) && succeeded.has(c.id));
}

export const NO_OP_RESULT = 'Not run: this call does nothing. A turn ends with a reply that has no tool call in it; on a clock turn with nothing to do, that reply is exactly ' + QUIET_REPLY + '. A second round of calls like this ends the turn for you.';

/**
 * Model, tools, model, ... until a reply with no tool calls. 'mutation' means: exit with 75 now.
 *
 * 'interrupted' means the owner stopped the turn (`signal`). The request to the model is cancelled
 * and its reply, if any was on the way, is lost; a running tool is told to stop. Every call that was
 * journaled still gets a result, and the journal ends with `turn.interrupted`, after which no turn
 * is owed. Two things an interruption does not undo: a reply with no tool calls that had already
 * arrived ends the turn as 'done', and a mutation already requested stays requested.
 */
export async function runTurn(d: TurnDeps): Promise<'done' | 'mutation' | 'interrupted'> {
  // The thing just said, asked of the past where the turn has one: the journal is not read through for it.
  const said = d.signal?.aborted ? undefined : d.ctx.past.latest('stimulus') ?? undefined;
  const stimulus = said?.type === 'stimulus' ? said : undefined;
  const typing = d.onTyping?.(stimulus);
  typing?.(true);
  try {
    return await runTurnInner(d);
  } finally {
    // The external status is best effort and bounded. It is never allowed to hold the reply or crash the body.
    typing?.(false);
  }
}

/** Partition the existing content-only count after fitting, not the journal or the wire encoding. */
function sentChars(messages: readonly ChatMessage[]) {
  let systemChars = 0, toolOutputChars = 0, memoryChars = 0, otherHistoryChars = 0;
  for (const m of messages) {
    const n = m.content?.length ?? 0;
    if (m.role === 'system') systemChars += n;
    else if (m.role === 'tool') toolOutputChars += n;
    else if (m.place === 'memory' || m.place === 'known') memoryChars += n;
    else otherHistoryChars += n;
  }
  const chars = systemChars + toolOutputChars + memoryChars + otherHistoryChars;
  return { chars, systemChars, toolOutputChars, memoryChars, otherHistoryChars };
}

/** What the next request of the conversation is asked with (brain/steady.ts), made of `events`: what was journaled after them it does not show, and the one after it asks about. */
function asked(past: Past, events: JournalEvent[], key: string, most: number): Now {
  const last = events.at(-1);
  const at = ((last === undefined ? undefined : past.places([last.id]).get(last.id)) ?? past.count() - 1) + 1;
  return { key, most, at, day: (last?.ts ?? '').slice(0, 10), since: (from) => past.standingFrom(from, at), known: () => past.known(), outdated: () => outdatedStretches(past.notes(LINK_NOTES), past.remembered()) };
}

/** How often in a row, before one request, the past is asked about what was said while it was being asked. */
const LOOKS_MOST = 3;

/** A request refused as too long with no more than this beside its system prompt cannot be helped by leaving something out. */
const LEAST_BESIDE = 500;

async function runTurnInner(d: TurnDeps): Promise<'done' | 'mutation' | 'interrupted'> {
  const interrupted = (): 'interrupted' => {
    appendEvent(d.journal, d.gen, { type: 'turn.interrupted' });
    return 'interrupted';
  };
  // Asked at each request, not once a turn: a kit taken in a turn brings its tools to the request after (body/kits.ts).
  const budget = requestBudget(d.budget === undefined ? d.budgetChars : d.budget.budgetChars);
  // Once the provider refused a request as too long: what may stand beside the system prompt, for the rest of the turn.
  let tight = Infinity;
  // The size of the first request refused so in this turn, until it is journaled for the chooser.
  let refusedChars: number | null = null;
  let measured = false;
  // How much of the journal the model has been shown. The journal only grows, so everything past this is new to it.
  let shown = 0;
  // A local close is a second assistant event for an already journaled request.
  let requestMarker: string | undefined;
  // Set when the provider refused a request because of its images; holds for the rest of the turn.
  let blind = false;
  // A length-limited answer gets one continuation per turn. A second cut-off stays visibly marked.
  let continued = false;
  // An empty reply to someone owed words is asked for once more; what the first one cost is counted with the second.
  let emptied: { usage?: Usage } | null = null;
  const route = d.imageRoute;
  const journal = turnJournal(d.journal, d.ctx.past, d.onJournalRead);
  const request = (events: JournalEvent[], system: string, budgetChars: number, sight: Sight | undefined, view: View): ChatMessage[] => requestFrom(d.ctx.past, events, system, budgetChars, sight, view);
  // A clock turn that decides to do nothing still needs a terminal assistant event. Store the
  // internal marker in that case, not its streamed words; keeper hides it in both clients.
  const quietTick = mayStayQuiet(journal.read().findLast(e => e.type === 'stimulus')?.source);
  const learned = route ? refusedImages(d.ctx.past.notes([IMAGE_REFUSAL_KIND]), route) : new Set<string>();
  // Rounds in a row made of nothing but calls that do nothing (noOpCall). The second ends the turn.
  let idleRounds = 0;
  // A stimulus arrived after the wake, and the round of its own that it is owed was not given yet.
  let pendingArrival = false;
  // The request of the round before, and how many rounds in a row began with that same request.
  // Every round adds to the journal, so the same request again means the agent is not being shown
  // what it just did; it would do it again for as long as it is asked. The third ends the turn.
  let lastRequest = '';
  let sameRequests = 0;
  // A mutation asked for in an earlier turn: this turn only answers the owner's line that arrived beside it
  // (body/main.ts). No tool runs in it, and it is told so; the second round of calls all the same ends it.
  const handed = d.ctx.mutationCommit !== null;
  let refusedRounds = 0;
  let previousRefusal: string | undefined;
  // The call before this one in the turn, by its name and arguments, and what came of it. A model that gets an answer it
  // cannot use asks the same again: Morsel sent one profile change, refused for the same reason, 28 times running (8 Dec 2026),
  // and asked its journal for the same count seven times (11 Dec). Run again unchanged, a failed call fails the same way.
  let lastCall: { name: string; args: unknown; ok: boolean; output: string; invalid: InvalidToolArguments | undefined } | undefined;
  let plainSendDelivered = false;
  // Everything journaled so far (including the wake) has been shown; only what arrives after this is new.
  shown = journal.read().length;
  // What the past, and the skills, were asked about in this turn: a search that found nothing leaves no note.
  const looked = new Set<string>(), offered = new Set<string>();
  // The view of a turn begins at the latest thing said; what was said before that and not shown is held beside it.
  const earlier = d.remind === undefined && d.offer === undefined ? [] : beforeTurn(d.journal, d.ctx.past);
  /** Both together, without what the owner took back: that is asked of the past, for the stretch taken back may begin before either. */
  const stand = (events: JournalEvent[]): JournalEvent[] => {
    const all = [...earlier, ...events], said = all.flatMap((e) => (e.type === 'stimulus' ? [e.id] : []));
    const places = d.ctx.past.places(said);
    return places.size === said.length ? all : all.filter((e) => e.type !== 'stimulus' || places.has(e.id));
  };
  for (let round = 0; round < (d.maxRounds ?? 50); round++) {
    if (d.signal?.aborted) return interrupted();
    // A sensor may have journaled a stimulus while a tool ran; read only that new suffix.
    journal.refresh();
    let events = journal.read();
    // When schemas alone exhaust the budget, reserve half for messages and
    // keep the tools that fit in registration order. Never truncate a schema.
    let tools = d.tools.slice();
    let specs = tools.map(t => t.spec);
    let specsSize = JSON.stringify(specs).length;
    if (specsSize >= budget) {
      let left = Math.floor(budget / 2) - 2;
      let comma = 0;
      tools = tools.filter(({ spec }) => {
        const size = JSON.stringify(spec).length + comma;
        if (size > left) return false;
        left -= size;
        comma = 1;
        return true;
      });
      specs = tools.map(t => t.spec);
      specsSize = specs.length ? JSON.stringify(specs).length : 0;
    }
    // What was said and no request has shown yet is looked by before the one that shows it: at the start of a turn, and as well
    // when it came in the middle of one, about another thing maybe. What is said during the looking is looked by too, a few times at most.
    for (let pass = 0; pass < LOOKS_MOST && !d.signal?.aborted; pass++) {
      const asked = d.remind === undefined ? null : unasked(stand(events), REMINDED_KIND);
      const fresh = asked !== null && asked.ids.some((id) => !looked.has(id));
      if (fresh) {
        let reminder: Reminder | null = null;
        try {
          const inFront = request(events, d.system(), budget - specsSize, undefined, { tailChars: d.tailChars, ...(d.logbookChars === undefined ? {} : { logbookChars: d.logbookChars }) });
          reminder = await d.remind!(asked.question, inFront.map((m) => m.content ?? '').join('\n'), events);
        } catch (err) {
          // Remembering is a help, not a condition: the turn goes on without it.
          console.error(`[memory] nothing was brought back for this turn: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (reminder !== null) appendEvent(d.journal, d.gen, { type: 'note', kind: REMINDED_KIND, data: { ...reminder, of: asked.ids } });
      }
      const wanted = d.offer === undefined ? null : unasked(stand(events), OFFERED_KIND);
      const freshly = wanted !== null && wanted.ids.some((id) => !offered.has(id));
      if (freshly) {
        let offer: Offer | null = null;
        try { offer = d.offer!(wanted.question); } catch (err) { console.error(`[skills] no skill was offered for this turn: ${err instanceof Error ? err.message : String(err)}`); }
        if (offer !== null) appendEvent(d.journal, d.gen, { type: 'note', kind: OFFERED_KIND, data: { ...offer, of: wanted.ids } });
      }
      const spoken = d.talk === undefined ? [] : newTalk(stand(events)).filter((e) => !looked.has(e.id));
      for (const e of spoken) {
        looked.add(e.id);
        try {
          // Read again for each: two messages of one conversation are not given the same lines twice.
          journal.refresh();
          const inFront = () => request(journal.read(), d.system(), budget - specsSize, undefined, { tailChars: d.tailChars, ...(d.logbookChars === undefined ? {} : { logbookChars: d.logbookChars }) })
            .map((m) => [m.content ?? '', ...(m.tool_calls ?? []).map((c) => `call ${c.id}`), ''].join('\n')).join('');
          const earlier = d.talk!(e, inFront);
          if (earlier !== null) appendEvent(d.journal, d.gen, { type: 'note', kind: TALK_KIND, data: earlier });
        } catch (err) {
          console.error(`[memory] the earlier talk was not looked up: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (!fresh && !freshly && spoken.length === 0) break;
      asked?.ids.forEach((id) => looked.add(id));
      wanted?.ids.forEach((id) => offered.add(id));
      journal.refresh();
      events = journal.read();
    }
    // A stimulus may have come while the reminder or the offer was looked for: read against what was shown before, then move that mark.
    if (plainSendDelivered && arrivedSince(events, shown)) plainSendDelivered = false;
    pendingArrival = pendingArrival || arrivedSince(events, shown);
    shown = events.length;
    const system = d.system();
    // Refusals for length in this round.
    let shrunk = 0;
    // How often the provider's filter refused this request, whatever was left out of it.
    let filtered = 0;
    let reply: Reply;
    let streamed = false;
    for (let attempt = 0; ; attempt++) {
      const pastReads = { store: 0, journal: 0 };
      const most = Math.min(budget - specsSize, system.length + tight);
      const build = (view: View): ChatMessage[] => requestFrom(d.ctx.past, events, system, most, d.sight && { ...d.sight, refused: blind, refusedImages: learned }, {
        tailChars: d.tailChars, ...(d.logbookChars === undefined ? {} : { logbookChars: d.logbookChars }),
        // Refused twice, the newest outputs of tools are shown by their beginning and end too: one of them may be what takes so many tokens.
        ...(shrunk >= 2 ? { resultsChars: 0 } : {}), ...view,
      }, pastReads);
      // A request that has to be made smaller goes on from none, and none goes on from it.
      if (shrunk > 0) d.steady?.drop();
      const messages = d.steady === undefined || shrunk > 0 ? build({}) : d.steady.next((was, tail, cutTo) => {
        let layout: Layout | undefined;
        const messages = build({ ...(was === undefined ? {} : { layout: was }), ...(tail === undefined ? {} : { tailChars: tail }), ...(cutTo === undefined ? {} : { cutTo }), laidOut: (l) => { layout = l; } });
        return { messages, layout: layout! };
      }, asked(d.ctx.past, events, JSON.stringify([system, specs, most, blind, d.tailChars, d.logbookChars]), most));
      if (attempt === 0) {
        const request = JSON.stringify(messages);
        sameRequests = round > 0 && request === lastRequest ? sameRequests + 1 : 0;
        lastRequest = request;
        if (sameRequests >= 2) {
          // As at the round limit: over something the model never saw, no finished reply is written, so that stays owed.
          journal.refresh();
          if (arrivedSince(journal.read(), shown)) return 'done';
          appendEvent(d.journal, d.gen, { type: 'assistant', text: SAME_REQUEST_REPLY, toolCalls: [] });
          d.onText?.(SAME_REQUEST_REPLY);
          return 'done';
        }
      }
      // Even a refused attempt leaves proof of the prefix and the Past answers used.
      requestMarker = appendEvent(d.journal, d.gen, { type: 'note', kind: SHOWN_KIND, data: {
        through: events.at(-1)?.id ?? null, attempt, pastReads, ...(attempt > 0 ? { retryOf: requestMarker } : {}), ...(continued ? { continued: true } : {}),
      } }).id;
      try {
        let timing: { durationMs: number; firstByteMs: number | null } | undefined;
        reply = await d.provider(messages, specs, { signal: d.signal, keepWarm: usage => { appendEvent(d.journal, d.gen, { type: 'note', kind: WARM_KIND, data: { usage } }); }, ...(d.nextWake === undefined ? {} : { nextWake: d.nextWake }), onCacheProbe: data => { appendEvent(d.journal, d.gen, { type: "note", kind: "cache.probe.v1", data: { ...data } }); }, onTiming: data => { timing = data; }, onTextDelta: delta => { if (delta !== '') { d.onDelta?.(delta); streamed = true; } } });
        // What the provider charged, for the request-size chooser (body/adaptive-budget.ts).
        // Only when a chooser is in play: tests that don't pass `budget` keep the historical event sequence.
        if (d.budget !== undefined) {
          // A refusal is a measurement only once a smaller request was taken: then the size was the matter. Refused at every size, it
          // was something else the provider would not have, and the chooser must not shrink later requests for it. What is noted is
          // the size first refused, not the smallest: one dense output must not leave the next start with room for nothing.
          if (refusedChars !== null && !measured) {
            appendEvent(d.journal, d.gen, { type: 'note', kind: REFUSED_KIND, data: { restartKey: d.budget.restartKey, chars: refusedChars } });
            measured = true;
          }
          const images = messages.flatMap(m => m.images ?? []);
          const estimatedImageTokens = images.reduce((sum, image) => sum + imageChars(image) / 4, 0);
          appendEvent(d.journal, d.gen, { type: 'note', kind: SENT_KIND, data: { restartKey: d.budget.restartKey, ...sentChars(messages), input: reply.usage?.input ?? 0, cached: reply.usage?.cached ?? 0, ...(images.length > 0 ? { estimatedImageTokens } : {}), ...(reply.usage?.images === undefined ? {} : { imageTokens: reply.usage.images }), budget: d.budget.budgetChars, windowTokens: d.budget.windowTokens, ...(timing === undefined ? {} : { durationMs: timing.durationMs, ...(timing.firstByteMs === null ? {} : { firstByteMs: timing.firstByteMs }) }) } });
        }
        if (filtered > 0) d.aside?.freed();
        break;
      } catch (err) {
        // Whatever the provider threw once the owner had interrupted, it is not a failure, and is not answered by asking again.
        if (d.signal?.aborted) return interrupted();
        if (!blind && messages.some((m) => m.images !== undefined) && saysNoImages(err)) {
          // One image the model or the route cannot take must not hold up the conversation: asked again with a note in its place.
          // The route and content names, never bytes or credentials, make this retry unnecessary in later turns and processes.
          if (route) {
            const images = [...new Set(messages.flatMap(m => m.images?.map(image => image.name) ?? []))];
            if (!images.every(name => learned.has(name))) {
              appendEvent(d.journal, d.gen, { type: 'note', kind: IMAGE_REFUSAL_KIND, data: { route, images } });
              images.forEach(name => learned.add(name));
            }
          }
          blind = true;
        } else if (saysTooLong(err)) {
          // Characters are only an estimate of tokens. What was sent beside the prompt is halved, and not the budget, which may be
          // twice what was sent; again and again, until the provider takes it or there is nothing left to leave out.
          const sent = messages.reduce((sum, m) => sum + sizeOf(m), 0);
          const beside = sent - system.length;
          if (beside <= LEAST_BESIDE) throw err;
          refusedChars ??= sent + specsSize;
          tight = Math.floor(beside / 2);
          shrunk += 1;
        } else if (d.aside !== undefined && saysFiltered(err)) {
          filtered += 1;
          const shown = frameFrom(d.ctx.past, most - system.toWellFormed().length, { tailChars: d.tailChars, ...(d.logbookChars === undefined ? {} : { logbookChars: d.logbookChars }) }, d.sight !== undefined).events;
          if (!await d.aside.leaveOut(shown, filtered)) { if (d.signal?.aborted) return interrupted(); throw err; }
          if (filtered > 1) d.steady?.drop();
        } else throw err;
      }
    }
    if (reply.text.trim() === '' && reply.toolCalls.length === 0 && reply.cutOff !== true && !quietTick && d.ctx.mutationCommit === null && !d.signal?.aborted) {
      // Nothing at all, to someone who is owed words: a filter, or a model that spent its output on reasoning. (After a
      // mutation was asked for, nothing is an answer: the model is told so.) Journaled as
      // it came, it would end the turn with the owner's line answered by silence. It is asked for once more, with
      // nothing written, so that the turn stays owed if this process dies; a second one is said in the model's place.
      if (emptied === null && round + 1 < (d.maxRounds ?? 50)) {
        emptied = { ...(reply.usage ? { usage: reply.usage } : {}) };
        continue;
      }
      const usage = sumUsage(emptied?.usage, reply.usage);
      journal.refresh();
      if (arrivedSince(journal.read(), shown)) return 'done';
      appendEvent(d.journal, d.gen, { type: 'assistant', text: EMPTY_REPLY, toolCalls: [], ...(usage ? { usage } : {}), ...(reply.reasoning ? { reasoning: reply.reasoning } : {}) });
      d.onText?.(EMPTY_REPLY);
      return 'done';
    }
    if (emptied?.usage !== undefined) reply = { ...reply, usage: sumUsage(emptied.usage, reply.usage) };
    emptied = emptied === null ? null : {};
    // The usage and the summary of the reasoning are for the owner and the record. buildMessages never reads them back.
    const journaledCalls = reply.cutOff === true && reply.partialCalls !== undefined ? reply.partialCalls : reply.toolCalls;
    // Why it stays quiet, said before the marker, is kept with its thoughts: the reply is the marker, as every reader of the journal expects it.
    const why = quietTick && reply.toolCalls.length === 0 ? quietEnd(reply.text) : null;
    const quiet = quietTick && reply.toolCalls.length === 0 && (quietReply(reply.text) || why !== null);
    const reasoning = [reply.reasoning ?? '', why ?? ''].filter((part) => part !== '').join('\n\n');
    // A reply whose words went to a chat (a chat_reply or chat_send ran in this same reply) must not
    // also carry that text in the journal or the terminal: the keeper renders the journal, so the
    // text would show beside the receipt as a console duplicate. The calls stay; the text is blanked.
    const saidToChat = journaledCalls.some((c) => c.name === 'chat_reply' || c.name === 'chat_send');
    appendEvent(d.journal, d.gen, {
      type: 'assistant', text: quiet ? QUIET_REPLY : (saidToChat ? '' : reply.text), toolCalls: journaledCalls,
      ...(reply.usage ? { usage: reply.usage } : {}), ...(reasoning !== '' ? { reasoning } : {}),
    });
    if (reply.text !== '' && !streamed && !quiet && !saidToChat) d.onText?.(reply.text);
    if (reply.cutOff === true && !continued && round + 1 < (d.maxRounds ?? 50)) {
      // The fragment is in the next request. No tool call from a cut-off reply was run.
      // The request boundary makes the continuation owed across a crash between these calls.
      continued = true;
      continue;
    }
    if (reply.cutOff === true && journaledCalls.length > 0) {
      // Cut again, and again inside a call. The journaled reply holds half a call that will never run, and a reply
      // with a call in it is one whose turn is owed: without a word after it, a turn would be started for it for ever,
      // each making two full requests. Over something the model never saw nothing is written, as at the round limit.
      journal.refresh();
      if (arrivedSince(journal.read(), shown)) return 'done';
      appendEvent(d.journal, d.gen, { type: 'assistant', text: CUT_CALL_REPLY, toolCalls: [], loopCloseFor: requestMarker });
      d.onText?.(CUT_CALL_REPLY);
      return 'done';
    }
    if (reply.toolCalls.length === 0) {
      // Something that arrived while the model was answering was not in what it saw; it gets a round of its own.
      journal.refresh();
      if (arrivedSince(journal.read(), shown)) continue;
      // Queued work resumes through its sensor, never by replaying a final reply.
      return 'done';
    }

    // Count rounds of nothing but no-op calls regardless of accompanying text: padding `progress` or
    // QUIET_REPLY with `bash true` would otherwise reset the count each round and burn the request budget.
    // Empty text is used only for the one-round shortcut below, not the count.
    idleRounds = reply.toolCalls.every(noOpCall) ? idleRounds + 1 : 0;
    // The one-round quiet exit settles an unattended wake that padded with no-op calls and has nothing to
    // say in words. It must not cut off an interactive request: something that arrived after the wake was
    // not in what the model saw, so it gets the feedback round (and a round of its own) rather than a close.
    const shortcut = quietTick && idleRounds >= 1 && reply.text.trim() === '';
    if (idleRounds >= 2 || shortcut) {
      // The arrival exception is a one-shot feedback opportunity: grant it, then restore the limit so a
      // single arrival cannot disable the no-op cap for the rest of the turn.
      if (pendingArrival) {
        pendingArrival = false;
        for (const call of reply.toolCalls) appendEvent(d.journal, d.gen, { type: 'tool.result', callId: call.id, ok: false, output: NO_OP_RESULT });
        continue;
      }
      for (const call of reply.toolCalls) appendEvent(d.journal, d.gen, { type: 'tool.result', callId: call.id, ok: false, output: NO_OP_RESULT });
      // As at the round limit: over something the model never saw, no finished reply is written, so that stays owed.
      // An arrival during the provider call was not in what the model saw: it is owed a feedback round, not a close.
      journal.refresh();
      if (arrivedSince(journal.read(), shown)) { pendingArrival = true; continue; }
      appendEvent(d.journal, d.gen, { type: 'assistant', text: quietTick ? QUIET_REPLY : NO_OP_REPLY, toolCalls: [], loopCloseFor: requestMarker });
      return 'done';
    }

    let stopped: string | undefined;
    // The calls of this reply that ran and succeeded.
    const succeeded = new Set<string>();
    for (const call of reply.toolCalls) {
      const mayCloseSend = plainSendDelivered;
      plainSendDelivered = false;
      if (stopped) {
        appendEvent(d.journal, d.gen, { type: 'tool.result', callId: call.id, ok: false, output: 'Not started after a repeated refusal.' });
        continue;
      }
      if (noOpCall(call)) {
        previousRefusal = undefined;
        // No intent: nothing starts. It still gets a result, so every call has an answer.
        appendEvent(d.journal, d.gen, { type: 'tool.result', callId: call.id, ok: false, output: NO_OP_RESULT });
        continue;
      }
      if (d.ctx.mutationCommit !== null) {
        // The mutation committed the workspace; anything run after it would change what the gates judge.
        // No intent: the call never started. It still gets a result, so every call has an answer.
        appendEvent(d.journal, d.gen, {
          type: 'tool.result', callId: call.id, ok: false, output: handed ? HANDED_OVER : 'error: not run, because a mutation was requested earlier in this reply',
        });
        continue;
      }
      if (d.signal?.aborted) {
        // The owner interrupted before this call began. As above: no intent, and a result all the same.
        appendEvent(d.journal, d.gen, { type: 'tool.result', callId: call.id, ok: false, output: d.stoppedBy?.notRun ?? NOT_RUN_FOR_OWNER });
        continue;
      }
      // A late attachment or correction may change what should be removed. Never replay a deletion automatically.
      if (call.name === 'chat_edit' && (mended({ properties: { delete: { type: 'boolean' } } }, call.args) as { delete?: unknown } | null)?.delete === true) {
        journal.refresh();
        if (journal.read().slice(shown).some(e => e.type === 'stimulus' && fromOwner(e.source))) {
          appendEvent(d.journal, d.gen, { type: 'tool.result', callId: call.id, ok: false, output: 'Not deleted. Read the new message first. If the target is unclear, ask before deleting.' });
          continue;
        }
      }
      // Snapshot before the tool runs; JSON object member order does not change a call.
      const args = structuredClone(call.args);
      const prior = lastCall?.name === call.name ? lastCall : undefined;
      // Adding only the close instruction to a delivered plain send is not a second delivery.
      // Record the result without a new intent: no service call started.
      if (mayCloseSend && prior?.ok && call.name === 'chat_send' &&
          isDeepStrictEqual(args, { ...prior.args as object, then: 'end' })) {
        appendEvent(d.journal, d.gen, { type: 'tool.result', callId: call.id, ok: true, output: 'Already delivered by the preceding chat_send; not sent again.' });
        succeeded.add(call.id);
        continue;
      }
      if (prior?.invalid && sameInvalidArgs(prior.args, args, prior.invalid)) {
        if (call.name === 'work') appendEvent(d.journal, d.gen, { type: 'note', kind: 'work.invalid-retry.v1', data: { callId: call.id } });
        stopped = 'Not retried: ' + prior.invalid.message;
        appendEvent(d.journal, d.gen, { type: 'tool.result', callId: call.id, ok: false, output: stopped });
        continue;
      }
      const again = prior && !prior.invalid && isDeepStrictEqual(prior.args, args) ? prior : undefined;
      let invalid: InvalidToolArguments | undefined;
      // The intent goes to disk first, so a crash mid-tool is told apart from one before it.
      appendEvent(d.journal, d.gen, { type: 'tool.intent', callId: call.id, name: call.name, args: call.args });
      d.onTool?.(call.name);
      let refusal: string | undefined;
      let ok = true;
      let output: string;
      const wait = d.signal && leftBehind(d.signal, d.abandonMs ?? ABANDON_MS);
      try {
        if (again !== undefined && !again.ok) throw new Error(`not run: it is the call that just failed, with the same arguments, and it would fail the same way: ${again.output.replace(/^error: /, '').split('\n')[0]!.slice(0, 300)}. Change what that names, or take another way`);
        const tool = d.tools.find((t) => t.spec.name === call.name && tools.includes(t));
        if (!tool) throw new Error(`unknown tool: ${call.name}`);
        // The tools are the agent's to rewrite; whatever one returns, the journal holds text.
        const running = tool.run(mended(tool.spec.parameters, call.args), d.ctx, d.signal, { id: call.id });
        const result = wait ? await Promise.race([running, wait.gone]) : await running;
        if (result === LEFT) {
          // A tool that ignores the signal must not hold an interrupted turn. What it later returns or throws is nobody's.
          void Promise.resolve(running).catch(() => {});
          output = 'It did not stop when asked and was left behind: it may still be running.';
        } else output = String(result);
        if (d.signal?.aborted && result !== LEFT && tool.idempotent) {
          // Only a tool that explicitly promises this may be repeated. The owner still stops the turn;
          // the retry just completes a read whose first attempt was cut short, with no signal attached.
          output = String(await tool.run(mended(tool.spec.parameters, call.args), d.ctx, undefined, { id: call.id }));
        }
      } catch (err) {
        if (err instanceof InvalidToolArguments) invalid = err;
        else if (err instanceof ToolRefusal) {
          refusal = JSON.stringify([call.name, err.message]);
          if (previousRefusal === refusal) stopped = 'Stopped after two consecutive refusals from ' + call.name + ': ' + err.message;
        } else if (again !== undefined && !again.ok && previousRefusal !== undefined) {
          // The unchanged repeat of a refusal is the second refusal, though it was not run: the turn stops as it would have.
          refusal = previousRefusal;
          stopped = 'Stopped after two consecutive refusals from ' + call.name + ': ' + (JSON.parse(previousRefusal) as [string, string])[1];
        }
        ok = false;
        output = `error: ${err instanceof Error ? err.message : String(err)}`;
      } finally {
        wait?.stop();
      }
      previousRefusal = refusal;
      if (ok && again !== undefined && again.output === output) output += '\n[The same call as the one just before, and the same answer: asking again gives nothing new.]';
      lastCall = { name: call.name, args, ok, output, invalid };
      // Interrupted while it ran: the result says so first, whatever the tool made of being stopped.
      if (d.signal?.aborted) {
        ok = false;
        output = `${d.stoppedBy?.cut ?? CUT_BY_OWNER}\n${output}`;
      }
      // Well-formed, too: half of a character pair in the journal would go into every later request.
      appendEvent(d.journal, d.gen, { type: 'tool.result', callId: call.id, ok, output: output.toWellFormed() });
      if (ok) succeeded.add(call.id);
      plainSendDelivered = ok && call.name === 'chat_send' && !!args && typeof args === 'object' &&
        Object.keys(args).every(k => ['service', 'user', 'channel', 'thread', 'content'].includes(k));
    }
    // A message the agent said ends its turn (`then: end`, body/chat-tools.ts), or a record of work (body/work.ts), ends it here once it is delivered: asked
    // again, the model would only say it has nothing to add, a whole request for that. What else it called beside the
    // message may only be what records or acknowledges it; anything that ran and whose result it has not seen keeps the turn going.
    const owesNoWords = (): boolean => !owedInTerminal(d.ctx.past) && !journal.read().some((e) => e.type === 'stimulus' && !mayStayQuiet(e.source));
    if (endsTurn(reply.toolCalls, succeeded, owesNoWords) && d.ctx.mutationCommit === null && !d.signal?.aborted && !stopped) {
      journal.refresh();
      if (arrivedSince(journal.read(), shown)) continue;
      appendEvent(d.journal, d.gen, { type: 'assistant', text: QUIET_REPLY, toolCalls: [], loopCloseFor: requestMarker });
      return 'done';
    }
    // A mutation that was requested before the interruption is the stem's to judge now; the interruption is dropped.
    // Requested in this turn, it ends here. In the turn after, the model is first let say its words, having been told why nothing ran.
    if (d.ctx.mutationCommit !== null && (!handed || ++refusedRounds >= 2)) return 'mutation';
    if (d.signal?.aborted) return interrupted();
    if (stopped) {
      journal.refresh();
      if (arrivedSince(journal.read(), shown)) return 'done';
      appendEvent(d.journal, d.gen, { type: 'assistant', text: quietTick ? QUIET_REPLY : stopped, toolCalls: [], loopCloseFor: requestMarker });
      if (!quietTick) d.onText?.(stopped);
      return 'done';
    }
  }
  // The note below reads as a finished reply. Written over something the model never saw, it would
  // mark that as answered; without it the turn stays owed and the caller starts another.
  journal.refresh();
  if (arrivedSince(journal.read(), shown)) return 'done';
  appendEvent(d.journal, d.gen, { type: 'assistant', text: ROUND_LIMIT_REPLY, toolCalls: [], loopCloseFor: requestMarker });
  if (!quietTick) {
    d.onText?.(ROUND_LIMIT_REPLY);
    await d.onRoundLimit?.();
  }
  return 'done';
}
