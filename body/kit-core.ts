import { WHO_SPEAKS } from '../brain/owned';
import type { JournalEvent } from '../brain/journal';
import { chat, type Chat, type ChatMessage, type ChatWords, type Mode, type Speaker } from './chat';
import { MaybeSent, chatReply, register, unregister, type ChatService } from './chat-tools';
import type { Stimulus } from './sensors';
import type { ToolContext } from './tools';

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
  /** Whether unaddressed channel talk may wake the agent, once it pauses. On unless said otherwise. */
  ambient?: boolean;
  /** The agent's own name there, for finding it written out. */
  ownName?: () => string;
  /**
   * Given, a group or channel is set down as a place the first time something is heard from it,
   * and what the body says of that is said with its first message. The kit may add to it what only
   * the service knows of the place.
   */
  entered?: (said: string, place: { id: string; name: string }) => string;
  /** The time, for a test of the kit that must let a pause pass. */
  now?: () => number;
  service: KitService;
}

/** One service's line into the agent, as its kit holds it. */
/** A message as a kit hands it over: all the engine takes, but for whose word it is. A kit has no place to say that. */
export type KitMessage = Omit<ChatMessage, 'owner'>;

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
}

export interface KitCore {
  /** The number of this promise, as the kit's manifest names the one it was written for. */
  api: number;
  /** The agent's id in its install, for what must be unique to it, such as a request id. */
  id: string;
  /** A setting of the owner's, by its name in the environment. Only the names the kit's manifest lists in `settings` are answered. */
  setting: (name: string) => string | undefined;
  /** An error for a send whose outcome is not known: the service may have taken it, and it is never repeated without looking. */
  maybeSent: (message: string) => Error;
  /** Brings a chat service, under the kit's own name. Once for a kit. */
  chat: (spec: KitChat) => ChatLine;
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
  /** Answers a message as `chat_reply` does: for a tool a kit keeps under an older name. */
  reply: (message: string, content: string, ctx: ToolContext, signal?: AbortSignal) => Promise<string>;
}

/** What the body gives for a kit's core to be made of. Each is asked when it is used, not when the kit loads. */
export interface CoreDeps {
  api: number;
  id: string;
  /** Where a stimulus goes, or null while the body's sensors have not started. */
  emit: () => ((s: Stimulus) => void) | null;
  owners: (service: string, settled: string[]) => { is: (id: string) => boolean; claim: (m: ChatMessage) => boolean; any: () => boolean };
  who: (service: string, speakers: Speaker[]) => string;
  peer: (service: string) => (sender: { id: string; name: string }) => boolean;
  mode: (service: string, channel: { id: string; name: string }) => Mode;
  heard: (service: string) => (m: ChatMessage, how: 'own' | 'dm' | 'mention' | 'quote' | 'name' | 'follow' | 'none') => void;
  delivered: (sources: string[]) => JournalEvent[];
  /** Sets a place down as entered, and gives what is said of it (body/community.ts). */
  entered: (service: string, place: { id: string; name: string }) => string;
  notes: { put: (kind: string, data: unknown) => void; all: (kind: string) => JournalEvent[] };
  keepImage: (bytes: Buffer) => Promise<string>;
  imageMaxBytes: number;
  say: (line: string) => void;
}

/** A stimulus as far as the service's own lines go: what the body added of who spoke is the agent's knowledge, and no kit's to read. */
const ownLines = (text: string): string => { const at = text.indexOf(`\n${WHO_SPEAKS}`); return at < 0 ? text : text.slice(0, at); };

/**
 * The core one kit is handed, and how what it brought through it is taken away again when the kit
 * is dropped or read anew.
 */
export function kitCore(kit: string, manifest: Record<string, unknown>, deps: CoreDeps): { core: KitCore; dispose: () => void } {
  const settings = new Set(Array.isArray(manifest.settings) ? manifest.settings.map(String) : []);
  const ownerSetting = typeof manifest.owner === 'string' && manifest.owner !== '' ? manifest.owner : undefined;
  // What says who the owner is, is not a kit's to read, even when its manifest lists it.
  if (ownerSetting !== undefined) settings.delete(ownerSetting);
  let brought = false;
  const core: KitCore = {
    api: deps.api,
    id: deps.id,
    setting: (name) => (settings.has(name) ? process.env[name] : undefined),
    maybeSent: (message) => new MaybeSent(message),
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
    reply: (message, content, ctx, signal) => chatReply.run({ message, content }, ctx, signal),
    chat(spec) {
      if (brought) throw new Error(`the kit ${kit} brings one chat service, under its own name`);
      brought = true;
      const source = `agent:${kit}`;
      const ownerSource = `owner:${kit}`;
      // The owner's accounts there, as the owner's own setting names them. Which setting it is, the kit's manifest says (`owner`); the body reads it, and the kit never does.
      const settled = ownerSetting === undefined ? [] : (process.env[ownerSetting] ?? '').split(/[\s,]+/).filter((id) => id !== '');
      const words: ChatWords = {
        title: spec.title, name: kit, kinds: spec.kinds, source, ownerSource, channels: spec.channels,
        reply: 'chat_reply', ...(spec.service.history === undefined ? {} : { history: 'chat_history' }),
      };
      register({ ...spec.service, name: kit });
      // The attention is made when the first message comes: by then the body's sensors have started, and a kit loads before they do.
      let attention: Chat | null = null;
      let owners: ReturnType<CoreDeps['owners']> | null = null;
      const ownersNow = () => owners ??= deps.owners(kit, settled);
      const emitNow = (s: Stimulus): void => {
        const emit = deps.emit();
        if (emit === null) throw new Error(`the kit ${kit} spoke before the body listened: a kit takes messages from its sensor, not while it loads`);
        emit(s);
      };
      const room = (): Chat => attention ??= chat({
        words, emit: emitNow, ...(spec.now === undefined ? {} : { now: spec.now }), ambient: spec.ambient !== false, ownName: spec.ownName ?? (() => ''),
        who: (speakers) => deps.who(kit, speakers),
        ...(spec.entered === undefined ? {} : { entered: async (place: { id: string; name: string }) => spec.entered!(deps.entered(kit, place), place) }),
        peer: deps.peer(kit), mode: (channel) => deps.mode(kit, channel), heard: deps.heard(kit), owners: ownersNow(),
      });
      return {
        // Whose word it is, is never the kit's to say: what it set on the message is replaced by what the body holds.
        take: (m) => room().take({ ...m, owner: m.sender !== undefined && settled.includes(m.sender.id) }),
        paused: () => { attention?.paused(); },
        notify: (sender, text) => { const owner = ownersNow().is(sender); emitNow({ source: owner ? ownerSource : source, text: text(owner) }); },
        isOwner: (id) => ownersNow().is(id),
        delivered: () => deps.delivered([source, ownerSource]).flatMap((e) => (e.type === 'stimulus' ? [{ source: e.source, text: ownLines(e.text) }] : [])),
        revise: (id, line) => { attention?.revise(id, line); },
        forget: (id) => { attention?.forget(id); },
        tell: (text) => { room().tell(text); },
      };
    },
  };
  return { core, dispose: () => { if (brought) unregister(kit); } };
}

/** The core of a kit read where there is no agent to bring anything to: a check, a test of the loader. */
export function noCore(api: number): KitCore {
  const no = (): never => { throw new Error('this kit is read where there is no running agent: nothing can be brought to it here'); };
  return { api, id: '', setting: () => undefined, maybeSent: (message) => new MaybeSent(message), chat: no, reply: no, notes: no, keepImage: no, imageMaxBytes: 0, say: () => {} };
}
