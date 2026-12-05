import { setDefaultTimeout } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Older gates pass this marker to the test preload. It is not part of a test body's environment.
delete process.env.TENERAL_ADMITTED_TEST_TMP;

// How long a test may run before it is called hung, where the test does not say.
//
// Bun's own default is five seconds, and that made a test of what the code does into a test of how
// fast the machine is. On an install whose disk is slow, tests that take a third of a second
// elsewhere each took more than five, the gates refused every mutation for them, and the agent
// could not take the species' updates: it was held to a disk it did not choose. A wrong result
// still fails at once, whatever the machine. This is only the guard against a test that never
// ends, set far past any honest run, so that such a test is stopped and named before the check's
// own clock stops the whole run (immune/gates.ts).
//
// It is set here, in the candidate's own preload, and not in the gate's command: the gates are run
// by the stem already installed, and a rule in its command would reach no agent that cannot update.
setDefaultTimeout(300_000);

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
// this is for a run by hand.
// One directory for a process, however many test files it runs. Where each file is given a world of
// its own (`--isolate`, `--parallel`) this preload is run again for every file, in the same process,
// and nothing set in the one before is left to see, not even a variable of the environment. So the
// directory is named by the process, and a file that finds it there uses it.
const dir = join(tmpdir(), `teneral-test-${process.pid}`);
let made = false;
try { mkdirSync(dir); made = true; } catch { /* an earlier file of this process made it */ }
for (const name of ['TMPDIR', 'TMP', 'TEMP']) process.env[name] = dir;
// The removing is handed to a program of its own that waits for this process to be gone, however it
// goes: at the end of the run, on a failure, or killed outright. (Bun's test runner raises no `exit`
// on the process; a hook set here is not run once per process where files are kept apart; and what a
// file started is ended with the file, so the program is started by a shell that leaves at once and
// is nobody's child. Such runs left a directory for every file, gigabytes in an afternoon.) Some of
// what the tests make is made unwritable on purpose, and is not removed until it is writable again.
if (made) {
  spawn('sh', ['-c', '(tail --pid="$2" -f /dev/null 2>/dev/null || while kill -0 "$2" 2>/dev/null; do sleep 1; done; chmod -R u+rwX "$1" 2>/dev/null; rm -rf "$1") >/dev/null 2>&1 &', 'sh', dir, String(process.pid)],
    { detached: true, stdio: 'ignore' }).unref();
}
