import { isPrWatch, type PrWatch } from '../brain/pr-watch';
import { ToolRefusal } from '../brain/tool-refusal';
import { appendEvent } from '../brain/journal';
import { DONE_KIND, INTENTION_KIND, WORK_KIND, agenda, byMark, known, type Intention, type Known, type WorkState } from '../brain/known';
import type { Tool } from './tools';
import type { Stimulus } from './sensors';
import { lookedAt, ownerDecisions } from '../brain/agenda';

export type WorkStatus = 'queued' | 'waiting' | 'done';
export interface WorkUpdate {
  status: WorkStatus;
  task: string;
  next: string;
  goal?: string;
  outcome?: string;
  recovery?: string;
  evidence?: string;
  /** Minutes until a waiting commitment is worth looking at again; absent, it waits for something that arrives. */
  check?: number;
  prWatch?: PrWatch;
  /** With waiting: the mark of a commitment this one comes after. It is taken up when that one is closed. */
  after?: string;
  ownerAsk?: string;
}
function state(status: 'queued' | 'waiting', next: string, attempts: number, resumeAt: number, old?: WorkState, update?: WorkUpdate): WorkState {
  const result: WorkState = { status, next, attempts, resumeAt };
  for (const key of ['outcome', 'recovery', 'evidence'] as const) {
    const value = update?.[key] ?? old?.[key];
    if (value !== undefined) result[key] = value;
  }
  if (status === 'waiting' && update?.check !== undefined) {
    const interval = Math.round(update.check) * 60_000;
    result.checkAt = Date.now() + interval;
    if (update.prWatch) {
      result.prWatch = update.prWatch;
      result.prIntervalMs = interval;
    }
  }
  return result;
}

/** A mark as brain/known.ts gives them, and nothing else. */
const MARK = /^I[0-9a-zA-Z]{4,12}$/;

function progress(journal: string, gen: string, intention: Intention, work: WorkState): void {
  appendEvent(journal, gen, { type: 'note', kind: WORK_KIND, data: { intention: intention.id, work } });
}

export const work: Tool = {
  spec: {
    name: 'work',
    strict: false, // Keep optional fields optional in Responses.
    description: "Record a commitment by mark or sentence. queued: give next action. waiting: name dependency; omit unused fields. Events wake you without timers. Before done compare results with the request and keep necessary checks open. Recording a task grants no authority.",
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['queued', 'waiting', 'done'] }, task: { type: 'string' }, next: { type: 'string' },
        goal: { type: 'string', description: 'New project goal to keep open after this first step. Omit on updates.' },
        outcome: { type: 'string', description: 'Observable completion condition' },
        recovery: { type: 'string', description: 'Existing process or receipt pointers and checks before retry; no secrets' },
        evidence: { type: 'string', description: 'Verified progress, not intention' },
        check: { type: 'number', minimum: 1, maximum: 43200, description: 'With waiting: minutes until you should look again. Leave out when what you wait for will arrive as a message' },
        ownerAsk: { type: 'string', description: 'With waiting: action or question only your owner can resolve. Repeat the same wording for tasks sharing one decision. Omit for self and third-party waits.' },
        after: { type: 'string', description: 'With waiting: the mark of a commitment of yours that this one comes after ("finish that, then this"). You are woken to take this one when that one is closed' },
        prWatch: { type: 'object', description: 'With check only: copy reviewed pr_monitor repo, pr and reviewedHash. Repeat on updates. Unchanged reads stay quiet.',
          properties: { repo: { type: 'string' }, pr: { type: 'integer', minimum: 1 }, reviewedHash: { type: 'string' } }, required: ['repo', 'pr', 'reviewedHash'], additionalProperties: false },
      },
      required: ['status', 'task', 'next'],
    },
  },
  async run(args, ctx) {
    const a = { ...args as WorkUpdate };
    // An unfilled wait selector is not a second wait mode.
    for (const key of ['check', 'after', 'ownerAsk'] as const) {
      const value = a[key];
      if (value === null || (typeof value === 'string' && !value.trim())) delete a[key];
    }
    if (!['queued', 'waiting', 'done'].includes(a.status) || typeof a.task !== 'string' || typeof a.next !== 'string'
      || !a.task.trim() || !a.next.trim() || a.task.length + a.next.length > 4000) {
      throw new Error('Provide status, task and concrete next step/blocker (up to 4000 characters)');
    }
    for (const key of ['outcome', 'recovery', 'evidence'] as const) {
      if (a[key] !== undefined && (typeof a[key] !== 'string' || a[key].length > 2000)) throw new Error(`Invalid checkpoint: ${key}`);
    }
    if (a.check !== undefined && (typeof a.check !== 'number' || !(a.check >= 1) || a.check > 60 * 24 * 30)) throw new ToolRefusal('check is minutes from now, between 1 and 43200');
    // Asked of the agent's past where it has one: the tables hold what is known, and the journal is not read through for it.
    if (a.ownerAsk !== undefined && (a.status !== 'waiting' || a.after !== undefined || a.check !== undefined || typeof a.ownerAsk !== 'string' || !a.ownerAsk.trim() || a.ownerAsk.length > 2000)) throw new ToolRefusal('ownerAsk requires a single owner-only waiting action, without after or check');
    if (a.prWatch !== undefined && (!isPrWatch(a.prWatch) || a.status !== 'waiting' || a.check === undefined || a.after !== undefined || a.ownerAsk !== undefined)) {
      throw new ToolRefusal('prWatch requires waiting with an independent check timer and exact repo, pr and reviewedHash from pr_monitor');
    }
    const held = ctx.past.known();
    // A commitment is named by its mark or by its exact words. A mark that names nothing open must not
    // become a new commitment whose whole text is that mark.
    const named = a.task.trim();
    const marked = byMark({ facts: [], intentions: held.intentions }, named) as Intention | null;
    if (marked === null && MARK.test(named)) throw new Error(`no open commitment has the mark ${named}. Open: ${held.intentions.map((i) => i.mark).join(', ') || 'none'}. For a new one, say what is to be done`);
    const old = marked ?? held.intentions.find((i) => i.text === named);
    if (old?.waits) throw new Error(`${old.mark} waits for your owner's word; use allowed with their exact yes, or done with their answer`);
    if (old?.work?.outcome !== undefined && a.outcome !== undefined && a.outcome !== old.work.outcome) {
      throw new Error('The outcome of a task stays as it was set down, so that a task is never made done by changing what done means. Leave outcome out in updates. If the aim itself has changed, close this one as dropped, saying so, and record the new aim as a task of its own.');
    }
    const project = a.goal == null ? '' : typeof a.goal === 'string' ? a.goal.trim() : null;
    if (project === null || project.length > 2000) throw new ToolRefusal('Invalid goal');
    const parent = held.intentions.find(i => i.text === project);
    if (project && (MARK.test(project) || project === named || a.status === 'done' || a.after ||
      (old && (!parent || parent.work?.after !== old.id)) || (parent && (!old || parent.work?.after !== old.id)))) {
      throw new ToolRefusal('Use goal only with a distinct new project and its first step. Update existing commitments by mark.');
    }
    if (project && old && parent) return 'Already recorded: ' + parent.mark + ' follows ' + old.mark + '. Existing state preserved.';
    if (project && a.status !== 'done') {
      if (a.ownerAsk || held.closed.some(i => i.text === named || i.text === project)) throw new ToolRefusal('Use a distinct project and step. Record owner questions separately.');
      const source = ctx.past.latest('stimulus');
      const link = state('waiting', 'Check the original request, stops and step result. Continue the project if still needed.', 0, 0);
      if (source?.type === 'stimulus' && (source.source === 'terminal' || source.source.startsWith('owner:'))) link.recovery = 'Check conversation around ' + source.id + ' before continuing.';
      const initial = state(a.status, a.next, 0, Date.now()+15000, undefined, a);
      const note = appendEvent(ctx.journal, ctx.gen, {type:'note',kind:INTENTION_KIND,data:{text:named,work:initial,project:{text:project,work:link}}});
      const [step, goal] = known([note]).intentions;
      return 'Work ' + a.status + ': ' + step!.mark + ' ' + named + '. Goal ' + goal!.mark + ' follows this step.';
    }
    let first: Intention | null = null;
    if (a.after !== undefined && a.status !== 'done') {
      if (a.status !== 'waiting') throw new ToolRefusal('after goes with waiting: it names the commitment this one waits to follow');
      first = typeof a.after === 'string' ? byMark({ facts: [], intentions: held.intentions }, a.after.trim()) as Intention | null : null;
      if (first === null) throw new ToolRefusal(`no open commitment has the mark ${String(a.after)}. Open: ${held.intentions.map((i) => i.mark).join(', ') || 'none'}. If it is already closed, this one is ready: record it as queued`);
      if (first.id === old?.id) throw new ToolRefusal('a commitment cannot come after itself');
      const links = new Map(held.intentions.map(i => [i.id, i.work?.after]));
      const seen = new Set<string>(old ? [old.id] : []);
      for (let id: string | undefined = first.id; id; id = links.get(id)) {
        if (seen.has(id)) throw new ToolRefusal('This dependency would create or join a cycle.');
        seen.add(id);
      }
    }
    let item = old;
    if (item === undefined) {
      const note = appendEvent(ctx.journal, ctx.gen, { type: 'note', kind: INTENTION_KIND, data: { text: a.task } });
      item = known([note]).intentions[0]!;
    }
    if (a.status === 'done') {
      appendEvent(ctx.journal, ctx.gen, { type: 'note', kind: DONE_KIND, data: { intention: item.id, how: a.next, ...(a.evidence === undefined ? {} : { evidence: a.evidence }) } });
      const goal = item.work?.outcome;
      return `Work done: ${item.mark} ${item.text}. ${a.next}`
        + (goal ? ` Recorded outcome: ${goal}.` : '')
        + ' Compare the result with the original request. If a check you recommended is still needed to answer it, is safe and in scope, do it or queue it now unless already recorded. Respect stops and requests for advice only. A recommendation alone is not permission.';
    }
    const previous = old?.work;
    // An identical update is not fresh progress and cannot reset the no-progress limit.
    const attempts = previous !== undefined && previous.next === a.next && previous.status === a.status ? previous.attempts : 0;
    const current = state(a.status, a.next, attempts, Date.now() + 15_000, previous, a);
    let follows = '';
    if (first !== null) {
      current.after = first.id;
      follows = ` You are woken to take it when ${first.mark} is closed.`;
    }
    if (a.ownerAsk !== undefined) current.ownerDecision = ownerDecisions(ctx, held)(a.ownerAsk);
    progress(ctx.journal, ctx.gen, item, current);
    const again = a.status !== 'waiting' ? '' : follows !== '' ? follows : a.check === undefined ? ' Nothing looks at it on a schedule: you are woken when what it waits for arrives.' : a.prWatch ? ` Checking every ${Math.round(a.check)} minutes; unchanged complete reads stay quiet.` : ` You are offered it again in ${Math.round(a.check)} minutes.`;
    return `Work ${a.status}: ${item.mark} ${item.text}. Next/blocker: ${a.next}.${again || follows}`;
  },
};

/**
 * The agent's own work that has come due, as what it is told of it; null when none has. One
 * automatic resumption for the first ready commitment, never for an unsure or waiting item; or,
 * with nothing ready, a look at something whose time to look again has come. What is told is
 * journaled first, so it is told once. It is the heart that asks, between turns (heart/coordinator.ts), with what
 * is known as the past gives it.
 */
export function dueWorkOf(journal: string, gen: string, now: number, held: Known, poll?: (item: Intention) => 'pending' | 'same' | 'wake'): Stimulus | null {
  const item = agenda(held, new Date(now).toISOString().slice(0, 10)).find((i) => i.work?.status === 'queued' && i.work.resumeAt <= now);
  if (item?.work === undefined) {
    // What was to come after something that is now closed: it is ready, and is made so here, where it is told.
    const freed = followers(held);
    if (freed !== undefined) {
      const { after: _, checkAt: __, at: ___, ...kept } = freed.work!;
      progress(journal, gen, freed, { ...kept, status: 'queued', attempts: 1, resumeAt: now + 60_000 });
      return { source: 'work', text: `What ${freed.mark} was to come after is closed, so it is its turn now. This is something you set down yourself, to be taken up at this moment. Take its step, then record progress, completion, or a blocker with work. Task: ${freed.text} Step: ${freed.work!.next}` };
    }
    // Nothing is ready, but the time the agent set to look again at something has come. That
    // time is a promise to itself made in the course of the work: it wakes the agent when it
    // comes, and does not wait for the clock's next tick, which may be half an hour away.
    const due = held.intentions.find((i) => {
      const w = i.work;
      if (i.waits || w?.status !== 'waiting' || w.checkAt === undefined || w.checkAt > now) return false;
      if (!w.prWatch || !w.prRevision || !w.prIntervalMs || !poll) return true;
      // Never write from a promise continuation. Only this fresh, still-due revision
      // can consume a read; a restart before the checkpoint simply retries it.
      const result = poll(i);
      if (result === 'wake') return true;
      if (result === 'same') {
        const { at, prRevision, ...kept } = w;
        progress(journal, gen, i, { ...kept, checkAt: now + w.prIntervalMs });
      }
      return false;
    });
    if (due?.work === undefined) {
      const pending = agenda(held, new Date(now).toISOString().slice(0, 10)).find(i => (unplannedAt(i, now) ?? Infinity) <= now);
      if (!pending) return null;
      const next = 'Check the original request, later stops, dependencies and prior results before acting. If context or permission is missing, or the task is deferred, record the wait with work. Otherwise take the next permitted step.';
      progress(journal, gen, pending, state('queued', next, 1, now + 60_000));
      return { source: 'work', text: 'Open commitment ' + pending.mark + ' has no recorded step. ' + next + ' Task: ' + pending.text };
    }
    // Journal first, as below: looked at once more, and not again before a wait that doubles.
    // After a change or an uncertain read require a fresh opt-in.
    const { prWatch, prIntervalMs, prRevision, ...ordinary } = due.work;
    progress(journal, gen, due, lookedAt(ordinary, now));
    return { source: 'work', text: `The time you set to look again at ${due.mark} has come. It waits for: ${due.work.next} Look once, at the thing itself. If it has come, go on with the work and record its state with work; if not, record with work when to look again, or leave it and you are woken later by itself. Do not look twice in one turn. Task: ${due.text}` };
  }
  if (item.work.attempts >= 3) {
    progress(journal, gen, item, { ...item.work, status: 'waiting' });
    return { source: 'work', text: `Task ${item.mark} paused after three resumptions without a recorded next-step change. It was taken up three times and its next step stayed the same, so taking it up again as it stands would spend a fourth turn the same way. Name another way in, one you have not tried, and record it as the next step; or say what it waits for, when it waits. Task: ${item.text}` };
  }
  // Journal first: a crash may spend an attempt, but cannot create an unbounded wake loop.
  progress(journal, gen, item, { ...item.work, attempts: item.work.attempts + 1, resumeAt: now + 60_000 });
  return { source: 'work', text: `Resume ${item.mark}, the task you recorded. Check for stops, prior results and permission before taking the next step. Record progress, completion, or a blocker with work. Task: ${item.text}` };
}

// Plain commitments need a first step even without a clock. Optional ideas are not obligations.
function unplannedAt(i: Intention, now: number): number | undefined {
  if (i.waits || i.work || (i.origin !== undefined && !(i.origin === 'own' && i.allowed))) return undefined;
  if (!i.due) return now;
  const at = Date.parse(i.due + 'T00:00:00Z');
  return Number.isFinite(at) ? Math.max(at, now) : undefined;
}

/** A commitment that waits to come after another which is no longer open: the first such, if any. */
function followers(held: ReturnType<typeof known>): Intention | undefined {
  const open = new Set(held.intentions.map((i) => i.id));
  return held.intentions.find((i) => !i.waits && i.work?.status === 'waiting' && i.work.after !== undefined && !open.has(i.work.after));
}

/** When the next of that comes due, as a time; undefined when no work waits for a time. What `dueWorkOf` would take, and nothing it would pass over. */
export function workDueAtOf(held: Known, now = Date.now()): number | undefined {
  const times = [
    ...agenda(held, new Date(now).toISOString().slice(0, 10)).flatMap((i) => (i.work?.status === 'queued' ? [i.work.resumeAt] : [])),
    ...held.intentions.flatMap((i) => (!i.waits && i.work?.status === 'waiting' && i.work.checkAt !== undefined ? [i.work.checkAt] : [])),
    ...held.intentions.flatMap(i => unplannedAt(i, now) ?? []),
    ...(followers(held) === undefined ? [] : [now]),
  ];
  return times.length === 0 ? undefined : Math.min(...times);
}

/** How many ready commitments an ending names, and how much of each. */
const AHEAD = 3;
const AHEAD_CHARS = 200;

/**
 * What the ending of a job or a worker says beside its result, when the agent has since taken up other work
 * that is ready: '' when it has not. The ending tells the agent to go on with what waited for it, and nothing
 * else in that wake says what it took on meanwhile. Morsel, 14 Dec 2026: his owner had moved him to another
 * project four minutes before a job of the earlier one ended; the wake sent him back to the earlier one, and
 * he spent the turn there and wrote his owner about it, with the owner's request standing ready. The order
 * stays the agent's to judge: a result is sometimes the very thing that is waited for.
 */
export function aheadText(held: Known, since: number | undefined, now = Date.now()): string {
  if (since === undefined) return '';
  const ready = agenda(held, new Date(now).toISOString().slice(0, 10))
    .filter((i) => i.origin === undefined && i.work?.status === 'queued' && Date.parse(i.work.at ?? i.at) > since)
    .sort((a, b) => Date.parse(b.work!.at ?? b.at) - Date.parse(a.work!.at ?? a.at));
  if (ready.length === 0) return '';
  const line = (text: string): string => { const t = text.replace(/\s+/g, ' '); return t.length > AHEAD_CHARS ? `${t.slice(0, AHEAD_CHARS - 1)}…` : t; };
  return [
    `Since this was started you took up other work, and it is ready now${ready.length > AHEAD ? ` (${AHEAD} of ${ready.length})` : ''}:`,
    ...ready.slice(0, AHEAD).map((i) => `${i.mark} ${line(i.text)}`),
    'If this result is no part of it, record with `work` what it tells you, for what waited for it, and go on with what is ready: what waited for this comes after it.',
  ].join('\n');
}

/** An owner interrupt holds automatic work until any new stimulus arrives. */
export function heldByInterrupt(events: { type: string }[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const type = events[i]!.type;
    if (type === 'turn.interrupted') return true;
    if (type === 'stimulus') return false;
  }
  return false;
}
