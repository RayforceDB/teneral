// What the model was asked for: the body journals with each reply what the provider said the
// request cost, the database adds it up (brain/costs-table.ts), and the body hands the sums over
// when asked (body/door.ts). Nothing here reads the journal; it only says what it was told.
import { tokens } from './tui/view';
import type { Health } from '../brain/health';
import { rate } from '../brain/exam';
import type { Costs, Spent } from '../brain/costs-table';


/** The share of the input that came from the provider's cache, as `87%`; empty when nothing was asked. */
export const share = (s: Spent): string => (s.input > 0 ? `${Math.round((s.cached / s.input) * 100)}%` : '');

/** What the body answers when asked `usage` (body/door.ts): the costs the database summed, and how the memory stands. */
export interface UsageAnswer extends Costs { health: Health; facts: number; intentions: number }

/** The agent's memory in a line or two: how it stands and why, what is remembered and waits, what it holds, and what its last exam came to. */
export function memoryLine(h: Health, facts: number, intentions: number, now: number): string {
  if (h.remembered + h.waiting + h.quarantined + facts + intentions === 0) return '';
  const hours = h.oldest === null ? 0 : Math.max(0, Math.round((now - Date.parse(h.oldest)) / 3_600_000));
  const percent = (share: number): string => `${Math.round(share * 100)}%`;
  const counts = [
    `${h.remembered} episodes remembered`,
    h.waiting === 0 ? 'none waiting' : `${h.waiting} waiting to be (the oldest ended ${hours} h ago)`,
    ...(h.quarantined === 0 ? [] : [`of ${h.quarantined} no memory could be formed`]),
    `${facts} facts held`,
    `${intentions} intentions open`,
  ].join(', ');
  const exam = h.exam === null ? '' : ` Exam of ${h.exam.at.slice(0, 16).replace('T', ' ')}: recall found ${percent(rate(h.exam.recall))} of ${h.exam.recall.questions}, `
    + `the words as they stand ${percent(rate(h.exam.plain))}${h.exam.told.questions === 0 ? '' : `, and the memories themselves told ${percent(rate(h.exam.told))} of ${h.exam.told.questions}`}.`
    + (h.exam.led === undefined || h.exam.led.questions === 0 ? '' : ` With its own questions left out of the search it was led to ${percent(rate(h.exam.led))} of ${h.exam.led.questions} answers.`);
  return `Memory is ${h.state}${h.reasons.length === 0 ? '' : `: ${h.reasons.join('; ')}`}. ${counts}.${exam}`;
}

function table(head: string, rows: { name: string; spent: Spent }[]): string[] {
  const cells = rows.map(({ name, spent }) => [name, String(spent.requests), tokens(spent.input), spent.requests === 0 ? '' : share(spent), tokens(spent.output),
    spent.requests === 0 ? '' : tokens(spent.input / spent.requests)]);
  const all = [[head, 'requests', 'input', 'cached', 'output', 'input/request'], ...cells];
  return aligned(all);
}

function aligned(all: string[][]): string[] {
  const wide = all[0]!.map((_, i) => Math.max(...all.map((row) => row[i]!.length)));
  return all.map((row) => row.map((cell, i) => (i === 0 ? cell.padEnd(wide[i]!) : cell.padStart(wide[i]!))).join('  ').trimEnd());
}

/** The report as lines of plain text, in two tables. */
export function formatUsage(r: UsageAnswer, now: number): string[] {
  const memory = memoryLine(r.health, r.facts, r.intentions, now);
  if (r.spans.at(-1)!.spent.requests === 0 && !r.sources.length) return ['The journal holds no usage: this body does not journal what its requests cost.'];
  return [
    ...table('', r.spans),
    '',
    ...(r.sources.length > 0 ? [...aligned([['the last 24 hours, by source', 'stimuli', 'measured requests', 'missing usage', 'cached input', 'uncached input', 'output'], ...r.sources.map(s => [s.name, String(s.stimuli ?? '—'), String(s.spent.requests), String(s.missingUsage ?? '—'), String(s.spent.cached), String(s.spent.input - s.spent.cached), String(s.spent.output)])]), ''] : []),
    ...(memory === '' ? [] : [memory, '']),
    'Stimuli count arrivals, not turns. Assistant receipts are grouped by the latest stimulus, not proven cause. Missing usage means token cost is unknown. Reported worker usage is separate under subagents.',
  ];
}
