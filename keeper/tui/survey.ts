import { readEvents } from '../../brain/journal';
import { health, healthBadge } from '../../brain/health';
import { known, type Known } from '../../brain/known';
import { standing } from '../../brain/owned';
import { troubles, type Trouble } from '../../brain/trouble';
import { workingBadge } from '../../brain/working';
import { install, pending, publishing, speciesUpdate } from '../../species/offer';
import { paths } from '../../stem/supervisor';
import { publication } from '../publication';

// What the talk client's status line says of the whole journal and of the lineage, worked out
// away from the client. How the memory stands is told from every event the journal holds, and
// what waits to go out is asked of git several times over: neither belongs between two key
// presses. A journal of a hundred megabytes is a few tenths of a second to read and parse and
// most of a gigabyte while it is held, and it grows for as long as the agent lives. So the client
// starts this file as a program of its own, which reads, says what it found in one line of JSON
// and ends; the client goes on painting what it knew, and holds none of the journal itself.

/** How long something that failed in the agent's own working is shown. */
export const TROUBLE_DAY_MS = 24 * 3_600_000;

/** How the memory stands, how much the agent holds that waits for the owner's word, and what failed in its own working in the last day. */
export interface MemorySurvey { badge: string; waits: string; troubled: Trouble[] }
/** What the lineage has that the species has not, the witnesses that wait for the owner, the offers that were checked and not sent, and what the species has that the lineage has not. */
export interface OffersSurvey { commit: string | null; pending: boolean; waiting: number; unsent: number; ahead: number }

/**
 * What the agent's open work waits for, in a few words, for the line that says how it stands: an
 * agent at rest with nothing to do and one at rest because everything it holds waits read the
 * same word, and its owner could not tell that it stood. In the order that matters to the owner:
 * what waits for them; what is ready to be taken; what the agent set a time to look at again,
 * with the soonest; what waits for something to arrive with no time set to look, which nothing
 * will ever take up if that thing does not come; and what is set to follow those.
 */
export function waitsBadge(held: Known, now: number): string {
  let you = 0, ready = 0, timed = 0, untimed = 0, behind = 0;
  let soonest = Infinity;
  for (const i of held.intentions) {
    if (i.waits) { if (i.to === undefined) you += 1; continue; }
    const w = i.work;
    if (w === undefined) continue;
    if (w.status === 'queued') ready += 1;
    // What waits on a question put to the owner is counted by the question, which is one whatever number of things wait on it.
    else if (w.ownerDecision !== undefined) continue;
    else if (w.after !== undefined) behind += 1;
    else if (w.checkAt !== undefined) { timed += 1; soonest = Math.min(soonest, w.checkAt); }
    else untimed += 1;
  }
  const at = !Number.isFinite(soonest) ? '' : soonest <= now ? 'now' : new Date(soonest).toISOString().slice(11, 16) + ' UTC';
  return [
    you === 0 ? '' : `${you} for you`,
    ready === 0 ? '' : `${ready} ready`,
    timed === 0 ? '' : `${timed} looked at ${at}`,
    untimed === 0 ? '' : `${untimed} wait with no time set`,
    behind === 0 ? '' : `${behind} behind them`,
  ].filter((part) => part !== '').join(' · ');
}

/** Read from the whole journal, here and now. */
export function surveyMemory(journal: string, now: number): MemorySurvey {
  const all = readEvents(journal);
  // First, and of everything the journal holds, not only the conversation that stands: a trouble is a record, and is shown whatever else cannot be worked out.
  const troubled = troubles(all, now - TROUBLE_DAY_MS);
  let badge = '';
  let waits = '';
  try {
    const events = standing(all);
    badge = [healthBadge(health(events, now)) || 'memory well · exam pending', workingBadge(events)].filter((part) => part !== '').join(' · ');
    waits = waitsBadge(known(events), now);
  } catch { /* a journal that cannot be worked out says nothing of the memory; what failed is still told */ }
  return { badge, waits, troubled };
}

/** Asked of git and of the offers' own files, here and now. Only what the owner can act on is counted: that a lineage is ahead of its species is its ordinary state. */
export function surveyOffers(root: string, env: Record<string, string | undefined>): OffersSurvey {
  const p = publication(paths(root), env as NodeJS.ProcessEnv);
  let waiting = 0;
  let unsent = 0;
  let ahead = 0;
  try {
    const standing = publishing(install(root));
    waiting = pending(install(root)).length;
    unsent = standing.unsent.length;
  } catch { /* nothing to count */ }
  try { ahead = speciesUpdate(install(root))?.ahead ?? 0; } catch { /* not known here */ }
  return { commit: p.commit, pending: p.pending, waiting, unsent, ahead };
}

/** The longest a survey is waited for; one that takes longer is given up, and asked for again in its turn. */
const APART_MS = 120_000;

async function apart<T>(args: string[], env: Record<string, string | undefined>): Promise<T> {
  const child = Bun.spawn([process.execPath, import.meta.path, ...args], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'ignore',
    env: Object.fromEntries(Object.entries({ ...process.env, ...env }).filter((pair): pair is [string, string] => typeof pair[1] === 'string')),
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), APART_MS);
  try {
    const [said, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (code !== 0) throw new Error(`the survey ended with ${code}`);
    return JSON.parse(said) as T;
  } finally {
    clearTimeout(timer);
  }
}

/** `surveyMemory`, by a program of its own: the journal is read and held there, not here. */
export const memoryApart = (journal: string, now: number): Promise<MemorySurvey> => apart<MemorySurvey>(['memory', journal, String(now)], {});
/** `surveyOffers`, by a program of its own: git is waited for there, not here. */
export const offersApart = (root: string, env: Record<string, string | undefined>): Promise<OffersSurvey> => apart<OffersSurvey>(['offers', root], env);

if (import.meta.main) {
  const [what, where = '', at = ''] = process.argv.slice(2);
  const found = what === 'memory' ? surveyMemory(where, Number(at)) : what === 'offers' ? surveyOffers(where, process.env) : null;
  if (found === null) process.exit(2);
  process.stdout.write(`${JSON.stringify(found)}\n`);
}
