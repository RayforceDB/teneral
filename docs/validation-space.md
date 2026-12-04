Full gates and manual test discovery require 20,000,000,000 available bytes on
their scratch filesystem before starting. Set `TENERAL_VALIDATION_MIN_BYTES`
to a positive decimal byte count (digits only, no leading zero) to override.
A single serial run sampled 8,071,720,960 scratch bytes; the default allows
headroom, not a worst-case guarantee. The check does not reserve space. A per-user Linux lock
serializes participating runs. The default gate runner admits its checkout before
setup; its two test processes use that admission rather than rechecking after
setup has consumed space. Offers use the same guarded checkout.

On Linux, with readable `/proc/self/cmdline`, one existing test file named by
`./` or absolute path (e.g. `bun test ./test/immune/validation-space.test.ts`)
can run on less space. `bun test test/immune/validation-space.test.ts` is **not**
an exact path: Bun uses that argument as a substring filter during discovery.

The lock uses util-linux `flock`, `/proc`, and a private persistent directory
`/tmp/teneral-validation-<uid>.v2` in `/tmp`. It serializes only participants that see the same lock inode
for that UID; services with private `/tmp` directories do not coordinate via
this lock, even if they share scratch storage. Never remove
that directory during a run. Contention returns a retryable validation fault;
only descendants inside the holder's scratch can nest. Holding the lock
does not by itself admit a floor. A nested full run checks space unless a live
admission on its scratch filesystem covers the requested minimum. A stronger
nested admission applies to its own subtree, not to siblings. A path hint in
the environment is not proof of admission. Process death releases
the kernel lock. A child may still use the checkout after its holder dies. Before checking
space, the next holder moves the previous receipt to a unique private
`leftover-*/owner` under the lock directory and reports that path. It leaves
the checkout and Git registration alone. The receipt survives later runs;
inspect it manually and confirm there are no remaining users before removal.
Normal finish still cleans its own scratch and registration. The Linux cleanup walk checks each held descriptor’s mount ID
against the root parent’s before chmod, descent or removal, including for the
root and same-device bind mounts. An unreadable or unknown ID stops the walk;
entries already processed are not restored. Cleanup errors
do not hold the lock or change a gate verdict.
Unrecorded scratch (including a kill during setup), legacy `gate-<commit>`
trees and older experimental leases require operator inspection while validators
are stopped. A name or an old PID alone is not evidence that a tree can go.

There is no automatic post-crash deletion: the receipt identifies an allocation,
not the lifetime of every process that may use it. A free lock, elapsed time,
missing PID, or empty process-group snapshot is not a quiescence proof.
For operator reclamation, bound each action to **one** independently verified
allocation. Keep validators stopped and exclude restarts and other users of the
checkout and repository. Establish that all workers (including detached children)
are gone, e.g. after stopping their entire isolated container. Confirm the
trusted canonical scratch parent, directory type (no symlink), owner and recorded
device/inode for the exact path; verify any Git registration in the trusted repo
points back to exactly that checkout. Rule out nested mounts and external users.
Only then remove that tree without following links and that registration alone.
Do not remove the persistent lock directory or prune worktrees by prefix. If
provenance, identity or exclusive access is uncertain, keep the artifacts; a
legacy name, stale receipt or reusable inode is not independent provenance.
