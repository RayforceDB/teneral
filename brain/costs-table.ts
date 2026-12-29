import { GLANCE_KIND, HELD_KIND, LOOK_ATTEMPT_KIND, SUBAGENT_KIND, tokenCount } from './idle';
import type { JournalEvent } from './journal';
import { nums, type Column, type Ray, type Table } from './ray';
import { boundAs, type Projection } from './store';

// What the requests cost, as a table of the database: a row for every journaled usage, with when
// it was, the generation that asked, and what woke the agent for the turn it belongs to.
//
//   asked   seq ms gen name input cached output requests
//   state   data              what last woke the agent
//
// The owner's /usage is sums over these rows, made by the database (`costsFrom`), where it was a
// reading of the whole journal by the owner's terminal. Of everything the journal holds: what a
// conversation taken back cost was spent.

export const COSTS = 'costs';
/** Changed with `costStep` or with the columns below. */
export const COSTS_VERSION = 4;

export interface Spent {
  requests: number;
  input: number;
  /** Of `input`, what the provider read from its cache. Counted only where the body journals it. */
  cached: number;
  output: number;
}

/** The row for what forming memories cost: requests the agent makes of itself while nothing is asked of it. */
export const REMEMBERING = 'remembering';
/** The requests in which the agent looks over what it is doing and sets down its agenda (brain/agenda.ts). */
export const LOOKING_AHEAD = 'looking ahead';
/** The look at itself (`SELF_KIND` in brain/agenda.ts) is a request of its own, counted with the look ahead it follows. */
const LOOKED_AT_ITSELF = 'agenda.self.v1';
/** And for what the agent's subagents cost. */
export const SUBAGENTS = 'subagents';
/** And the glances at talk that addressed nobody, each a small request made before, or in place of, a turn (heart/glance.ts). */
export const GLANCING = 'glancing';
/** And the thoughts between turns about a trouble that is held until it is over (heart/hold.ts). */
export const HOLDING_ON = 'holding on';
/** What a kit asked the model for by itself (`core.model`, body/kit-core.ts): the note of each such request carries what it cost. */
export const KIT_ASKED_KIND = 'kit.asked.v1';
export const KITS_ASKING = 'kits';

export interface Costs {
  /** By span of time, the widest last. */
  spans: { name: string; spent: Spent }[];
  /** Over the last day, by what woke the agent for the turn the request belongs to; the costliest first. */
  sources: { name: string; spent: Spent; stimuli: number; missingUsage: number }[];
}

/** One journaled usage: `ms` is 0 for one whose time cannot be read, which then counts for the whole life alone. */
export interface Cost { stimuli: number; missingUsage: number; ms: number; gen: string; name: string; input: number; cached: number; output: number; requests: number }
export interface CostState { source: string }
export const costStart = (): CostState => ({ source: 'the start' });


/** Takes one event in: the usage it carries, or null. A reply carries what its request cost; so do a memory, the end of a subagent, a glance and a kit's own request. */
export function costStep(state: CostState, e: JournalEvent): Cost | null {
  const f = e as unknown as Record<string, unknown>;
  if (e.type === 'stimulus') {
    state.source = typeof f.source === 'string' && f.source !== '' ? f.source.slice(0, 40) : 'unknown';
  }
  const noted = e.type === 'note' && typeof f.data === 'object' && f.data !== null;
  const looking = f.kind === 'memory.reflection.v1' || f.kind === LOOKED_AT_ITSELF || f.kind === LOOK_ATTEMPT_KIND;
  const memory = noted && typeof f.kind === 'string' && (f.kind.startsWith('memory.') || looking);
  // The note of a subagent's end carries all that its requests cost, which no turn of the agent's shows.
  const subagent = noted && f.kind === SUBAGENT_KIND && (f.data as Record<string, unknown>).state === 'ended';
  const glanced = noted && f.kind === GLANCE_KIND;
  const holds = noted && f.kind === HELD_KIND;
  const kit = noted && f.kind === KIT_ASKED_KIND;
  const told = memory || subagent || glanced || holds || kit ? (f.data as Record<string, unknown>).usage : e.type === 'assistant' ? f.usage : null;
  const measured = typeof told === 'object' && told !== null;
  if (!measured && e.type !== 'stimulus' && e.type !== 'assistant') return null;
  const u = measured ? told as Record<string, unknown> : {};
  const input = tokenCount(u.input);
  const at = Date.parse(typeof f.ts === 'string' ? f.ts : '');
  return {
    ms: Number.isFinite(at) ? at : 0, gen: typeof f.gen === 'string' ? f.gen : '',
    name: kit ? KITS_ASKING : glanced ? GLANCING : holds ? HOLDING_ON : subagent ? SUBAGENTS : memory ? (looking ? LOOKING_AHEAD : REMEMBERING) : state.source,
    stimuli: Number(e.type === 'stimulus'), missingUsage: Number(!measured && e.type === 'assistant'),
    input, cached: Math.min(tokenCount(u.cached), input), output: tokenCount(u.output), requests: !measured ? 0 : subagent ? Math.max(1, tokenCount(u.requests)) : 1,
  };
}

const HOUR = 3_600_000;
const SPANS = ['the last hour', 'the last 24 hours', 'this generation', 'this whole life'] as const;
const none = (): Spent => ({ requests: 0, input: 0, cached: 0, output: 0 });
type Source = Costs['sources'][number];
const ordered = (sources: Iterable<Source>): Source[] => [...sources].sort((a, b) => b.spent.input - a.spent.input);

/** The costs as of `now`, added up here from rows held here: as a journal read through gives them. */
export function costsOf(rows: Iterable<Cost>, now: number, generation: string | null): Costs {
  const spans = SPANS.map(() => none());
  const sources = new Map<string, Source>();
  const add = (s: Spent, c: Cost): void => { s.requests += c.requests; s.input += c.input; s.cached += c.cached; s.output += c.output; };
  for (const c of rows) {
    if (c.ms >= now - HOUR) add(spans[0]!, c);
    if (c.ms >= now - 24 * HOUR) {
      add(spans[1]!, c);
      const row = sources.get(c.name) ?? { name: c.name, spent: none(), stimuli: 0, missingUsage: 0 };
      add(row.spent, c); row.stimuli += c.stimuli; row.missingUsage += c.missingUsage;
      sources.set(c.name, row);
    }
    if (generation !== null && c.gen === generation) add(spans[2]!, c);
    add(spans[3]!, c);
  }
  return { spans: SPANS.map((name, i) => ({ name, spent: spans[i]! })), sources: ordered(sources.values()) };
}

/** What the requests cost, kept in tables. The store drives it (brain/store.ts). */
export function costsProjection(): Projection {
  let state = costStart();
  let rows: (Cost & { seq: number })[] = [];
  let made: Record<string, Record<string, Column>> | null = null;
  return {
    name: COSTS,
    version: COSTS_VERSION,
    reset() { state = costStart(); rows = []; made = null; },
    step(e: JournalEvent, seq: number): boolean {
      const before = state.source;
      const cost = costStep(state, e);
      if (cost !== null) rows.push({ ...cost, seq });
      const changed = cost !== null || state.source !== before;
      if (changed) made = null;
      return changed;
    },
    tables() {
      made ??= {
        asked: {
          seq: nums(rows.map((r) => r.seq)), ms: nums(rows.map((r) => r.ms)), gen: { type: 'str', data: rows.map((r) => r.gen) }, name: { type: 'str', data: rows.map((r) => r.name) },
          stimuli: nums(rows.map(r => r.stimuli)), missing: nums(rows.map(r => r.missingUsage)),
          input: nums(rows.map((r) => r.input)), cached: nums(rows.map((r) => r.cached)), output: nums(rows.map((r) => r.output)), requests: nums(rows.map((r) => r.requests)),
        },
        state: { data: { type: 'str', data: [JSON.stringify(state)] } },
      };
      return made;
    },
    restore(tables: Record<string, Table>) {
      made = null;
      const t = tables.asked;
      const num = (column: string, i: number): number => Number((t!.columns[column] as BigInt64Array)[i]);
      rows = Array.from({ length: t?.rows ?? 0 }, (_, i) => ({
        stimuli: num('stimuli', i), missingUsage: num('missing', i), seq: num('seq', i), ms: num('ms', i), gen: (t!.columns.gen as string[])[i]!, name: (t!.columns.name as string[])[i]!,
        input: num('input', i), cached: num('cached', i), output: num('output', i), requests: num('requests', i),
      })).sort((a, b) => a.seq - b.seq);
      const held = (tables.state?.columns.data as string[] | undefined)?.[0];
      state = held === undefined ? costStart() : JSON.parse(held) as CostState;
    },
  };
}

// Not `mem_costs_asked`: that is the table's own name in the database.
const ASKED = 'mem_costs_of';
const SUMS = 'requests: (sum requests) input: (sum input) cached: (sum cached) output: (sum output)';
const at = (t: Table, column: string, i: number): number => Number((t.columns[column] as ArrayLike<bigint | number> | undefined)?.[i] ?? 0);
const spentAt = (t: Table, i: number): Spent => ({ requests: at(t, 'requests', i), input: at(t, 'input', i), cached: at(t, 'cached', i), output: at(t, 'output', i) });

/** The costs as of `now`: every sum made by the database. */
export function costsFrom(ray: Ray, now: number, generation: string | null): Costs {
  const table = boundAs(COSTS, 'asked');
  const summed = (where: string): Spent => spentAt(ray.table(`(select {from: ${table} ${where} ${SUMS}})`), 0);
  // The generation is a text somebody's journal holds: it goes over as a column, and never into the statement.
  ray.bind(ASKED, { g: { type: 'str', data: [generation ?? ''] } });
  const spans = [
    summed(`where: (>= ms ${Math.trunc(now - HOUR)})`),
    summed(`where: (>= ms ${Math.trunc(now - 24 * HOUR)})`),
    generation === null ? none() : summed(`where: (in gen (at ${ASKED} 'g))`),
    summed(''),
  ];
  const day = ray.table(`(select {from: ${table} where: (>= ms ${Math.trunc(now - 24 * HOUR)}) by: name ${SUMS} stimuli: (sum stimuli) missing: (sum missing)})`);
  const sources = (day.columns.name as string[] | undefined ?? []).map((name, i) => ({ name, spent: spentAt(day, i), stimuli: at(day, 'stimuli', i), missingUsage: at(day, 'missing', i) }));
  return { spans: SPANS.map((name, i) => ({ name, spent: spans[i]! })), sources: ordered(sources) };
}
