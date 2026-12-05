import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Driver, TurnEnd } from './driver';
import { endedFromHere, promptOf, runLines, saysLimit, scribe } from './driver-cli';

// Codex as a worker: OpenAI's coding agent, run a turn at a time with no terminal.
//
// A turn is `codex exec --json`, and the next turn of the same worker is `codex exec resume` with
// the id of the session the first one began: the conversation is the program's own, kept in its
// profile, and all that is carried here is that id. What it prints, as version 0.171.0 does:
//
//   {"type":"thread.started","thread_id":"…"}                       the session
//   {"type":"item.completed","item":{"type":"agent_message","text":"…"}}
//   {"type":"item.completed","item":{"type":"command_execution","command":"…","aggregated_output":"…","exit_code":0}}
//   {"type":"turn.completed","usage":{"input_tokens":…,"cached_input_tokens":…,"output_tokens":…}}
//   {"type":"turn.failed","error":{"message":"…"}}                  and the program ends with status 1
//
// A turn has ended well only when it said `turn.completed` and the program ended with status 0.

export interface CodexOptions {
  gen: string;
  /** The program, and whatever stands before its own arguments. */
  /** Given as a function where the program may come later: a worker's program is a kit, taken while the body runs. */
  program: string[] | (() => string[]);
  /** Its profile: the sign-in and its sessions (`CODEX_HOME`). It outlives the container, whose home directory does not. */
  home: string;
  env?: Record<string, string | undefined>;
  idleMs?: number;
  now?: () => number;
}

/** How long a limit is taken to hold when the program did not say. */
const LIMIT_HOLD_MS = 30 * 60_000;

export function codexDriver(o: CodexOptions): Driver {
  const programNow = (): string[] => (typeof o.program === 'function' ? o.program() : o.program);
  const now = o.now ?? Date.now;
  /** Until when the last turn was held by a limit of the plan. */
  let heldUntil = 0;
  return {
    name: 'codex',
    ready() {
      if (!existsSync(programNow()[0]!)) return { ok: false, why: 'Codex is not installed: its program comes with the kit `codex`. Take it (`kit` with `take`, name `codex`) and start the worker again' };
      if (!existsSync(join(o.home, 'auth.json'))) return { ok: false, why: 'Codex is not signed in: your owner signs it in with ./one setup agents' };
      if (now() < heldUntil) return { ok: false, why: `Codex was held by a limit of its plan; try again after ${new Date(heldUntil).toISOString().slice(11, 16)} UTC` };
      return { ok: true };
    },
    async turn(spec): Promise<TurnEnd> {
      if (spec.work === null) return { outcome: 'failed', report: 'A worker of this kind works in a copy of a repository; one with no hands is a subagent of your own.' };
      const prompt = promptOf(spec.journal, spec.session === undefined);
      if (prompt.trim() === '') return { outcome: 'failed', report: 'There was nothing to tell it.', ...(spec.session === undefined ? {} : { session: spec.session }) };
      mkdirSync(o.home, { recursive: true });
      const argv = [
        ...programNow(), 'exec', ...(spec.session === undefined ? [] : ['resume']), '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox',
        ...(spec.model === undefined ? [] : ['-m', spec.model]),
        ...(spec.effort === undefined ? [] : ['-c', `model_reasoning_effort=${JSON.stringify(spec.effort)}`]),
        ...(spec.session === undefined ? [] : [spec.session]),
        prompt,
      ];
      const write = scribe(spec.journal, o.gen);
      let session = spec.session;
      let said = '';
      let completed = false;
      let wrong = '';
      const ran = await runLines(argv, spec.work, { ...(o.env ?? process.env), CODEX_HOME: o.home }, spec.signal, (e) => {
        const item = (typeof e.item === 'object' && e.item !== null ? e.item : {}) as Record<string, unknown>;
        if (e.type === 'thread.started' && typeof e.thread_id === 'string') {
          session = e.thread_id;
          // Set down at once: a turn that the body's end cuts short is gone on with all the same.
          try { writeFileSync(join(spec.dir, 'session'), `${session}\n`); } catch { /* the turn's end says it too */ }
        }
        else if (e.type === 'item.completed' && item.type === 'agent_message' && typeof item.text === 'string') { said = item.text; write.said(item.text); }
        else if (e.type === 'item.completed' && item.type === 'command_execution') write.did('bash', { command: String(item.command ?? '') }, item.exit_code === 0, String(item.aggregated_output ?? ''));
        else if (e.type === 'item.completed' && typeof item.type === 'string' && item.type !== 'reasoning' && item.type !== 'error') write.did(item.type, {}, true, '');
        else if (e.type === 'turn.completed') {
          completed = true;
          const u = (typeof e.usage === 'object' && e.usage !== null ? e.usage : {}) as Record<string, unknown>;
          const n = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
          spec.spent.requests += 1;
          spec.spent.input += n(u.input_tokens);
          spec.spent.cached += n(u.cached_input_tokens);
          spec.spent.output += n(u.output_tokens);
        } else if (e.type === 'turn.failed') {
          const error = (typeof e.error === 'object' && e.error !== null ? e.error : {}) as Record<string, unknown>;
          wrong = String(error.message ?? 'the turn failed');
        } else if (e.type === 'error' && typeof e.message === 'string' && wrong === '') wrong = e.message;
      }, o.idleMs);
      const with_ = (end: Omit<TurnEnd, 'session'>): TurnEnd => ({ ...end, ...(session === undefined ? {} : { session }) });
      const fromHere = endedFromHere(ran, spec, said, session);
      if (fromHere !== null) return fromHere;
      if (completed && ran.code === 0) return with_({ outcome: 'returned', report: said });
      if (wrong !== '') {
        if (saysLimit(wrong)) { heldUntil = now() + LIMIT_HOLD_MS; return with_({ outcome: 'limit', report: [said, wrong].filter((part) => part !== '').join('\n\n') }); }
        return with_({ outcome: 'failed', report: [said, `Codex said: ${wrong.slice(0, 600)}`].filter((part) => part !== '').join('\n\n') });
      }
      if (ran.code !== 0) return with_({ outcome: 'failed', report: [said, `Codex ended with status ${ran.code}${ran.err === '' ? '' : `: ${ran.err.slice(-600)}`}`].filter((part) => part !== '').join('\n\n') });
      // It ended with status 0 and never said the turn was over: what it printed broke off.
      return with_({ outcome: 'interrupted', report: said });
    },
  };
}
