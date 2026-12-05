import { afterAll } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Older gates pass this marker to the test preload. It is not part of a test body's environment.
delete process.env.TENERAL_ADMITTED_TEST_TMP;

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
// runner does not raise `exit` on the process, so nothing can be hung on that.) The removing is
// handed to a program of its own that outlives the run: a hook has five seconds, and gigabytes of
// packages are not removed in five seconds on a slow disk. Some of what the tests make is made
// unwritable on purpose, and is not removed until it is writable again.
afterAll(() => {
  spawn('sh', ['-c', 'chmod -R u+rwX "$1" 2>/dev/null; rm -rf "$1"', 'sh', dir], { detached: true, stdio: 'ignore' }).unref();
});
