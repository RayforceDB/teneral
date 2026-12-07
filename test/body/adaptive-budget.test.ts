import { buildMessages } from '../../brain/memory';
import { appendEvent, readEvents } from "../../brain/journal";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from 'bun:test';
import { configuredBudget, decideBudget, SENT_KIND, REFUSED_KIND, shares } from '../../body/adaptive-budget';
import type { JournalEvent } from '../../brain/journal';

const ev = (kind: string, data: unknown): JournalEvent => ({ type: 'note', kind, data } as unknown as JournalEvent);

function sent(chars: number, input: number, cached: number, dropped = 0): JournalEvent {
  return ev(SENT_KIND, { chars, input, cached, dropped });
}

const lastUsage = (): JournalEvent[] => [];

test('with no measurements and no known window, an explicit ceiling is required', () => {
  expect(() => decideBudget(lastUsage(), null)).toThrow('TENERAL_CONTEXT_CHARS');
  const d = decideBudget(lastUsage(), null, 120_000);
  expect(d.budgetChars).toBe(120_000);
  expect(d).not.toHaveProperty('stepShare');
  expect(d.report).not.toHaveProperty('cutRate');
  expect(d.report.samples).toBe(0);
  expect(d.report.cachedRatio).toBeNull();
  expect(d.report.durationMs).toBeNull();
  expect(d.report.firstByteMs).toBeNull();
  expect(d.report.timedSamples).toBe(0);
});

test('optional request timings are aggregated without changing the budget or excluding legacy notes', () => {
  const plain = sent(200_000, 50_000, 45_000);
  const measured = [
    plain,
    ev(SENT_KIND, { chars: 200_000, input: 50_000, cached: 45_000, dropped: 0, durationMs: 1000, firstByteMs: 100 }),
    ev(SENT_KIND, { chars: 200_000, input: 50_000, cached: 45_000, dropped: 0, durationMs: 2000, firstByteMs: 400 }),
    ev(SENT_KIND, { chars: 200_000, input: 50_000, cached: 45_000, dropped: 0, durationMs: -1, firstByteMs: 'bad' }),
  ];
  const report = decideBudget(measured, 262_144);
  expect(report.budgetChars).toBe(decideBudget([plain], 262_144).budgetChars);
  expect(report.report.durationMs).toBe(1500);
  expect(report.report.firstByteMs).toBe(250);
  expect(report.report.timedSamples).toBe(2);
  expect(decideBudget([plain], 262_144).report.durationMs).toBeNull();
});

test('with a known window, the budget scales to it; the owner ceiling caps but never raises', () => {
  const window = 262_144; // k3.1-pro
  const measured = [sent(200_000, 50_000, 45_000)];
  const charsPerToken = 200_000 / 50_000; // 4.0
  const scaled = decideBudget(measured, window);
  expect(scaled.budgetChars).toBe(Math.round(window * charsPerToken * 0.75));
  // Ceiling below the measurement caps it; above it, it changes nothing.
  expect(decideBudget(measured, window, 120_000).budgetChars).toBe(120_000);
  expect(decideBudget(measured, window, 9_000_000).budgetChars).toBe(scaled.budgetChars);
});

test('a recent refusal pulls the next budget below what just failed', () => {
  const events = [sent(200_000, 50_000, 45_000), ev(REFUSED_KIND, { chars: 120_000 })];
  const d = decideBudget(events, 262_144);
  expect(d.budgetChars).toBeLessThanOrEqual(Math.round(120_000 * 0.8));
  expect(d.report.refused).toBe(1);
});

test('legacy cut and cache-step fields remain readable but no longer drive a fixed-step logbook', () => {
  const cold = decideBudget([sent(100_000, 50_000, 5_000)], 262_144);
  const boundary = decideBudget([sent(100_000, 50_000, 25_000)], 262_144);
  const warm = decideBudget([sent(100_000, 50_000, 45_000)], 262_144);
  expect(boundary.report.cachedRatio).toBe(0.5);
  expect(warm.report.cachedRatio).toBe(0.9);
  expect(cold.budgetChars).toBe(boundary.budgetChars);
  expect(boundary.budgetChars).toBe(warm.budgetChars);
});

test('new measurements without dropped are equivalent to legacy measurements that carry it', () => {
  const current = ev(SENT_KIND, { chars: 200_000, input: 50_000, cached: 45_000 });
  expect(decideBudget([current], 262_144))
    .toEqual(decideBudget([sent(200_000, 50_000, 45_000)], 262_144));
});

test('a refusal caps only while what it refused is still recent', () => {
  // A refusal with few samples after it: it caps.
  const recent = decideBudget([sent(200_000, 50_000, 45_000), ev(REFUSED_KIND, { chars: 60_000 })], 262_144);
  // The cap is 80% of what was refused, but never below the usability floor of 50k chars:
  // 60000*0.8=48000 floors to 50000, so the floor itself is what a live refusal settles at.
  expect(recent.budgetChars).toBe(50_000);
  expect(recent.report.refused).toBe(1);
  // After enough later requests, the cap lifts and the window-derived budget stands again.
  const aged = decideBudget([sent(200_000, 50_000, 45_000), ev(REFUSED_KIND, { chars: 60_000 }), ...Array.from({ length: 20 }, () => sent(150_000, 50_000, 46_000))], 262_144);
  // chars/token is measured (~3.03 here), so compare against the window-scaled budget, not a fixed 3.0.
  expect(aged.budgetChars).toBeGreaterThan(Math.round(262_144 * 3 * 0.75) - 10_000);
  expect(aged.budgetChars).toBeLessThan(Math.round(262_144 * 3 * 0.75) + 10_000);
});

test('history can use the input budget; the logbook retains its bounded share', () => {
  expect(shares(50_000)).toEqual({ tailChars: 50_000, logbookChars: 50_000 });
  expect(shares(673_000)).toEqual({ tailChars: 673_000, logbookChars: 80_760 });
  expect(shares(1_190_000)).toEqual({ tailChars: 1_190_000, logbookChars: 100_000 });
  expect(shares(250_000, 500.5, 800.5)).toEqual({ tailChars: 500, logbookChars: 800 });
});

test('a configured ceiling is valid or rejected, even when the window is known', () => {
  for (const n of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => decideBudget([], 128_000, n)).toThrow('TENERAL_CONTEXT_CHARS');
  }
  expect(decideBudget([], 128_000, 500).budgetChars).toBe(500);
  expect(decideBudget([], null, 500).budgetChars).toBe(500);
});

test('restart holds a small change only for the same configuration, never across a refusal', () => {
  const env = { TENERAL_PROVIDER:'openai', TENERAL_MODEL:'gpt-5.2' };
  const original = configuredBudget([], env);
  const sample = ev(SENT_KIND, {restartKey:original.restartKey, budget:original.budgetChars, chars:399, input:100, cached:0});
  expect(configuredBudget([sample], env).budgetChars).toBe(original.budgetChars);
  expect(configuredBudget([sample,ev(REFUSED_KIND,{restartKey:original.restartKey,chars:original.budgetChars*1.24})],env).budgetChars).toBeLessThan(original.budgetChars);
  expect(configuredBudget([sample], {...env,TENERAL_CONTEXT_CHARS:'99999'}).budgetChars).toBe(99999);
  expect(configuredBudget([sample], {...env,TENERAL_MODEL:'gpt-5.2-pro'}).report.samples).toBe(0);
});

test('a legacy sample informs the first start but only a matching keyed send anchors the next start', () => {
  const dir = mkdtempSync(join(tmpdir(), 'restart-budget-'));
  try {
    const path = join(dir, 'journal.jsonl');
    const env = { TENERAL_PROVIDER:'openai', TENERAL_MODEL:'gpt-5.2' };
    appendEvent(path,'legacy',{type:'note',kind:SENT_KIND,data:{budget:897000, chars:300,input:100,cached:0}});
    const first = configuredBudget(readEvents(path),env);
    expect(first.budgetChars).toBe(900000);
    appendEvent(path,'first',{type:'note',kind:SENT_KIND,data:{budget:first.budgetChars,restartKey:first.restartKey, chars:299,input:100,cached:0}});
    const next = configuredBudget(readEvents(path),env);
    expect(next.report.samples).toBe(1);
    expect(next.report.charsPerToken).toBe(2.99);
    expect(next.budgetChars).toBe(first.budgetChars);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('a legacy length refusal survives the first keyed send and expires after 16 valid sends', () => {
  const env = { TENERAL_PROVIDER: 'openai', TENERAL_MODEL: 'gpt-5.2' };
  const history = [ev(REFUSED_KIND, { chars: 100_000 })];
  const first = configuredBudget(history, env);
  expect(first.budgetChars).toBe(80_000);
  for (let i = 1; i <= 17; i++) {
    history.push(ev(SENT_KIND, { restartKey: first.restartKey, budget: 80_000, chars: 400, input: 100, cached: 0 }));
    expect(configuredBudget(history, env).budgetChars).toBe(i <= 16 ? 80_000 : 1_200_000);
  }
});

test('holding a restart estimate preserves a crowded request without changing a short one', () => {
  const env = { TENERAL_PROVIDER: 'openai', TENERAL_MODEL: 'gpt-5.2' };
  const previous = configuredBudget([], env);
  const sample = ev(SENT_KIND, { restartKey: previous.restartKey, budget: previous.budgetChars, chars: 392, input: 100, cached: 0 });
  const raw = decideBudget([sample], previous.windowTokens).budgetChars;
  const held = configuredBudget([sample], env).budgetChars;
  expect(raw).toBeLessThan(held);
  for (const size of [10, 1000]) {
    const history: JournalEvent[] = Array.from({length: size}, (_, i) => ({v: 1, id: `event-${i}`, gen: 'fixture', ts: new Date(i * 1000).toISOString(), ...(i % 2 ? {type: 'assistant' as const, text: `answer ${i} ` + 'x'.repeat(1400), toolCalls: []} : {type: 'stimulus' as const, source: 'terminal', text: `question ${i} ` + 'y'.repeat(1400)})}));
    const layout = (budget: number) => {
      let from: number | null = null;
      const messages = buildMessages(history, 'fixed system', budget, undefined, {...shares(budget), shownFrom: first => { from = first; }});
      return { from, messages };
    };
    const before = layout(previous.budgetChars), after = layout(held), unsmoothed = layout(raw);
    expect(after).toEqual(before);
    if (size === 10) expect(unsmoothed).toEqual(before);
    else expect(unsmoothed.from).not.toBe(before.from);
  }
});
