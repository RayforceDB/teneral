import { existsSync } from 'node:fs';
import { runLines } from "./driver-cli";
/** Read only a managed quota response from the loopback origin of our own CLI child. Never follow redirects or log its ephemeral bearer. */
export async function readKimiUsage(origin: string, token: string, signal: AbortSignal): Promise<'available' | 'exhausted' | 'unavailable'> {
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin) || !/^[A-Za-z0-9_-]{43}$/.test(token)) return 'unavailable';
  try {
    const response = await fetch(`${origin}/api/v1/oauth/usage`, { headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal });
    if (!response.ok || !response.body) return 'unavailable';
    const reader = response.body.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      if ((size += value.length) > 32768) { await reader.cancel(); return 'unavailable'; } chunks.push(value);
    }
    const result = JSON.parse(Buffer.concat(chunks).toString());
    const u = result.data?.quota?.usages;
    if (result.code !== 0 || result.data?.kind !== 'ok' || !u || typeof u !== 'object') return 'unavailable';
    const windows = ['limit5h','limit7d','monthCode','monthTotal'].filter(k => k in u);
    if (windows.some(k => typeof u[k]?.usedRatio !== 'number' || !Number.isFinite(u[k].usedRatio) || u[k].usedRatio < 0)) return 'unavailable';
    if (windows.some(k => u[k].usedRatio >= 1)) return 'exhausted';
    return 'monthTotal' in u ? 'available' : 'unavailable';
  } catch { return 'unavailable'; }
}

/** Start only the CLI's read-only usage client path. Discard output; never journal the ready line. */
export function kimiUsageCheck(given: string[] | (() => string[]), home: string, env = process.env) {
  return async (signal: AbortSignal): Promise<'available' | 'exhausted' | 'unavailable'> => {
    if (signal.aborted) return 'unavailable';
    const program = typeof given === 'function' ? given() : given;
    // An agent that has not taken the kit has no usage to ask about, and nothing is started to find that out.
    if (!existsSync(program[0]!)) return 'unavailable';
    const stop = new AbortController();
    const life = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(5000)]);
    let pending: ReturnType<typeof readKimiUsage> | undefined;
    try {
      await runLines([...program, 'web', '--host', '127.0.0.1', '--port', '0', '--json'], home,
        { ...env, KIMI_CODE_HOME: home }, life, ({ origin, token }) => {
          if (pending || life.aborted || typeof origin !== 'string' || typeof token !== 'string') return;
          pending = readKimiUsage(origin, token, life).finally(() => stop.abort());
        });
      return !signal.aborted && pending ? await pending : 'unavailable';
    } catch { return 'unavailable'; } finally { stop.abort(); }
  };
}
