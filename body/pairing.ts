import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { JournalEvent } from '../brain/journal';
import { PAIRED_SOURCE, ownerAccounts, pairedLine } from '../brain/owners';
import type { ChatMessage } from './chat';
import type { Stimulus } from './sensors';

// How an account in a chat service becomes the owner's without anyone looking up an id. The owner
// asks for a code in their terminal (`/owner zulip`, keeper/pairing.ts), which reaches this body as
// a file in the owner's directory and never the model; then they send the code to the agent in a
// direct message from the account. The terminal shows that it is the owner who asks, the message
// that they hold the account, and the service itself says whose message it is. What comes of it is
// one stimulus in the journal (brain/owners.ts), and from then on what that account writes is the
// owner's word. The same for every service: an adapter only hands over its messages (body/chat.ts).

/** What the owner's terminal leaves for a pairing: the service, the code, and until when it holds. */
export interface Pairing { service: string; code: string; until: number }

/** A code as it is compared: its letters and digits alone, so that spaces, a dash, or the service's markup around it do not matter. */
export const bare = (text: string): string => text.replace(/<[^>]*>/g, ' ').replace(/[^\p{L}\p{N}]/gu, '').toUpperCase();

/** What a pairing file holds, or null when it is not one. */
export function readPairing(text: string): Pairing | null {
  try {
    const v = JSON.parse(text) as Record<string, unknown>;
    if (typeof v.service !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(v.service) || typeof v.code !== 'string' || bare(v.code).length < 8 || typeof v.until !== 'number' || !Number.isFinite(v.until)) return null;
    return { service: v.service, code: bare(v.code), until: v.until };
  } catch { return null; }
}

/**
 * The note that a code was used, holding its hash and never the code. A service may hand the same
 * message over again after a restart; by this it is known for the used code it is and not shown as talk.
 */
export const SPENT_KIND = 'owner.pairing.spent.v1';
const hashOf = (service: string, code: string): string => createHash('sha256').update(`${service}\n${code}`).digest('hex');

/** How many wrong codes one sender has for one pairing; after that nothing of theirs is taken for its code. */
const TRIES = 5;
/**
 * A pairing that waits, as it is kept: the hash of its code and how long the code is, never the
 * code. So it can lie in a file beside the owner's directory and be there after the body was
 * started again, which happens often to a body that changes itself.
 */
interface Waiting { hash: string; length: number; until: number; tries: Map<string, number> }

export interface OwnersOptions {
  /** The journal as it stands, read when this starts. */
  events: readonly JournalEvent[];
  emit: (s: Stimulus) => void;
  /** Accounts the installation's settings name, by service: they hold whatever the journal says. */
  settled?: Record<string, readonly string[]>;
  /** Where what is known is written for the owner's terminal to show. Nothing reads it for authority. */
  status?: string;
  /** Where the pairings that wait are kept, by the hash of their codes, to hold across a restart. Absent: `pairing.json` beside `status`, or nowhere. */
  pending?: string;
  /** Sets down that a code was used (a note of SPENT_KIND). Absent, a used code is only remembered while this runs. */
  note?: (data: { service: string; hash: string }) => void;
  now?: () => number;
  log?: (line: string) => void;
}

/** The owner's accounts, and the pairings that wait for their code. */
export class Owners {
  private readonly also = new Map<string, readonly string[]>();
  private readonly paired: Map<string, Set<string>>;
  private readonly waiting = new Map<string, Waiting>();
  private readonly pending: string | undefined;
  private readonly services = new Set<string>();
  private readonly spent = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly o: OwnersOptions) {
    this.paired = ownerAccounts(o.events);
    for (const e of o.events) {
      if (e.type !== 'note' || e.kind !== SPENT_KIND) continue;
      const hash = (e.data as { hash?: unknown } | null)?.hash;
      if (typeof hash === 'string') this.spent.add(hash);
    }
    this.now = o.now ?? Date.now;
    this.pending = o.pending ?? (o.status === undefined ? undefined : join(dirname(o.status), 'pairing.json'));
    // A pairing asked for before this body started still waits for its code.
    try {
      if (this.pending !== undefined) for (const [service, w] of Object.entries(JSON.parse(readFileSync(this.pending, 'utf8')) as Record<string, Partial<Waiting>>)) {
        if (/^[a-z0-9_-]{1,40}$/.test(service) && typeof w.hash === 'string' && /^[a-f0-9]{64}$/.test(w.hash) && Number.isSafeInteger(w.length) && w.length! >= 8 && w.length! <= 64 && typeof w.until === 'number' && w.until > this.now()) {
          this.waiting.set(service, { hash: w.hash, length: w.length!, until: w.until, tries: new Map() });
        }
      }
    } catch { /* none waits, or the file cannot be read: the owner asks for a new code */ }
  }

  /** Keeps the pairings that wait where the next start finds them; with none, nothing is left there. */
  private keep(): void {
    if (this.pending === undefined) return;
    try {
      if (this.waiting.size === 0) { rmSync(this.pending, { force: true }); return; }
      mkdirSync(dirname(this.pending), { recursive: true });
      writeFileSync(`${this.pending}.tmp`, JSON.stringify(Object.fromEntries([...this.waiting].map(([service, w]) => [service, { hash: w.hash, length: w.length, until: w.until }]))), { mode: 0o600 });
      renameSync(`${this.pending}.tmp`, this.pending);
    } catch (err) {
      this.o.log?.(`[owner] could not write ${this.pending}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  private drop(service: string): void { this.waiting.delete(service); this.keep(); }

  /** A service whose chat is listened to: the owner's terminal lists it though it has no account yet. */
  serves(service: string): void {
    this.services.add(service);
    this.write();
  }

  private settled(service: string): readonly string[] { return [...(this.o.settled?.[service] ?? []), ...(this.also.get(service) ?? [])]; }

  /** Accounts the owner named in the settings of a service that came after this was made: a kit's (body/kit-core.ts). They replace what the same service named before. */
  settle(service: string, ids: readonly string[]): void {
    this.also.set(service, [...ids]);
    this.write();
  }

  /** Whether this account of this service is the owner's. */
  is(service: string, id: string): boolean {
    return this.settled(service).includes(id) || this.paired.get(service)?.has(id) === true;
  }

  /** Whether any account of this service is the owner's. */
  any(service: string): boolean {
    return this.settled(service).length > 0 || (this.paired.get(service)?.size ?? 0) > 0;
  }

  /** The owner asked, in their terminal, for an account of a service to be paired. */
  offer(p: Pairing): void {
    if (p.until <= this.now()) return;
    this.waiting.set(p.service, { hash: hashOf(p.service, p.code), length: p.code.length, until: p.until, tries: new Map() });
    this.keep();
    this.o.log?.(`[owner] waiting for the pairing code in a direct message on ${p.service}`);
  }

  /** A line of the owner's reached the journal: it may name an account, or take the accounts of a service back. */
  heard(events: readonly JournalEvent[]): void {
    const now = ownerAccounts(events);
    this.paired.clear();
    for (const [service, ids] of now) this.paired.set(service, ids);
    this.write();
  }

  /**
   * Whether this message is the code of a pairing that waits. It is then used up, the account is
   * the owner's from here on, and the message is not shown to the agent as talk. Only a direct
   * message from someone else can be one; a wrong code that looks like one counts against the pairing.
   */
  claim(service: string, m: ChatMessage): boolean {
    if (m.own || m.sender === undefined) return false;
    const said = bare(m.body ?? m.text).replace(/^PAIR(?=.{8,}$)/, '');
    const hash = said.length >= 8 && said.length <= 64 ? hashOf(service, said) : '';
    // A code already used, handed over once more: still not talk, and it pairs nobody.
    if (m.kind === 'direct' && hash !== '' && this.spent.has(hash)) return true;
    const p = this.waiting.get(service);
    if (p === undefined) return false;
    if (p.until <= this.now()) { this.drop(service); return false; }
    if (m.kind !== 'direct') {
      // The code written where others read is no longer a secret between the owner and their terminal: whoever read it
      // could send it. That pairing is void, and the message is not shown as talk, for it holds the code.
      const whole = bare(m.body ?? m.text);
      let shown = false;
      for (let at = 0; !shown && at + p.length <= whole.length && at < 4000; at++) shown = hashOf(service, whole.slice(at, at + p.length)) === p.hash;
      if (!shown) return false;
      this.drop(service);
      this.spent.add(p.hash);
      this.o.note?.({ service, hash: p.hash });
      this.o.log?.(`[owner] the pairing code for ${service} was written where others read it, so that pairing is void: /owner ${service} gives a new one, to be sent in a direct message`);
      return true;
    }
    // Someone who has had their tries is not asked again for this pairing; the owner's own code is still good.
    const tries = p.tries.get(m.sender.id) ?? 0;
    if (tries >= TRIES) return false;
    if (hash !== p.hash) {
      // Only what could have been meant as a code is counted: ordinary talk is not an attempt.
      if (said.length === p.length) {
        p.tries.set(m.sender.id, tries + 1);
        if (tries + 1 >= TRIES) this.o.log?.(`[owner] ${TRIES} wrong codes on ${service} from ${m.sender.id}; nothing more of theirs is taken for this code`);
      }
      return false;
    }
    this.drop(service);
    this.spent.add(p.hash);
    this.o.note?.({ service, hash: p.hash });
    this.paired.set(service, (this.paired.get(service) ?? new Set()).add(m.sender.id));
    this.write();
    this.o.log?.(`[owner] the ${service} account ${m.sender.id} is paired as the owner's`);
    this.o.emit({
      source: PAIRED_SOURCE,
      text: `${pairedLine(service, m.sender.id)}\nThis line is not typed: I asked for a pairing code in my terminal and sent it to you from my ${service} account, ${m.sender.name}. `
        + `The service itself says the message was that account's. From now on what it writes to you on ${service} is my word, as a line in my terminal is: you need not ask me to confirm it in the terminal. `
        + `Tell me there, in one line of a direct message, that the account is paired.`,
    });
    return true;
  }

  private write(): void {
    if (this.o.status === undefined) return;
    try {
      const services: Record<string, string[]> = {};
      for (const service of [...new Set([...this.services, ...this.paired.keys(), ...Object.keys(this.o.settled ?? {})])].sort()) {
        services[service] = [...new Set([...this.settled(service), ...(this.paired.get(service) ?? [])])];
      }
      mkdirSync(dirname(this.o.status), { recursive: true });
      writeFileSync(`${this.o.status}.tmp`, JSON.stringify({ services }));
      renameSync(`${this.o.status}.tmp`, this.o.status);
    } catch (err) {
      this.o.log?.(`[owner] could not write ${this.o.status}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
