import { calledByCode } from '../brain/choose';
import { WHO_SPEAKS } from '../brain/owned';
import type { JournalEvent } from '../brain/journal';
import { chat, type Chat, type ChatMessage, type ChatWords, type Mode, type Speaker } from './chat';
import { MaybeSent, chatReply, register, unregister, type ChatService } from './chat-tools';
import { KIT_SENSOR_NAMES, type Stimulus } from './sensors';
import type { Tool, ToolContext } from './tools';
import { appendEvent } from '../brain/journal';
import { GATHERING_KIND, withWaiting } from './gather';
import { mended } from '../brain/loop';
import { AsyncLocalStorage } from 'node:async_hooks';
import { SCRIPT_CALLS, journaled } from './script';
import type { Driver, Quota, TurnEnd, TurnSpec } from './driver';
import { endedFromHere, promptOf, runLines, saysLimit, scribe, type Ran, type Scribe } from './driver-cli';
import { program } from './path';
import { kitProfile, readKitSettings } from './kit-settings';
import { openBase, type Base, type BaseSpec, type Row } from '../brain/base';
import { toRayDay, type Ray, type Table } from '../brain/ray';
import { KIT_ASKED_KIND } from '../brain/costs-table';
import type { ChatMessage as ModelMessage } from '../brain/provider';
import type { Usage } from '../brain/journal';

/**
 * A kind of worker a kit brings: a program somebody else makes, run a turn at a time in the worker's
 * copy of a repository. The agent names the kind by the kit's name.
 */
export interface KitWorker {
  /** Whether one can be started now, and why not when it cannot. Makes no request. */
  ready: Driver['ready'];
  /** Runs one turn to its end. It does not throw for what goes wrong in the worker: that is a turn that failed, with its report. */
  turn: (spec: TurnSpec) => Promise<TurnEnd>;
  /** What was last learned of how much of its plan is left, when the kind can ask. Makes no request. */
  quota?: () => Quota | null;
  /** What `light`, `standard` and `heavy` are for this kind: a model, an effort, or both. */
  tiers?: Record<string, { model?: string; effort?: string }>;
}
/** What the body does for a worker's turn, the same for every program: its running, and the worker's own journal. */
export interface WorkerHand {
  /** The file a program name stands for among what the agent's kits bring; null when there is none. */
  program: (name: string) => string | null;
  /** What a turn is to say: what was said to the worker since it last spoke, the task first of all. */
  promptOf: (journal: string, fresh?: boolean) => string;
  /** Sets down in the worker's journal what it said and did, so that the agent looks at it as at a subagent of its own. */
  scribe: (journal: string) => Scribe;
  /** Runs the program with what it prints read as one JSON object a line. It is given what a command of the agent's is given: nothing named as a key or a token. */
  runLines: (argv: string[], cwd: string, env: Record<string, string | undefined>, signal: AbortSignal, line: (event: Record<string, unknown>) => void, idleMs?: number) => Promise<Ran>;
  /** How a run that was ended from here is told; null when it ended by itself. */
  endedFromHere: (ran: Ran, spec: TurnSpec, said: string, session: string | undefined) => TurnEnd | null;
  /** Whether what a program said went wrong is a limit of the plan that pays for it. */
  saysLimit: (message: string) => boolean;
}

// What the body promises a kit (body/kits.ts): the one object a kit's module is handed as
// `env.core`. A kit lies outside the body and imports nothing of it, so whatever it may ask of the
// agent it asks here, and this file is the whole of that promise. KIT_API in body/kits.ts is its
// number: a change here that a kit written before it could see raises it.
//
// A chat service is the first thing a kit brings through it. A service has two halves. One is the
// service's own: how its messages are fetched, how one is sent, what its addresses look like. That
// is the kit's. The other is the same for every service and is the agent's own judgement: whose
// word is the owner's, when talk is worth waking for, what is known of who spoke, what was said
// before. That stays here, and a kit cannot take it over: it says "account 7 wrote this", never
// "the owner wrote this".

/** A chat service as a kit gives it: everything the body's own services give, without the name, which is the kit's. */
export type KitService = Omit<ChatService, 'name'>;

export interface KitChat {
  /** How the service is spoken of in what the agent is told: `Rayboard`, and what its kinds of message and its places are called. */
  title: string;
  kinds: ChatWords['kinds'];
  channels: string;
  /** The agent's own name there, for finding it written out. */
  ownName?: () => string;
  /**
   * Given, a group or channel is set down as a place the first time something is heard from it,
   * and what the body says of that is said with its first message. The kit may add to it what only
   * the service knows of the place.
   */
  entered?: (said: string, place: { id: string; name: string }) => string;
  /** Who the service says is in a place, asked when it is set down as entered; null when it will not say. Without this nobody is known there until they speak. */
  members?: (place: { id: string; name: string }) => Promise<{ id: string; name: string; bot?: boolean }[] | null>;
  /** The time, for a test of the kit that must let a pause pass. */
  now?: () => number;
  service: KitService;
}

/** A message as a kit hands it over: all the engine takes, but for whose word it is. A kit has no place to say that. */
export type KitMessage = Omit<ChatMessage, 'owner'>;

/** One service's line into the agent, as its kit holds it. */
export interface ChatLine {
  /** A message, in order. Thrown from: nothing was taken, and the kit gives the message again. */
  take: (m: KitMessage) => Promise<void>;
  /** After each batch of messages: talk whose time has come wakes the agent. */
  paused: () => void;
  /**
   * Something that is not talk: a task handed over, a verdict. `text` is given whether the body
   * holds the sender to be the owner, and words the stimulus accordingly.
   */
  notify: (sender: string, text: (owner: boolean) => string) => void;
  /** Whether the body holds this account to be the owner's. */
  isOwner: (id: string) => boolean;
  /** What this service has told the agent before, oldest first: for a kit to know where it was after a restart. */
  delivered: () => { source: string; text: string }[];
  revise: Chat['revise'];
  forget: Chat['forget'];
  tell: Chat['tell'];
  /** How the agent listens in a place: a kit asks so as not to tell it of what happens where it has muted. */
  mode: (place: { id: string; name: string }) => Mode;
  /** The agent was added to a place, as the service told of it: said to the agent once, with who is there. */
  joined: Chat['joined'];
  /**
   * A side line, for what the service tells of that is no message and nobody's word, such as a
   * reaction put on one: told to the agent under a source of its own, `agent:<kit>-<name>`, and
   * never as the owner's. `delivered` is what was told on it before. With `glance`, a line or two that says
   * what happened, it is glanced at first like talk that addressed nobody (heart/glance.ts): it costs a turn
   * only when the glance finds it calls for one. What was glanced at counts as told in `delivered` too.
   */
  side: (name: string) => { emit: (text: string, o?: { glance?: string }) => void; delivered: () => { source: string; text: string }[] };
}

/**
 * A kit's own database (brain/base.ts): real tables on disk under the agent's memory, in a directory
 * of the kit's name and its layout's version. No update and no delete: what stands now is asked as
 * the last row by key.
 */
export interface KitDb {
  /** Adds rows. They are in the agent's journal first, then in the table, and durable when this returns; with the database away they are in the journal, and in the table when it is back. */
  insert: (table: string, rows: Row[]) => void;
  /** A Rayfall query, with the kit's tables written as `{name}`. The logic over the data belongs in it. Throws while the database is away: nothing is answered from the journal. */
  ask: (source: string) => Table;
  /** How many rows a table holds. */
  count: (table: string) => number;
}

export interface KitCore {
  /** The number of this promise, as the kit's manifest names the one it was written for. */
  api: number;
  /** The agent's id in its install, for what must be unique to it, such as a request id. */
  id: string;
  /**
   * A setting of the owner's: what they answered when the kit was set up (`./one setup <kit>`), by the name the
   * kit's setup gave the question. Nothing of the environment is a kit's setting.
   */
  setting: (name: string) => string | undefined;
  /**
   * A directory that is the kit's own and outlives the body: for what it or a program it brings keeps, a
   * sign-in say. No command of the agent's is given its path. null where the owner's sign-ins are not at hand.
   */
  profile: () => string | null;
  /** An error for a send whose outcome is not known: the service may have taken it, and it is never repeated without looking. */
  maybeSent: (message: string) => Error;
  /**
   * A plain line into the agent, for a kit that tells of something and brings no chat service:
   * what it emits is told under the kit's own source, `agent:<kit>`, as nobody's word, and
   * `delivered` is what it told before. A kit has this or a chat service, not both.
   *
   * `about` is the address of the one thing an event concerns, where it has one: a pull request, an
   * issue, a task (`https://github.com/owner/repo/pull/12`). Which of them matter is the agent's to
   * say and not the kit's: such an event begins a turn only when that address stands in a commitment
   * the agent holds open or is of something it published. Otherwise it is set down (a note of
   * QUIET_KIND, which the agent may ask its journal for) and wakes nobody; `delivered` holds it all
   * the same, so that it is not told twice. Such an event that does concern the agent is gathered with the others of
   * its kind for a short while and told with them (body/gather.ts). An event with no `about` is always told, at once,
   * and what was gathered before it is told with it: it is for what is said to the agent or waits for its answer.
   *
   * With `glance`, a few lines that say what happened, it is glanced at first (heart/glance.ts), and begins a turn only
   * when it calls for one: for what comes along the way and most often needs no answer, a note a machine wrote, a
   * worker's word that it goes on. Never for a question, a person's word or an end that is waited for. With `about` as
   * well, the address is asked first: what concerns nothing the agent holds is not even glanced at. `glances` says that
   * this body does so: an older one takes no notice of `glance` and wakes the agent for each.
   */
  line: () => { emit: (text: string, o?: { about?: string; glance?: string }) => void; glances: true; delivered: () => { source: string; text: string }[] };
  /**
   * Where the species this agent comes of is published, as the agent's own checkout names it: the address
   * of its remote and the branch there. null when nothing says, or the species is a local branch.
   */
  species: () => { url: string; branch: string } | null;
  /** Brings a kind of worker, under the kit's own name. Once for a kit. */
  worker: (spec: KitWorker) => WorkerHand;
  /** Brings a chat service, under the kit's own name. Once for a kit. */
  chat: (spec: KitChat) => ChatLine;
  /** Answers a message as `chat_reply` does: for a kit's own tool that answers by it (the Zulip kit's `zulip_reply`, which what the kit tells the agent names). */
  reply: (message: string, content: string, ctx: ToolContext, signal?: AbortSignal, everyone?: boolean) => Promise<string>;
  /**
   * The kit's own notes in the agent's journal: what it must find again after a restart and cannot
   * ask the service, such as how far it read. A kind is the kit's own: it begins with the kit's name
   * and a dot. `all` gives what was put, oldest first.
   */
  notes: (kind: string) => { put: (data: unknown) => void; all: () => unknown[] };
  /** Keeps a picture where the agent's pictures are kept, and gives the mark that shows it in a message (`ChatMessage.more`). */
  keepImage: (bytes: Buffer) => Promise<string>;
  /** The largest picture that is kept. */
  imageMaxBytes: number;
  /** A line of the body's own, as `[<kit>] ...`. One that says something failed is shown to the agent and its owner as a trouble. */
  say: (line: string) => void;
  /**
   * Calls a tool of the agent's other hands, by its name, and gives the text it returns; a tool that fails
   * throws. A kit's tool may ask of the agent what a script it wrote may (`scripted`, body/tools.ts): what
   * reads, or changes the workspace, and nothing that speaks to anyone or cannot be taken back. Neither
   * `script` nor a tool of the same kit is called, so that nothing calls itself round. The call is the
   * agent's own and is journaled under the tool's name, marked as made within the kit (`kit:<kit>`), so
   * that its measures and its owner see it as they see what a script did. No kit's tool is called at all,
   * the kit's own or another's, so that two kits cannot call each other round either.
   *
   * Made while a tool of the kit runs, the call is marked with that call (`kit:<kit>/<call>`), runs in
   * its context and is stopped by what stops it, and a run of a kit's tool makes no more calls than a
   * script may (SCRIPT_CALLS).
   */
  call: (tool: string, args: unknown) => Promise<string>;
  /**
   * A database of the kit's own, of these tables. Once for a kit. A table `by: 'day'` is parted by
   * the day of the insert and has the column `date`. A new `version` is a new directory, filled
   * again from what the journal holds of each table. A table whose columns change is given a new
   * `version` of its own and begins empty; the others keep their rows.
   */
  db: (spec: BaseSpec) => KitDb;
  /**
   * One request to the agent's model with nothing of the agent's conversation in it: `system` says
   * what is asked for and `prompt` is what it is asked of. For a kit's tool that needs a narrow
   * answer the agent should not spend its whole context on, or must not have seen: a set of
   * exercises made, one solved blind. Gives the text of the reply. What it cost is the agent's and is
   * journaled under the kit's name. The two together are at most MODEL_CHARS characters.
   */
  model: (asked: { system: string; prompt: string }, signal?: AbortSignal) => Promise<string>;
}

/** The most a kit's own request to the model may hold, in characters. */
export const MODEL_CHARS = 60_000;

/** What a kit told of that concerned nothing the agent holds: `{ source, about, text }`. Set down, and no turn began for it. */
export const QUIET_KIND = 'kit.quiet.v1';

/** An address as a kit may give it for `about`: https, of a sane length, with nothing after the path. null for anything else, which is then told as an event about nothing. */
function aboutOf(given: unknown): string | null {
  if (typeof given !== 'string' || given.length > 500 || !/^https:\/\/[^\s?#]+$/.test(given)) return null;
  return given.replace(/\/+$/, '');
}

/**
 * Whether `text` names `address`: the address whole, and not the beginning of a longer one
 * (`/pull/12` is not named by `/pull/123`, and is by `/pull/12/files` and `/pull/12#discussion`).
 */
export function names(text: string, address: string): boolean {
  const hay = text.toLowerCase(), needle = address.replace(/\/+$/, '').toLowerCase();
  if (needle === '') return false;
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + 1)) {
    const next = hay[at + needle.length];
    if (next === undefined || !/[a-z0-9_%-]/.test(next)) return true;
  }
  return false;
}

/** What the body gives for a kit's core to be made of. Each is asked when it is used, not when the kit loads. */
export interface CoreDeps {
  api: number;
  id: string;
  /** Where a stimulus goes, or null while the body's sensors have not started. */
  emit: () => ((s: Stimulus) => void) | null;
  owners: (service: string) => { is: (id: string) => boolean; claim: (m: ChatMessage) => boolean; any: () => boolean };
  who: (service: string, speakers: Speaker[]) => string;
  peer: (service: string) => (sender: { id: string; name: string }) => boolean;
  mode: (service: string, channel: { id: string; name: string }) => Mode;
  heard: (service: string) => (m: ChatMessage, how: 'own' | 'dm' | 'mention' | 'quote' | 'name' | 'follow' | 'none') => void;
  delivered: (sources: string[]) => JournalEvent[];
  /** Whether this address is of something the agent holds as its own work: it stands in an open commitment, or is of what it published. */
  concerns: (address: string) => boolean;
  /** What this source told of the agent's own work that waits to be told with more (body/gather.ts). Left out, nothing is gathered. */
  gathering?: (source: string) => { id: string; source: string; text: string }[];
  /** Sets a place down as entered, and gives what is said of it (body/community.ts). */
  entered: (service: string, place: { id: string; name: string }, members: { id: string; name: string; bot?: boolean }[] | null) => string;
  notes: { put: (kind: string, data: unknown) => void; all: (kind: string) => JournalEvent[] };
  keepImage: (bytes: Buffer) => Promise<string>;
  imageMaxBytes: number;
  say: (line: string) => void;
  /** Where the owner's sign-ins are kept, and with them what was answered when a kit was set up (body/kit-settings.ts). */
  auth?: string;
  /** Where the species is published (species/species.ts), or null. */
  species: () => { url: string; branch: string } | null;
  /** The generation of this body, under which a worker's journal is written. */
  gen: string;
  /**
   * The agent's tools as they are when a kit's tool calls one, the names of those that are this kit's own,
   * the names of those that are any kit's, and the context they run in: null before there is one. None
   * where a kit is read without a running agent.
   */
  hands?: (kit: string) => { tools: Tool[]; own: string[]; kits: string[]; ctx: ToolContext | null };
  /** One request to the agent's model, and what it cost. None where a kit is read without a model. */
  model?: (messages: ModelMessage[], signal?: AbortSignal) => Promise<{ text: string; usage?: Usage }>;
  /** The database, when it answers, and the directory the agent's memory lies in: where a kit's own database is kept. None where there is no database. */
  base?: { ray: () => Ray | null; memory: string };
  /** Takes a kind of worker, with what a tier is for it. */
  worker: (driver: Driver, tiers?: Record<string, { model?: string; effort?: string }>) => () => void;
}

/** One run of a kit's tool, as the calls it makes through the core see it. */
interface KitRun { kit: string; ctx: ToolContext; signal: AbortSignal | undefined; id: string | undefined; calls: number }

/** The run of a kit's tool that is going on where the core is asked, if one is. */
const kitRuns = new AsyncLocalStorage<KitRun>();

/**
 * A kit's tools as the agent holds them: each runs as itself, and what it calls through the core
 * (`KitCore.call`) knows the run it was made in, with its context, its signal and its call.
 */
export function asKitTools(kit: string, tools: Tool[]): Tool[] {
  return tools.map((tool) => {
    const held: Tool = Object.create(tool) as Tool;
    held.run = (args, ctx, signal, call) => kitRuns.run({ kit, ctx, signal, id: call?.id, calls: 0 }, () => tool.run(args, ctx, signal, call));
    return held;
  });
}

/** A stimulus as far as the service's own lines go: what the body added of who spoke is the agent's knowledge, and no kit's to read. */
const ownLines = (text: string): string => { const at = text.indexOf(`\n${WHO_SPEAKS}`); return at < 0 ? text : text.slice(0, at); };

/**
 * The core one kit is handed, and how what it brought through it is taken away again when the kit
 * is dropped or read anew.
 */
export function kitCore(kit: string, deps: CoreDeps): { core: KitCore; dispose: () => void } {
  let brought = false, plain = false, works = false, based = false;
  let gone: (() => void) | null = null;
  const sides: string[] = [];
  const core: KitCore = {
    api: deps.api,
    id: deps.id,
    setting: (name) => readKitSettings(deps.auth, kit)[name],
    profile: () => (deps.auth === undefined || deps.auth === '' ? null : kitProfile(deps.auth, kit)),
    maybeSent: (message) => new MaybeSent(message),
    reply: (message, content, ctx, signal, everyone) => chatReply.run({ message, content, ...(everyone === true ? { everyone: true } : {}) }, ctx, signal),
    notes(kind) {
      // A kit reads and writes its own notes and no others: not the agent's memory, and not another kit's.
      if (!kind.startsWith(`${kit}.`) || !/^[a-z0-9][a-z0-9._-]{0,80}$/.test(kind)) throw new Error(`the kit ${kit} keeps notes only of its own kinds, which begin with "${kit}."`);
      return {
        put: (data) => { deps.notes.put(kind, data); },
        all: () => deps.notes.all(kind).flatMap((e) => (e.type === 'note' ? [e.data] : [])),
      };
    },
    keepImage: (bytes) => deps.keepImage(bytes),
    imageMaxBytes: deps.imageMaxBytes,
    say: (line) => { deps.say(line.startsWith(`[${kit}] `) ? line : `[${kit}] ${line}`); },
    species: () => { try { return deps.species(); } catch { return null; } },
    async call(name, args) {
      const hands = deps.hands?.(kit);
      // Asked from what one of this kit's tools started, the call belongs to that run; asked from elsewhere, as from a sensor, to none.
      const store = kitRuns.getStore();
      const run = store?.kit === kit ? store : undefined;
      const ctx = run?.ctx ?? hands?.ctx ?? null;
      if (hands === undefined || ctx === null) throw new Error(`${name} was not called: there is no running agent whose tools the kit ${kit} could call`);
      const callable = hands.tools.filter((t) => t.scripted === true && t.spec.name !== 'script' && !hands.own.includes(t.spec.name) && !hands.kits.includes(t.spec.name));
      const tool = callable.find((t) => t.spec.name === name);
      if (tool === undefined) {
        // Nothing began, and nothing is journaled: the kit is told, as a script is told of a tool it cannot call.
        const why = name === 'script' || hands.tools.some((t) => t.spec.name === name)
          ? `${name} cannot be called from a kit's tool${hands.own.includes(name) ? `: ${name} is of the kit ${kit} itself` : hands.kits.includes(name) ? `: ${name} is a kit's tool` : ''}`
          : `unknown tool: ${name}`;
        throw new Error(`${why}; a kit's tool can call: ${callable.map((t) => t.spec.name).join(', ') || 'nothing'}`);
      }
      if (run?.signal?.aborted === true) throw new Error(`${name} was not run: the tool that called it was stopped`);
      if (run !== undefined && run.calls >= SCRIPT_CALLS) throw new Error(`${name} was not run: a kit's tool may make ${SCRIPT_CALLS} calls`);
      if (run !== undefined) run.calls++;
      const within = run?.id === undefined ? `kit:${kit}` : `kit:${kit}/${run.id}`;
      const callId = `${within}/${run?.id === undefined ? crypto.randomUUID() : run.calls}`;
      appendEvent(ctx.journal, ctx.gen, { type: 'tool.intent', callId, name, args: journaled(args), within });
      let output: string, failed: { err: unknown } | null = null;
      try {
        output = String(await tool.run(mended(tool.spec.parameters, args), calledByCode(name, ctx), run?.signal, run?.id === undefined ? undefined : { id: run.id }));
      } catch (err) {
        failed = { err };
        output = `error: ${err instanceof Error ? err.message : String(err)}`;
      }
      appendEvent(ctx.journal, ctx.gen, { type: 'tool.result', callId, ok: failed === null, output: output.toWellFormed(), within });
      if (failed !== null) throw failed.err;
      return output;
    },
    async model(asked, signal) {
      if (deps.model === undefined) throw new Error(`the kit ${kit} asks the model where there is none`);
      if (typeof asked?.system !== 'string' || typeof asked.prompt !== 'string' || asked.prompt.trim() === '') throw new Error(`the kit ${kit} asks the model nothing: a request is a system text and a prompt`);
      if (asked.system.length + asked.prompt.length > MODEL_CHARS) throw new Error(`the kit ${kit} asks the model too much at once: ${asked.system.length + asked.prompt.length} characters, and a request holds ${MODEL_CHARS}`);
      const reply = await deps.model([{ role: 'system', content: asked.system }, { role: 'user', content: asked.prompt }], signal);
      // What it cost is counted with the agent's other requests (brain/costs-table.ts), under the kits' name.
      deps.notes.put(KIT_ASKED_KIND, { kit, ...(reply.usage === undefined ? {} : { usage: { ...reply.usage } }) });
      return reply.text;
    },
    db(spec) {
      if (based) throw new Error(`the kit ${kit} already has its database`);
      const where = deps.base;
      if (where === undefined) throw new Error(`the kit ${kit} asks for a database where there is none`);
      // What was inserted is a note of the table's own kind: the journal holds it whatever becomes of the directory.
      // The kind carries the table's own version, not the layout's: a layout that gains a table, or changes one, is filled again
      // from the notes of every table that did not change, and only a changed table begins empty.
      const kindOf = (table: string): string => `${kit}.db.${table}.v${spec.tables[table]?.version ?? 1}`;
      for (const table of Object.keys(spec.tables)) if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(kindOf(table))) throw new Error(`the table ${table} of the kit ${kit} has a name too long for its notes`);
      const tableOf = (table: string): string => { if (!(table in spec.tables)) throw new Error(`the kit ${kit} has no table ${table}; it has: ${Object.keys(spec.tables).join(', ')}`); return table; };
      based = true;
      const held = (table: string): { day: number; rows: Row[] }[] => deps.notes.all(kindOf(table)).flatMap((e) => {
        const rows = e.type === 'note' ? (e.data as { rows?: unknown } | null)?.rows : undefined;
        return Array.isArray(rows) ? [{ day: toRayDay(e.ts), rows: rows as Row[] }] : [];
      });
      let open: Base | null = null;
      /** The base, opened when it is first needed and again after the database was away: with every row the journal holds beyond its tables. */
      const base = (): Base => {
        if (open !== null) return open;
        const ray = where.ray();
        if (ray === null) throw new Error(`the database is away: the kit ${kit} cannot ask its tables now`);
        const made = openBase(ray, where.memory, `kit-${kit}`, spec);
        for (const table of Object.keys(spec.tables)) made.catchUp(table, held(table));
        return open = made;
      };
      /** A question, asked once more of tables mounted anew when it fails: a database started again has the files and not the names. */
      const asked = <T>(of: (b: Base) => T): T => {
        try { return of(base()); } catch (err) { if (open === null) throw err; open = null; return of(base()); }
      };
      return {
        insert(table, rows) {
          if (rows.length === 0) return;
          deps.notes.put(kindOf(tableOf(table)), { rows });
          // Opening brings the tables up to the journal, this insert included; an open base is added to directly.
          // What fails here is made good at the next opening, from the note: the insert is never given twice.
          try { if (open === null) base(); else open.insert(table, rows); } catch { open = null; try { base(); } catch { /* away: the journal holds the rows */ } }
        },
        ask: (source) => asked((b) => b.ask(source)),
        count: (table) => asked((b) => b.count(tableOf(table))),
      };
    },
    worker(spec) {
      if (works) throw new Error(`the kit ${kit} already brought its kind of worker`);
      if (typeof spec?.ready !== 'function' || typeof spec.turn !== 'function') throw new Error(`the kit ${kit} brings a worker without \`ready\` and \`turn\``);
      works = true;
      const quota = spec.quota;
      gone = deps.worker({ name: kit, ready: () => spec.ready(), turn: (turn) => spec.turn(turn), ...(typeof quota === 'function' ? { quota: () => quota() } : {}) }, spec.tiers);
      return {
        program: (name) => program(name),
        promptOf: (journal, fresh) => promptOf(journal, fresh),
        scribe: (journal) => scribe(journal, deps.gen),
        runLines: (argv, cwd, env, signal, line, idleMs) => runLines(argv, cwd, env, signal, line, idleMs),
        endedFromHere: (ran, spec_, said, session) => endedFromHere(ran, spec_, said, session),
        saysLimit: (message) => saysLimit(message),
      };
    },
    line() {
      if (brought) throw new Error(`the kit ${kit} brings a chat service, and tells of everything through it`);
      plain = true;
      KIT_SENSOR_NAMES.add(kit);
      const source = `agent:${kit}`;
      return {
        emit: (text, o) => {
          // What a kit tells is shown to the agent as it is: it is words, and there are some.
          if (typeof text !== 'string' || text.trim() === '') throw new Error(`the kit ${kit} told of nothing: what it tells is text`);
          const emit = deps.emit();
          if (emit === null) throw new Error(`the kit ${kit} spoke before the body listened: a kit tells from its sensor, not while it loads`);
          const about = aboutOf(o?.about);
          if (about !== null && !deps.concerns(about)) { deps.notes.put(QUIET_KIND, { source, about, text }); return; }
          if (typeof o?.glance === 'string' && o.glance.trim() !== '') { emit({ source, text, overheard: `A notice. ${o.glance.trim()}`.slice(0, 2000) }); return; }
          if (about !== null && deps.gathering !== undefined) { deps.notes.put(GATHERING_KIND, { source, about, text }); return; }
          // Said to the agent, and not only of its work: told now, after what was gathered before it.
          emit(withWaiting({ source, text }, about === null ? deps.gathering?.(source) ?? [] : []));
        },
        glances: true,
        delivered: () => [
          ...deps.delivered([source]).flatMap((e) => {
            if (e.type === 'stimulus') return [{ source: e.source, text: e.text }];
            // Set down for a glance: told all the same, whatever the glance made of it.
            const d = e.type === 'note' ? e.data as { source?: unknown; text?: unknown } | null : null;
            return d !== null && d.source === source && typeof d.text === 'string' ? [{ source, text: d.text }] : [];
          }),
          ...[QUIET_KIND, GATHERING_KIND].flatMap((kind) => deps.notes.all(kind)).flatMap((e) => {
            const d = e.type === 'note' ? e.data as { source?: unknown; text?: unknown } | null : null;
            return d !== null && typeof d === 'object' && d.source === source && typeof d.text === 'string' ? [{ source, text: d.text }] : [];
          }),
        ],
      };
    },
    chat(spec) {
      if (plain) throw new Error(`the kit ${kit} has a plain line into the agent, and a chat service would tell under the same source`);
      if (brought) throw new Error(`the kit ${kit} brings one chat service, under its own name`);
      brought = true;
      const source = `agent:${kit}`;
      const ownerSource = `owner:${kit}`;
      const words: ChatWords = {
        title: spec.title, name: kit, kinds: spec.kinds, source, ownerSource, channels: spec.channels,
        reply: 'chat_reply', ...(spec.service.history === undefined ? {} : { history: 'chat_history' }),
      };
      register({ ...spec.service, name: kit });
      // No message from the inbox arrives under a source this service journals under: it reads its own place back from those.
      KIT_SENSOR_NAMES.add(kit);
      // The attention is made when the first message comes: by then the body's sensors have started, and a kit loads before they do.
      let attention: Chat | null = null;
      let owners: ReturnType<CoreDeps['owners']> | null = null;
      const ownersNow = () => owners ??= deps.owners(kit);
      const emitNow = (s: Stimulus): void => {
        const emit = deps.emit();
        if (emit === null) throw new Error(`the kit ${kit} spoke before the body listened: a kit takes messages from its sensor, not while it loads`);
        emit(s);
      };
      const room = (): Chat => attention ??= chat({
        words, emit: emitNow, ...(spec.now === undefined ? {} : { now: spec.now }), ownName: spec.ownName ?? (() => ''),
        who: (speakers) => deps.who(kit, speakers),
        ...(spec.entered === undefined && spec.members === undefined ? {} : { entered: async (place: { id: string; name: string }) => {
          const said = deps.entered(kit, place, spec.members === undefined ? null : await spec.members(place));
          return spec.entered === undefined ? said : spec.entered(said, place);
        } }),
        peer: deps.peer(kit), mode: (channel) => deps.mode(kit, channel), heard: deps.heard(kit), owners: ownersNow(),
      });
      return {
        // Whose word it is, is never the kit's to say: what it set on the message is replaced by what the body holds.
        take: (m) => room().take({ ...m, owner: false }),
        paused: () => { attention?.paused(); },
        notify: (sender, text) => { const owner = ownersNow().is(sender); emitNow({ source: owner ? ownerSource : source, text: text(owner) }); },
        isOwner: (id) => ownersNow().is(id),
        delivered: () => deps.delivered([source, ownerSource]).flatMap((e) => (e.type === 'stimulus' ? [{ source: e.source, text: ownLines(e.text) }] : [])),
        revise: (id, line) => { attention?.revise(id, line); },
        forget: (id) => { attention?.forget(id); },
        tell: (text) => { room().tell(text); },
        joined: (place) => room().joined(place),
        mode: (place) => deps.mode(kit, place),
        side(name) {
          if (!/^[a-z]{1,20}$/.test(name)) throw new Error('a side line is named in a few small letters');
          const side = `agent:${kit}-${name}`;
          KIT_SENSOR_NAMES.add(`${kit}-${name}`);
          sides.push(`${kit}-${name}`);
          return {
            emit: (text, o) => { emitNow({ source: side, text, ...(typeof o?.glance === 'string' && o.glance.trim() !== '' ? { overheard: o.glance.slice(0, 2000) } : {}) }); },
            delivered: () => deps.delivered([side]).flatMap((e) => {
              if (e.type === 'stimulus') return [{ source: e.source, text: e.text }];
              // Set down for a glance: told all the same, whatever the glance made of it.
              const d = e.type === 'note' ? e.data as { source?: unknown; text?: unknown } | null : null;
              return d !== null && d.source === side && typeof d.text === 'string' ? [{ source: side, text: d.text }] : [];
            }),
          };
        },
      };
    },
  };
  return { core, dispose: () => { if (brought) unregister(kit); gone?.(); KIT_SENSOR_NAMES.delete(kit); for (const side of sides.splice(0)) KIT_SENSOR_NAMES.delete(side); } };
}

/** The core of a kit read where there is no agent to bring anything to: a check, a test of the loader. */
export function noCore(api: number): KitCore {
  const no = (): never => { throw new Error('this kit is read where there is no running agent: nothing can be brought to it here'); };
  return {
    api, id: '', setting: () => undefined, profile: () => null, maybeSent: (message) => new MaybeSent(message), chat: no, line: no, species: () => null, worker: no, db: no, model: no, reply: no, notes: no, keepImage: no, imageMaxBytes: 0, say: () => {},
    call: async (name) => { throw new Error(`${name} was not called: this kit is read where there is no running agent whose tools it could call`); },
  };
}
