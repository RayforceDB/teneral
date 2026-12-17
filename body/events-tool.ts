import type { JournalEvent } from '../brain/journal';
import { CHOSEN_MOST, type Chosen, type TalliedBy } from '../brain/store';
import type { Tool } from './tools';

// The agent's journal asked by fields. `recall` finds what was said by its words and its meaning;
// it cannot say how many times a tool was called this week, show the last notes of a kind with
// two of their fields, or count what woke the agent by source. For that an agent read its journal's
// file from a shell: a pass over the whole of it, past the database that holds it and past what
// the owner took back. This tool puts such a question to the database (brain/store.ts): it
// chooses, orders, cuts and counts there, and only the rows asked for come back.

const TYPES = ['stimulus', 'assistant', 'tool.intent', 'tool.result', 'note', 'turn.interrupted', 'mutation.requested', 'mutation.rejected', 'generation.started', 'generation.ready', 'generation.promoted', 'generation.rolledback', 'offer.published'];
const ROWS = 20;
const FIELD_PATHS = 8, PATH_LENGTH = 80;
/** The most characters of one field of one row. */
const FIELD = 400;
const BY: readonly TalliedBy[] = ['type', 'source', 'day'];

/** A time as it was given: one the journal writes, or how long ago (`36h`, `7d`, `90m`). */
function timeOf(raw: unknown, key: string, now: number): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new Error(`${key} must be a time such as 2026-12-04T08:00:00Z, or how long ago, such as 36h or 7d`);
  const ago = /^(\d{1,5})\s*([mhd])$/.exec(raw.trim());
  if (ago) return new Date(now - Number(ago[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[ago[2] as 'm' | 'h' | 'd']).toISOString();
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) throw new Error(`${key} must be a time such as 2026-12-04T08:00:00Z, or how long ago, such as 36h or 7d`);
  return new Date(at).toISOString();
}

const list = (raw: unknown, key: string, most: number, longest: number): string[] | undefined => {
  const given = typeof raw === 'string' ? [raw] : raw;
  if (given === undefined || given === null) return undefined;
  if (!Array.isArray(given) || !given.every((x) => typeof x === 'string')) throw new Error(`${key} must be a list of texts`);
  const kept = (given as string[]).map((x) => x.trim()).filter((x) => x !== '');
  if (kept.length === 0) return undefined;
  if (kept.length > most || kept.some((x) => x.length > longest)) throw new Error(`${key} takes at most ${most} texts of at most ${longest} characters`);
  return kept;
};

/** What stands at a path of dots in an event (`args.command`, `data.where`, `usage.input`), as text. */
function fieldOf(e: JournalEvent, path: string, strict: boolean): string {
  let at: unknown = e;
  for (const part of path.split('.')) {
    if (typeof at !== 'object' || at === null) return '';
    at = (at as Record<string, unknown>)[part];
  }
  if (at === undefined || at === null) return '';
  const text = (typeof at === 'string' ? at : JSON.stringify(at)).replace(/\s+/g, ' ');
  if (text.length <= FIELD) return text;
  if (strict) throw new Error(`events: field ${path} of event ${e.id} would be clipped at ${FIELD} characters; request a narrower field or use open`);
  return `${text.slice(0, FIELD)}…`;
}

/** The fields shown of an event when none are asked for: what it says. */
const usual = (e: JournalEvent): string[] => (e.type === 'stimulus' ? ['source', 'text'] : e.type === 'assistant' ? ['text'] : e.type === 'tool.intent' ? ['name', 'args'] : e.type === 'tool.result' ? ['ok', 'output'] : e.type === 'note' ? ['kind', 'data'] : ['commit', 'gate', 'reason']);

export const eventsTool: Tool = {
  spec: {
    name: 'events',
    description: 'Ask your journal by fields, of the database: the events of a type, of a tool, a kind of note or a source, that hold a piece of text, in a stretch of time; the newest or the oldest; with the fields you name; or counted, in all or by type, source or day. '
      + 'Use it wherever you would read the journal\'s file from a shell: how often something happened, the last notes of a kind, what woke you by source. `recall` is for finding by words and meaning, `open` for reading around one event. '
      + 'What your owner took back is not in it.',
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', description: `One of: ${TYPES.join(', ')}` },
        source: { type: 'array', items: { type: 'string' }, description: 'Whole names, any of which: of a stimulus where it came from (terminal, work, clock, agent:github), of a note its kind, of a tool call the tool' },
        has: { type: 'array', items: { type: 'string' }, description: 'Pieces of text, one of which stands in the event; case does not matter' },
        since: { type: 'string', description: 'From this time on: 2026-12-04T08:00:00Z, or how long ago: 36h, 7d' },
        until: { type: 'string', description: 'Before this time, in the same forms' },
        count: { type: 'string', enum: ['all', 'type', 'source', 'day'], description: 'Count instead of showing: in all, or by one of these' },
        fields: {
          type: 'array', maxItems: FIELD_PATHS, items: { type: 'string', maxLength: PATH_LENGTH },
          description: `What to show of each event: at most ${FIELD_PATHS} paths of at most ${PATH_LENGTH} characters each, e.g. text, args.command, data.where, usage.input. Left out: what the event says. Values have whitespace collapsed and are clipped after ${FIELD} characters with … unless strict is true`,
        },
        strict: { type: 'boolean', description: `Reject clipped fields instead of returning partial text` },
        oldest: { type: 'boolean', description: 'The oldest first; left out, the newest' },
        limit: { type: 'number', description: `How many events, ${ROWS} when left out, at most ${CHOSEN_MOST}` },
      },
    },
  },
  idempotent: true,
  scripted: true,
  async run(args, ctx) {
    const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
    const now = Date.now();
    const q: Chosen = {};
    if (typeof a.type === 'string' && a.type.trim() !== '') {
      if (!TYPES.includes(a.type.trim())) throw new Error(`type must be one of: ${TYPES.join(', ')}`);
      q.type = a.type.trim();
    }
    const sources = list(a.source, 'source', 12, 64), has = list(a.has, 'has', 6, 200);
    if (sources !== undefined) q.sources = sources;
    if (has !== undefined) {
      if (has.some((piece) => piece.length < 2)) throw new Error('a piece of text in `has` is at least 2 characters');
      q.has = has;
    }
    const since = timeOf(a.since, 'since', now), until = timeOf(a.until, 'until', now);
    if (since !== undefined) q.since = since;
    if (until !== undefined) q.until = until;
    const past = ctx.past;
    const by = typeof a.count === 'string' && a.count.trim() !== '' ? a.count.trim() : null;
    if (by !== null) {
      if (by !== 'all' && !BY.includes(by as TalliedBy)) throw new Error('count is one of: all, type, source, day');
      const rows = past.tallied(q, by === 'all' ? null : by as TalliedBy);
      // Counted, it says it is a count: a bare number, read as the events asked for, was asked for again and again.
      if (by === 'all') return `${rows[0]?.n ?? 0} counted. To see the events themselves, leave count out.`;
      return rows.length === 0 ? 'None.' : rows.map((row) => `${String(row.n).padStart(7)}  ${row.key === '' ? '(none)' : row.key}`).join('\n');
    }
    const limit = a.limit === undefined || a.limit === null || a.limit === 0 ? ROWS : a.limit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > CHOSEN_MOST) throw new Error(`limit is a whole number from 1 to ${CHOSEN_MOST}`);
    const fields = list(a.fields, 'fields', FIELD_PATHS, PATH_LENGTH);
    const strict = a.strict ?? false;
    if (typeof strict !== 'boolean') throw new Error('strict must be a boolean');
    const found = past.chosen(q, a.oldest !== true, limit);
    if (found.length === 0) return 'None.';
    return found.map((e) => {
      const shown = (fields ?? usual(e)).map((path) => [path, fieldOf(e, path, strict)] as const).filter(([, value]) => value !== '');
      return `${e.ts.slice(0, 19).replace('T', ' ')}  ${e.id}  ${e.type}${shown.length === 0 ? '' : `\n    ${shown.map(([path, value]) => `${path}: ${value}`).join('\n    ')}`}`;
    }).join('\n');
  },
};
