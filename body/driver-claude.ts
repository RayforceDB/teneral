import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Driver, TurnEnd } from './driver';
import { endedFromHere, promptOf, runLines, saysLimit, scribe } from './driver-cli';

// Claude Code as a worker: Anthropic's coding agent, run a turn at a time with no terminal.
//
// A turn is `claude -p --verbose --output-format stream-json`, and the next turn of the same worker
// adds `--resume` with the id of the session the first one began. `--verbose` is no choice: without
// it the program ends before its stream begins. What it prints, as version 2.1.332 does:
//
//   {"type":"system","subtype":"init","session_id":"…"}                             the session
//   {"type":"assistant","message":{"content":[{"type":"text","text":"…"}]}}
//   {"type":"assistant","message":{"content":[{"type":"tool_use","id":"…","name":"Bash","input":{…}}]}}
//   {"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"…","content":"…"}]}}
//   {"type":"result","subtype":"success","is_error":false,"result":"…","usage":{…}}  the end
//
// `subtype` says `success` of a turn that failed too (a model the plan has not, a program not
// signed in): what says how it ended is `is_error`, and the program's status, which is 1 then. A
// turn has ended well only when it said `is_error: false` and the program ended with status 0.

export interface ClaudeOptions {
  gen: string;
  /** The program, and whatever stands before its own arguments. */
  /** Given as a function where the program may come later: a worker's program is a kit, taken while the body runs. */
  program: string[] | (() => string[]);
  /** Its profile: the sign-in and its sessions (`CLAUDE_CONFIG_DIR`). It outlives the container, whose home directory does not. */
  home: string;
  env?: Record<string, string | undefined>;
  idleMs?: number;
  now?: () => number;
}

/** How long a limit is taken to hold when the program did not say. */
const LIMIT_HOLD_MS = 30 * 60_000;

/** What a tool's result holds, as text: the program gives a string, or parts of which some are text. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap((part) => (typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string' ? [(part as { text: string }).text] : [])).join('\n');
}

export function claudeDriver(o: ClaudeOptions): Driver {
  const programNow = (): string[] => (typeof o.program === 'function' ? o.program() : o.program);
  const now = o.now ?? Date.now;
  /** Until when the last turn was held by a limit of the plan. */
  let heldUntil = 0;
  return {
    name: 'claude',
    ready() {
      if (!existsSync(programNow()[0]!)) return { ok: false, why: 'Claude Code is not installed: its program comes with the kit `claude`. Take it (`kit` with `take`, name `claude`) and start the worker again' };
      if (!existsSync(join(o.home, '.credentials.json'))) return { ok: false, why: 'Claude Code is not signed in: your owner signs it in with ./one setup agents' };
      if (now() < heldUntil) return { ok: false, why: `Claude Code was held by a limit of its plan; try again after ${new Date(heldUntil).toISOString().slice(11, 16)} UTC` };
      return { ok: true };
    },
    async turn(spec): Promise<TurnEnd> {
      if (spec.work === null) return { outcome: 'failed', report: 'A worker of this kind works in a copy of a repository; one with no hands is a subagent of your own.' };
      const prompt = promptOf(spec.journal, spec.session === undefined);
      if (prompt.trim() === '') return { outcome: 'failed', report: 'There was nothing to tell it.', ...(spec.session === undefined ? {} : { session: spec.session }) };
      mkdirSync(o.home, { recursive: true });
      const argv = [
        ...programNow(), '-p', '--verbose', '--output-format', 'stream-json', '--dangerously-skip-permissions',
        ...(spec.model === undefined ? [] : ['--model', spec.model]),
        ...(spec.effort === undefined ? [] : ['--effort', spec.effort]),
        ...(spec.session === undefined ? [] : ['--resume', spec.session]),
        // What follows is the prompt, whatever it begins with.
        '--', prompt,
      ];
      const write = scribe(spec.journal, o.gen);
      /** The calls it made whose results have not come: what a result is of. */
      const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
      let session = spec.session;
      let said = '';
      let ended: boolean | null = null;
      let wrong = '';
      let limited = false;
      const n = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
      const ran = await runLines(argv, spec.work, { ...(o.env ?? process.env), CLAUDE_CONFIG_DIR: o.home }, spec.signal, (e) => {
        const message = (typeof e.message === 'object' && e.message !== null ? e.message : {}) as { content?: unknown };
        const parts = (Array.isArray(message.content) ? message.content : []) as Record<string, unknown>[];
        if (e.type === 'system' && e.subtype === 'init' && typeof e.session_id === 'string') {
          session = e.session_id;
          // Set down at once: a turn that the body's end cuts short is gone on with all the same.
          try { writeFileSync(join(spec.dir, 'session'), `${session}\n`); } catch { /* the turn's end says it too */ }
        } else if (e.type === 'assistant') {
          for (const part of parts) {
            if (part.type === 'text' && typeof part.text === 'string') { said = part.text; write.said(part.text); }
            else if (part.type === 'tool_use' && typeof part.id === 'string') calls.set(part.id, { name: String(part.name ?? 'tool').toLowerCase(), args: (typeof part.input === 'object' && part.input !== null ? part.input : {}) as Record<string, unknown> });
          }
        } else if (e.type === 'user') {
          for (const part of parts) {
            if (part.type !== 'tool_result' || typeof part.tool_use_id !== 'string') continue;
            const call = calls.get(part.tool_use_id);
            calls.delete(part.tool_use_id);
            write.did(call?.name ?? 'tool', call?.args ?? {}, part.is_error !== true, textOf(part.content));
          }
        } else if (e.type === 'result') {
          ended = e.is_error !== true;
          const text = typeof e.result === 'string' ? e.result : '';
          if (ended) { if (text !== '') said = text; } else wrong = text === '' ? 'the turn failed' : text;
          limited = e.api_error_status === 429;
          const u = (typeof e.usage === 'object' && e.usage !== null ? e.usage : {}) as Record<string, unknown>;
          spec.spent.requests += 1;
          spec.spent.input += n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens);
          spec.spent.cached += n(u.cache_read_input_tokens);
          spec.spent.output += n(u.output_tokens);
        }
      }, o.idleMs);
      const with_ = (end: Omit<TurnEnd, 'session'>): TurnEnd => ({ ...end, ...(session === undefined ? {} : { session }) });
      const fromHere = endedFromHere(ran, spec, said, session);
      if (fromHere !== null) return fromHere;
      if (ended === true && ran.code === 0) return with_({ outcome: 'returned', report: said });
      if (wrong !== '') {
        if (limited || saysLimit(wrong)) { heldUntil = now() + LIMIT_HOLD_MS; return with_({ outcome: 'limit', report: wrong }); }
        return with_({ outcome: 'failed', report: `Claude Code said: ${wrong.slice(0, 600)}` });
      }
      if (ran.code !== 0) return with_({ outcome: 'failed', report: [said, `Claude Code ended with status ${ran.code}${ran.err === '' ? '' : `: ${ran.err.slice(-600)}`}`].filter((part) => part !== '').join('\n\n') });
      // It ended with status 0 and never said the turn was over: what it printed broke off.
      return with_({ outcome: 'interrupted', report: said });
    },
  };
}
