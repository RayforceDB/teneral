import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { serviceOf } from './chat-tools';
import { kitCore, type CoreDeps } from './kit-core';
import { KIT_API, installedCopy } from './kits';
import type { ToolContext } from './tools';

// Who answers the door while the agent is being changed.
//
// A generation that asks for a mutation ends, and the next one starts when the gates have judged the
// change: two minutes, or forty. No body runs meanwhile, and an owner who wrote to the agent in a chat
// got nothing. The stem starts this beside the gates and stops it when they are done. It looks at the
// owner's direct conversation, and when they write it says once that the agent is changing itself.
//
// It only reads, and sends that one line. It is not the agent's ear: it starts no listener of a kit,
// moves no cursor and writes nothing in the journal, so the message reaches the next body as any other
// does. That it is the owner's, and theirs alone to read, the service itself says (`noticeTarget`).
// A service that lacks it, or the history of a conversation, is passed over.

const LOOK_MS = 10_000, ASK_MS = 20_000;
/** A line that never came to be stopped, for its stem was killed, ends by itself. */
const LONGEST_MS = 3 * 60 * 60_000;

/** The process id of the stem that started this: without it, or under another parent, nothing is done. */
const STEM_PID = 'TENERAL_PORTER_STEM';

export const NOTICE = 'I am changing myself: a new version of me is being tested, and until that is over I cannot answer. Your message is kept, and I read it when I am back. This is an automatic line.';

export interface PorterDeps {
  /** The owner's accounts, by service. */
  owners: Record<string, string[]>;
  service?: typeof serviceOf;
  say?: (line: string) => void;
  signal: AbortSignal;
  lookMs?: number;
}

/** Watches the owner's direct conversations until the owner was told on one of them, or `signal` ends it. True when they were told. */
export async function attend(d: PorterDeps): Promise<boolean> {
  const find = d.service ?? serviceOf;
  /** The messages seen so far in each conversation. What stood there at the first look was for the body before. */
  const seen = new Map<string, Set<string>>();
  while (!d.signal.aborted) {
    for (const [name, accounts] of Object.entries(d.owners)) {
      const service = find(name);
      if (service?.history === undefined || service.noticeTarget === undefined) continue;
      for (const user of accounts) {
        const key = `${name}:${user}`, stop = AbortSignal.any([d.signal, AbortSignal.timeout(ASK_MS)]);
        try {
          // A message is named `<service>:<id>` in every history (body/chat-tools.ts).
          const ids = [...(await service.history({} as ToolContext, { user })).matchAll(new RegExp(`"message":\\s*"${name}:([A-Za-z0-9_.-]{1,80})"`, 'g'))].map((m) => m[1]!);
          const before = seen.get(key);
          if (before === undefined) { seen.set(key, new Set(ids)); continue; }
          // New is only what stands after the newest message seen before. A history is the last so many messages: when one is
          // taken back, an older one comes into sight at its other end. With none of the seen left nothing can be told apart.
          const last = ids.findLastIndex((one) => before.has(one));
          const fresh = last < 0 && before.size > 0 ? [] : ids.slice(last + 1);
          for (const id of fresh.reverse()) {
            const target = await service.noticeTarget(id, stop);
            if (target === undefined || d.signal.aborted) continue;
            // Said once whatever comes of it: a line that may have arrived is not sent again.
            try { await target.send(NOTICE, stop); d.say?.(`[porter] your owner wrote on ${name}, and was told that a change is being tested`); }
            catch (err) { d.say?.(`[porter] your owner wrote on ${name}, and the line to them may not have been sent: ${err instanceof Error ? err.message : String(err)}`); }
            return true;
          }
          // Only now: were one of them not to be asked about, all are looked at again.
          for (const id of ids) before.add(id);
        } catch { /* not reached now: looked at again */ }
      }
    }
    await new Promise<void>((done) => {
      const over = (): void => { clearTimeout(timer); d.signal.removeEventListener('abort', over); done(); };
      const timer = setTimeout(over, d.lookMs ?? LOOK_MS);
      d.signal.addEventListener('abort', over);
    });
  }
  return false;
}

/** The owner's accounts as the last body left them beside the owner's channel (body/pairing.ts). */
export function accountsIn(file: string): Record<string, string[]> {
  try {
    const services = (JSON.parse(readFileSync(file, 'utf8')) as { services?: unknown }).services;
    if (typeof services !== 'object' || services === null) return {};
    return Object.fromEntries(Object.entries(services).flatMap(([name, ids]) => (Array.isArray(ids) && ids.length > 0 ? [[name, ids.filter((id): id is string => typeof id === 'string')]] : [])));
  } catch { return {}; }
}

/** What a kit is given here: its settings and the owner's accounts. Nothing it keeps is read, and nothing it says is kept. */
export function quietCore(kit: string, owners: Record<string, string[]>, auth?: string) {
  const none = (): never => { throw new Error('no agent runs now'); };
  return kitCore(kit, {
    api: KIT_API, id: '', gen: '', ...(auth === undefined ? {} : { auth }), emit: () => null,
    owners: (service) => ({ is: (id) => owners[service]?.includes(id) === true, claim: () => false, any: () => (owners[service]?.length ?? 0) > 0 }),
    who: () => '', peer: () => () => false, mode: () => 'muted', heard: () => () => {}, delivered: () => [], concerns: () => false, entered: () => '',
    notes: { put: () => {}, all: () => [] }, keepImage: async () => '', imageMaxBytes: 0, say: () => {}, species: () => null, worker: none,
  } satisfies CoreDeps).core;
}

if (import.meta.main) {
  const { TENERAL_WORKSPACE: workspace = '', TENERAL_OWNER: owner = '', TENERAL_JOURNAL: journal = '', TENERAL_AUTH: auth } = process.env;
  const owners = accountsIn(join(owner, '..', 'owners.json'));
  const kits = join(dirname(workspace), 'kits');
  const over = new AbortController();
  // The stem that started this may be killed without a word, also before this line is reached: so it says who it is.
  const stem = Number(process.env[STEM_PID]);
  const orphaned = (): void => { if (process.ppid !== stem) process.exit(0); };
  orphaned();
  setInterval(orphaned, 2_000).unref();
  setTimeout(() => process.exit(0), LONGEST_MS).unref();
  process.on('SIGTERM', () => { over.abort(); process.exit(0); });
  for (const name of Object.keys(owners)) {
    // As the body that just ended had it laid out and checked. None is laid out or marked here: the next body reads those marks.
    const kit = installedCopy(kits, name);
    if (kit === null) continue;
    try {
      const made = (await import(kit.entry) as { default?: unknown }).default;
      if (typeof made === 'function') await (made as (env: unknown) => unknown)({ dir: kit.dir, workspace, journal, fetched: {}, core: quietCore(name, owners, auth) });
    } catch (err) { console.error(`[porter] the kit ${name} could not be read: ${err instanceof Error ? err.message : String(err)}`); }
  }
  await attend({ owners, say: (line) => console.error(line), signal: over.signal });
  process.exit(0);
}
