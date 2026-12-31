import { isConditionalUpdate } from '../brain/wait-receipts';
import { appendEvent, type JournalEvent, DAY_MS } from '../brain/journal';
import { MEASURES, ownerLines, type Measure, type Source } from '../brain/measures';
import {
  DAYS_MOST, MEASURE_DROPPED_KIND, MEASURE_KIND, MEASURE_NOTES, MEASURE_TIED_KIND, OWN_MOST, asMeasure, chosenBy, countOf, defined, isBad, keyOf, ownMeasures, shownOf,
  type Counted, type Definition, type Own,
} from '../brain/own-measures';
import { WORKING_KIND } from '../brain/working';
import type { Tool, ToolContext } from './tools';

// The registry of measures as a tool of the agent's own (brain/own-measures.ts): it reads every
// measure it is counted by, the species' and its own, and it makes, tries, ties and drops its own.


const SELECTOR = {
  type: 'object',
  description: 'Which events are counted; every part given must hold. type: tool.intent, stimulus, assistant, note, mutation.requested, mutation.rejected, generation.promoted, generation.rolledback, turn.interrupted, offer.published. '
    + 'name: the tool called. kind: of a note. source: of a stimulus, whole. has: pieces of text, one of which stands in the event.',
  properties: { type: { type: 'string' }, name: { type: 'string' }, kind: { type: 'string' }, source: { type: 'string' }, has: { type: 'array', items: { type: 'string' } } },
  required: ['type'],
} as const;

/** What a measure is counted from here: the past, which is the database where there is one. */
const counting = (ctx: ToolContext, at: number): Pick<Source, 'tallied' | 'at'> => ({ at, tallied: (q, by) => ctx.past.tallied(q, by) });

const about = (d: Definition): string => {
  const sel = (s: Definition['count']): string => [s.type, s.name && `name ${s.name}`, s.kind && `kind ${s.kind}`, s.source && `source ${s.source}…`, s.has && `has ${s.has.map((p) => JSON.stringify(p)).join(' or ')}`].filter(Boolean).join(', ');
  return `counts ${sel(d.count)}${d.of === undefined ? '' : `, as a share of ${sel(d.of)}`}, over ${d.days} ${d.days === 1 ? 'day' : 'days'}; bad ${d.above !== undefined ? `above ${d.above}` : `below ${d.below}`}${d.of === undefined ? '' : '%'}`;
};

function list(ctx: ToolContext): string {
  const past = ctx.past;
  const { held } = ownMeasures(past.notes(MEASURE_NOTES));
  const last = past.notes([WORKING_KIND]).at(-1);
  const counted = last?.type === 'note' ? last.data : null;
  const all = [...MEASURES, ...held.map(asMeasure)] as unknown as readonly Measure<never>[];
  const told = new Map(ownerLines(counted, all).map((l) => [l.id, l.text]));
  const lines: string[] = [`As last counted${last === undefined ? ': not yet, the look ahead counts them' : ` at ${last.ts.slice(0, 16).replace('T', ' ')} UTC`}.`, '', 'The species\' measures, which every individual is counted by:'];
  for (const m of MEASURES as unknown as Measure[]) lines.push(`  ${m.id}  ${m.what}: ${told.get(m.id) ?? 'nothing counted'}`);
  lines.push('', held.length === 0 ? 'You have set no measure of your own. Action add makes one.' : 'Your own:');
  for (const m of held) lines.push(`  ${m.id}  ${m.what}: ${told.get(keyOf(m.id)) ?? 'not counted yet'}${m.task === undefined ? '' : `  (tied to ${m.task})`}`, `      ${about(m)}. Asks: ${m.decide}`);
  return lines.join('\n');
}

function show(ctx: ToolContext, id: string): string {
  const past = ctx.past;
  const own = ownMeasures(past.notes(MEASURE_NOTES)).held.find((m) => m.id === id);
  const key = own !== undefined ? keyOf(id) : id;
  const species = (MEASURES as unknown as Measure[]).find((m) => m.id === id);
  if (own === undefined && species === undefined) throw new Error(`there is no measure ${id}: action list names them all`);
  const one = (own !== undefined ? asMeasure(own) : species!) as Measure;
  const history: string[] = [];
  for (const e of past.notes([WORKING_KIND]).slice(-30)) {
    if (e.type !== 'note') continue;
    const value = (e.data as Record<string, unknown> | null)?.[key];
    if (value === undefined || value === null) continue;
    let line = '';
    try { line = one.owner(value); } catch { /* a note of an older shape */ }
    if (line !== '') history.push(`  ${e.ts.slice(0, 16).replace('T', ' ')}  ${line}`);
  }
  const examples: string[] = [];
  if (!own && id === 'waits') {
    const lines = past.silentLines(Date.now() - 7 * DAY_MS);
    examples.push('Last 7 days: up to 20 recent owner lines classified as silent, not necessarily unanswered questions. Open the starting events to check later replies and reporting conditions.');
    for (const e of lines) if (e.type === 'stimulus') {
      const hint = isConditionalUpdate(e) ? ' [conditional update]' : '';
      examples.push('  ' + e.ts + ' ' + e.id + hint);
    }
  }
  return [`${id}: ${one.what}`, ...examples, ...(own === undefined ? ['A measure of the species: its counting is in brain/measures.ts.'] : [`${about(own)}.`, `Asks: ${own.decide}`, `Defined ${own.at.slice(0, 10)}${own.task === undefined ? '' : `, tied to ${own.task}`}.`]),
    '', history.length === 0 ? 'Not counted yet.' : 'As it was counted at each look ahead, oldest first:', ...history].join('\n');
}

/** What a selection comes to now, with a few of the events it counts, so that what is counted can be read before it is relied on. */
function tried(ctx: ToolContext, d: Definition): string {
  const at = Date.now();
  const v: Counted = countOf(d, counting(ctx, at));
  const sample = ctx.past.chosen(chosenBy(d.count, at - d.days * DAY_MS), true, 3).reverse().map((e: JournalEvent) => `  ${e.ts.slice(0, 16).replace('T', ' ')}  ${e.id}`);
  return [`${shownOf(v)}${isBad(d, v) ? ', which would be bad' : ''}.`, sample.length === 0 ? 'No event is counted.' : 'The last it counts, to `open` and read:', ...sample].join('\n');
}

export const measureTool: Tool = {
  spec: {
    name: 'measure',
    description: 'The measures you are counted by, and your hand on them: counted from your journal at every look ahead, told to you with a decision asked when bad, shown to your owner. '
      + 'Make your own for a thing in your working that is wrong and has no number: action add with id, what, count, days, above or below (past which it is bad) and decide (what you must decide then). '
      + 'try counts a selection now and names events it counts: do it first. list shows all, show one with its history. '
      + 'tie binds a task (intention) to the measure it is to move: closed as done while the measure is bad, it comes back to you. '
      + 'A definition does not change: drop it with why and add another; one dropped while bad is asked about.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'show', 'try', 'add', 'tie', 'drop'] },
        id: { type: 'string', description: 'Small letters, digits, dashes' },
        what: { type: 'string' },
        count: SELECTOR,
        of: { type: 'object', description: 'Optional, as count: the measure is then the percent of count in these' },
        days: { type: 'number', description: `1 to ${DAYS_MOST}` },
        above: { type: 'number' },
        below: { type: 'number' },
        decide: { type: 'string' },
        intention: { type: 'string', description: 'The mark of the task, such as I1a2b3c4d' },
        why: { type: 'string' },
      },
      required: ['action'],
    },
  },
  async run(args, ctx) {
    const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
    // A model fills what it does not use with empty values: they are taken as left out.
    for (const key of Object.keys(a)) {
      const v = a[key];
      if (v === '' || v === null || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every((x) => x === '' || x === null || (Array.isArray(x) && x.length === 0)))) delete a[key];
    }
    // Of two bounds one of which is the zero a model puts where it meant nothing, the other is the one meant.
    if (a.above === 0 && typeof a.below === 'number' && a.below !== 0) delete a.above;
    else if (a.below === 0 && typeof a.above === 'number' && a.above !== 0) delete a.below;
    const action = a.action;
    const past = ctx.past;
    const id = typeof a.id === 'string' ? a.id.trim() : '';
    switch (action) {
      case 'list': return list(ctx);
      case 'show': return show(ctx, id);
      case 'try': {
        // A trial has no bound of its own: one that nothing passes, so that only the count is said.
        const d = defined({ id: 'a-trial', what: 'a trial', decide: 'none', count: a.count, of: a.of, days: a.days ?? 1, above: a.of === undefined ? Number.MAX_SAFE_INTEGER : 100 });
        return tried(ctx, d);
      }
      case 'add': {
        const d = defined(a);
        if ((MEASURES as unknown as Measure[]).some((m) => m.id === d.id)) throw new Error(`${d.id} is a measure of the species: give yours another name`);
        const { held } = ownMeasures(past.notes(MEASURE_NOTES));
        if (held.some((m) => m.id === d.id)) throw new Error(`you have a measure ${d.id} already. A definition does not change: drop it with why, then add`);
        if (held.length >= OWN_MOST) throw new Error(`you hold ${OWN_MOST} measures of your own, which is the most: drop one that tells you nothing`);
        let task: string | undefined;
        if (typeof a.intention === 'string') task = taskOf(ctx, a.intention);
        appendEvent(ctx.journal, ctx.gen, { type: 'note', kind: MEASURE_KIND, data: d });
        if (task !== undefined) appendEvent(ctx.journal, ctx.gen, { type: 'note', kind: MEASURE_TIED_KIND, data: { id: d.id, intention: task } });
        return `Your measure ${d.id} is set: it ${about(d)}. Now it stands at:\n${tried(ctx, d)}\nIt is counted at every look ahead from here on${task === undefined ? '' : `, and ${a.intention as string} is held to it`}.`;
      }
      case 'tie': {
        const own = ownMeasures(past.notes(MEASURE_NOTES)).held.find((m) => m.id === id);
        if (own === undefined) throw new Error(`you have no measure ${id} of your own to tie a task to: a measure of the species is everybody's, make your own of the thing this task is to mend`);
        if (typeof a.intention !== 'string') throw new Error('tie needs `intention`: the mark of the task');
        const task = taskOf(ctx, a.intention);
        appendEvent(ctx.journal, ctx.gen, { type: 'note', kind: MEASURE_TIED_KIND, data: { id, intention: task } });
        return `${a.intention} is held to ${id}: closed as done while ${id} still stands bad, it is put before you again.`;
      }
      case 'drop': {
        const own: Own | undefined = ownMeasures(past.notes(MEASURE_NOTES)).held.find((m) => m.id === id);
        if (own === undefined) throw new Error((MEASURES as unknown as Measure[]).some((m) => m.id === id) ? `${id} is a measure of the species and is not dropped: to change it, offer the change to the species` : `you have no measure ${id}`);
        const why = typeof a.why === 'string' ? a.why.trim() : '';
        if (why.length < 20 || why.length > 600) throw new Error('drop needs `why`, in a sentence: what the measure got wrong, or what became of the thing it counted');
        const v = countOf(own, counting(ctx, Date.now()));
        const bad = isBad(own, v);
        appendEvent(ctx.journal, ctx.gen, { type: 'note', kind: MEASURE_DROPPED_KIND, data: { id, why, bad, shown: shownOf(v) } });
        return `Dropped ${id}, which stood at ${shownOf(v)}${bad ? ': bad. A measure dropped while it is bad is asked about at your next look ahead' : ''}.`;
      }
      default: throw new Error('action must be one of list, show, try, add, tie, drop');
    }
  },
};

/** The id of the intention a mark names, open or closed; throws when there is none. */
function taskOf(ctx: ToolContext, mark: string): string {
  const held = ctx.past.known();
  const found = [...held.intentions, ...held.closed].find((i) => i.mark === mark.trim() || i.id === mark.trim());
  if (found === undefined) throw new Error(`no intention has the mark ${mark}`);
  return found.id;
}
