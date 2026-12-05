import { appendEvent, readEvents, type JournalEvent } from '../brain/journal';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Driver, TurnEnd } from './driver';
import { endedFromHere, promptOf, runLines, saysLimit, scribe } from './driver-cli';

// Kimi Code as a worker: Moonshot's coding agent, run a turn at a time with no terminal.
//
// A turn is `kimi --output-format stream-json --prompt=…`, and the next turn of the same worker adds
// `-S` with the id of the session the first one began. A turn asked for with a prompt never asks for
// a permission: the program sets that itself, and refuses the options that say so beside a prompt.
// What it prints, as version 2.8.1 does (read from the program, which is JavaScript: the plan at
// hand had reached its limit, so no turn that went well was seen):
//
//   {"role":"meta","type":"system.version","version":"…"}
//   {"role":"assistant","content":"…","tool_calls":[{"id":"…","function":{"name":"…","arguments":"{…}"}}]}
//   {"role":"tool","tool_call_id":"…","content":"…"}
//   {"role":"meta","type":"turn.step.retrying","status_code":429,…}
//   {"role":"meta","type":"session.resume_hint","session_id":"…"}       last, and only of a turn that went well
//
// A turn that failed prints `error: failed to run prompt: …` on stderr and ends with status 1. It
// says nothing of what a turn cost, so a worker of this kind is charged nothing that is known here.

export interface KimiOptions {
  quotaJournal?: string;
  quotaStatusTimeoutMs?: number;
  quotaStatus?: (signal: AbortSignal) => Promise<'available' | 'unavailable' | 'exhausted'>;
  gen: string;
  /** The program, and whatever stands before its own arguments. */
  /** Given as a function where the program may come later: a worker's program is a kit, taken while the body runs. */
  program: string[] | (() => string[]);
  /** Its profile: the sign-in and its sessions (`KIMI_CODE_HOME`). It outlives the container, whose home directory does not. */
  home: string;
  env?: Record<string, string | undefined>;
  idleMs?: number;
  now?: () => number;
}

/** How long a limit is taken to hold when the program did not say. */
const LIMIT_HOLD_MS = 30 * 60_000;
const OBSERVATION_TTL_MS = 24 * 60 * 60_000;

/** Whether a sign-in lies in a profile of Kimi Code: its sign-in leaves files under `credentials/`. */
export function kimiSignedIn(home: string): boolean {
  try { return readdirSync(join(home, 'credentials')).length > 0; } catch { return false; }
}

export function kimiDriver(o: KimiOptions): Driver {
  const programNow = (): string[] => (typeof o.program === 'function' ? o.program() : o.program);
  const now = o.now ?? Date.now;
  /** Until when the last turn was held by a limit of the plan. */
  let heldUntil = 0;
  const journal = o.quotaJournal;
  // The exhausted observation itself commits the renewal: no second append can
  // leave the quota view and the dispatch gate disagreeing after a crash.
  function holdDeadline(e: JournalEvent): number | undefined {
    if (e.type !== 'note') return;
    if (e.kind === 'kimi.hold.v1') return Number((e.data as { until?: number } | null)?.until);
    if (e.kind !== 'quota.observation.v1') return;
    const data = e.data as { provider?: string; status?: string; observed?: number; expires?: number } | null;
    if (data?.provider === 'kimi' && data.status === 'exhausted'
      && typeof data.observed === 'number' && Number.isSafeInteger(data.observed) && data.observed <= now()
      && typeof data.expires === 'number' && Number.isSafeInteger(data.expires) && data.expires > data.observed) return data.expires;
  }
  function lastHold(path: string) {
    for (const e of readEvents(path).reverse()) {
      const until = holdDeadline(e);
      if (until !== undefined) return { id: e.id, until };
    }
  }
  if (journal) heldUntil = lastHold(journal)?.until ?? 0;

  function save(until: number) {
    heldUntil = until;
    try {
      return journal && appendEvent(journal, o.gen, { type: 'note', kind: 'kimi.hold.v1', data: { until } }).id;
    } catch {
      // Neither a real worker limit nor its local expiry depends on journal health.
      return undefined;
    }
  }

  let checking = false;
  async function refresh(path: string, check: NonNullable<KimiOptions['quotaStatus']>, clearedId: string) {
    const observed = now();
    const expires = observed + OBSERVATION_TTL_MS;
    try {
      const signal = AbortSignal.timeout(o.quotaStatusTimeoutMs ?? 6000);
      const timeout = new Promise<'unavailable'>(resolve => {
        signal.addEventListener('abort', () => resolve('unavailable'), { once: true });
      });
      const status = await Promise.race([timeout, Promise.resolve().then(() => check(signal))]);
      // A newer turn's limit wins, even if it was recorded by a reopened driver.
      if (heldUntil !== 0) return; // A concurrent limit wins even if its append failed.
      const current = lastHold(path);
      if (current?.id !== clearedId) {
        if (current) heldUntil = current.until;
        return;
      }
      if (signal.aborted || now() >= expires) return;
      appendEvent(path, o.gen, {
        type: 'note', kind: 'quota.observation.v1', data: { provider: 'kimi', status, observed, expires },
      });
      if (status === 'exhausted') heldUntil = expires;
    } catch {
      // A failed check (or a result we cannot record) is not evidence of exhaustion.
    } finally {
      checking = false;
    }
  }

  function held(): boolean {
    if (checking) return true;
    if (!heldUntil) return false;
    if (now() < heldUntil) return true;
    // Consume this expiry once. Only the in-flight check gates callers, not a speculative durable hold.
    const clearedId = save(0);
    if (!journal || !clearedId || !o.quotaStatus) return false;
    checking = true;
    void refresh(journal, o.quotaStatus, clearedId);
    return true;
  }
  return {
    name: 'kimi',
    ready() {
      if (!existsSync(programNow()[0]!)) return { ok: false, why: 'Kimi Code is not installed: its program comes with the kit `kimi`. Take it (`kit` with `take`, name `kimi`) and start the worker again' };
      if (!kimiSignedIn(o.home)) return { ok: false, why: 'Kimi Code is not signed in: your owner signs it in with ./one setup agents' };
      if (held()) return { ok: false, why: checking ? "Checking Kimi Code quota status." : `Kimi Code was held by a limit of its plan; try again after ${new Date(heldUntil).toISOString().slice(11, 16)} UTC` };
      return { ok: true };
    },
    async turn(spec): Promise<TurnEnd> {
      if (held()) return { outcome: 'limit', report: 'Kimi worker is on quota hold.' };
      if (spec.work === null) return { outcome: 'failed', report: 'A worker of this kind works in a copy of a repository; one with no hands is a subagent of your own.' };
      const prompt = promptOf(spec.journal, spec.session === undefined);
      if (prompt.trim() === '') return { outcome: 'failed', report: 'There was nothing to tell it.', ...(spec.session === undefined ? {} : { session: spec.session }) };
      mkdirSync(o.home, { recursive: true });
      const argv = [
        ...programNow(), '--output-format', 'stream-json',
        ...(spec.model === undefined ? [] : ['-m', spec.model]),
        ...(spec.session === undefined ? [] : ['-S', spec.session]),
        // In one word with its option, so that what it begins with is never taken for another.
        `--prompt=${prompt}`,
      ];
      const write = scribe(spec.journal, o.gen);
      /** The calls it made whose results have not come: what a result is of. */
      const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
      let session = spec.session;
      let said = '';
      let completed = false;
      let limited = false;
      const ran = await runLines(argv, spec.work, { ...(o.env ?? process.env), KIMI_CODE_HOME: o.home }, spec.signal, (e) => {
        if (e.role === 'assistant') {
          if (typeof e.content === 'string' && e.content.trim() !== '') { said = e.content; write.said(e.content); }
          for (const call of (Array.isArray(e.tool_calls) ? e.tool_calls : []) as Record<string, unknown>[]) {
            const fn = (typeof call.function === 'object' && call.function !== null ? call.function : {}) as { name?: unknown; arguments?: unknown };
            let args: Record<string, unknown> = {};
            try { const parsed: unknown = JSON.parse(String(fn.arguments ?? '{}')); if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) args = parsed as Record<string, unknown>; } catch { args = { arguments: String(fn.arguments ?? '') }; }
            if (typeof call.id === 'string') calls.set(call.id, { name: String(fn.name ?? 'tool').toLowerCase(), args });
          }
        } else if (e.role === 'tool' && typeof e.tool_call_id === 'string') {
          const call = calls.get(e.tool_call_id);
          calls.delete(e.tool_call_id);
          write.did(call?.name ?? 'tool', call?.args ?? {}, true, typeof e.content === 'string' ? e.content : JSON.stringify(e.content ?? ''));
        } else if (e.role === 'meta' && e.type === 'turn.step.retrying' && e.status_code === 429) limited = true;
        else if (e.role === 'meta' && e.type === 'session.resume_hint' && typeof e.session_id === 'string') {
          session = e.session_id;
          completed = true;
          try { writeFileSync(join(spec.dir, 'session'), `${session}\n`); } catch { /* the turn's end says it too */ }
        }
      }, o.idleMs);
      const with_ = (end: Omit<TurnEnd, 'session'>): TurnEnd => ({ ...end, ...(session === undefined ? {} : { session }) });
      const fromHere = endedFromHere(ran, spec, said, session);
      if (fromHere !== null) return fromHere;
      if (completed && ran.code === 0) { spec.spent.requests += 1; return with_({ outcome: 'returned', report: said }); }
      if (ran.code !== 0) {
        const wrong = (/error: failed to run prompt: ([^\n]+)/.exec(ran.err)?.[1] ?? ran.err.slice(-600)).trim();
        if (limited || saysLimit(wrong)) { save(now() + LIMIT_HOLD_MS); return with_({ outcome: 'limit', report: wrong }); }
        return with_({ outcome: 'failed', report: [said, `Kimi Code said: ${wrong === '' ? `it ended with status ${ran.code}` : wrong.slice(0, 600)}`].filter((part) => part !== '').join('\n\n') });
      }
      // It ended with status 0 and never said the turn was over: what it printed broke off.
      return with_({ outcome: 'interrupted', report: said });
    },
  };
}
