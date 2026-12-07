// How large one request may be is a trade this body can measure and make itself, instead of a
// constant that fits every provider and model by fitting none. The owner set the policy (his
// message of 2026-11-13): take the window from brain/providers.ts `contextWindow`, measure the
// provider's own feedback — how much of a request its cache answers, what a request costs in tokens,
// when a request was refused for length — and pick the total request budget from the full cost of
// a turn, not by any single number. The verbatim tail is chosen separately in brain/logbook.ts.
// TENERAL_CONTEXT_CHARS, if the owner ever sets it, is only a ceiling on what this chooser may pick.
//
// Every input is a journal note this body wrote itself (budget.sent.v1 / budget.refused.v1), so
// the chooser is rebuildable from the journal and a rollback finds data an older body understands.

import { createHash } from 'node:crypto';
import { requestBudget } from '../brain/budget';
import { contextWindow } from '../brain/providers';
import type { JournalEvent } from '../brain/journal';

export const SENT_KIND = 'budget.sent.v1';
export const REFUSED_KIND = 'budget.refused.v1';
export const DECISION_KIND = 'budget.decision.v1';

/** Fraction of the token window a request may fill: the rest is the reply, tool specs and the error of measuring characters where the provider counts tokens. */
const SAFETY = 0.75;
/** Below this the conversation is too short to reason over, whatever the window says. */
const MIN_BUDGET_CHARS = 50_000;
/** What one token is worth in characters until the provider's own usage says otherwise. */
const FALLBACK_CHARS_PER_TOKEN = 4;
/** Only this many recent samples speak; older ones describe a model or budget no longer in use. */
const SAMPLE_WINDOW = 48;
/** A refusal only caps the budget while the request that followed it is still among the recent samples. */
const REFUSAL_WINDOW = 16;

/** What one sent request reported. Legacy `dropped` and `stepShare` fields are ignored: logbook folding has its own fixed step. */
interface Sent { chars: number; input: number; cached: number; durationMs?: number; firstByteMs?: number }
/** What one refused request reported. */
interface Refused { chars: number }

/** The numbers behind one decision, journaled for the owner and for the next generation's before/after comparison. */
export interface BudgetReport {
  samples: number;
  /** sum(cached)/sum(input) over recent samples, or null before any sample. */
  cachedRatio: number | null;
  /** The largest input a recent request was charged, in the provider's tokens. */
  peakTokens: number | null;
  /** Measured characters per charged input token, or null before any sample. */
  charsPerToken: number | null;
  /** Mean whole-call latency among samples that carry timing metadata. */
  durationMs: number | null;
  /** Mean time to the first Responses body chunk; chat wire currently reports null. */
  firstByteMs: number | null;
  /** How many recent samples carried whole-call timing (legacy notes do not). */
  timedSamples: number;
  /** How many refusals for length the recent window carries. */
  refused: number;
}

export interface BudgetDecision {
  restartKey?: string;
  budgetChars: number;
  windowTokens: number | null;
  report: BudgetReport;
}

/** What of a request shows the past, sized from the budget. */
export interface Shares {
  /** Characters of the conversation shown as it happened (brain/logbook.ts). */
  tailChars: number;
  /** Characters the memories of older episodes may take. */
  logbookChars: number;
}

const LOGBOOK_SHARE = 0.12, LOGBOOK_MIN = 50_000, LOGBOOK_MAX = 100_000;

/** The default verbatim horizon is the input budget; swapped() clamps it to actual request room. */
export function shares(budgetChars: number, tailSet?: number, logbookSet?: number): Shares {
  const logbook = Math.max(LOGBOOK_MIN, Math.min(LOGBOOK_MAX, Math.round(budgetChars * LOGBOOK_SHARE)));
  return {
    tailChars: tailSet !== undefined && tailSet > 0 ? Math.floor(tailSet) : budgetChars,
    logbookChars: logbookSet !== undefined && logbookSet > 0 ? Math.floor(logbookSet) : logbook,
  };
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function readSent(data: unknown): Sent | null {
  if (typeof data !== 'object' || data === null) return null;
  const d = data as Record<string, unknown>;
  const chars = num(d.chars), input = num(d.input), cached = num(d.cached);
  if (chars === undefined || input === undefined || cached === undefined || input === 0) return null;
  const durationMs = num(d.durationMs), firstByteMs = num(d.firstByteMs);
  return { chars, input, cached,
    ...(durationMs === undefined ? {} : { durationMs }), ...(firstByteMs === undefined ? {} : { firstByteMs }) };
}

function readRefused(data: unknown): Refused | null {
  if (typeof data !== 'object' || data === null) return null;
  const chars = num((data as Record<string, unknown>).chars);
  return chars === undefined ? null : { chars };
}

function round(n: number): number {
  return Math.round(n);
}

/**
 * The total request budget for the next request, from the journal's own measurements.
 *
 * `windowTokens` is what brain/providers.ts `contextWindow` says for this provider and model;
 * null when nothing is known, where an explicit ceiling is required. `ceilingChars` is the owner's
 * TENERAL_CONTEXT_CHARS when set: it caps whatever the measurements ask for, never raises it.
 */
export function decideBudget(events: JournalEvent[], windowTokens: number | null, ceilingChars?: number): BudgetDecision {
  if (ceilingChars !== undefined) requestBudget(ceilingChars, 'TENERAL_CONTEXT_CHARS');
  if (windowTokens !== null) requestBudget(windowTokens, 'model token window');
  if (windowTokens === null && ceilingChars === undefined) throw new Error('Unknown model window: set TENERAL_CONTEXT_CHARS to a positive character budget');
  const sent: Sent[] = [];
  // Where each refusal sits among the sent requests that follow it: a refusal only caps the budget
  // while what it refused is still recent; one request under a new budget supersedes it.
  const refusals: { at: number; chars: number }[] = [];
  for (const e of events) {
    if (e.type !== 'note') continue;
    if (e.kind === SENT_KIND) {
      const s = readSent(e.data);
      if (s !== null) sent.push(s);
    } else if (e.kind === REFUSED_KIND) {
      const r = readRefused(e.data);
      if (r !== null) refusals.push({ at: sent.length, chars: r.chars });
    }
  }
  const recent = sent.slice(-SAMPLE_WINDOW);
  const totalSent = sent.length;
  const stillLive = refusals.filter((f) => totalSent - f.at <= REFUSAL_WINDOW);
  const refused = refusals.length;
  const refusedChars = stillLive.length > 0 ? stillLive[stillLive.length - 1]!.chars : null;
  const totals = recent.reduce((a, s) => ({ chars: a.chars + s.chars, input: a.input + s.input, cached: a.cached + s.cached }), { chars: 0, input: 0, cached: 0 });
  const cachedRatio = recent.length > 0 ? totals.cached / totals.input : null;
  const peakTokens = recent.length > 0 ? Math.max(...recent.map((s) => s.input)) : null;
  const charsPerToken = recent.length > 0 ? totals.chars / totals.input : null;
  const timed = recent.filter((s): s is Sent & { durationMs: number } => s.durationMs !== undefined);
  const firstBytes = timed.filter((s): s is Sent & { durationMs: number; firstByteMs: number } => s.firstByteMs !== undefined);
  const durationMs = timed.length > 0 ? round(timed.reduce((sum, s) => sum + s.durationMs, 0) / timed.length) : null;
  const firstByteMs = firstBytes.length > 0 ? round(firstBytes.reduce((sum, s) => sum + s.firstByteMs, 0) / firstBytes.length) : null;

  // What the measured traffic says the window is worth in characters. With no measurements the
  // fallback ratio carries it; with no known window the explicit ceiling supplies the budget.
  let budgetChars = windowTokens !== null ? round(windowTokens * (charsPerToken ?? FALLBACK_CHARS_PER_TOKEN) * SAFETY) : ceilingChars!;
  budgetChars = Math.max(MIN_BUDGET_CHARS, budgetChars);
  // A refusal is the provider itself saying the request was too long: the next budget stays
  // clearly below what just failed, whatever the window or the cache suggested.
  if (refusedChars !== null) budgetChars = Math.max(MIN_BUDGET_CHARS, Math.min(budgetChars, round(refusedChars * 0.8)));
  if (ceilingChars !== undefined) budgetChars = Math.min(budgetChars, ceilingChars);

  return { budgetChars: requestBudget(budgetChars), windowTokens, report: { samples: recent.length, cachedRatio, peakTokens, charsPerToken, durationMs, firstByteMs, timedSamples: timed.length, refused } };
}

/** The configured ceiling, when given, is binding even before there are usage samples. */
export function configuredBudget(events: JournalEvent[], env: Record<string, string | undefined>): BudgetDecision {
  const ceiling = env.TENERAL_CONTEXT_CHARS;
  const window = contextWindow(env.TENERAL_PROVIDER ?? '', env.TENERAL_MODEL ?? '');
  const key = createHash('sha256').update(JSON.stringify([env.TENERAL_PROVIDER, env.TENERAL_MODEL, env.TENERAL_BASE_URL, window, ceiling, env.TENERAL_TAIL_CHARS, env.TENERAL_LOGBOOK_CHARS])).digest('hex');
  // Use only the uninterrupted run of this configuration. Unkeyed history can still
  // inform the ordinary estimator at migration, but cannot supply an anchor.
  const history = events.filter(e => e.type === 'note' && (e.kind === SENT_KIND || e.kind === REFUSED_KIND));
  let start = history.length;
  while (start && (history[start-1] as {data?: {restartKey?: string}}).data?.restartKey === key) start--;
  const keyed = history.slice(start);
  const samples = keyed.length || history.some(e => (e as {data?: {restartKey?: string}}).data?.restartKey) ? keyed : history;
  const choice = decideBudget(samples, window, ceiling === undefined ? undefined : Number(ceiling));
  const last = keyed.findLast(e => e.type === 'note' && e.kind === SENT_KIND);
  const prior = last?.type === 'note' ? (last.data as {budget?:number})?.budget : undefined;
  // Never hold a budget above the current live refusal cap or owner's ceiling.
  // During the initial migration a valid legacy refusal still counts, but older
  // usage cannot anchor a keyed writer. Never carry it across a different key.
  const firstKeyedRun = !history.slice(0, start).some(e => (e as {data?: {restartKey?: string}}).data?.restartKey);
  let live = false, sends = 0;
  const safetyHistory = firstKeyedRun ? history : keyed;
  for (let i = safetyHistory.length - 1; i >= 0 && sends <= REFUSAL_WINDOW; i--) {
    const e = safetyHistory[i]!;
    if (e.type !== 'note') continue;
    if (e.kind === SENT_KIND && readSent(e.data)) sends++;
    const refusal = e.kind === REFUSED_KIND && readRefused(e.data);
    if (refusal) {
      choice.budgetChars = Math.min(choice.budgetChars, Math.max(MIN_BUDGET_CHARS, round(refusal.chars * 0.8)));
      live = true;
      break;
    }
  }
  if (!live && typeof prior === 'number' && Number.isSafeInteger(prior) && prior > 0 && prior <= Number(ceiling ?? Infinity) && Math.abs(choice.budgetChars - prior) <= prior * 0.025) choice.budgetChars = prior;
  return { ...choice, restartKey: key };
}
