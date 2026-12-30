import { appendEvent, type JournalEvent, type Usage } from '../brain/journal';
import type { Past } from '../brain/past';
import type { Provider, ToolSpec } from '../brain/provider';
import { WITHHELD_KIND, foreignText, hashOf, routeNow, sameRoute, withheldOf } from '../brain/withheld';

// What frees the agent when one text stops everything.
//
// The provider's safety filter refuses a request for something in it and does not say for what. The
// agent cannot mend that itself: to think of it, it would have to send that very request. So it is
// done beneath it. What was read last is left out first, one text more at each try: the refusals
// began when it came. That needs no model. Where it does not help, one small request of its own,
// which holds nothing of the conversation, only the names of the tools, when and how much came of each,
// asks which others it may be; the answer comes as a call of the tool below.
//
// It ends: after `ASIDE_TRIES` everything is shown again and the owner is asked, for then it is
// something else, their own words or the agent's. Nothing is reworded to pass the filter.

export const ASIDE_TRIES = 5;
/** How many of these take the latest text by rule, before the model is asked. */
const BY_RULE = 3;
/** A text shorter than this is no document somebody wrote: it is not what a filter stops at, and leaving it out tells little. */
const LEAST_CHARS = 200;
/** After it gave up it is not begun anew for this long: the owner knows by then. */
export const REST_MS = 60 * 60_000;
const LISTED = 40, PICKED = 5;
const RECEIPTS = new Set(['chat_send', 'chat_reply']);

const SET_ASIDE: ToolSpec = {
  name: 'set_aside',
  description: 'Leaves the texts with these numbers out of what is sent. They stay in the journal.',
  parameters: { type: 'object', properties: { numbers: { type: 'array', items: { type: 'integer' }, description: `The numbers of the texts, ${PICKED} at most, the likeliest first.` } }, required: ['numbers'], additionalProperties: false },
};
const ASK = 'A provider\'s safety filter refuses every request of an agent because of a text in its conversation, and does not say which. Below are the texts it read lately, the newest first: which tool it came from, when, and how long it was. Neither the texts nor what the tools were asked are shown. '
  + 'Such a filter most often stops at reports of security faults, crashes and how to bring them about, malware, or credentials, also where they are harmless. Leave out those that are likeliest to be of that kind, with one call of `set_aside`.';

export interface AsideDeps {
  journal: string;
  gen: string;
  past: Pick<Past, 'notes'>;
  /** The conversation the refused request held. */
  shown: JournalEvent[];
  /** How often in a row the request was refused. */
  times: number;
  /** The model for the one small question; without it only the rule is used. */
  provider?: Provider;
  signal?: AbortSignal;
  say?: (line: string) => void;
  now?: () => number;
}

/** The texts that may be left out and are not yet, the newest first, each with the name of what brought it. Never what a tool was asked: that may be a message or a document itself. */
export function suspects(shown: JournalEvent[], held = withheldOf([])): { id: string; text: string; what: string; at: string }[] {
  const calls = new Map(shown.flatMap((e) => (e.type === 'tool.intent' ? [[e.callId, e.name] as const] : [])));
  return shown.flatMap((e) => {
    const text = foreignText(e);
    // What says whether a message was delivered is no text of others, and without it the message might be sent again.
    if (e.type === 'tool.result' && RECEIPTS.has(calls.get(e.callId) ?? '')) return [];
    if (text === null || text.length < LEAST_CHARS || held.ids.has(e.id) || held.hashes.has(hashOf(text))) return [];
    return [{ id: e.id, text, what: e.type === 'tool.result' ? calls.get(e.callId) ?? 'a tool' : (e as { source: string }).source, at: e.ts }];
  }).reverse();
}

/** The tries since a request was last taken again or it gave up, and when it gave up last. */
function triesOf(notes: JournalEvent[]): { ids: string[]; what: string[]; tries: number; gaveUp: number | null } {
  let ids: string[] = [], what: string[] = [], tries = 0, gaveUp: number | null = null;
  const route = routeNow();
  for (const e of notes) {
    if (e.type !== 'note') continue;
    const d = e.data as { route?: unknown; ids?: string[]; what?: string[]; helped?: boolean; back?: string[]; broken?: boolean } | null;
    if (!sameRoute(d?.route, route)) continue;
    if (Array.isArray(d?.ids)) { ids.push(...d.ids); what.push(...(d.what ?? [])); tries += 1; continue; }
    ids = []; what = []; tries = 0;
    if (d?.broken !== true) gaveUp = Array.isArray(d?.back) ? Date.parse(e.ts) : null;
  }
  return { ids, what, tries, gaveUp };
}

/**
 * Leaves one text more out of the requests, after one was refused by the filter again. Refused once it is only asked again as
 * it is, for a filter is a model too and may think better of it, unless there is nothing to leave out afterwards. True when the request is worth
 * sending once more; false when there is nothing left to try, and then what was left out in vain is shown again.
 */
export async function setAside(d: AsideDeps): Promise<boolean> {
  const notes = d.past.notes([WITHHELD_KIND]), now = d.now?.() ?? Date.now();
  const { ids, tries, gaveUp } = triesOf(notes);
  if (gaveUp !== null && now - gaveUp < REST_MS) return false;
  const put = (data: Record<string, unknown>): void => { appendEvent(d.journal, d.gen, { type: 'note', kind: WITHHELD_KIND, data: { route: routeNow(), ...data } }); };
  const left = suspects(d.shown, withheldOf(notes));
  if (d.times < 2 && tries === 0) return left.length > 0;
  let picked: typeof left = [], by = 'rule', usage: Usage | undefined;
  if (tries < BY_RULE) picked = left.slice(0, 1);
  else if (tries < ASIDE_TRIES && left.length > 0 && d.provider !== undefined) {
    by = 'model';
    try {
      const list = left.slice(0, LISTED);
      const reply = await d.provider([{ role: 'system', content: ASK }, { role: 'user', content: list.map((s, i) => `${i + 1}. ${s.at.slice(0, 16)} ${s.what}: ${s.text.length} characters`).join('\n') }], [SET_ASIDE], d.signal === undefined ? {} : { signal: d.signal });
      usage = reply.usage;
      const args = reply.toolCalls.find((c) => c.name === SET_ASIDE.name)?.args as { numbers?: unknown } | undefined;
      const numbers = Array.isArray(args?.numbers) ? args.numbers : [];
      picked = [...new Set(numbers)].flatMap((n) => (Number.isInteger(n) && list[(n as number) - 1] !== undefined ? [list[(n as number) - 1]!] : [])).slice(0, PICKED);
    } catch (err) {
      if (d.signal?.aborted) return false;
      d.say?.(`[aside] which text to leave out was not answered: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (picked.length === 0) {
    if (tries === 0) return false;
    put({ back: ids });
    d.say?.(`[aside] leaving out what was read last did not help: the provider's filter could not be satisfied, and all of it is shown again`);
    return false;
  }
  put({ ids: picked.map((s) => s.id), hashes: picked.map((s) => hashOf(s.text)), what: picked.map((s) => s.what), by, ...(usage === undefined ? {} : { usage }) });
  d.say?.(`[aside] the provider's filter refuses the conversation: ${picked.map((s) => `${s.text.length} characters from ${s.what}`).join(', ')} could not be sent and will be left out`);
  return true;
}

/** Sets down that a request was taken again once something was left out. Returns what brought those texts, or null when nothing was. */
export function freed(d: Pick<AsideDeps, 'journal' | 'gen' | 'past' | 'say'>): string[] | null {
  const { tries, what } = triesOf(d.past.notes([WITHHELD_KIND]));
  if (tries === 0) return null;
  appendEvent(d.journal, d.gen, { type: 'note', kind: WITHHELD_KIND, data: { route: routeNow(), helped: true } });
  d.say?.('[aside] the provider takes the conversation again');
  return what;
}

/**
 * Shows again what was left out on trial when the trial was not finished: the owner interrupted it, something else failed, or
 * the body ended in it. Called when a turn is over and as a body starts; nothing is done after a trial that came to an end.
 */
export function broken(d: Pick<AsideDeps, 'journal' | 'gen' | 'past'>): void {
  const { ids, tries } = triesOf(d.past.notes([WITHHELD_KIND]));
  if (tries > 0) appendEvent(d.journal, d.gen, { type: 'note', kind: WITHHELD_KIND, data: { route: routeNow(), back: ids, broken: true } });
}
