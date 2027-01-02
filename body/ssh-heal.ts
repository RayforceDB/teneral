import { existsSync, mkdirSync, readlinkSync, rmSync, symlinkSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import type { Sensor } from './sensors';

// Keeps SSH usable when the process home is wiped and rebuilt (a container recreate): the
// ephemeral ~/.ssh is re-linked to a persistent key directory on a durable volume. Generic —
// nothing here is specific to one install; it only reads a key directory and the current home.

/**
 * Re-link the ephemeral ~/.ssh to a persistent key directory.
 * Returns 'linked' when a link was (re)created, 'present' when everything already points at the
 * key directory, 'unavailable' when there is no home or no private key to link to.
 */
export function ensureSshLinks(sshAuthDir: string, home: string = process.env.HOME ?? ''): 'linked' | 'present' | 'unavailable' {
  const keyPath = join(sshAuthDir, 'id_rsa');
  if (!home || !existsSync(keyPath)) return 'unavailable';
  const sshDir = join(home, '.ssh');
  mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  try { chmodSync(sshDir, 0o700); } catch { /* best effort */ }
  let changed = false;
  const link = (name: string, target: string, mode?: number) => {
    if (!existsSync(target)) return;
    if (mode !== undefined) { try { chmodSync(target, mode); } catch { /* best effort */ } }
    const dest = join(sshDir, name);
    // A dangling symlink makes existsSync(dest) false; readlinkSync sees it and must be replaced too.
    let current: string | undefined;
    try { current = readlinkSync(dest); } catch { /* not a symlink (or absent) */ }
    if (current === target && existsSync(dest)) return;
    rmSync(dest, { force: true });
    symlinkSync(target, dest);
    changed = true;
  };
  link('id_rsa', keyPath, 0o600);
  link('id_rsa.pub', join(sshAuthDir, 'id_rsa.pub'), 0o644);
  link('known_hosts', join(sshAuthDir, 'ssh_known_hosts'));
  return changed ? 'linked' : 'present';
}

export interface SshHealOptions {
  /** Persistent directory holding id_rsa / id_rsa.pub / ssh_known_hosts. */
  sshAuthDir: string;
  /** Where to write the status; defaults to console.error so the terminal is not polluted. */
  log?: (line: string) => void;
}

/**
 * A small self-heal sensor: on start and then periodically, ensure the ephemeral ~/.ssh links to
 * the persistent key directory. Emits no stimulus — a recreate must not wake the agent; it only
 * repairs the links so later SSH works.
 */
export function sshHeal(o: SshHealOptions): Sensor {
  const log = o.log ?? ((line: string) => console.error(line));
  let stopped = false;
  const timers: ReturnType<typeof setInterval>[] = [];
  const run = () => {
    if (stopped) return;
    try {
      const r = ensureSshLinks(o.sshAuthDir);
      if (r === 'linked') log(`[ssh-heal] ssh links restored from ${o.sshAuthDir}`);
    } catch (err) {
      log(`[ssh-heal] ssh link check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  return () => {
    const start = setTimeout(() => { run(); timers.push(setInterval(run, 60_000)); }, 30_000);
    return () => { stopped = true; clearTimeout(start); for (const t of timers) clearInterval(t); };
  };
}
