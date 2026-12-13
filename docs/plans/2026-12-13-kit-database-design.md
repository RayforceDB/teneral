# A database of a kit's own

A design for the owner's review, 2026-12-13. Nothing here is built. It replaces what I first
proposed (tables bound in memory from notes, as `body/community.ts` does), which the owner
refused: Rayforce has parted tables on disk, and a kit is to have a full database, not a crutch
over one.

## What a kit gets

A kit may keep a database of its own: a directory on disk with real Rayforce tables, written at
every insert and mounted at every start. It is not part of the agent's store (`store-v4`) and
shares nothing with it but the server process.

    const db = core.db({ version: 1, tables: {
      observations: { by: 'day', columns: { habit: 'sym', right: 'bool', place: 'sym', said: 'str', meant: 'str' } },
      answers:      { by: 'day', columns: { exercise: 'str', tests: 'sym', verdict: 'sym' } },
    } });
    db.insert('observations', [{ habit: 'drop-be', right: false, place: 'call', said: 'We in Spain', meant: 'We are in Spain' }]);
    db.ask('(select {from: {observations} by: habit seen: (count habit) right: (sum right) last: (max date)})');

- `core.db(spec)`: once for a kit. Column types are those the body's `Column` has: `i64`, `f64`,
  `bool`, `sym`, `str`, `timestamp`, `date`.
- `insert(table, rows)`: appends rows. Durable when it returns.
- `ask(source)`: a Rayfall query, with the kit's tables written as `{name}`. The logic over the
  data is in the query: counts, last by key, what is due.
- A table `by: 'day'` is parted by the day of the insert and has the virtual `date` column. A table
  without `by` is one splayed table, for what is small and has no time.
- No update and no delete: `upsert` is not supported on parted tables, and what stands now is asked
  as the last row by key. A kit that must replace a small table whole does it with `put(table, rows)`
  on a table without `by`.

## On disk

    memory/kit-tutor-v1/            the root, named by the kit and its layout's version
      .sym
      2026.12.13/observations/      a partition: a splayed table
      2026.12.13/answers/
      2026.12.14/observations/

A new `version` is a new directory, and the directories of the kit's other versions are removed
when it is opened, as the store does with its own.

## How a row is written

Tried on the pinned build (3.5.0, commit 61a56d835) on 2026-12-13: a partition written with
`.db.splayed.set`, mounted with `.db.parted.get`, grown with `.db.splayed.append` on the same day
and on the next, mounted again, and asked with a grouped `select` over the virtual `date`. It
holds.

An insert is `(.db.splayed.append "<root>/<day>/<table>" batch "<root>/.sym")` and a new mount of
the table (`.db.parted.get`, which reuses the partitions that did not change). So there is no tail
in memory that a crash loses, and no rollover to manage. The cost: an append writes the
partition's columns anew, so it follows the rows of that day's table, not the rows appended. For a
kit that inserts on a person's answers that is tens to hundreds of rows a day. A kit that inserts
thousands of rows a day would want the live tail the store uses for events (`insert` into the
parted table, the day written at rollover); that is not built until a kit needs it.

## The journal, kept for now as a safeguard

Every insert is first a note in the agent's journal (`<kit>.db.<table>.v<version>`, the rows as
they were given), then the append. When the kit's database is opened, the core counts the rows
each table holds and the rows its notes hold, and appends what is missing, each row on the day of
its note. That one path covers a lost directory, a new version, and rows given while the database
was away. Nothing is answered from the notes: a question while the database is away fails, and the
kit's tool says so. The owner's word on 2026-12-13: the journal stays for now, as insurance.

## What it does not do

- It is no wall. A kit's query can name any table the server holds, the agent's memory included.
  A kit already runs in the body's process and could read the journal from disk, so nothing new is
  opened; but the promise that a kit reads only its own is a promise, as with its notes.
- One server process, the agent's. Nothing but the body speaks to it (`brain/rayserver.ts`), and
  that stays so: a kit's database is its own directory and names (`kit_<kit>_<table>`), not its own
  process.
- No number of the kit api changes: this is an addition a kit written before it cannot see.

## Where the code goes

- `brain/base.ts` (new): open a root, mount, insert by append, catch up from notes, drop other
  versions. It knows nothing of kits, so that the body's own tables can use it.
- `body/kit-core.ts`: `core.db`, over it.
- `test/body/kit-bench.ts`: the bench gets a real database when the library is at hand, so a kit's
  tests run its queries; today it has none.
- After a restart of the server the tables are mounted again by the same code that opens them.

## The circles (`body/community.ts`)

`com_heard`, `com_circles` and `com_asked` are built in memory from notes and bound again and
again. That is the same crutch, and it predates this design; I should have said so when I found
it. It is mended as a change of its own, after `brain/base.ts` exists: who was heard where becomes
a parted table of the body's own, appended as it happens, and the weights the body now computes
per row (`tw`) become part of the query.

## Order

1. `brain/base.ts` with its tests against the pinned build.
2. `core.db` and the bench.
3. The tutor kit's tables and its first tools on it.
4. The circles.

## Open

- Whether the rows of an insert should be journaled as they are, or the journal should hold only
  that an insert happened once the owner no longer wants the safeguard.
- `durable`: appends are fsynced by default. Whether a kit may ask for `{durable: false}`.
