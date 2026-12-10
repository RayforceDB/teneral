# Kits of the agent's own: tools it writes, keeps, and offers

A design, agreed with the owner on 2026-12-10. Nothing here is built yet.

## Why

An agent learns how a thing is done and has two places to keep it: a skill, which is text and a
table of decisions that never runs, and a one-off `script`, which runs and is gone. Nothing between
them keeps a program it wrote and debugged as a tool it can call by name.

Measured on four journals (Morrow 19-30 Nov, Faust, Morsel and Kocia 4-10 Dec 2026):

- Kocia, preparing a monthly coworking package on 7 Dec, wrote about 25,000 characters of code in
  35 commands over some 90 requests: six real programs (`january.cjs`, `make.cjs`, `polish.cjs`,
  `title.cjs`, `labels.cjs`, `check-act-rows.cjs`) that build an Excel workbook and edit Word
  files. They lie loose in a git-ignored folder of her workspace, and no skill names them. She
  downloaded LibreOffice (470 MB) into `/tmp` to render PDFs; a restart loses it. Her three
  monthly skills grew to versions v1-v3, each only instructions. Next month the work starts over.
- Her summary for Lina (10 Dec) took 8 calls, and the model added the money itself.
- `script` is 2% of Morsel's calls and 4% of Kocia's. Runs of three or more requests that only
  read would be one `script` for up to 23% of Morrow's requests, 10% of Morsel's, 6% of Faust's
  and 5% of Kocia's (an upper bound: some steps depend on what the last one showed).
- Taking a species update costs about five requests each time, by hand, for every agent (Morrow 365
  requests over 66 updates, Morsel 158 over 27, Faust 135 over 24). That is a matter for the species,
  not for this design.

## The rule

The agent is given a sign, not a list of kinds: the part of a task whose result can be written down
before the data is seen, and so tested, is a tool of its own kit; where it could decide differently
on seeing the data, it is a skill, and the skill calls the tool. A tool reports what does not fit
(a new person, a period that disagrees) and decides nothing; the skill says what to do with that.

## Where kits of its own live

Each agent keeps its own kits in a git repository in its memory, `/teneral/memory/kits`, in the
shape of the species' kit repository: a directory per kit with `kit.json`, the tools' code, tests,
and `bin` and `fetch` when needed. Memory lies on disk outside the container and survives restarts,
and it never goes anywhere public.

- `kit scaffold <name>` makes a kit to start from. Given a script, the script becomes its first tool
  and its example the first test. The scaffold is marked `"private": true`.
- The agent edits the files, runs the kit's tests and commits in its own repository.
- `kit take <name> from: own` installs from that repository, with no word from the owner: it is the
  agent's own work. Everything after is as for the species' kits: `.installed.json` with the hash,
  loading between turns with no restart, and the fences against a kit that breaks. A kit whose
  tests fail is not taken.
- Each version is imported from a path of its own, so that taking a new version loads new code and
  not the module Bun already holds.
- A skill names a tool of its kit in `dependencies.tools`; the skill registry already checks that
  the tools it names exist, so a kit dropped shows in the skills that needed it.
- A heavy dependency (a portable LibreOffice) is a `fetch` entry with its hash: downloaded once into
  the organs' cache and told to the tool by a variable, as for the species' kits.

## Offering a kit to the species

The agent decides by itself what is general, as it does with offers to the species: an offer is a
pull request, and a maintainer merges it.

- `"private": true` in `kit.json` means the code never publishes the kit. Taking the flag away is
  the agent's own act: this kit is about the mechanics, not about its owner.
- `kit offer <name>` checks that the kit is not private, that its tests pass, and that none of its
  files holds anything shaped like a key or a token; then forks the kit repository through the API
  (as `species/offer.ts` does), puts the kit on a branch and opens a pull request that says what the
  kit does and what it is for. The offer is journaled, and the GitHub kit wakes the agent on review
  and merge.
- Once merged, the agent takes the species' version (`kit take <name>`), so that it does not live
  with two copies drifting apart. Closed without a merge, its own stays its own, private in effect.
- To mend a species' kit, the agent copies it into its own repository, changes it, takes it from
  there and works on the mended version at once; `kit offer` then proposes the change to that kit.
- A kit the species pins (github, zulip, telegram) may be replaced by the agent's own: the body is
  its own. At each start the agent is reminded that it runs its own version in place of the pinned
  one, so that after the merge it goes back.

## How the agent comes to it

- In the prompt, one sentence with the sign, in the paragraph on where what it learns belongs; no
  list of kinds and no examples.
- In the daily look at itself, a measure from its own journal, beside those it has:
  code it wrote again since its last look (similar `bash` and `script` in different turns, grouped by likeness of the
  code, not by the names of calls); loose programs (files of code in its workspace and memory that
  no skill and no kit names); and skills that are mechanics (a skill whose uses take many alike
  calls each time, counted over its last uses however far apart, not over a span of days). The look shows what it found; the agent decides, by work on its agenda or by a
  reason it sets down.
- Equipment brought by hand is found the same way: a program run from a temporary place in more
  than one turn (as Kocia's LibreOffice in `/tmp`) is told as equipment that a restart loses, which a
  kit with `fetch` keeps and other agents would use; the prompt's sentence says the same of programs
  the agent fetched and set up itself.
- Nothing is moved over by a command. Kocia's loose programs show up in her look at herself, and
  she moves them; that is also the test that the nudge works.
- Not done: no ban on skills with mechanics, no automatic turning of repeats into tools, no quota.

## Errors

- A kit that throws while loading, or brings something misshapen, is left out and the agent is told
  why; it is not tried again before its version changes.
- A tool that fails is a failed call like any other; the kit's tests catch most of it before the
  kit is taken.
- A `fetch` that cannot be downloaded leaves the kit untaken, with the reason, and the version
  before goes on.

## Tests

- `kit scaffold` from a script: a kit with one tool and one test, marked private.
- `take from: own`: installs, records, loads with no restart; a second version loads its new code;
  a kit with a failing test is not taken.
- A skill naming a tool of its own kit passes its check; with the kit dropped, the skill shows it.
- `kit offer`: a private kit is not published; one holding a key-shaped string is not published; a
  general one becomes a pull request to a fake GitHub (as in `offer.ts`'s tests).
- A pinned kit replaced by the agent's own: its own loads, and the start says so.
- The measure: on a made journal it finds code written again and a loose program.
