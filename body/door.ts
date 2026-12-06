import { chmodSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { DAY_MS, type JournalEvent } from '../brain/journal';
import type { Past } from '../brain/past';
import { healthBadge, healthFrom } from '../brain/health';
import { waitsBadge } from '../brain/known';
import { OVER_KIND, TROUBLE_KIND, troubles } from '../brain/trouble';
import { WORKING_KIND, workingBadge } from '../brain/working';
import { SUBAGENT_KIND } from '../brain/idle';
import { subagents } from './subagents';
import { memoryCommand } from '../keeper/memory';
import type { Chosen, TalliedBy } from '../brain/store';

// A door in the body for its owner's tools. The agent asks its past through the database. Its
// owner's page and terminal once read the journal's file whole, for every view: another reading of
// the same life, by other code, which could show an owner something else than the agent sees. A
// second client of the database would be no better: a question binds what it compares against
// under names the whole server shares, and two that ask at once would write over each other.
//
// So the body answers. It listens on a socket in the directory of its journal, on this machine
// alone, and answers what its owner's tools ask of its past with the very functions it asks
// itself (brain/past.ts). Reading only: nothing that is asked here writes, wakes the agent or is
// journaled. One line of JSON asks, one line answers.

/** Where the door is: beside the journal. */
export const doorAt = (journal: string): string => join(dirname(journal), 'past.sock');

/** The most of one text handed over, and of one list. */
const TEXT = 8_000;
const MOST = 300;
/** A memory is handed over whole: the longest the agent writes is under this. */
const MEMORY = 20_000;

const cut = (value: unknown, most = TEXT): string => { const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value); return text.length > most ? `${text.slice(0, most)}…` : text; };
const count = (value: unknown, usual: number, most: number): number => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? Math.min(value, most) : usual);
/** The moment a question is asked as of: the asker's own clock where it gives one, as its page is drawn by that. */
const at = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : Date.now());
const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});
const texts = (value: unknown, most: number): string[] | undefined => (Array.isArray(value) && value.length > 0 && value.length <= most && value.every((x) => typeof x === 'string' && x.length <= 200) ? value as string[] : undefined);

/** An event as the owner is shown it: what it is, and what it says, cut to size. */
export function eventOf(e: JournalEvent): Record<string, unknown> {
  const f = e as unknown as Record<string, unknown>;
  const base = { id: e.id, ts: e.ts, type: e.type };
  switch (e.type) {
    case 'stimulus': return { ...base, source: e.source, text: cut(e.text) };
    case 'assistant': return { ...base, text: cut(e.text), calls: Array.isArray(f.toolCalls) ? (f.toolCalls as { name?: unknown }[]).map((c) => String(c.name ?? '')) : [] };
    case 'tool.intent': return { ...base, name: e.name, text: cut(e.args, 2_000) };
    case 'tool.result': return { ...base, ok: f.ok === true, text: cut(f.output, 2_000) };
    case 'note': return { ...base, kind: e.kind, text: cut(e.data, 2_000) };
    default: return { ...base, text: cut(Object.fromEntries(Object.entries(f).filter(([key]) => !['v', 'id', 'ts', 'gen', 'type'].includes(key))), 2_000) };
  }
}

function chosen(raw: unknown): Chosen {
  const q = record(raw);
  const out: Chosen = {};
  if (typeof q.type === 'string' && q.type !== '' && q.type.length <= 64) out.type = q.type;
  const sources = texts(q.sources, 12), has = texts(q.has, 6);
  if (sources !== undefined) out.sources = sources;
  if (has !== undefined) out.has = has.filter((piece) => piece.trim().length >= 2);
  for (const key of ['since', 'until'] as const) if (typeof q[key] === 'string' && Number.isFinite(Date.parse(q[key] as string))) out[key] = new Date(Date.parse(q[key] as string)).toISOString();
  return out;
}

/** More events than a life names generations in: `before` is answered with all of them. */
const LIFE = 1_000_000;

/** What the body says of itself to what it answers: the generation it lives, and the characters of a request it works with now. */
export interface Living { gen: string; budget: () => number }

/** What one question is answered with. Throws for one that is not understood. */
export function answer(past: Past, ask: string, raw: unknown, living: Living): unknown {
  const a = record(raw);
  switch (ask) {
    case 'episodes': {
      // The stretches the conversation is cut into, the newest first, each with what is remembered of it.
      const { memories, quarantined, merges } = past.remembered();
      const all = past.episodes();
      const before = typeof a.before === 'string' ? a.before : '';
      const list = (before === '' ? all : all.filter((e) => e.end < before)).slice(-count(a.limit, 40, 200)).reverse();
      // A memory of several episodes stands for each of them: the widest that holds an episode's first event.
      const wider = (first: string, start: string): { level: number; title: string; id: string } | null => {
        let found: { level: number; title: string; id: string } | null = null;
        for (const m of merges) if (m.start <= start && m.end >= start && (found === null || m.level > found.level)) found = { level: m.level, title: cut(m.title, 200), id: m.id };
        return found;
      };
      return {
        total: all.length, remembered: memories.size, merges: merges.length,
        list: list.map((e) => {
          const m = memories.get(e.first), q = quarantined.get(e.first);
          return {
            first: e.first, last: e.last, start: e.start, end: e.end, chars: e.chars, events: e.toSeq - e.fromSeq,
            ...(m === undefined ? {} : { memory: { id: m.id, at: m.at, title: cut(m.title, 300), text: cut(m.text, MEMORY), outcome: m.outcome, ...(m.voices === undefined ? {} : { voices: m.voices }) } }),
            ...(q === undefined ? {} : { refused: cut(q.reason, 400) }),
            ...(wider(e.first, e.start) === null ? {} : { within: wider(e.first, e.start) }),
          };
        }),
      };
    }
    case 'merges': {
      const { merges } = past.remembered();
      return { list: merges.slice(-count(a.limit, 60, MOST)).reverse().map((m) => ({ id: m.id, at: m.at, level: m.level, start: m.start, end: m.end, from: m.from, to: m.to, title: cut(m.title, 300), text: cut(m.text, MEMORY), mechanical: m.mechanical === true })) };
    }
    case 'episode': {
      // One stretch, word for word.
      const found = past.episodes().find((e) => e.first === a.first);
      if (found === undefined) throw new Error('no episode begins with that event');
      const events = past.standingFrom(found.fromSeq, found.toSeq);
      return { first: found.first, start: found.start, end: found.end, total: events.length, events: events.slice(0, MOST).map(eventOf) };
    }
    case 'around': {
      if (typeof a.id !== 'string') throw new Error('around needs the id of an event');
      const found = past.around(a.id, count(a.before, 8, 60), count(a.after, 8, 60));
      return found === null ? { events: [], at: -1 } : { events: found.events.map(eventOf), at: found.at };
    }
    case 'known': {
      const held = past.known();
      const intention = (i: (typeof held.intentions)[number]): Record<string, unknown> => ({
        id: i.id, mark: i.mark, at: i.at, text: cut(i.text, 1_000), origin: i.origin ?? '', waits: i.waits, ...(i.to === undefined ? {} : { to: cut(i.to, 120) }),
        ...(i.reminderWithdrawal ? { reminderWithdrawal: i.reminderWithdrawal } : {}),
        ...(i.work === undefined ? {} : { work: { status: i.work.status, next: cut(i.work.next, 600), attempts: i.work.attempts, ...(i.work.evidence === undefined ? {} : { evidence: cut(i.work.evidence, 600) }) } }),
        ...(i.ended === undefined ? {} : { ended: i.ended, endedAt: i.endedAt ?? '' }),
      });
      return {
        facts: held.facts.slice(-MOST).reverse().map((f) => ({ id: f.id, mark: f.mark, at: f.at, text: cut(f.text, 1_000), source: f.source, episode: f.episode, ...(f.about === undefined ? {} : { about: cut(f.about, 120) }), ...(f.confirmed === undefined ? {} : { confirmed: f.confirmed }), ...(f.suspect === undefined ? {} : { suspect: cut(f.suspect, 200) }) })),
        intentions: held.intentions.slice(-MOST).reverse().map(intention),
        closed: held.closed.slice(-80).reverse().map(intention),
        counts: { facts: held.facts.length, intentions: held.intentions.length, closed: held.closed.length },
      };
    }
    case 'lessons':
      return { list: past.lessons().held.slice(-MOST).reverse().map((l) => ({ id: l.id, mark: l.mark, at: l.at, topic: cut(l.topic, 200), text: cut(l.text, 2_000), accepted: l.accepted !== undefined, expiresAt: l.expiresAt, conversation: l.conversation, checks: l.checks.map((c) => c.outcome) })) };
    case 'find': {
      // The same search the agent's `recall` makes.
      if (typeof a.question !== 'string' || a.question.trim() === '' || a.question.length > 400) throw new Error('find needs a question of at most 400 characters');
      return { by: past.by, list: past.find(a.question, { limit: count(a.limit, 10, 30) }).map((hit) => ({ ...eventOf(hit.event), kind: hit.kind, score: Math.round(hit.score * 1000) / 1000, terms: hit.terms.slice(0, 12) })) };
    }
    case 'chosen':
      return { list: past.chosen(chosen(a.q), a.oldest !== true, count(a.limit, 40, MOST)).map(eventOf) };
    case 'tallied': {
      const by = a.by === 'type' || a.by === 'source' || a.by === 'day' ? a.by as TalliedBy : null;
      return { rows: past.tallied(chosen(a.q), by).slice(0, MOST) };
    }
    case 'usage': {
      // What the requests cost, summed by the database, and how the memory stands: the owner's /usage.
      const now = at(a.now), held = past.known();
      return { ...past.costs(now, living.gen === '' ? null : living.gen), health: healthFrom(past, now, held), facts: held.facts.length, intentions: held.intentions.length };
    }
    case 'worker': {
      // Where a subagent of that name lives: its own journal is there, for whoever shows its steps.
      const found = typeof a.name === 'string' ? subagents(past.notes([SUBAGENT_KIND])).get(a.name) : undefined;
      return { worker: found === undefined ? null : { dir: found.dir } };
    }
    case 'survey': {
      // For the status line of the owner's terminal: how the memory stands, what the open work waits for, and what failed in the agent's own working in the last day.
      const now = at(a.now), held = past.known();
      return {
        badge: [healthBadge(healthFrom(past, now, held)) || 'memory well · exam pending', workingBadge(past.notes([WORKING_KIND]))].filter((part) => part !== '').join(' · '),
        waits: waitsBadge(held, now),
        troubled: troubles(past.notes([TROUBLE_KIND, OVER_KIND]), now - DAY_MS),
      };
    }
    case 'before': {
      // What lies before the part of the conversation a client shows (keeper/before.ts): up to a moment, oldest first.
      if (typeof a.until !== 'string' || !Number.isFinite(Date.parse(a.until))) throw new Error('before takes `until`, a time');
      // The moment itself is included: an event's time is told to the millisecond, and what is chosen ends before `until`.
      const until = new Date(Date.parse(a.until) + 1).toISOString();
      const upTo = (events: JournalEvent[]): JournalEvent[] => events.filter((e) => e.ts < until);
      const kinds = texts(a.kinds, 40) ?? [], sources = texts(a.sources, 12) ?? [];
      return {
        generations: past.chosen({ types: ['generation.started', 'generation.ready', 'generation.promoted', 'generation.rolledback'], until }, false, LIFE),
        notes: kinds.length === 0 ? [] : upTo(past.notes(kinds)),
        stimuli: sources.length === 0 ? [] : upTo(past.stimuli(sources)),
        spoke: past.chosen({ type: 'assistant', until }, false, 1).length > 0,
      };
    }
    case 'lived':
      // The generations lived in, oldest first: the owner's /generations.
      return { list: past.lived() };
    case 'memory': {
      // The owner's /memory, with whatever follows it: the lines to show and, where something is to be done, the word the owner's tool then leaves for the body.
      if (typeof a.arg !== 'string' || a.arg.length > 200) throw new Error('memory takes what follows /memory, at most 200 characters');
      return memoryCommand(past, a.arg, at(a.now), living.budget);
    }
    case 'stands':
      return { by: past.by, events: past.count(), counts: past.counts() };
    default:
      throw new Error(`the body is not asked that: ${ask.slice(0, 40)}`);
  }
}

/**
 * Opens the door. A line that is no question is answered with why; one that takes the body's past
 * down with it is answered so too, and the door stays. Returns how to close it.
 */
export function openDoor(journal: string, past: Past, living: Living, log: (line: string) => void = () => {}): { close(): void } {
  const path = doorAt(journal);
  try { rmSync(path, { force: true }); } catch { /* none was left */ }
  // Of each client: its question as far as it has come, read as text across the pieces it arrives in, and what of the answers the socket has not taken yet.
  type Client = { decoder: StringDecoder; text: string; unsent: Buffer[] };
  const clients = new WeakMap<object, Client>();
  type Writes = { write(data: Buffer): number };
  // A socket takes what fits and says how much: the rest is kept and sent when it says it has room again (`drain`).
  const flush = (socket: Writes, client: Client): void => {
    while (client.unsent.length > 0) {
      const next = client.unsent[0]!;
      const taken = socket.write(next);
      if (taken < 0) { client.unsent = []; return; }
      if (taken < next.length) { client.unsent[0] = next.subarray(taken); return; }
      client.unsent.shift();
    }
  };
  try {
    const server = Bun.listen({
      unix: path,
      socket: {
        open(socket) { clients.set(socket, { decoder: new StringDecoder('utf8'), text: '', unsent: [] }); },
        drain(socket) { const client = clients.get(socket); if (client !== undefined) flush(socket, client); },
        data(socket, chunk) {
          const client = clients.get(socket);
          if (client === undefined) return;
          const text = client.text + client.decoder.write(Buffer.from(chunk));
          // A question is small: more than this without a line's end is no question.
          if (text.length > 64_000) { socket.end(); return; }
          const lines = text.split('\n');
          client.text = lines.pop() ?? '';
          for (const line of lines) {
            if (line.trim() === '') continue;
            let reply: unknown;
            try {
              const asked = JSON.parse(line) as { ask?: unknown; args?: unknown };
              if (typeof asked.ask !== 'string') throw new Error('a question names what is asked');
              reply = { ok: true, answer: answer(past, asked.ask, asked.args, living) };
            } catch (err) {
              reply = { ok: false, why: (err instanceof Error ? err.message : String(err)).slice(0, 400) };
            }
            client.unsent.push(Buffer.from(`${JSON.stringify(reply)}\n`, 'utf8'));
          }
          flush(socket, client);
        },
        error() { /* a client that went away asks nothing more */ },
      },
    });
    // The owner's and the agent's alone: both run as the one user of this install.
    try { chmodSync(path, 0o600); } catch { /* as it was made */ }
    return { close: () => { try { server.stop(true); } catch { /* closed */ } try { if (existsSync(path)) rmSync(path, { force: true }); } catch { /* gone */ } } };
  } catch (err) {
    log(`[memory] the door for the owner's tools could not be opened at ${path}: ${err instanceof Error ? err.message : String(err)}`);
    return { close: () => {} };
  }
}
