import { waitKey } from './wait-key';
import type { JournalEvent } from './journal';
import {
  ASK_DONE, ASK_NOTE, BROUGHT_NOTE, SENT_NOTE, againOf, failureOf, leadsOf, median, p90,
  type Again, type Asked, type Brought, type Changes, type Failures, type Requests, type Waits, type Worked,
} from './measures';
import { isConditionalUpdate, stepWait, waiting, type Waiting } from './wait-receipts';
import { QUIET_REPLY } from './quiet';
import { nums, strs, type Column, type Ray, type Table } from './ray';
import { boundAs, type Projection } from './store';
import { wakeOf, type Woke } from './working';
import { tokenCount } from './idle';

// How the agent worked, as tables of the database. The measures of that (brain/measures.ts) pair
// one event with another, a call with its result, a thing said with the first word back, and read
// what lies inside an event, the tokens of a reply, the gate of a refusal. Neither is a column of
// the table of events, so each measure was handed its events and went through them in code. Here
// each pairing is made once, as the events arrive, and set down as a row; a measure is then a
// selection the database sums and groups.
//
//   turns     seq ms woke owner other input quiet   a thing said to the agent and the replies it began
//   failed    seq ms tool said                      a call that failed, with what its failure said
//   sent      seq ms input cached window            a request to the model, as the body counted it
//   waits     seq ms delay conditional              a line of the owner's: ms to the first word back, -1 for none, -2 while it waits, -3 while visibility is unknown
//   refused   seq ms gate                           a mutation a gate refused
//   asks      seq ms other answered                 a question the agent set down: for someone else, and answered
//   reminders seq ms searched                       memories brought back unasked, and whether `recall` was called before anything else was said
//   leads     seq ms target line opened             an event one of them led to, by a line or whole, and whether it was opened after
//   state     data                                  what is still open: the turn, the calls not yet answered, the lines not yet answered
//
// Made of the conversation as it stands. Rows older than the measures look back are let go: the
// tables say how the agent has worked lately, not its whole life.

export const WORKED = 'worked';
/** Changed with what is made of an event or with the columns below. */
export const WORKED_VERSION = 9;
/** How far back the rows are kept: a day more than the longest stretch a measure looks back over. */
const KEPT_MS = 8 * 86_400_000;
/** The calls whose results have not come that are remembered at once: a result with no call remembered is "a tool"'s. */
const NAMED_MOST = 2_000;

interface Turn { seq: number; ms: number; woke: string; owner: number; other: number; input: number; did: boolean; said: boolean }
interface State {
  /** The turn being lived, whose replies are still coming. */
  turn: Turn | null;
  /** Calls made and not yet answered: the tool of each, by the call's id. */
  named: [string, string][];
  /** The places in `waits` of the owner's lines no word has answered yet. */
  open: Waiting;
}
const start = (): State => ({ turn: null, named: [], open: waiting() });
const syms = (data: string[]): Column => ({ type: 'sym', data: data.map((s) => (s === '' ? '-' : s.slice(0, 64))) });

/** How the agent worked, kept in tables. The store drives it (brain/store.ts). */
export function workedProjection(): Projection {
  let state = start();
  let turns: Turn[] = [];
  let failed: { seq: number; ms: number; tool: string; said: string }[] = [];
  let sent: { seq: number; ms: number; input: number; cached: number; window: number }[] = [];
  let waits: { seq: number; ms: number; delay: number; conditional: number }[] = [];
  let refused: { seq: number; ms: number; gate: string }[] = [];
  let asks: { id: string; seq: number; ms: number; other: number; answered: number }[] = [];
  let reminders: { seq: number; ms: number; searched: number }[] = [];
  let leads: { seq: number; ms: number; target: string; line: number; opened: number }[] = [];
  let made: Record<string, Record<string, Column>> | null = null;

  /** Lets go of the rows too old for any measure, keeping the places `open` names true. */
  const prune = (now: number): void => {
    const from = now - KEPT_MS;
    if (turns.length > 0 && turns[0]!.ms < from) turns = turns.filter((r) => r.ms >= from);
    if (failed.length > 0 && failed[0]!.ms < from) failed = failed.filter((r) => r.ms >= from);
    if (sent.length > 0 && sent[0]!.ms < from) sent = sent.filter((r) => r.ms >= from);
    if (refused.length > 0 && refused[0]!.ms < from) refused = refused.filter((r) => r.ms >= from);
    if (asks.length > 0 && asks[0]!.ms < from) asks = asks.filter((r) => r.ms >= from);
    if (reminders.length > 0 && reminders[0]!.ms < from) reminders = reminders.filter((r) => r.ms >= from);
    if (leads.length > 0 && leads[0]!.ms < from) leads = leads.filter((r) => r.ms >= from);
    if (waits.length > 0 && waits[0]!.ms < from) {
      const pending = new Set(state.open.lines.map(l => l.key));
      waits = waits.filter(r => r.ms >= from || pending.has(r.seq));
    }
  };

  return {
    name: WORKED,
    version: WORKED_VERSION,
    standing: true,
    reset() { state = start(); turns = []; failed = []; sent = []; waits = []; refused = []; asks = []; reminders = []; leads = []; made = null; },
    step(e: JournalEvent, seq: number): boolean {
      const ms = Date.parse(e.ts);
      if (!Number.isFinite(ms)) return false;
      let changed = stepWait(state.open, e, seq, () => { waits.push({ seq, ms, delay: -2, conditional: isConditionalUpdate(e) ? 1 : 0 }); }, (key, outcome) => {
        const row = waits.findLast(r => r.seq === key)!;
        row.delay = outcome === 'answered' ? Math.max(0, ms - row.ms) : outcome === 'unknown' ? -3 : -1;
      });
      switch (e.type) {
        case 'stimulus': {
          prune(ms);
          const owner = e.source === 'terminal' || e.source.startsWith('owner');
          const turn: Turn = { seq, ms, woke: wakeOf(e.source, e.text), owner: owner ? 1 : 0, other: e.source.startsWith('agent:') ? 1 : 0, input: 0, did: false, said: false };
          turns.push(turn);
          state.turn = turn;
          changed = true;
          break;
        }
        case 'assistant': {
          const words = e.text.trim();
          const calls = e.toolCalls ?? [];
          if (state.turn !== null) {
            state.turn.input += tokenCount(e.usage?.input);
            if (calls.length > 0) state.turn.did = true;
            state.turn.said = words !== '' && words !== QUIET_REPLY;
            changed = true;
          }
          break;
        }
        case 'tool.intent':
          state.named.push([waitKey(e.callId), e.name]);
          if (state.named.length > NAMED_MOST) state.named.splice(0, state.named.length - NAMED_MOST);
          // Those brought back since the last thing said: whatever was said before them is an earlier row.
          if (e.name === 'recall') for (const r of reminders) if (r.seq > (state.turn?.seq ?? -1)) r.searched = 1;
          if (e.name === 'open') { const event = (e.args as { event?: unknown } | null)?.event; for (const l of leads) if (l.target === event) l.opened = 1; }
          changed = true;
          break;
        case 'tool.result': {
          const callId = waitKey(e.callId);
          const at = state.named.findLastIndex(([id]) => id === callId);
          const tool = at < 0 ? 'a tool' : state.named[at]![1];
          if (at >= 0) state.named.splice(at, 1);
          const said = failureOf(tool, e.ok, e.output);
          if (said !== null) failed.push({ seq, ms, tool, said });
          changed ||= at >= 0 || said !== null;
          break;
        }
        case 'note': {
          const d = e.data as Record<string, unknown> | null;
          if (typeof d !== 'object' || d === null) break;
          if (e.kind === BROUGHT_NOTE) {
            const to = leadsOf(d);
            if (to.length === 0) break;
            reminders.push({ seq, ms, searched: 0 });
            for (const l of to) leads.push({ seq, ms, target: l.to, line: l.line ? 1 : 0, opened: 0 });
            changed = true;
          } else if (e.kind === SENT_NOTE) {
            const input = tokenCount(d.input);
            if (input <= 0) break;
            sent.push({ seq, ms, input, cached: Math.min(tokenCount(d.cached), input), window: tokenCount(d.windowTokens) });
            changed = true;
          } else if (e.kind === ASK_NOTE && d.origin === 'ask') {
            asks.push({ id: e.id, seq, ms, other: typeof d.to === 'string' && d.to.trim() !== '' ? 1 : 0, answered: 0 });
            changed = true;
          } else if (e.kind === ASK_DONE && typeof d.intention === 'string') {
            const ask = asks.find((a) => a.id === d.intention && a.other === 1 && a.answered === 0);
            if (ask !== undefined) { ask.answered = ms; changed = true; }
          }
          break;
        }
        default: {
          const f = e as unknown as { type: string; gate?: unknown };
          // An old journal's wait for the owner's approval was no fault of a check.
          if (f.type === 'mutation.rejected' && f.gate !== 'approval') {
            refused.push({ seq, ms, gate: typeof f.gate === 'string' ? f.gate.slice(0, 40) : 'a gate' });
            changed = true;
          }
        }
      }
      if (changed) made = null;
      return changed;
    },
    tables() {
      made ??= {
        // A turn is quiet when it called no tool and its last word was to say nothing: said of the one being lived as it stands now.
        turns: { seq: nums(turns.map((r) => r.seq)), ms: nums(turns.map((r) => r.ms)), woke: syms(turns.map((r) => r.woke)), owner: nums(turns.map((r) => r.owner)), other: nums(turns.map((r) => r.other)), input: nums(turns.map((r) => r.input)), quiet: nums(turns.map((r) => (!r.did && !r.said ? 1 : 0))), did: nums(turns.map((r) => (r.did ? 1 : 0))), said: nums(turns.map((r) => (r.said ? 1 : 0))) },
        failed: { seq: nums(failed.map((r) => r.seq)), ms: nums(failed.map((r) => r.ms)), tool: syms(failed.map((r) => r.tool)), said: strs(failed.map((r) => r.said)) },
        sent: { seq: nums(sent.map((r) => r.seq)), ms: nums(sent.map((r) => r.ms)), input: nums(sent.map((r) => r.input)), cached: nums(sent.map((r) => r.cached)), window: nums(sent.map((r) => r.window)) },
        waits: { seq: nums(waits.map((r) => r.seq)), ms: nums(waits.map((r) => r.ms)), delay: nums(waits.map((r) => r.delay)), conditional: nums(waits.map((r) => r.conditional)) },
        refused: { seq: nums(refused.map((r) => r.seq)), ms: nums(refused.map((r) => r.ms)), gate: syms(refused.map((r) => r.gate)) },
        asks: { id: strs(asks.map((r) => r.id)), seq: nums(asks.map((r) => r.seq)), ms: nums(asks.map((r) => r.ms)), other: nums(asks.map((r) => r.other)), answered: nums(asks.map((r) => r.answered)) },
        reminders: { seq: nums(reminders.map((r) => r.seq)), ms: nums(reminders.map((r) => r.ms)), searched: nums(reminders.map((r) => r.searched)) },
        leads: { seq: nums(leads.map((r) => r.seq)), ms: nums(leads.map((r) => r.ms)), target: strs(leads.map((r) => r.target)), line: nums(leads.map((r) => r.line)), opened: nums(leads.map((r) => r.opened)) },
        state: { data: strs([JSON.stringify({ named: state.named, open: state.open, turn: state.turn === null ? -1 : turns.indexOf(state.turn) })]) },
      };
      return made;
    },
    restore(tables: Record<string, Table>) {
      made = null;
      const n = (t: Table | undefined, column: string, i: number): number => Number((t?.columns[column] as BigInt64Array | undefined)?.[i] ?? 0);
      const s = (t: Table | undefined, column: string, i: number): string => (t?.columns[column] as string[] | undefined)?.[i] ?? '';
      const rows = <T>(t: Table | undefined, of: (i: number) => T): T[] => Array.from({ length: t?.rows ?? 0 }, (_, i) => of(i));
      const { turns: tt, failed: tf, sent: ts, waits: tw, refused: tr, asks: ta, reminders: tm, leads: tl } = tables;
      turns = rows(tt, (i) => ({ seq: n(tt, 'seq', i), ms: n(tt, 'ms', i), woke: s(tt, 'woke', i), owner: n(tt, 'owner', i), other: n(tt, 'other', i), input: n(tt, 'input', i), did: n(tt, 'did', i) === 1, said: n(tt, 'said', i) === 1 }));
      failed = rows(tf, (i) => ({ seq: n(tf, 'seq', i), ms: n(tf, 'ms', i), tool: s(tf, 'tool', i), said: s(tf, 'said', i) }));
      sent = rows(ts, (i) => ({ seq: n(ts, 'seq', i), ms: n(ts, 'ms', i), input: n(ts, 'input', i), cached: n(ts, 'cached', i), window: n(ts, 'window', i) }));
      waits = rows(tw, (i) => ({ seq: n(tw, 'seq', i), ms: n(tw, 'ms', i), delay: n(tw, 'delay', i), conditional: n(tw, 'conditional', i) }));
      refused = rows(tr, (i) => ({ seq: n(tr, 'seq', i), ms: n(tr, 'ms', i), gate: s(tr, 'gate', i) }));
      asks = rows(ta, (i) => ({ id: s(ta, 'id', i), seq: n(ta, 'seq', i), ms: n(ta, 'ms', i), other: n(ta, 'other', i), answered: n(ta, 'answered', i) }));
      reminders = rows(tm, (i) => ({ seq: n(tm, 'seq', i), ms: n(tm, 'ms', i), searched: n(tm, 'searched', i) }));
      leads = rows(tl, (i) => ({ seq: n(tl, 'seq', i), ms: n(tl, 'ms', i), target: s(tl, 'target', i), line: n(tl, 'line', i), opened: n(tl, 'opened', i) }));
      state = start();
      const held = (tables.state?.columns.data as string[] | undefined)?.[0];
      if (held !== undefined) {
        const d = JSON.parse(held) as { named?: [string, string][]; open?: Waiting; turn?: number };
        state.named = Array.isArray(d.named) ? d.named : [];
        state.open = d.open ?? waiting();
        state.turn = typeof d.turn === 'number' && d.turn >= 0 ? turns[d.turn] ?? null : null;
      }
    },
  };
}

const T = (table: string): string => boundAs(WORKED, table);
const col = (t: Table, name: string): number[] => Array.from((t.columns[name] as BigInt64Array | undefined) ?? [], Number);
const one = (ray: Ray, source: string, name: string): number => col(ray.table(source), name)[0] ?? 0;

/** How the agent worked since a time, each asked of the database: what the measures are counted from (brain/measures.ts). */
export function workedFrom(ray: Ray, tallied: (type: string, since: number) => number): Worked {
  const from = (since: number): number => Math.trunc(since);
  return {
    woke(since): Woke[] {
      const t = ray.table(`(select {from: ${T('turns')} where: (>= ms ${from(since)}) by: woke turns: (count seq) input: (sum input) quiet: (sum quiet)})`);
      const [turns, input, quiet] = [col(t, 'turns'), col(t, 'input'), col(t, 'quiet')];
      return ((t.columns.woke as string[] | undefined) ?? []).map((what, i) => ({ what, turns: turns[i]!, input: input[i]!, quiet: quiet[i]! }))
        .sort((a, b) => b.input - a.input || b.turns - a.turns || a.what.localeCompare(b.what));
    },
    failures(since): Failures {
      const t = ray.table(`(select {from: ${T('failed')} where: (>= ms ${from(since)}) by: {tool: tool said: said} times: (count seq)})`);
      const times = col(t, 'times');
      const all: Again[] = ((t.columns.tool as string[] | undefined) ?? []).map((tool, i) => ({ tool, said: (t.columns.said as string[])[i]!, times: times[i]! }));
      return { calls: tallied('tool.intent', since), failed: times.reduce((sum, n) => sum + n, 0), again: againOf(all) };
    },
    changes(since): Changes {
      const t = ray.table(`(select {from: ${T('refused')} where: (>= ms ${from(since)}) by: gate times: (count seq)})`);
      const times = col(t, 'times');
      const refused = ((t.columns.gate as string[] | undefined) ?? []).map((gate, i) => ({ gate, times: times[i]! })).sort((a, b) => b.times - a.times || a.gate.localeCompare(b.gate));
      return { asked: tallied('mutation.requested', since), installed: tallied('generation.promoted', since), back: tallied('generation.rolledback', since), offered: tallied('offer.published', since), refused };
    },
    requests(since): Requests | null {
      // In order of size, for the one in the middle; the window is the last said.
      const t = ray.table(`(select {from: ${T('sent')} where: (>= ms ${from(since)}) asc: input input: input cached: cached})`);
      const inputs = col(t, 'input');
      if (inputs.length === 0) return null;
      const all = inputs.reduce((sum, n) => sum + n, 0);
      const last = ray.table(`(select {from: ${T('sent')} where: (and (>= ms ${from(since)}) (> window 0)) desc: seq take: 1 window: window})`);
      return { n: inputs.length, input: median(inputs), window: col(last, 'window')[0] ?? 0, cached: all === 0 ? 0 : col(t, 'cached').reduce((sum, n) => sum + n, 0) / all };
    },
    waits(since): Waits | null {
      const lines = one(ray, `(select {from: ${T('waits')} where: (>= ms ${from(since)}) n: (count seq)})`, 'n');
      if (lines === 0) return null;
      const delays = col(ray.table(`(select {from: ${T('waits')} where: (and (>= ms ${from(since)}) (>= delay 0)) asc: delay delay: delay})`), 'delay');
      const wordless = one(ray, `(select {from: ${T('waits')} where: (and (>= ms ${from(since)}) (== delay -1)) n: (count seq)})`, 'n');
      const conditionalUpdates = one(ray, `(select {from: ${T('waits')} where: (and (>= ms ${from(since)}) (and (== delay -1) (== conditional 1))) n: (count seq)})`, 'n');
      const unknown = one(ray, `(select {from: ${T('waits')} where: (and (>= ms ${from(since)}) (== delay -3)) n: (count seq)})`, 'n');
      return { lines, answered: delays.length, unknown, median: median(delays), p90: p90(delays), longest: delays.at(-1) ?? 0, wordless, conditionalUpdates };
    },
    asked(since): Asked {
      const s = from(since);
      const n = (where: string): number => one(ray, `(select {from: ${T('asks')} where: (and (>= ms ${s}) ${where}) n: (count seq)})`, 'n');
      return { others: n('(== other 1)'), answered: n('(and (== other 1) (> answered 0))'), owner: n('(== other 0)'), met: one(ray, `(select {from: ${T('turns')} where: (and (>= ms ${s}) (== other 1)) n: (count seq)})`, 'n') };
    },
    brought(since): Brought | null {
      const all = ray.table(`(select {from: ${T('reminders')} where: (>= ms ${from(since)}) n: (count seq) searched: (sum searched)})`);
      const times = col(all, 'n')[0] ?? 0;
      if (times === 0) return null;
      const t = ray.table(`(select {from: ${T('leads')} where: (>= ms ${from(since)}) by: line n: (count seq) opened: (sum opened)})`);
      const line = col(t, 'line'), n = (of: number, name: string): number => { const i = line.indexOf(of); return i < 0 ? 0 : col(t, name)[i]!; };
      return { times, searched: col(all, 'searched')[0] ?? 0, whole: n(0, 'n'), wholeOpened: n(0, 'opened'), lines: n(1, 'n'), linesOpened: n(1, 'opened') };
    },
  };
}

export function silentPositions(ray: Ray, since: number): number[] {
  const t = ray.table(`(select {from: ${T('waits')} where: (and (>= ms ${Math.trunc(since)}) (== delay -1)) desc: seq take: 20 seq: seq})`);
  return col(t, 'seq');
}
