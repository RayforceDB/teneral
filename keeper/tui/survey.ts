import type { Trouble } from '../../brain/trouble';
import { install, pending } from '../../species/offer';

// What the talk client's status line says of the lineage; how the agent's memory stands is asked of
// the running body (`survey` in body/door.ts), and only its shape is named here. What waits to go out is asked of
// git several times over, which does not belong between two key presses: so the client starts
// this file as a program of its own, which asks, says what it found in one line of JSON and ends.

/** How the memory stands, how much the agent holds that waits for the owner's word, and what failed in its own working in the last day. */
export interface MemorySurvey { badge: string; waits: string; troubled: Trouble[] }
/** The witnesses that wait for the owner: pull requests of others that the agent asks to run on this install. */
export interface OffersSurvey { waiting: number }

/** Asked of the offers' own files, here and now. Only what waits for the owner is counted. */
export function surveyOffers(root: string, _env: Record<string, string | undefined>): OffersSurvey {
  let waiting = 0;
  try { waiting = pending(install(root)).length; } catch { /* nothing to count */ }
  return { waiting };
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

/** `surveyOffers`, by a program of its own: git is waited for there, not here. */
export const offersApart = (root: string, env: Record<string, string | undefined>): Promise<OffersSurvey> => apart<OffersSurvey>(['offers', root], env);

if (import.meta.main) {
  const [what, where = ''] = process.argv.slice(2);
  const found = what === 'offers' ? surveyOffers(where, process.env) : null;
  if (found === null) process.exit(2);
  process.stdout.write(`${JSON.stringify(found)}\n`);
}
