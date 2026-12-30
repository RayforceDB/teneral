import type { JournalEvent } from './journal';
import { withdrawn } from './owned';
import { ProviderError } from './provider';

// One receipt per refused request. No prompt, response body, address or credential.
export const REFUSAL_KIND = 'memory.formation-refused.v1';
export interface Writer { provider: string; model: string }
interface Receipt extends Writer { from: string; to: string; level: number }
export function receipt(data: unknown): Receipt | null {
  const r = data as Partial<Receipt> | null;
  return r && typeof r.from === 'string' && typeof r.to === 'string' && typeof r.provider === 'string'
    && typeof r.model === 'string' && Number.isSafeInteger(r.level) && r.level! >= 1 ? r as Receipt : null;
}

export function policyRefusal(error: unknown): boolean {
  if (!(error instanceof ProviderError) || error.status !== 400) return false;
  const codes = ['content_policy_violation', 'cyber_policy'];
  if (codes.includes(error.body)) return true; // An adapter that supplies just the code.
  try { return codes.includes(JSON.parse(error.body)?.error?.code); } catch { return false; }
}

export const DECISION_KIND = 'memory.formation-decision.v1';
export interface Evidence extends Receipt { count: number }
export type Blocked = (from: string, to: string, level: number) => boolean;
const key = (from: string, to: string, level: number) => JSON.stringify([from, to, level]);
const choices = ['leave', 'investigate', 'ask'];
const reasonLimit = 160;
function validDecision(choice: unknown, reason: unknown): boolean {
  return typeof choice === 'string' && choices.includes(choice) && typeof reason === 'string'
    && reason.trim().length > 0 && reason.length <= reasonLimit && !/[\r\n]/.test(reason);
}

/** Observe actual selector skips, not all historical refusals. Offer one unreviewed span per ordinary look. */
export function refusedFor(events: JournalEvent[], writer: Writer | undefined) {
  const counts = new Map<string, number>();
  const reviewed = new Map<string, number>();
  const gone = withdrawn(events);
  for (const e of events) {
    if (e.type !== 'note' || gone.has(e.id)) continue;
    const r = receipt(e.data);
    if (!r || r.provider !== writer?.provider || r.model !== writer.model) continue;
    const k = key(r.from, r.to, r.level);
    if (e.kind === REFUSAL_KIND) counts.set(k, (counts.get(k) ?? 0) + 1);
    if (e.kind === DECISION_KIND) {
      const d = e.data as Evidence & { decision: unknown; reason: unknown };
      if (Number.isSafeInteger(d.count) && validDecision(d.decision, d.reason)) reviewed.set(k, d.count);
    }
  }
  let skipped = false;
  let evidence: Evidence | undefined;
  const blocked: Blocked = (from, to, level) => {
    const k = key(from, to, level);
    const count = counts.get(k) ?? 0;
    if (!writer || count < 2) return false;
    skipped = true;
    if (!evidence && reviewed.get(k) !== count) evidence = { provider: writer.provider, model: writer.model, from, to, level, count };
    return true;
  };
  return { blocked, look: () => ({ skipped, evidence }) };
}

export function formationQuestion(e: Evidence): string {
  return `Formation skipped one ${e.level === 1 ? 'episode' : 'merge'} for the current writer after ${e.count} policy refusals (level ${e.level}, span ${JSON.stringify(e.from)} to ${JSON.stringify(e.to)}). Its contents are not shown. `
    + `Do not infer what happened or retry the span. After your usual lists or Nothing, add one final line: Formation: <${choices.join('|')}> - <reason, at most ${reasonLimit} characters>. This records a judgment, not permission to act.`;
}

export function formationAnswer(text: string) {
  const m = /(?:^|\n)Formation: (\w+) - ([^\r\n]+)$/i.exec(text.trimEnd());
  const decision = m?.[1]?.toLowerCase();
  const reason = m?.[2]?.trim();
  return m && validDecision(decision, reason) ? { decision, reason, rest: text.slice(0, m.index).trim() } : null;
}
