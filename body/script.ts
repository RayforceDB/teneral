import { calledByCode } from '../brain/choose';
import { join } from 'node:path';
import { appendEvent } from '../brain/journal';
import { mended } from '../brain/loop';
import { withCommands } from './path';
import { endSession, watchSession } from '../immune/run';
import { Clipped, clip } from './text';
import { bashEnv, drain, toolPath, type Tool } from './tools';

// A script of the agent's own that calls its tools.
//
// Every call of a tool is otherwise a round: the model is asked, names one call, is shown all the
// tool returned, and is asked again. For work that is many calls whose results only decide the
// next call (read twenty files and keep the three that say something, search and open what was
// found), that is twenty rounds, and everything the tools returned is carried in every request
// after. A script does the same in one call: it runs in a process of its own, calls the tools as
// functions, and the agent is shown only what the script returns and prints.
//
// A call a script makes is a call all the same. It goes to the body, which runs the very tool the
// agent would have called, and the journal holds it under the tool's own name, marked with the
// call that ran the script (`within`): what the agent did is on record whether it did it by hand
// or by a script. What such a call returned is not shown to the agent, and so no request counts it.
//
// Only a tool that says it may be scripted can be called (`scripted`, body/tools.ts): one whose
// doing stays with the agent. Whatever speaks to someone or cannot be taken back is called by the
// agent itself, one call at a time, having seen what came before.
//
// The process is no cage. A script can do what `bash` can do, with the same environment and in
// the same directory; what it is kept from is the tools it was not given.

/** The calls one script may make: a loop that never ends is stopped here and not by the clock alone. */
export const SCRIPT_CALLS = 200;
const OUTPUT_CAP = 20_000;
const RUNNER = join(import.meta.dir, 'script-runner.ts');

/** The scripts that run now: a body that ends takes them with it. */
const live = new Set<number>();
process.on('exit', () => {
  for (const pid of live) endSession(pid);
});

/** How much of a failure's reason is shown before the journal receipts. */
const FAILURE_HEAD = 200;

/** The most of one text among a call's arguments that the journal keeps. */
export const ARG_CHARS = 4000;

/**
 * A call's arguments as the journal keeps them: every text of them cut to its beginning, with how
 * long it was and the hash of the whole. What the model asks for is bounded by what a model can
 * write; what a script passes is not, and two hundred calls that each write a file of megabytes
 * would put every byte into a journal that is never rewritten. The tool is given the whole; the
 * file it wrote holds the rest, and the hash says whether it still does.
 */
export function journaled(args: unknown, depth = 0): unknown {
  if (typeof args === 'string') {
    if (args.length <= ARG_CHARS) return args;
    const hash = new Bun.CryptoHasher('sha256').update(args).digest('hex');
    return `${args.slice(0, ARG_CHARS).toWellFormed()}\n[${args.length} characters in all, sha256 ${hash}: the rest is not kept in the journal]`;
  }
  if (typeof args !== 'object' || args === null) return args;
  if (depth >= 8) return '[nested too deeply to keep]';
  if (Array.isArray(args)) return args.map((value) => journaled(value, depth + 1));
  return Object.fromEntries(Object.entries(args).map(([key, value]) => [key, journaled(value, depth + 1)]));
}

type FromScript = { ready?: boolean; call?: number; name?: string; args?: unknown; done?: boolean; ok?: boolean; value?: string };

/** The tool that runs a script over `tools`: those of them that may be scripted are what the script can call. */
export function scriptTool(tools: Tool[], o: { calls?: number } = {}): Tool {
  const callable = tools.filter((t) => t.scripted === true);
  const names = callable.map((t) => t.spec.name);
  return {
    spec: {
      name: 'script',
      description: [
        'Run JavaScript of your own that calls your tools, in a process of its own (bun). You are shown only what it returns and prints (print or console.log); what the tools returned to it is not shown to you.',
        `It can call: ${names.join(', ')}. Each is \`await tools.NAME({...})\` with the arguments the tool takes, and gives the text the tool returns; a tool that fails throws. Await every call: one still under way when the script returns may not be made. For open and events use strict:true before parsing to reject clipped output. Call kit tools separately.`,
        'Use it when several calls only decide the next ones, or when you need little of much: read many files and keep what matters, search and open what was found, do the same to each of a list. `return` what you need, shortly; a script that is one expression comes to its value.',
        'Not for a single call, and not when you need to see a result whole to judge it.',
        `It has ${o.calls ?? SCRIPT_CALLS} calls, then it is killed with everything it started; nothing limits how long it takes. Every call it made is in your journal under the tool's name.`,
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'Async function body given tools' },
          needs: { type: 'array', items: { type: 'string' }, description: 'Optional: check these tool names before starting a batch' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Optional: check read/write/edit paths are inside workspace or soul before starting' },
        },
        required: ['code'],
      },
    },
    async run(args, ctx, signal, call) {
      const code = typeof args === 'object' && args !== null ? (args as Record<string, unknown>).code : undefined;
      if (typeof code !== 'string' || code.trim() === '') throw new Error('code is required');
      if (signal?.aborted) return 'not run: interrupted by your owner before it started\n';
      // Optional declarations, not a grant. Calls still use the live tool and path checks.
      const { needs = [], paths = [] } = args as Record<string, unknown>;
      if (!Array.isArray(needs) || !needs.every(n => typeof n === 'string' && names.includes(n))) {
        throw new Error(`not started: needs must list only script tools: ${names.join(', ')}`);
      }
      if (!Array.isArray(paths)) throw new Error('not started: paths must be an array');
      for (const [i, path] of paths.entries()) {
        try {
          if (typeof path !== 'string' || !path || path.includes('\0')) throw new Error();
          toolPath(ctx, path);
        } catch { throw new Error(`not started: paths[${i}] must resolve inside workspace or soul`); }
      }
      const most = o.calls ?? SCRIPT_CALLS;
      const within = call?.id ?? 'script';

      // Receipt numbers match the inner journal ids, not refused IPC requests.
      const receipts: string[] = [];
      let made = 0;
      let ended: { ok: boolean; value: string } | null = null;
      let finish: () => void = () => {};
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      // What stops the tools a script called when the script itself is stopped.
      const stop = new AbortController();
      // One call at a time, in the order they were made: the journal holds each with its result before the next begins.
      let queue: Promise<void> = Promise.resolve();

      const p = Bun.spawn([process.execPath, RUNNER], {
        cwd: ctx.workspace, env: withCommands(bashEnv(process.env)), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', detached: true,
        serialization: 'json',
        ipc(message: FromScript) {
          // A script can send anything down the channel.
          if (typeof message !== 'object' || message === null) return;
          if (message.ready) { p.send({ script: code }); return; }
          if (message.done) {
            if (ended === null) ended = { ok: message.ok === true, value: String(message.value ?? '') };
            finish();
            return;
          }
          if (typeof message.call !== 'number') return;
          const n = message.call, name = String(message.name);
          queue = queue.then(async () => {
            let ok = true;
            let output: string;
            const tool = callable.find((t) => t.spec.name === name);
            if (tool === undefined) {
              // Nothing began, and nothing is journaled: the script is told, as the agent is told of a tool it does not have.
              output = tools.some((t) => t.spec.name === name) ? `${name} cannot be called from a script: call it yourself` : `unknown tool: ${name}`;
              ok = false;
            } else if (stop.signal.aborted) {
              output = 'not run: the script was stopped';
              ok = false;
            } else if (++made > most) {
              output = `not run: a script may make ${most} calls`;
              ok = false;
            } else {
              const callId = `${within}/${made}`;
              appendEvent(ctx.journal, ctx.gen, { type: 'tool.intent', callId, name, args: journaled(message.args), within });
              try {
                output = String(await tool.run(mended(tool.spec.parameters, message.args), calledByCode(name, ctx), stop.signal, call));
              } catch (err) {
                ok = false;
                output = `error: ${err instanceof Error ? err.message : String(err)}`;
              }
              appendEvent(ctx.journal, ctx.gen, { type: 'tool.result', callId, ok, output: output.toWellFormed(), within });
              receipts.push(`${made} ${name} ${ok ? 'returned' : 'failed'}`);
            }
            try { p.send({ call: n, ok, output }); } catch { /* the script is gone */ }
          });
        },
      });

      live.add(p.pid);
      // It must not outlive the body, and a body that is killed stops nothing itself. A script that hears its channel close
      // ends itself (body/script-runner.ts); one that is in a loop hears nothing. So something waits beside it on a pipe only
      // the body holds: when the body is gone, however it went, the pipe closes and all of the script is killed.
      const watch = Bun.spawn(watchSession(p.pid), { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' });
      const killGroup = (): void => endSession(p.pid);
      let interrupted = false;
      const onAbort = (): void => {
        interrupted = true;
        stop.abort();
        killGroup();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const printed = new Clipped(OUTPUT_CAP);
      const pipes = [drain(p.stdout, printed), drain(p.stderr, printed)];
      try {
        // It ends by saying so, or by ending: a script that exits, or is killed, says nothing.
        await Promise.race([finished, p.exited]);
        // Having said it is done it ends by itself, once what it printed has gone out. It is not waited for long.
        if (!interrupted) await Promise.race([p.exited, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      } finally {
        signal?.removeEventListener('abort', onAbort);
        stop.abort();
        killGroup();
      }
      // A call that was under way is journaled with its result before the script's own result is.
      await queue;
      await p.exited;
      live.delete(p.pid);
      // Killed, not let go: the group it would kill is gone, and its number may be another's by now.
      watch.kill('SIGKILL');
      await Promise.race([Promise.all(pipes.map((pipe) => pipe.done)), new Promise((resolve) => setTimeout(resolve, 500))]);
      for (const pipe of pipes) pipe.stop();

      const done = ended as { ok: boolean; value: string } | null;
      const status = interrupted ? 'interrupted by your owner and killed, with everything it started'
        : done === null ? `ended without returning (${p.exitCode === null ? `killed by ${p.signalCode}` : `exit ${p.exitCode}`})`
        : done.ok ? 'returned' : 'failed';
      const out = printed.text();
      const parts = [`${status}; it made ${Math.min(made, most)} ${Math.min(made, most) === 1 ? 'call' : 'calls'}`];
      // A failure's reason comes before the receipts, so a long list of them cannot push it out of a short preview;
      // what of a long one does not fit there follows them, labeled, not repeated.
      const failed = done !== null && !done.ok && !interrupted && receipts.length > 0;
      const value = done ? clip(done.value, OUTPUT_CAP) : '';
      const head = failed ? value.slice(0, FAILURE_HEAD).replace(/[\uD800-\uDBFF]$/, '') : '';
      const rest = failed ? value.slice(head.length) : '';
      if (head !== '') parts.push(head);
      if ((interrupted || !done?.ok) && receipts.length) parts.push(`journal ${within}: ${receipts.join('; ')}`);
      if (rest !== '') parts.push(`[failure continued]\n${rest}`);
      else if (!failed && value !== '') parts.push(value);
      if (out.trim() !== '') parts.push(`[printed]\n${out}`);
      if (done !== null && !done.ok && !interrupted) throw new Error(parts.join('\n'));
      return parts.join('\n');
    },
  };
}
