import { afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Where a run of the tests keeps what it makes, and the end of it.
//
// The tests make a few thousand directories with `mkdtemp` under the temporary directory: a
// repository here, an install there, some with the packages of a body in them, a gigabyte and more.
// None of them removes its own, and nothing else did: three days of runs on one machine left 136 GB
// in /tmp, the disk filled, and an agent living on it died in the middle of a line of its journal.
//
// So a run is given one directory of its own, which everything it makes lands in, also what the
// programs it starts make, since they take the same variables; and the directory goes when the run
// ends, however it ends. The stem's gates already give each run such a place (immune/gates.ts);
// this is for a run by hand. A run that is killed outright leaves its one directory behind, by a
// name that says what it is.
const dir = mkdtempSync(join(tmpdir(), 'teneral-test-'));
for (const name of ['TMPDIR', 'TMP', 'TEMP']) process.env[name] = dir;

// Set down here, before any test, this runs once, after the last test of the last file. (Bun's test
// runner does not raise `exit` on the process, so nothing can be hung on that.)
afterAll(() => {
  // Some of what the tests make is made unwritable on purpose, and is not removed until it is writable again.
  spawnSync('chmod', ['-R', 'u+rwX', dir], { stdio: 'ignore' });
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* what is left bears the run's name */ }
});
