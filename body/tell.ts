import { appendEvent } from '../brain/journal';
import { PAIRED_SOURCE, ownerAccounts } from '../brain/owners';
import type { Past } from '../brain/past';
import { MaybeSent, parts, serviceOf } from './chat-tools';
import type { ToolContext } from './tools';

// What the owner is told in their chat when the agent cannot speak.
//
// Everything the agent says in a chat is said by its model, through a tool. When the provider refuses
// the model there is nobody to say that: the reason stood in the terminal, and an owner who had
// written from a chat saw an agent that had fallen silent. This is said by the body itself, with no
// model asked, in a direct message to the owner's own account and to nobody else.
//
// Once for each trouble, however often it is tried again and also over a restart: what was said is a
// note. When the agent answers again after that, this is said too.

/** `{ about, to }`: the owner was told of a trouble in a chat. `{ about, over: true }`: it is over. */
export const TOLD_KIND = 'owner.told.v1';
/** Of texts left out one after another the owner hears once in this long: each is in their terminal too. */
export const ASIDE_MS = 60 * 60_000;
const SEND_MS = 20_000;

export interface TellDeps {
  journal: string;
  gen: string;
  past: Pick<Past, 'notes' | 'stimuli'>;
  ctx: ToolContext;
  say?: (line: string) => void;
  now?: () => number;
}

/** Sends one text to the owner's own account: where they wrote last, else on another service they are known on. Null when there is none, or none took it. */
export async function toOwner(d: Omit<TellDeps, 'gen' | 'journal'>, text: string): Promise<string | null> {
  const accounts = ownerAccounts(d.past.stimuli(['terminal', PAIRED_SOURCE]));
  const last = d.past.stimuli([...accounts.keys()].map((s) => `owner:${s}`)).at(-1);
  const wrote = last?.type === 'stimulus' ? last.source.slice('owner:'.length) : '';
  for (const name of [...accounts.keys()].sort((a, b) => Number(b === wrote) - Number(a === wrote))) {
    const service = serviceOf(name), user = [...accounts.get(name)!].at(-1);
    if (service?.send === undefined || user === undefined) continue;
    try {
      for (const part of parts(text, service.limit)) await service.send(d.ctx, { user }, part, AbortSignal.timeout(SEND_MS));
      return name;
    } catch (err) {
      // It may have arrived: said twice is worse than said perhaps.
      if (err instanceof MaybeSent) return name;
      d.say?.(`[owner] the message to your owner on ${name} could not be sent: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return null;
}

/** What is told, one after another: two failures close together must not both find that nothing was said yet. */
export class Teller {
  private line: Promise<void> = Promise.resolve();
  constructor(private readonly d: TellDeps) {}

  /** The turns fail and the owner gets no answer. */
  stuck(why: string): Promise<void> {
    return this.next(async () => {
      await this.tell('stuck', `I cannot answer now: ${why}\nYour messages are kept. This was sent by my body, not by my model. I will say here when I answer again.`);
    }, () => this.latest('stuck')?.over === false);
  }

  /** A turn went through. */
  well(): Promise<void> {
    return this.next(async () => {
      this.put({ about: 'stuck', over: true });
      await toOwner(this.d, 'My model answers again.');
    }, () => this.latest('stuck')?.over !== false);
  }

  /** Something was left out so that the provider takes the conversation. */
  aside(what: string): Promise<void> {
    return this.next(async () => {
      await this.tell('aside', `My provider's safety filter refused our whole conversation. I left out ${what}, which I had read before, and it answers again. It stays in my journal, and nothing you wrote was left out.`);
    }, () => { const last = this.latest('aside'); return last !== null && (this.d.now?.() ?? Date.now()) - last.at < ASIDE_MS; });
  }

  private next(act: () => Promise<void>, unless: () => boolean): Promise<void> {
    this.line = this.line.then(async () => { if (!unless()) await act(); })
      .catch((err: unknown) => { this.d.say?.(`[owner] telling your owner failed: ${err instanceof Error ? err.message : String(err)}`); });
    return this.line;
  }

  private async tell(about: string, text: string): Promise<void> {
    const to = await toOwner(this.d, text);
    if (to !== null) this.put({ about, to });
  }

  private put(data: Record<string, unknown>): void { appendEvent(this.d.journal, this.d.gen, { type: 'note', kind: TOLD_KIND, data }); }

  private latest(about: string): { over: boolean; at: number } | null {
    const e = this.d.past.notes([TOLD_KIND]).findLast((n) => n.type === 'note' && (n.data as { about?: unknown } | null)?.about === about);
    return e?.type === 'note' ? { over: (e.data as { over?: unknown }).over === true, at: Date.parse(e.ts) } : null;
  }
}
